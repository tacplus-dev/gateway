// End-to-end proof of the `?trace_id=` entry point (#101, the gateway half of
// tacplus-dev/tacplus#265), over a real socket to the backend:
//
//   * a request with a verified trace token reaches its backend on the token's
//     trace (field 200) and produces the gateway's trace events for it; a
//     request without one, or with a token that does not verify, carries no
//     trace and produces none: nothing for anyone else;
//   * those events reach eventbus: the request's and the response's, each
//     with the caller's tid and peer (none for a caller of no tenant, as a
//     person's login hop is), the response's with its status and duration;
//     and an eventbus that takes nothing never fails or holds up the call;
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
// eventbus: the events go through main.rs's `trace_publish::non_blocking` into
// a bounded queue of the generated publisher's shape
// (`ServiceManager::create_trace_publisher`, whose background task drains it
// to eventbus over TLS as the gateway), read here at its other end.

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
use gateway_model::types::sys::trace::trace::{TraceEvent, TraceEventKind, TraceRequest};
use gateway_token::Token;
use gateway_servicemanager::SpiffeServerCertVerifier;
use gateway_x509::x509::{ImmutableCertChain, X509KeyUsage};
use oauth_pb::auth_server::{Auth, AuthServer};

use crate::auth::tests::{expired_trace_token, jwk_for, signed_trace_token, trace_claims, trace_token};
use crate::auth::GatewayAuth;
use crate::health::{HealthWatcher, ServiceEndpoint};
use crate::proxy_grpc::ProxyState;
use crate::trace_publish::{self, Dropped};

const TRUST_DOMAIN: &str = "trace-param-e2e.test";
const AUTHORIZE: &str = "/oauth.Auth/Authorize";
/// An AnyUser method: its caller is a verified user, in a tenant or not.
const BROKER_CLI_AUTH: &str = "/oauth.Auth/BrokerCliAuth";
/// The caller's tenant, a tid.
const TID: &str = "t7k2m9q4";
/// A CLI session id: 64 hex characters.
const SESSION: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
/// The session id the stand-in refuses, PERMISSION_DENIED.
const REFUSED: &str = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";
/// The trace a token names: 22 base64url characters.
const TRACE: &str = "Jp7xiQADgGIzqqKs6SJV9g";
/// Another trace.
const OTHER: &str = "nO0bQFINYxpW6itbcBpIaw";

// ── the backend ─────────────────────────────────────────────────────────────

/// Records the trace_id of each `Authorize` and `BrokerCliAuth` it receives
/// and answers it (`BrokerCliAuth` for the session `REFUSED`: PERMISSION_DENIED);
/// every other Auth method is unimplemented: nothing here calls one.
#[derive(Clone, Default)]
struct AuthStandIn {
    disable_before_reply: Arc<Mutex<Option<Arc<GatewayAuth>>>>,
    authorize: Arc<Mutex<Vec<String>>>,
    cli: Arc<Mutex<Vec<String>>>,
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
        Ok(tonic::Response::new(Default::default()))
    }

    async fn authorize(
        &self,
        request: tonic::Request<oauth_pb::AuthorizeRequest>,
    ) -> Result<tonic::Response<oauth_pb::AuthorizeResponse>, tonic::Status> {
        self.authorize.lock().unwrap().push(request.into_inner().trace_id);
        if let Some(auth) = self.disable_before_reply.lock().unwrap().take() {
            auth.set_trace_disabled(true);
        }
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

    async fn authorize_sign_in_domain(
        &self,
        _: tonic::Request<oauth_pb::AuthorizeSignInDomainRequest>,
    ) -> Result<tonic::Response<oauth_pb::AuthorizeSignInDomainResponse>, tonic::Status> {
        Err(unused())
    }

    async fn mint_bound_sign_in(
        &self,
        _: tonic::Request<oauth_pb::BoundSignInRequest>,
    ) -> Result<tonic::Response<oauth_pb::BoundSignInResponse>, tonic::Status> {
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
        request: tonic::Request<oauth_pb::CompleteCliAuthRequest>,
    ) -> Result<tonic::Response<oauth_pb::CompleteCliAuthResponse>, tonic::Status> {
        let request = request.into_inner();
        self.cli.lock().unwrap().push(request.trace_id);
        if request.session_id == REFUSED {
            return Err(tonic::Status::permission_denied("not this session"));
        }
        Ok(tonic::Response::new(oauth_pb::CompleteCliAuthResponse {
            success: true,
            ..Default::default()
        }))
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

/// The gateway under test, the stand-ins behind it and what reached eventbus.
/// Its JWK cache holds `kernel`'s key: the trace tokens and user tokens it
/// signs are the kernel's.
struct Gateway {
    auth: Arc<GatewayAuth>,
    router: axum::Router,
    oauth: AuthStandIn,
    eventbus: EventbusStandIn,
}

/// Eventbus, as the gateway's trace publisher reaches it: the other end of the
/// publisher's bounded queue. `arrived` is every event that reached it so far,
/// in order; `dropped` counts what the queue did not take.
struct EventbusStandIn {
    queue: Mutex<tokio::sync::mpsc::Receiver<TraceEvent>>,
    arrived: Mutex<Vec<TraceEvent>>,
    dropped: Arc<Dropped>,
}

impl EventbusStandIn {
    fn arrived(&self) -> Vec<TraceEvent> {
        let mut arrived = self.arrived.lock().unwrap();
        while let Ok(event) = self.queue.lock().unwrap().try_recv() {
            arrived.push(event);
        }
        arrived.clone()
    }
}

/// The generated publisher's queue depth.
const QUEUE: usize = 256;

async fn gateway(kernel: &keys::ImmutableKey) -> Gateway {
    gateway_with_queue(kernel, QUEUE).await
}

/// The gateway, its trace publisher's queue holding `queue` events at most.
async fn gateway_with_queue(kernel: &keys::ImmutableKey, queue: usize) -> Gateway {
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

    // main.rs's wiring, over a queue of the generated publisher's shape.
    let (tx, rx) = tokio::sync::mpsc::channel::<TraceEvent>(queue);
    let dropped = Arc::new(Dropped::default());
    let trace_publisher =
        trace_publish::non_blocking(Arc::new(move |event| tx.try_send(event)), Arc::clone(&dropped));
    let auth = Arc::new(GatewayAuth::new(
        Arc::new(JwkCache::seeded(vec![jwk_for(kernel)])),
        false,
    ));
    let proxy = Arc::new(ProxyState {
        resolver: Arc::new(crate::resolver::Resolver::plaintext_backends(
            HealthWatcher::seeded(endpoints),
            unused_verifier(),
        )),
        auth: Arc::clone(&auth),
        trace_publisher: trace_publish::gated(Arc::clone(&auth), trace_publisher),
        trace_round: Box::new(Default::default),
        sessions: Default::default(),
    });
    let router = crate::e2e_stream_trace::rest_router(proxy)
        .layer(axum::middleware::from_fn(crate::trace_param::strip));
    Gateway {
        auth,
        router,
        oauth,
        eventbus: EventbusStandIn {
            queue: Mutex::new(rx),
            arrived: Mutex::new(Vec::new()),
            dropped,
        },
    }
}

fn http_path(grpc_path: &str) -> &'static str {
    ROUTES
        .iter()
        .find(|r| r.grpc_path == grpc_path)
        .unwrap_or_else(|| panic!("the generated ROUTES table must carry {grpc_path}"))
        .http_path
}

fn authorize_path() -> &'static str {
    http_path(AUTHORIZE)
}

/// A user token for oauth signed by `kernel`: user `u7alice` of tenant acme,
/// acting in tenant `tid`.
fn user_header(kernel: &keys::ImmutableKey, tid: &str) -> String {
    let mut token = Token::new();
    token.set_kid(kernel.id()).expect("kid");
    token.set_alg(kernel.alg()).expect("alg");
    token.set_issuer("trace-param-e2e").expect("iss");
    token.set_subject("u7alice").expect("sub");
    token.set_audience("oauth").expect("aud");
    token.set_namespace("/tenants/acme").expect("namespace");
    token.set_custom_field("tid", serde_json::json!(tid)).expect("tid");
    token.set_sub_type("user").expect("sub_type");
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_secs() as i64;
    token.set_expiration(now + 3600).expect("exp");
    token.sign(kernel).expect("sign");
    format!("Bearer {}", token.base64().expect("base64"))
}

/// POSTs a BrokerCliAuth for `session` as `user` (an Authorization header),
/// on the trace `token` attaches.
async fn broker_cli_auth(
    router: &axum::Router,
    user: &str,
    token: &str,
    session: &str,
) -> axum::response::Response {
    router
        .clone()
        .oneshot(
            Request::post(format!("{}?trace_id={token}", http_path(BROKER_CLI_AUTH)))
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::AUTHORIZATION, user)
                .body(axum::body::Body::from(
                    serde_json::json!({"sessionId": session}).to_string(),
                ))
                .expect("request"),
        )
        .await
        .expect("router answers")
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
    let traced = gw.eventbus.arrived().len();
    assert!(traced > 0, "the gateway publishes its events for the trace");
    assert!(
        gw.eventbus.arrived().iter().all(|e| e.trace_id == TRACE),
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
    assert_eq!(gw.eventbus.arrived().len(), traced, "and produces no event");
}

/// Even with kernel's signature, a token carrying a malformed trace id is
/// dropped. Authorize reaches the backend untraced and publishes no event.
#[tokio::test]
async fn a_signed_token_whose_trace_id_is_malformed_is_dropped() {
    let kernel = keys::generate_ed25519_key().expect("kernel key");
    let gw = gateway(&kernel).await;
    let token = trace_token(&kernel, "Zk3-_q9TmW0xR7vB2nL8c");

    let response = authorize(&gw.router, Some(&format!("trace_id={token}")), request(None)).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(*gw.oauth.authorize.lock().unwrap(), vec![String::new()]);
    assert!(gw.eventbus.arrived().is_empty(), "an untraced request publishes no event");
}

/// The edge's hop reaches eventbus, request and response, on the token's
/// trace, each carrying who the gateway proxied for: the caller's tid and
/// compact subject. A caller of no tenant (a person's login hop: Authorize
/// authenticates nobody) carries neither, and a tenant's watch shows its hop
/// as a marker. The response says how the call ended and how long it took.
#[tokio::test]
async fn the_edge_hop_reaches_eventbus_with_the_callers_tenant() {
    let kernel = keys::generate_ed25519_key().expect("kernel key");
    let gw = gateway(&kernel).await;
    let token = trace_token(&kernel, TRACE);
    let request_kind: i32 = TraceEventKind::ExternalRequest.into();
    let response_kind: i32 = TraceEventKind::ExternalResponse.into();

    // The login hop: no caller, so no tenant and no peer.
    let response = authorize(&gw.router, Some(&format!("trace_id={token}")), request(None)).await;
    assert_eq!(response.status(), StatusCode::OK);
    text(response).await;
    let login = gw.eventbus.arrived();
    assert_eq!(
        login.iter().map(|e| e.kind).collect::<Vec<_>>(),
        vec![request_kind, response_kind],
        "{login:?}"
    );
    for event in &login {
        assert_eq!(event.trace_id, TRACE);
        assert_eq!(event.tid, "", "a caller of no tenant: {event:?}");
        assert_eq!(event.peer, "", "and no subject: {event:?}");
        assert!(event.round.is_some(), "{event:?}");
    }
    assert_eq!(login[1].status, 0, "OK");
    assert_eq!(login[1].error, "");

    // A user in tenant TID: both events carry its tid and its subject.
    let user = user_header(&kernel, TID);
    let response = broker_cli_auth(&gw.router, &user, &token, SESSION).await;
    let status = response.status();
    let body = text(response).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(*gw.oauth.cli.lock().unwrap(), vec![TRACE.to_string()]);
    let hop = gw.eventbus.arrived()[2..].to_vec();
    assert_eq!(
        hop.iter().map(|e| e.kind).collect::<Vec<_>>(),
        vec![request_kind, response_kind],
        "{hop:?}"
    );
    for event in &hop {
        assert_eq!(event.trace_id, TRACE);
        assert_eq!(event.tid, TID, "the caller's tenant: {event:?}");
        assert_eq!(event.peer, "/tenants/acme/users/u7alice", "its subject: {event:?}");
    }
    assert_eq!((hop[0].status, hop[0].duration_ms), (0, 0), "a request event has neither");
    assert_eq!(hop[1].status, 0, "OK");
    assert!(hop[1].duration_ms >= 0);

    // The backend refuses: the response event says so, with its code.
    let response = broker_cli_auth(&gw.router, &user, &token, REFUSED).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    text(response).await;
    let refused = gw.eventbus.arrived()[4..].to_vec();
    assert_eq!(refused.len(), 2, "{refused:?}");
    assert_eq!(refused[1].kind, response_kind);
    assert_eq!(refused[1].tid, TID);
    assert_eq!(refused[1].status, tonic::Code::PermissionDenied as i32, "{refused:?}");
    assert!(!refused[1].error.is_empty(), "a failed call's event has an error");

    // Nothing of either token is in any event.
    let user_token = user.trim_start_matches("Bearer ");
    for event in gw.eventbus.arrived() {
        let shown = format!("{event:?}");
        assert!(!shown.contains(token.as_str()) && !shown.contains(user_token), "{shown}");
    }
    assert_eq!(gw.eventbus.dropped.total(), 0);
}

/// A caller can attach to a trace scoped to another tenant. Both the request
/// and response events carry the caller's own tid.
#[tokio::test]
async fn another_tenants_caller_attaching_publishes_its_own_tid() {
    const OTHER_TID: &str = "b3n8w2k5";
    let kernel = keys::generate_ed25519_key().expect("kernel key");
    let gw = gateway(&kernel).await;
    let mut claims = trace_claims(TRACE, 0);
    claims["scope"] = serde_json::json!(TID);
    let token = signed_trace_token(&kernel, &claims);
    let user = user_header(&kernel, OTHER_TID);

    let response = broker_cli_auth(&gw.router, &user, &token, SESSION).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(*gw.oauth.cli.lock().unwrap(), vec![TRACE.to_string()]);
    let hop = gw.eventbus.arrived();
    assert_eq!(
        hop.iter().map(|event| event.kind).collect::<Vec<_>>(),
        vec![TraceEventKind::ExternalRequest as i32, TraceEventKind::ExternalResponse as i32],
        "{hop:?}"
    );
    for event in hop {
        assert_eq!(event.trace_id, TRACE);
        assert_eq!(event.tid, OTHER_TID, "eventbus sees the caller's tenant: {event:?}");
    }
}

/// An eventbus that takes nothing (its queue full) never fails the call or
/// holds it up: the call is answered on its trace, and what the queue did not
/// take is counted.
#[tokio::test]
async fn a_full_publisher_queue_never_fails_the_call() {
    let kernel = keys::generate_ed25519_key().expect("kernel key");
    let gw = gateway_with_queue(&kernel, 1).await;
    let token = trace_token(&kernel, TRACE);

    let response = authorize(&gw.router, Some(&format!("trace_id={token}")), request(None)).await;
    let status = response.status();
    let body = text(response).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(*gw.oauth.authorize.lock().unwrap(), vec![TRACE.to_string()]);
    assert_eq!(gw.eventbus.dropped.total(), 1, "the response event found the queue full");
    assert_eq!(gw.eventbus.arrived().len(), 1, "the request event is what arrived");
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

/// A malformed body trace id is refused before Authorize reaches the backend.
/// With or without a trace token, the refusal names the field and reason
/// without echoing the value.
#[tokio::test]
async fn a_malformed_body_trace_id_is_refused_naming_the_reason() {
    let kernel = keys::generate_ed25519_key().expect("kernel key");
    let gw = gateway(&kernel).await;
    let query = format!("trace_id={}", trace_token(&kernel, TRACE));

    for (value, reason) in [
        ("Zk3-_q9TmW0xR7vB2nL8c", "wrong length"),
        ("Zk3+_q9TmW0xR7vB2nL8cY", "invalid character"),
        ("AAAAAAAAAAAAAAAAAAAAAA", "low entropy"),
        ("ABCDEFGHIJKLMNOPQRSTUV", "low entropy"),
    ] {
        for query in [None, Some(query.as_str())] {
            let response = authorize(&gw.router, query, request(Some(value))).await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{reason}");
            assert_eq!(
                response.headers().get("grpc-status").and_then(|v| v.to_str().ok()),
                Some("3"),
                "INVALID_ARGUMENT"
            );
            let refusal = text(response).await;
            assert!(refusal.contains("trace_id"), "{refusal}");
            assert!(
                refusal.contains(reason)
                    || (query.is_some() && refusal.contains(crate::trace_param::MISMATCH)),
                "{refusal}"
            );
            assert!(!refusal.contains(value), "{refusal}");
        }
    }
    assert!(gw.oauth.authorize.lock().unwrap().is_empty(), "nothing is forwarded");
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

#[tokio::test]
async fn disabled_trace_refuses_query_and_body_without_publishing() {
    let kernel = keys::generate_ed25519_key().expect("kernel key");
    let gw = gateway(&kernel).await;
    let query = format!("trace_id={}", trace_token(&kernel, TRACE));
    gw.auth.set_trace_disabled(true);
    let response = authorize(&gw.router, Some(&query), request(None)).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let response = authorize(&gw.router, None, request(Some(TRACE))).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert!(gw.oauth.authorize.lock().unwrap().is_empty());
    let response = authorize(&gw.router, None, request(None)).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(*gw.oauth.authorize.lock().unwrap(), vec![String::new()]);
    assert!(gw.eventbus.arrived().is_empty());
    gw.auth.set_trace_disabled(false);
    assert_eq!(authorize(&gw.router, Some(&query), request(None)).await.status(), StatusCode::OK);
    assert!(!gw.eventbus.arrived().is_empty());
}

#[tokio::test]
async fn disabled_trace_reports_the_fleet_probe_denial() {
    let kernel = keys::generate_ed25519_key().expect("kernel key");
    let gw = gateway(&kernel).await;
    gw.auth.set_trace_disabled(true);
    for traced in [false, true] {
        let body = if traced { serde_json::json!({"traceId": TRACE}) } else { serde_json::json!({}) };
        let response = gw.router.clone().oneshot(
            Request::post("/oauth/Auth/ListProviders")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(body.to_string())).expect("request"),
        ).await.expect("reply");
        if traced {
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            let body: serde_json::Value = serde_json::from_str(&text(response).await).expect("JSON");
            assert_eq!(body["code"], 7);
            assert_eq!(body["error"], "tracing is disabled for this fleet");
        } else {
            assert_eq!(response.status(), StatusCode::OK);
        }
    }
    assert!(gw.eventbus.arrived().is_empty());
}

#[tokio::test]
async fn disabled_trace_suppresses_the_response_of_an_in_flight_request() {
    let kernel = keys::generate_ed25519_key().expect("kernel key");
    let gw = gateway(&kernel).await;
    *gw.oauth.disable_before_reply.lock().unwrap() = Some(Arc::clone(&gw.auth));
    let token = trace_token(&kernel, TRACE);
    let response = authorize(&gw.router, Some(&format!("trace_id={token}")), request(None)).await;
    assert_eq!(response.status(), StatusCode::OK);
    text(response).await;
    assert!(gw.auth.trace_disabled());
    let events = gw.eventbus.arrived();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind, TraceEventKind::ExternalRequest as i32);
}
