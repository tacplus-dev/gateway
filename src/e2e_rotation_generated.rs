// End-to-end proof, with a GENERATED backend and a GENERATED client, that C2S
// streams rotate through the gateway (#68, tacplus-dev/tacplus#323's "the
// same through the gateway for a C2S stream, including a rotation with
// another subject's token and a valid session id refused"). Where
// `e2e_rotation` drives a stand-in sibling by hand, this pins both ends of
// the rotation wire to what tacplus generates.
//
// What is real here:
//
//   * the backend: tacplus' rotation fixture (`tests/rotation`, a copy of its
//     cross-test/rotation-clients ViewerService), generated as a Rust server
//     and run as `rotation-fixture-server`: the generated ValidationWrapper
//     and its ViewerServiceRotating sibling, the generated Authorizer over
//     real ECDSA user tokens living 3 s, the expiry layer. Two instances of
//     the service, A and B;
//   * the client: the generated TypeScript c2sm over grpc-js
//     (`tests/rotation/rotation_client.mjs`), whose callers never mention
//     rotation;
//   * the gateway: the real `proxy_grpc::handle`, `GatewayAuth` over a real
//     `JwkCache` holding the fixture's key, the real `Resolver` and
//     `Sessions`. Its endpoint table is reordered every 250 ms while the
//     client runs, so a rotation dialled by a fresh pick, not by the instance
//     that issued its session, lands on the other instance, which refuses
//     it, and the stream fails.
//
// What is stood in for: the routes. The fixture's service is not the
// gateway's model, so it gets a test route per method (AnyUser, as its rpcs
// are auth_any_user, and no generated validator: the generated
// `validate_request` passes a path it does not know).
//
// The codes a client sees through the gateway, which the client asserts:
// another subject's token with a valid session id, PERMISSION_DENIED (from
// the gateway, before any dial; the generated server answers the same); a
// session the gateway does not hold, UNAUTHENTICATED (#26; the generated
// server answers PERMISSION_DENIED), which the generated client retries once
// with a fresh token, so it costs one token more than the server's would.
//
// `just rotation-fixture` builds the server and the client; the gates run it
// before `cargo test`, with GATEWAY_ROTATION_E2E set so that a missing build
// fails. Without it, a plain `cargo test` skips this test.

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;

use axum::body::Body;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::net::TcpListener;
use tokio::time::{sleep, timeout, Duration};

use gateway_grpcserver::authorizer::JwkCache;
use gateway_jwk::jwk::{ImmutableJwk, Jwk};
use gateway_model::s2sm::rest_dispatch::{AuthPolicy, RouteInfo};

use crate::auth::GatewayAuth;
use crate::e2e_rotation::unused_verifier;
use crate::health::{HealthWatcher, ServiceEndpoint};
use crate::proxy_grpc::{self, ProxyState};
use crate::resolver::Resolver;

/// The fixture's service, and the audience of its tokens.
const SERVICE_ID: &str = "rotationclients";

/// The fixture's streaming methods, one of each shape:
/// (method, client_streaming, server_streaming).
const METHODS: &[(&str, bool, bool)] = &[
    ("SendTicks", true, false),
    ("GenerateTicks", false, true),
    ("AssistTicks", true, true),
];

/// The fixture's routes, as the gateway's model would generate them for an
/// auth_any_user C2S service.
fn stand_in_routes() {
    for (method, client_streaming, server_streaming) in METHODS {
        let grpc_path: &'static str = format!("/rotationclients.ViewerService/{method}").leak();
        let http_path: &'static str = format!("/rotationclients/ViewerService/{method}").leak();
        crate::rotation::stand_in(RouteInfo {
            http_path,
            grpc_path,
            service_id: SERVICE_ID,
            entitlement_service: None,
            http_methods: &["POST"],
            auth_policy: AuthPolicy::AnyUser,
            entitlement_scopes: &[],
            capability_scope: None,
            server_streaming: *server_streaming,
            client_streaming: *client_streaming,
            target_namespace_field: None,
            form_body: false,
            redirect_field: None,
            route_field: None,
            route_field_json: None,
            route_field_number: 0,
        });
    }
}

/// What `rotation-fixture-server` prints once it serves.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Served {
    a: String,
    b: String,
    control: String,
    jwk: Jwk,
    token_lifetime_ms: u64,
}

fn endpoint(addr: &str) -> ServiceEndpoint {
    let (host, port) = addr.rsplit_once(':').expect("host:port");
    ServiceEndpoint {
        host: host.to_string(),
        port: port.parse().expect("port"),
    }
}

/// The fixture's builds, as `just rotation-fixture` leaves them: the server
/// binary, and the generated client with the client script beside it.
struct Built {
    server: PathBuf,
    client_dir: PathBuf,
}

fn built() -> Option<Built> {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let built = Built {
        server: root.join("target/rotation-fixture/release/rotation-fixture-server"),
        client_dir: root.join("tests/rotation/target/typescript/model"),
    };
    let present = built.server.is_file()
        && built.client_dir.join("rotation_client.mjs").is_file()
        && built.client_dir.join("dist/c2sm/index.js").is_file();
    if present {
        return Some(built);
    }
    assert!(
        std::env::var_os("GATEWAY_ROTATION_E2E").is_none(),
        "the rotation fixture is not built: run `just rotation-fixture`"
    );
    None
}

/// The test's hold on the gateway, for the client: GET /forget drops the
/// gateway's session table, so the next rotation names a session it does
/// not hold.
async fn gateway_control(proxy: Arc<ProxyState>) -> String {
    let app = axum::Router::new().route(
        "/forget",
        axum::routing::get(move || async move {
            proxy.sessions.forget();
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind gateway control");
    let addr = listener.local_addr().expect("gateway control addr");
    tokio::spawn(async move {
        axum::serve(listener, app).await.expect("gateway control serve");
    });
    format!("http://{addr}")
}

#[tokio::test]
async fn generated_streams_rotate_through_the_gateway() {
    let Some(built) = built() else {
        eprintln!("skipped: the rotation fixture is not built (`just rotation-fixture`)");
        return;
    };
    let _ = rustls::crypto::ring::default_provider().install_default();
    stand_in_routes();

    // The generated backend, two instances.
    let mut server = tokio::process::Command::new(&built.server)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("start rotation-fixture-server");
    let mut lines = BufReader::new(server.stdout.take().expect("its stdout")).lines();
    let line = timeout(Duration::from_secs(30), lines.next_line())
        .await
        .expect("the fixture server serves in time")
        .expect("its stdout")
        .expect("the fixture server's line");
    let served: Served = serde_json::from_str(&line).expect("the fixture server's line");
    let (a, b) = (endpoint(&served.a), endpoint(&served.b));

    // The gateway in front of them.
    let mut endpoints = HashMap::new();
    endpoints.insert(SERVICE_ID.to_string(), vec![a.clone(), b.clone()]);
    let proxy = Arc::new(ProxyState {
        resolver: Arc::new(Resolver::plaintext_backends(
            HealthWatcher::seeded(endpoints),
            unused_verifier(),
        )),
        auth: Arc::new(GatewayAuth::new(
            Arc::new(JwkCache::seeded(vec![
                ImmutableJwk::new(served.jwk).expect("the fixture's jwk"),
            ])),
            false,
        )),
        trace_publisher: Arc::new(|_| {}),
        trace_round: Box::new(Default::default),
        sessions: Default::default(),
    });
    let gateway = Arc::clone(&proxy);
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind gateway");
    let addr = listener.local_addr().expect("gateway addr");
    let app = axum::Router::new().fallback(axum::routing::any(
        move |req: http::Request<Body>| {
            let gateway = Arc::clone(&gateway);
            async move { proxy_grpc::handle(&gateway, req).await }
        },
    ));
    tokio::spawn(async move {
        axum::serve(listener, app).await.expect("gateway serve");
    });
    let control = gateway_control(Arc::clone(&proxy)).await;

    // A fresh pick alternates between the instances while the client runs.
    let reorder = {
        let proxy = Arc::clone(&proxy);
        tokio::spawn(async move {
            let mut order = [a, b];
            loop {
                sleep(Duration::from_millis(250)).await;
                order.reverse();
                proxy.resolver.health().set_endpoints(SERVICE_ID, order.to_vec());
            }
        })
    };

    // The generated client, through the gateway.
    let client = tokio::process::Command::new("node")
        .arg("rotation_client.mjs")
        .current_dir(&built.client_dir)
        .env("ROTATION_ADDR", addr.to_string())
        .env("ROTATION_CONTROL", &served.control)
        .env("ROTATION_GATEWAY", &control)
        .env("ROTATION_TOKEN_LIFETIME_MS", served.token_lifetime_ms.to_string())
        .env("TS_C2SM", built.client_dir.join("dist/c2sm/index.js"))
        .env(
            "TS_TYPES",
            built
                .client_dir
                .join("dist/types/svc/rotation_clients/rotation_clients_pb.js"),
        )
        .kill_on_drop(true)
        .status();
    let status = timeout(Duration::from_secs(300), client)
        .await
        .expect("the client legs end within 5 minutes")
        .expect("run node");
    reorder.abort();
    assert!(status.success(), "the generated client's legs through the gateway: {status}");

    // Every session ended with its stream.
    for _ in 0..50 {
        if proxy.sessions.len() == 0 {
            return;
        }
        sleep(Duration::from_millis(100)).await;
    }
    panic!("the gateway still holds {} session(s)", proxy.sessions.len());
}
