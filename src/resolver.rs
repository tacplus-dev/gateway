use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

use gateway_servicemanager::SpiffeServerCertVerifier;
use tonic::transport::{Channel, ClientTlsConfig, Endpoint};

use crate::health::HealthWatcher;

/// The backend channel's HTTP/2 keep-alive: the platform's, as tacplus'
/// `keepaliveconst` sets it for every generated client (`TimeSecs`,
/// `TimeoutSecs`). The generated chassis inlines those values rather than
/// exporting them, so they are restated here, and pinned by the tests below.
/// A ping closer together than a generated Go server's
/// `keepalive_min_time_seconds` (default 30 s) is a grpc-go ping strike: past
/// two, the server sends GOAWAY `too_many_pings` and closes the connection,
/// with any call on it that has written nothing since (#99).
pub(crate) const KEEPALIVE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30);
/// How long the channel waits for a ping's ack before it counts the connection
/// dead: `keepaliveconst.TimeoutSecs`. A silent dead peer may take about 40 s
/// to detect (up to 30 s until the next ping, then 10 s for its ack).
pub(crate) const KEEPALIVE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// An error with each of its sources, outermost first: `transport error`
/// alone does not say whether a backend sent GOAWAY, failed TLS or refused the
/// connect; its source chain does (#99).
pub(crate) fn error_chain(e: &(dyn std::error::Error + 'static)) -> String {
    let mut chain = e.to_string();
    let mut source = e.source();
    while let Some(cause) = source {
        chain.push_str(": ");
        chain.push_str(&cause.to_string());
        source = cause.source();
    }
    chain
}

/// Round-robin resolver that uses HealthWatcher to provide tonic Channels
/// to healthy service instances. Connects via TLS using the cluster CA.
///
/// Uses eager `Endpoint::connect()` for all connections. Lazy channels
/// (`connect_lazy()`) cause a 30s stream death from HTTP/2 keep-alive
/// interactions. Eager connections are proven stable (S2S streams live
/// for hours without disconnects).
pub struct Resolver {
    health: HealthWatcher,
    tls_verifier: Arc<SpiffeServerCertVerifier>,
    counter: AtomicUsize,
    /// Test-only: dial backends over plaintext h2c instead of TLS. Production
    /// always speaks TLS to backends; the entitlement end-to-end test stands its
    /// backend up on a bare socket because the decision it proves — does this
    /// caller's grant admit this method — is made before any dial and does not
    /// depend on the transport.
    #[cfg(test)]
    plaintext: bool,
}

impl Resolver {
    pub fn new(health: HealthWatcher, tls_verifier: Arc<SpiffeServerCertVerifier>) -> Self {
        Self {
            health,
            tls_verifier,
            counter: AtomicUsize::new(0),
            #[cfg(test)]
            plaintext: false,
        }
    }

    /// Test-only constructor: see the `plaintext` field.
    #[cfg(test)]
    pub fn plaintext_backends(
        health: HealthWatcher,
        tls_verifier: Arc<SpiffeServerCertVerifier>,
    ) -> Self {
        Self {
            health,
            tls_verifier,
            counter: AtomicUsize::new(0),
            plaintext: true,
        }
    }

    #[cfg(test)]
    fn scheme(&self) -> &'static str {
        if self.plaintext {
            "http"
        } else {
            "https"
        }
    }

    #[cfg(not(test))]
    fn scheme(&self) -> &'static str {
        "https"
    }

    /// Returns a reference to the underlying HealthWatcher.
    pub fn health(&self) -> &HealthWatcher {
        &self.health
    }

    /// The health entry a call to `service_id` is dialed by: the one place a
    /// call's target is resolved, for the gRPC proxy and the REST translation
    /// (which goes through it) alike. `tenant` is the call's target tenant, a
    /// tid already read off the request's route field and checked, or empty
    /// for a platform service, which routes by name. A tenant-owned service is
    /// deployed once per tenant and its instance indexed as `<svc>-<tid>` from
    /// its SPIFFE identity (`HealthWatcher`). A placement resolver (which
    /// cluster a tenant is active on) slots in here.
    pub fn resolve_target(&self, service_id: &str, tenant: &str) -> String {
        if tenant.is_empty() {
            service_id.to_string()
        } else {
            crate::health::tenant_route_key(service_id, tenant)
        }
    }

    /// Create a tonic Channel to the given service_id.
    /// Connects eagerly to a healthy backend endpoint via TLS.
    ///
    /// `route_key` selects the health entry and `service_label` is the
    /// location-agnostic SPIFFE service the backend's certificate must present.
    /// They are the same string for a shared service. For a tenant-owned one
    /// they differ: the instance is indexed as `<svc>-<tid>` (see
    /// `resolve_target`) while its certificate carries
    /// `spiffe://<td>/tenants/<tid>/services/<svc>`, whose location-agnostic
    /// service label is the bare `<svc>`.
    pub async fn dial(&self, route_key: &str, service_label: &str) -> Channel {
        let endpoints = self.health.get_endpoints(route_key);
        self.dial_endpoints(route_key, service_label, &endpoints)
            .await
    }

    /// Try each unique endpoint with a raw TCP probe and return a channel to the
    /// first reachable one. Falls back to round-robin if no endpoint responds.
    pub async fn dial_ready_any(&self, route_key: &str, service_label: &str) -> Channel {
        let all_endpoints = self.health.get_endpoints(route_key);
        if all_endpoints.is_empty() {
            return self.dial_spiffe(route_key, service_label).await;
        }

        // Deduplicate: try each unique endpoint address exactly once.
        let mut seen = std::collections::HashSet::new();
        let unique: Vec<String> = all_endpoints
            .iter()
            .filter(|ep| seen.insert(ep.as_str()))
            .cloned()
            .collect();

        for ep in &unique {
            // TCP probe — drops the TcpStream immediately after connect.
            let reachable = tokio::time::timeout(
                std::time::Duration::from_millis(500),
                tokio::net::TcpStream::connect(ep.as_str()),
            )
            .await
            .map(|r| r.is_ok())
            .unwrap_or(false);

            if reachable {
                let verifier = self.tls_verifier(service_label);
                let uri = format!("{}://{}", self.scheme(), ep);
                tracing::debug!(service = %route_key, endpoint = %ep, "dial_ready_any: found live endpoint");
                match Self::connect_eager(&uri, verifier).await {
                    Ok(ch) => return ch,
                    Err(e) => {
                        tracing::warn!(service = %route_key, endpoint = %ep, error = %error_chain(&*e), "eager connect failed after TCP probe");
                    }
                }
            }
            tracing::debug!(service = %route_key, endpoint = %ep, "dial_ready_any: TCP probe failed, trying next");
        }
        tracing::warn!(service = %route_key, endpoints = unique.len(), "dial_ready_any: no live endpoint found");
        self.dial(route_key, service_label).await
    }

    /// Dial the first reachable instance of `route_key` (else of its SPIFFE
    /// path) and return the address it dialed with the channel, so a rotating
    /// stream's later legs can go back to that one instance (#26). `None` when
    /// no instance answers: there is no instance to bind a session to.
    pub async fn dial_ready_instance(
        &self,
        route_key: &str,
        service_label: &str,
    ) -> Option<(String, Channel)> {
        let mut endpoints = self.health.get_endpoints(route_key);
        if endpoints.is_empty() {
            endpoints = self.health.get_endpoints_by_spiffe_path(route_key);
        }
        let mut seen = std::collections::HashSet::new();
        for ep in endpoints.iter().filter(|ep| seen.insert(ep.as_str())) {
            match self.dial_instance(ep, service_label).await {
                Ok(ch) => return Some((ep.clone(), ch)),
                Err(e) => {
                    tracing::debug!(service = %route_key, endpoint = %ep, error = %e, "dial_ready_instance: trying next");
                }
            }
        }
        tracing::warn!(service = %route_key, endpoints = endpoints.len(), "dial_ready_instance: no live endpoint found");
        None
    }

    /// Dial one instance by its address (`host:port`), as
    /// `dial_ready_instance` returned it.
    pub async fn dial_instance(
        &self,
        endpoint: &str,
        service_label: &str,
    ) -> Result<Channel, String> {
        let uri = format!("{}://{}", self.scheme(), endpoint);
        match tokio::time::timeout(
            std::time::Duration::from_secs(5),
            Self::connect_eager(&uri, self.tls_verifier(service_label)),
        )
        .await
        {
            Ok(Ok(ch)) => Ok(ch),
            Ok(Err(e)) => Err(error_chain(&*e)),
            Err(_) => Err("connect timed out".to_string()),
        }
    }

    /// Create a tonic Channel to a service identified by its SPIFFE path.
    pub async fn dial_spiffe(&self, spiffe_path: &str, service_label: &str) -> Channel {
        let endpoints = self.health.get_endpoints_by_spiffe_path(spiffe_path);
        self.dial_endpoints(spiffe_path, service_label, &endpoints)
            .await
    }

    async fn dial_endpoints(
        &self,
        label: &str,
        service_label: &str,
        endpoints: &[String],
    ) -> Channel {
        if endpoints.is_empty() {
            tracing::warn!(service = %label, "no healthy endpoints, creating placeholder channel");
            return Endpoint::from_static("http://[::1]:1")
                .connect_lazy();
        }

        let idx = if endpoints.len() == 1 {
            0
        } else {
            self.counter.fetch_add(1, Ordering::Relaxed) % endpoints.len()
        };

        let uri = format!("{}://{}", self.scheme(), endpoints[idx]);
        let verifier = self.tls_verifier(service_label);

        match Self::connect_eager(&uri, verifier.clone()).await {
            Ok(ch) => {
                tracing::debug!(service = %label, endpoint = %uri, "connected");
                ch
            }
            Err(e) => {
                // Fall back to lazy if eager fails (e.g., during startup race).
                tracing::warn!(service = %label, endpoint = %uri, error = %error_chain(&*e), "eager connect failed, falling back to lazy");
                Endpoint::from_shared(uri)
                    .expect("valid endpoint URI")
                    .tls_config_with_verifier(ClientTlsConfig::new(), verifier)
                    .expect("valid TLS config")
                    .connect_lazy()
            }
        }
    }

    /// Eagerly connect to an endpoint with keep-alive settings.
    ///
    /// No `.timeout()` is set on the endpoint: tonic's `Endpoint::timeout()`
    /// applies the timeout to the entire RPC, which for streaming RPCs (bidi,
    /// server-stream) is a hard wall-clock kill — not an idle timeout. Long-
    /// lived streams like `oauth.Session.Session` (held open while the user
    /// authenticates in the browser) and `eventbus.Trace.WatchTrace` must not
    /// be capped here. HTTP/2 keep-alive pings detect dead peers; per-call
    /// deadlines belong on individual unary calls, not on the channel.
    async fn connect_eager(
        uri: &str,
        verifier: Arc<dyn rustls::client::danger::ServerCertVerifier>,
    ) -> Result<Channel, Box<dyn std::error::Error>> {
        let endpoint = Endpoint::from_shared(uri.to_string())?;
        // A plaintext target carries no server cert to verify (test-only path).
        let endpoint = if uri.starts_with("http://") {
            endpoint
        } else {
            endpoint.tls_config_with_verifier(ClientTlsConfig::new(), verifier)?
        };
        let endpoint = endpoint
            .http2_keep_alive_interval(KEEPALIVE_INTERVAL)
            .keep_alive_while_idle(true)
            .keep_alive_timeout(KEEPALIVE_TIMEOUT);
        let channel = endpoint.connect().await?;
        Ok(channel)
    }

    /// Narrows the trust-domain verifier to one service identity. The generated
    /// `SpiffeServerCertVerifier` compares this against the certificate's
    /// location-agnostic service label, so it matches both
    /// `spiffe://<td>/system/<loc...>/services/<svc>` and the tenant-owned
    /// `spiffe://<td>/tenants/<tenant>/services/<svc>` — see the decision doc's
    /// Open question 4 for what it does NOT pin.
    fn tls_verifier(
        &self,
        service_label: &str,
    ) -> Arc<dyn rustls::client::danger::ServerCertVerifier> {
        self.tls_verifier.clone().expect_service(service_label)
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    /// tacplus' `keepaliveconst`, which every generated client pings by.
    const PLATFORM_TIME_SECS: u64 = 30;
    const PLATFORM_TIMEOUT_SECS: u64 = 10;
    /// A generated Go server's `keepalive_min_time_seconds` default
    /// (`sys/grpcconfig.proto` field 15), the `MinTime` it enforces.
    const GO_SERVER_MIN_TIME_SECS: u64 = 30;

    #[test]
    fn the_backend_channel_pings_at_the_platforms_interval() {
        assert_eq!(super::KEEPALIVE_INTERVAL, Duration::from_secs(PLATFORM_TIME_SECS));
        assert_eq!(super::KEEPALIVE_TIMEOUT, Duration::from_secs(PLATFORM_TIMEOUT_SECS));
    }

    /// keepaliveconst's invariant, for the one hand-written client: a ping
    /// closer together than the server's `MinTime` is a strike, and strikes end
    /// in GOAWAY `too_many_pings` (#99).
    #[test]
    fn the_backend_channel_pings_no_faster_than_a_go_server_permits() {
        assert!(
            super::KEEPALIVE_INTERVAL >= Duration::from_secs(GO_SERVER_MIN_TIME_SECS),
            "a {:?} keep-alive draws a ping strike from a Go server enforcing {GO_SERVER_MIN_TIME_SECS}s",
            super::KEEPALIVE_INTERVAL,
        );
    }

    #[derive(Debug)]
    struct Cause(&'static str, Option<Box<Cause>>);

    impl std::fmt::Display for Cause {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str(self.0)
        }
    }

    impl std::error::Error for Cause {
        fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
            self.1.as_deref().map(|c| c as _)
        }
    }

    /// `transport error` alone hid a GOAWAY for three deploys (#99): the
    /// logged error names each of its sources.
    #[test]
    fn an_error_is_logged_with_its_source_chain() {
        let e = Cause(
            "transport error",
            Some(Box::new(Cause(
                "connection error",
                Some(Box::new(Cause("GOAWAY ENHANCE_YOUR_CALM too_many_pings", None))),
            ))),
        );
        assert_eq!(
            super::error_chain(&e),
            "transport error: connection error: GOAWAY ENHANCE_YOUR_CALM too_many_pings"
        );
        assert_eq!(super::error_chain(&Cause("refused", None)), "refused");
    }

    /// The property `tls_verifier()` relies on, asserted against the generated
    /// parser rather than assumed: a tenant-owned backend's certificate names
    /// `spiffe://<td>/tenants/<tenant>/services/<svc>`, and that ID must
    /// classify as a SERVICE whose location-agnostic label is the bare `<svc>` —
    /// which is what `SpiffeServerCertVerifier::expect_service` compares
    /// against. Before the model was regenerated (decision doc §1.2) this shape
    /// parsed as `Unknown` and every tenant-owned backend's cert was rejected.
    #[test]
    fn a_tenant_owned_backend_identity_is_a_service_named_by_its_bare_label() {
        let tenant = gateway_spiffe::parse_spiffe_id(
            "spiffe://local.dev/tenants/acme/services/docmanager",
        )
        .expect("the canonical tenant-owned service identity must parse");

        assert_eq!(tenant.subject_kind, gateway_spiffe::SubjectKind::Service);
        assert_eq!(tenant.subject_path, "docmanager");
        assert_eq!(tenant.namespace, "/tenants/acme");

        // The shared shape is unchanged, and reduces to the same label — which
        // is why one `expect_service(service_id)` serves both.
        let system = gateway_spiffe::parse_spiffe_id(
            "spiffe://local.dev/system/us-east/services/docmanager",
        )
        .expect("the shared service identity must parse");
        assert_eq!(system.subject_kind, gateway_spiffe::SubjectKind::Service);
        assert_eq!(system.subject_path, "docmanager");
        assert_eq!(system.namespace, "/system/us-east");
    }
}
