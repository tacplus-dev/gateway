// End-to-end proof of the `?trace_id=` entry point (#101, the gateway half of
// tacplus-dev/tacplus#265), over a real socket to the backend:
//
//   * a request with a verified trace token reaches its backend on the token's
//     trace (field 200) and produces the gateway's trace events for it; a
//     request without one, or with a token that does not verify, carries no
//     trace and produces none: nothing for anyone else;
//   * a body naming another trace than the token's is refused, 400 /
//     INVALID_ARGUMENT, and a malformed value too, neither repeating it;
//   * the parameter is off the URI before anything behind the edge sees it,
//     never in the gateway's log, and every response is `no-referrer`.
//
// What is real here: the REST router behind the edge's `trace_param::strip`,
// as main.rs layers it; the real `proxy_grpc::handle` and `Resolver`; a real
// `oauth.Auth` tonic server, the GENERATED `AuthServer`, which records the
// trace_id of each `Authorize` it decoded. What is stood in for: oauth itself,
// kernel (the trace tokens are signed here with a key the JWK cache holds) and
// eventbus (the trace events go to a recording publisher, the watcher's feed).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::http::{header, Request, StatusCode};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::CertificateDer;
use tokio::net::TcpListener;
use tokio_stream::wrappers::TcpListenerStream;
use tower::ServiceExt;

use gateway_grpcserver::authorizer::JwkCache;
use gateway_key::keys;
use gateway_model::s2sm::rest_dispatch::ROUTES;
use gateway_model::types::services::oauth::oauth as oauth_pb;
use gateway_model::types::sys::mcp::mcp::{McpRequest, McpResponse};
use gateway_model::types::sys::trace::trace::{TraceEvent, TraceRequest};
use gateway_servicemanager::SpiffeServerCertVerifier;
use gateway_x509::x509::{ImmutableCertChain, X509KeyUsage};
use oauth_pb::auth_server::{Auth, AuthServer};

use crate::auth::tests::{expired_trace_token, jwk_for, trace_token};
use crate::auth::GatewayAuth;
use crate::health::{HealthWatcher, ServiceEndpoint};
use crate::proxy_grpc::ProxyState;

const TRUST_DOMAIN: &str = "trace-param-e2e.test";
const AUTHORIZE: &str = "/oauth.Auth/Authorize";
/// The trace a token names: 22 base64url characters.
const TRACE: &str = "Jp7xiQADgGIzqqKs6SJV9g";
/// Another trace.
const OTHER: &str = "nO0bQFINYxpW6itbcBpIaw";

// ── the backend ─────────────────────────────────────────────────────────────

/// Records the trace_id of each `Authorize` it receives and answers it; every
/// other Auth method is unimplemented: nothing here calls one.
#[derive(Clone, Default)]
struct AuthStandIn {
    authorize: Arc<Mutex<Vec<String>>>,
}

fn unused() -> tonic::Status {
    tonic::Status::unimplemented("not part of this test")
}

#[tonic::async_trait]
impl Auth for AuthStandIn {
    async fn list_providers(
        &self,
        _: tonic::Request<TraceRequest>,
    ) -> Result<tonic::Response<oauth_pb::ListProvidersResponse>, tonic::Status> {
        Err(unused())
    }

    async fn authorize(
        &self,
        request: tonic::Request<oauth_pb::AuthorizeRequest>,
    ) -> Result<tonic::Response<oauth_pb::AuthorizeResponse>, tonic::Status> {
        self.authorize.lock().unwrap().push(request.into_inner().trace_id);
        Ok(tonic::Response::new(oauth_pb::AuthorizeResponse {
            redirect_url: "https://idp.trace-param-e2e.test/authorize".to_string(),
            ..Default::default()
        }))
    }

    async fn classify_sign_in_email(
        &self,
        _: tonic::Request<oauth_pb::ClassifySignInEmailRequest>,
    ) -> Result<tonic::Response<oauth_pb::ClassifySignInEmailResponse>, tonic::Status> {
        Err(unused())
    }

    async fn mint_callback_tokens(
        &self,
        _: tonic::Request<oauth_pb::CallbackRequest>,
    ) -> Result<tonic::Response<oauth_pb::CallbackResponse>, tonic::Status> {
        Err(unused())
    }

    async fn revoke_session(
        &self,
        _: tonic::Request<oauth_pb::LogoutRequest>,
    ) -> Result<tonic::Response<oauth_pb::LogoutResponse>, tonic::Status> {
        Err(unused())
    }

    async fn broker_cli_auth(
        &self,
        _: tonic::Request<oauth_pb::CompleteCliAuthRequest>,
    ) -> Result<tonic::Response<oauth_pb::CompleteCliAuthResponse>, tonic::Status> {
        Err(unused())
    }

    async fn broker_form_post_callback(
        &self,
        _: tonic::Request<oauth_pb::FormPostCallbackRequest>,
    ) -> Result<tonic::Response<oauth_pb::FormPostCallbackResponse>, tonic::Status> {
        Err(unused())
    }

    type BrokerAuthMcpSessionStream = tokio_stream::Empty<Result<McpResponse, tonic::Status>>;

    async fn broker_auth_mcp_session(
        &self,
        _: tonic::Request<tonic::Streaming<McpRequest>>,
    ) -> Result<tonic::Response<Self::BrokerAuthMcpSessionStream>, tonic::Status> {
        Err(unused())
    }
}

// ── wiring ──────────────────────────────────────────────────────────────────

/// A verifier the plaintext test path never consults; `Resolver` just holds one,
/// and `WebPkiServerVerifier` refuses to build with no anchors at all.
fn unused_verifier() -> Arc<SpiffeServerCertVerifier> {
    let key = keys::generate_ec_p256_key().expect("throwaway key");
    let not_after = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_secs() as i64
        + 3600;
    let cert = ImmutableCertChain::for_self_signing(key)
        .self_sign("unused", not_after, X509KeyUsage::CertSign, &[])
        .expect("throwaway cert");
    let mut roots = rustls::RootCertStore::empty();
    for der in CertificateDer::pem_slice_iter(cert.pem_bytes()) {
        roots.add(der.expect("der")).expect("add root");
    }
    SpiffeServerCertVerifier::new(TRUST_DOMAIN, roots).expect("verifier")
}

/// The gateway under test, the stand-in behind it and the trace events the
/// gateway published. Its JWK cache holds `kernel`'s key: the trace tokens it
/// signs are the kernel's.
struct Gateway {
    router: axum::Router,
    oauth: AuthStandIn,
    events: Arc<Mutex<Vec<TraceEvent>>>,
}

async fn gateway(kernel: &keys::ImmutableKey) -> Gateway {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let oauth = AuthStandIn::default();
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind oauth");
    let addr = listener.local_addr().expect("oauth addr");
    let server = oauth.clone();
    tokio::spawn(async move {
        tonic::transport::Server::builder()
            .add_service(AuthServer::new(server))
            .serve_with_incoming(TcpListenerStream::new(listener))
            .await
            .expect("oauth serve");
    });
    let mut endpoints = HashMap::new();
    endpoints.insert(
        "oauth".to_string(),
        vec![ServiceEndpoint {
            host: addr.ip().to_string(),
            port: addr.port() as i32,
        }],
    );

    let events = Arc::new(Mutex::new(Vec::new()));
    let published = Arc::clone(&events);
    let proxy = Arc::new(ProxyState {
        resolver: Arc::new(crate::resolver::Resolver::plaintext_backends(
            HealthWatcher::seeded(endpoints),
            unused_verifier(),
        )),
        auth: Arc::new(GatewayAuth::new(
            Arc::new(JwkCache::seeded(vec![jwk_for(kernel)])),
            false,
        )),
        trace_publisher: Arc::new(move |event| published.lock().unwrap().push(event)),
        trace_round: Box::new(Default::default),
        sessions: Default::default(),
    });
    let router = crate::e2e_stream_trace::rest_router(proxy)
        .layer(axum::middleware::from_fn(crate::trace_param::strip));
    Gateway {
        router,
        oauth,
        events,
    }
}

fn authorize_path() -> &'static str {
    ROUTES
        .iter()
        .find(|r| r.grpc_path == AUTHORIZE)
        .expect("the generated ROUTES table must carry oauth.Auth/Authorize")
        .http_path
}

/// An Authorize request's JSON, naming `trace` in its own `traceId` when given.
fn request(trace: Option<&str>) -> serde_json::Value {
    let mut body = serde_json::json!({"callbackUrl": "https://app.trace-param-e2e.test/"});
    if let Some(trace) = trace {
        body["traceId"] = serde_json::json!(trace);
    }
    body
}

/// POSTs `body` to Authorize, with `query` (`trace_id=...`) when there is one.
async fn authorize(
    router: &axum::Router,
    query: Option<&str>,
    body: serde_json::Value,
) -> axum::response::Response {
    let uri = match query {
        Some(query) => format!("{}?{query}", authorize_path()),
        None => authorize_path().to_string(),
    };
    router
        .clone()
        .oneshot(
            Request::post(uri)
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(body.to_string()))
                .expect("request"),
        )
        .await
        .expect("router answers")
}

async fn text(response: axum::response::Response) -> String {
    String::from_utf8_lossy(
        &axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .expect("body"),
    )
    .into_owned()
}

// ── the runs ────────────────────────────────────────────────────────────────

/// A verified token's request reaches the backend on its trace, and the
/// gateway's trace events are that trace's; the requests of anyone without
/// the token (none, another key's, an expired one) carry no trace and add no
/// event.
#[tokio::test]
async fn a_verified_trace_token_traces_its_request_and_nobody_elses() {
    let kernel = keys::generate_ed25519_key().expect("kernel key");
    let gw = gateway(&kernel).await;
    let token = trace_token(&kernel, TRACE);

    let response = authorize(&gw.router, Some(&format!("trace_id={token}")), request(None)).await;
    let status = response.status();
    let body = text(response).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(*gw.oauth.authorize.lock().unwrap(), vec![TRACE.to_string()]);
    let traced = gw.events.lock().unwrap().len();
    assert!(traced > 0, "the gateway publishes its events for the trace");
    assert!(
        gw.events.lock().unwrap().iter().all(|e| e.trace_id == TRACE),
        "every event is the token's trace's"
    );

    let stranger = keys::generate_ec_p256_key().expect("another key");
    for query in [
        None,
        Some(format!("trace_id={}", trace_token(&stranger, TRACE))),
        Some(format!("trace_id={}", expired_trace_token(&kernel, TRACE))),
    ] {
        let response = authorize(&gw.router, query.as_deref(), request(None)).await;
        assert_eq!(response.status(), StatusCode::OK, "{query:?}: dropped silently, not refused");
    }
    assert_eq!(
        *gw.oauth.authorize.lock().unwrap(),
        vec![TRACE.to_string(), String::new(), String::new(), String::new()],
        "a request without a verified token carries no trace"
    );
    assert_eq!(gw.events.lock().unwrap().len(), traced, "and produces no event");
}

/// One trace per request: a body naming another trace than the token's is
/// refused before anything is forwarded; the same trace goes on.
#[tokio::test]
async fn a_body_naming_another_trace_is_refused() {
    let kernel = keys::generate_ed25519_key().expect("kernel key");
    let gw = gateway(&kernel).await;
    let token = trace_token(&kernel, TRACE);
    let query = format!("trace_id={token}");

    let response = authorize(&gw.router, Some(&query), request(Some(OTHER))).await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        response.headers().get("grpc-status").and_then(|v| v.to_str().ok()),
        Some("3"),
        "INVALID_ARGUMENT"
    );
    let refusal = text(response).await;
    assert!(refusal.contains("trace_id"), "the refusal names the field: {refusal}");
    for value in [TRACE, OTHER, token.as_str()] {
        assert!(!refusal.contains(value), "and repeats neither value: {refusal}");
    }
    assert!(gw.oauth.authorize.lock().unwrap().is_empty(), "nothing is forwarded");

    let response = authorize(&gw.router, Some(&query), request(Some(TRACE))).await;
    assert_eq!(response.status(), StatusCode::OK, "the same trace twice is one trace");
    assert_eq!(*gw.oauth.authorize.lock().unwrap(), vec![TRACE.to_string()]);
}

/// A value that is not a trace token is refused, naming `trace_id` and never
/// repeating it.
#[tokio::test]
async fn a_malformed_trace_id_is_refused_without_repeating_it() {
    let kernel = keys::generate_ed25519_key().expect("kernel key");
    let gw = gateway(&kernel).await;

    for value in [TRACE, "not-a-token", "a.b.c%20d"] {
        let response =
            authorize(&gw.router, Some(&format!("trace_id={value}")), request(None)).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{value}");
        assert_eq!(
            response.headers().get("grpc-status").and_then(|v| v.to_str().ok()),
            Some("3"),
            "{value}: INVALID_ARGUMENT"
        );
        let refusal = text(response).await;
        assert!(refusal.contains("trace_id"), "{refusal}");
        assert!(!refusal.contains(value.split('%').next().unwrap()), "{refusal}");
    }
    assert!(gw.oauth.authorize.lock().unwrap().is_empty(), "nothing is forwarded");
}

/// Behind the edge the URI has no `trace_id`: what is routed, forwarded (the
/// IdP and blob proxies send the URI on) or logged never holds it; and every
/// response is `Referrer-Policy: no-referrer`.
#[tokio::test]
async fn the_parameter_is_off_the_uri_behind_the_edge() {
    let app = axum::Router::new()
        .fallback(|uri: axum::http::Uri| async move { uri.to_string() })
        .layer(axum::middleware::from_fn(crate::trace_param::strip));
    let token = "header.payload.signature";

    for (sent, seen) in [
        (format!("/realms/x/login?a=1&trace_id={token}&b=2"), "/realms/x/login?a=1&b=2"),
        (format!("/b/blob?trace_id={token}"), "/b/blob"),
        ("/?trace_id=garbage".to_string(), "/"),
        ("/plain?a=1".to_string(), "/plain?a=1"),
    ] {
        let response = app
            .clone()
            .oneshot(Request::get(sent.as_str()).body(axum::body::Body::empty()).expect("request"))
            .await
            .expect("answers");
        assert_eq!(
            response.headers().get(header::REFERRER_POLICY).and_then(|v| v.to_str().ok()),
            Some("no-referrer"),
            "{sent}"
        );
        assert_eq!(text(response).await, seen, "{sent}");
    }
}

/// A `tracing` writer into a shared buffer: what the gateway logs.
#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Log {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Neither the token nor its trace id is ever in the gateway's log, at any
/// level down to debug, whether the token attaches, is dropped or is refused.
#[tokio::test]
async fn the_parameter_never_reaches_the_log() {
    let log = Log::default();
    let writer = log.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::DEBUG)
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .finish();
    // The test's runtime is current-thread: the gateway and the backend it
    // calls log on this thread, into this subscriber.
    let _guard = tracing::subscriber::set_default(subscriber);
    // Other tests run beside this one on threads without a subscriber. With a
    // single dispatcher registered, tracing-core decides a callsite one of them
    // hits first by that thread's subscriber alone (none: never enabled), for
    // this thread too. A second registered dispatcher makes it ask every one.
    let _second = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default());
    tracing::callsite::rebuild_interest_cache();

    let kernel = keys::generate_ed25519_key().expect("kernel key");
    let gw = gateway(&kernel).await;
    let token = trace_token(&kernel, TRACE);
    let stranger = trace_token(&keys::generate_ec_p256_key().expect("key"), OTHER);

    for (query, body) in [
        (format!("trace_id={token}"), request(None)),
        (format!("trace_id={token}"), request(Some(OTHER))),
        (format!("trace_id={stranger}"), request(None)),
        (format!("trace_id={TRACE}"), request(None)),
    ] {
        authorize(&gw.router, Some(&query), body).await;
    }

    let logged = String::from_utf8_lossy(&log.0.lock().unwrap()).into_owned();
    assert!(
        logged.contains(authorize_path()),
        "the requests were logged, by path: {logged}"
    );
    for secret in [token.as_str(), stranger.as_str(), TRACE, OTHER, "trace_id="] {
        assert!(!logged.contains(secret), "{secret} is in the log: {logged}");
    }
}
