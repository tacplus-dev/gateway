// The backend of #68's end-to-end rotation test: the REAL generated
// ViewerService (the generated ValidationWrapper and its
// ViewerServiceRotating sibling, the generated Authorizer verifying real
// signed user tokens, the expiry layer ending every stream at its token's
// exp), wired as the generated ServiceManager wires them, on two plaintext
// listeners: instances A and B of one service. The handler below is plain
// handler code: nothing in it mentions rotation.
//
// It prints one JSON line on stdout once it serves:
//
//   {"a": "<host:port>", "b": "<host:port>", "control": "http://<host:port>",
//    "jwk": <the public key its tokens verify with>, "tokenLifetimeMs": 3000}
//
// The control endpoint (as tacplus' cross-test/rotation-clients serves it):
//
//   GET /token?sub=<subject>  a fresh user token for subject (counted)
//   GET /mints                how many tokens were minted
//   GET /ends                 the handler ends so far, oldest first, and clears them
//
// It exits when its stdin closes.

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rotationclients_model::s2sm::internal::grpc::servers::svc::rotationclients::viewer_service::{
    Authorizer, ValidationWrapper, ViewerServiceHandler,
};
use rotationclients_model::s2sm::{ROTATING_RPC_PATHS, STREAMING_RPC_PATHS};
use rotationclients_model::types::svc::rotationclients::viewer_service_server::ViewerServiceServer;
use rotationclients_model::types::svc::rotationclients::Tick;

use grpcserver::authorizer::{AuthEnforcingLayer, Authorizer as GrpcAuthorizer, StreamCredentialExpiryLayer};
use key::{base64_utils, keys};
use servicemanager::auth::Caller;
use servicemanager::deadline::InboundDeadline;
use token::token::Token;

use tokio::io::AsyncReadExt;
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_stream::wrappers::{ReceiverStream, TcpListenerStream};
use tokio_stream::{Stream, StreamExt};

/// Every token's lifetime. exp is whole seconds, so a token may expire up to
/// a second sooner.
const TOKEN_LIFETIME_SECS: i64 = 3;

/// The audience every token names: the service, as the gateway's route and
/// the generated Authorizer both require.
const AUDIENCE: &str = "rotationclients";

type TickStream = std::pin::Pin<Box<dyn Stream<Item = Result<Tick, tonic::Status>> + Send>>;

// ── the handler: plain handler code, nothing about rotation ─────────────────

/// What one handler call saw, as the client reads it from /ends.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct End {
    method: &'static str,
    /// The status the handler ended with ("OK" when it returned normally).
    code: String,
    /// The caller went away before the handler was done.
    cancelled: bool,
    /// How many messages the handler received (sent, for GenerateTicks);
    /// in_order that they were 1..n.
    received: usize,
    in_order: bool,
    /// The caller the handler was given.
    subject: String,
}

/// One handler call; whatever ends it, dropping it records its end.
struct Call {
    ends: Arc<Mutex<Vec<End>>>,
    method: &'static str,
    subject: String,
    seqs: Vec<i64>,
    /// None until the call ends of itself: dropped before, it was cancelled.
    code: Option<tonic::Code>,
}

impl Call {
    /// The call ends of itself, with `code`.
    fn end(&mut self, code: tonic::Code) {
        self.code = Some(code);
    }

    fn in_order(&self) -> bool {
        self.seqs.iter().enumerate().all(|(i, seq)| *seq == i as i64 + 1)
    }
}

impl Drop for Call {
    fn drop(&mut self) {
        let end = End {
            method: self.method,
            code: match self.code {
                Some(tonic::Code::Ok) => "OK".to_string(),
                Some(code) => format!("{code:?}"),
                None => "Cancelled".to_string(),
            },
            cancelled: self.code.is_none(),
            received: self.seqs.len(),
            in_order: self.in_order(),
            subject: std::mem::take(&mut self.subject),
        };
        self.ends.lock().unwrap().push(end);
    }
}

#[derive(Default)]
struct Viewer {
    ends: Arc<Mutex<Vec<End>>>,
}

impl Viewer {
    fn call(&self, method: &'static str, caller: Option<&Caller>) -> Call {
        Call {
            ends: Arc::clone(&self.ends),
            method,
            subject: caller
                .and_then(|c| c.token().subject())
                .unwrap_or_default()
                .to_string(),
            seqs: Vec::new(),
            code: None,
        }
    }
}

#[tonic::async_trait]
impl ViewerServiceHandler for Viewer {
    /// Receives ticks until the caller closes, and answers with how many
    /// arrived and whether they were in order.
    async fn send_ticks(
        &self,
        caller: Option<&Caller>,
        req: tonic::Request<TickStream>,
    ) -> Result<tonic::Response<Tick>, tonic::Status> {
        let mut call = self.call("SendTicks", caller);
        let mut ticks = req.into_inner();
        while let Some(tick) = ticks.next().await {
            match tick {
                Ok(tick) => call.seqs.push(tick.seq),
                Err(status) => {
                    call.end(status.code());
                    return Err(status);
                }
            }
        }
        call.end(tonic::Code::Ok);
        let verdict = if call.in_order() { "in-order" } else { "out-of-order" };
        Ok(tonic::Response::new(Tick {
            seq: call.seqs.len() as i64,
            m: verdict.to_string(),
            ..Default::default()
        }))
    }

    /// Sends ticks 1..req.seq every 50 ms (forever when req.seq is 0).
    async fn generate_ticks(
        &self,
        caller: Option<&Caller>,
        req: Tick,
    ) -> Result<tonic::Response<TickStream>, tonic::Status> {
        let mut call = self.call("GenerateTicks", caller);
        let (tx, rx) = mpsc::channel(16);
        tokio::spawn(async move {
            let mut every = tokio::time::interval(Duration::from_millis(50));
            let mut seq = 1;
            while req.seq == 0 || seq <= req.seq {
                tokio::select! {
                    _ = every.tick() => {}
                    _ = tx.closed() => return,
                }
                let tick = Tick { seq, m: "tick".to_string(), ..Default::default() };
                if tx.send(Ok(tick)).await.is_err() {
                    return;
                }
                call.seqs.push(seq);
                seq += 1;
            }
            call.end(tonic::Code::Ok);
        });
        Ok(tonic::Response::new(Box::pin(ReceiverStream::new(rx))))
    }

    /// Echoes every tick back.
    async fn assist_ticks(
        &self,
        caller: Option<&Caller>,
        req: tonic::Request<TickStream>,
    ) -> Result<tonic::Response<TickStream>, tonic::Status> {
        let mut call = self.call("AssistTicks", caller);
        let mut ticks = req.into_inner();
        let (tx, rx) = mpsc::channel(16);
        tokio::spawn(async move {
            loop {
                let tick = tokio::select! {
                    tick = ticks.next() => tick,
                    _ = tx.closed() => return,
                };
                match tick {
                    Some(Ok(tick)) => {
                        call.seqs.push(tick.seq);
                        let echo = Tick { seq: tick.seq, m: "echo".to_string(), ..Default::default() };
                        if tx.send(Ok(echo)).await.is_err() {
                            return;
                        }
                    }
                    Some(Err(status)) => {
                        call.end(status.code());
                        return;
                    }
                    None => {
                        call.end(tonic::Code::Ok);
                        return;
                    }
                }
            }
        });
        Ok(tonic::Response::new(Box::pin(ReceiverStream::new(rx))))
    }
}

// ── the generated server, wired as the generated ServiceManager wires it ────

/// The generated grpcserver Authorizer behind the wrapper's Authorizer trait,
/// as the generated ServiceManager's own (private) AuthorizerAdapter bridges it.
struct AuthorizerAdapter {
    authorizer: Arc<GrpcAuthorizer>,
}

fn status_of(e: grpcserver::authorizer::AuthorizerError) -> tonic::Status {
    match e.code {
        16 => tonic::Status::unauthenticated(e.message),
        _ => tonic::Status::permission_denied(e.message),
    }
}

#[tonic::async_trait]
impl Authorizer for AuthorizerAdapter {
    async fn authorize(
        &self,
        full_method: &str,
        authorization: Option<&str>,
    ) -> Result<std::collections::HashMap<String, String>, tonic::Status> {
        let method = full_method.rsplit('/').next().unwrap_or(full_method);
        self.authorizer
            .authorize_grpc(full_method, method, authorization, &Default::default())
            .await
            .map(|tw| GrpcAuthorizer::identity_claims(&tw))
            .map_err(status_of)
    }

    async fn check_at_or_below(
        &self,
        full_method: &str,
        authorization: Option<&str>,
        target_namespace: &str,
    ) -> Result<std::collections::HashMap<String, String>, tonic::Status> {
        self.authorizer
            .check_caller_at_or_below_method(full_method, authorization, target_namespace)
            .map(|tw| GrpcAuthorizer::identity_claims(&tw))
            .map_err(status_of)
    }

    async fn authenticate(
        &self,
        full_method: &str,
        authorization: Option<&str>,
    ) -> Result<std::collections::HashMap<String, String>, tonic::Status> {
        self.authorizer
            .authenticate_caller_method(full_method, authorization)
            .map(|tw| GrpcAuthorizer::identity_claims(&tw))
            .map_err(status_of)
    }
}

/// One instance: the plain service and its rotating sibling behind the
/// generated auth and expiry layers, on a fresh loopback port.
async fn serve(viewer: Arc<Viewer>, authorizer: Arc<GrpcAuthorizer>) -> String {
    let wrapper = ValidationWrapper::new(viewer);
    wrapper
        .set_authenticate_func(Some(Arc::new(AuthorizerAdapter {
            authorizer: Arc::clone(&authorizer),
        })))
        .await;
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind instance");
    let addr = listener.local_addr().expect("instance addr").to_string();
    let router = tonic::transport::Server::builder()
        .layer(AuthEnforcingLayer::with_exempt_paths(authorizer, Vec::new()))
        .layer(StreamCredentialExpiryLayer::new(
            STREAMING_RPC_PATHS.iter().chain(ROTATING_RPC_PATHS).map(|p| p.to_string()),
        ))
        .add_service(InboundDeadline::new(ViewerServiceServer::new(wrapper.clone())))
        .add_service(wrapper.rotating_sibling(InboundDeadline::new(ViewerServiceServer::new(
            wrapper.clone(),
        ))));
    tokio::spawn(async move {
        router
            .serve_with_incoming(TcpListenerStream::new(listener))
            .await
            .expect("instance serve");
    });
    addr
}

// ── tokens ──────────────────────────────────────────────────────────────────

fn jwk_for(key: &keys::ImmutableKey) -> jwk::jwk::Jwk {
    let keys::PublicKey::EcP256(ec) = key.public_key() else {
        panic!("the fixture signs with P-256");
    };
    jwk::jwk::Jwk {
        kty: "EC".to_string(),
        alg: Some(key.alg().to_string()),
        kid: key.id().to_string(),
        key_use: Some("sig".to_string()),
        n: None,
        e: None,
        crv: Some("P-256".to_string()),
        x: Some(base64_utils::encode_base64_url(ec.x())),
        y: Some(base64_utils::encode_base64_url(ec.y())),
        exp: None,
        created: None,
    }
}

/// A user token naming `sub`, living TOKEN_LIFETIME_SECS: the token a
/// gateway-facing client holds.
fn mint(key: &keys::ImmutableKey, sub: &str) -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_secs() as i64;
    let mut token = Token::new();
    token.set_kid(key.id()).expect("kid");
    token.set_alg(key.alg()).expect("alg");
    token.set_issuer("rotation-fixture").expect("iss");
    token.set_subject(sub).expect("sub");
    token.set_sub_type("user").expect("sub_type");
    token.set_audience(AUDIENCE).expect("aud");
    token.set_namespace("/tenants/acme").expect("namespace");
    token
        .set_custom_field("tid", serde_json::json!("t-acme"))
        .expect("tid");
    token.set_expiration(now + TOKEN_LIFETIME_SECS).expect("exp");
    token.sign(key).expect("sign");
    token.base64().expect("base64").to_string()
}

// ── the control endpoint ────────────────────────────────────────────────────

async fn control(key: keys::ImmutableKey, viewer: Arc<Viewer>) -> String {
    let key = Arc::new(key);
    let mints = Arc::new(AtomicU32::new(0));
    let token = {
        let mints = Arc::clone(&mints);
        move |axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
            match q.get("sub").filter(|s| !s.is_empty()) {
                Some(sub) => {
                    mints.fetch_add(1, Ordering::SeqCst);
                    Ok(mint(&key, sub))
                }
                None => Err((axum::http::StatusCode::BAD_REQUEST, "sub is required")),
            }
        }
    };
    let app = axum::Router::new()
        .route("/token", axum::routing::get(token))
        .route(
            "/mints",
            axum::routing::get(move || async move { mints.load(Ordering::SeqCst).to_string() }),
        )
        .route(
            "/ends",
            axum::routing::get(move || async move {
                axum::Json(std::mem::take(&mut *viewer.ends.lock().unwrap()))
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind control");
    let addr = listener.local_addr().expect("control addr");
    tokio::spawn(async move {
        axum::serve(listener, app).await.expect("control serve");
    });
    format!("http://{addr}")
}

#[tokio::main]
async fn main() {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let key = keys::generate_ec_p256_key().expect("signing key");
    let jwk = jwk_for(&key);
    let authorizer = Arc::new(GrpcAuthorizer::with_seeded_jwks(vec![
        jwk::jwk::ImmutableJwk::new(jwk.clone()).expect("jwk"),
    ]));
    let viewer = Arc::new(Viewer::default());
    let a = serve(Arc::clone(&viewer), Arc::clone(&authorizer)).await;
    let b = serve(Arc::clone(&viewer), authorizer).await;
    let control = control(key, viewer).await;
    println!(
        "{}",
        serde_json::json!({
            "a": a,
            "b": b,
            "control": control,
            "jwk": jwk,
            "tokenLifetimeMs": TOKEN_LIFETIME_SECS * 1000,
        })
    );
    let mut stdin = tokio::io::stdin();
    let mut buf = [0u8; 64];
    while matches!(stdin.read(&mut buf).await, Ok(n) if n > 0) {}
}
