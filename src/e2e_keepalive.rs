// End-to-end proof, over real sockets, that the gateway's backend channel
// keeps a silent call alive against a Go backend's keepalive enforcement (#99).
//
// Every generated Go server permits client pings no closer together than
// `keepalive_min_time_seconds` (default 30 s: tacplus `sys/grpcconfig.proto`
// field 15, `grpcserver.go.tmpl`'s `KeepaliveEnforcementPolicy`). grpc-go
// counts a strike for each ping that comes less than `MinTime` after the one
// before, clears them only when it writes HEADERS or DATA, and past two strikes
// sends GOAWAY `too_many_pings` and closes the connection. A backend channel
// pinging every 10 s had a call that wrote nothing for ~30 s torn down under it
// ("transport error").
//
// What is real here: the gateway's own backend dial (`Resolver::dial_instance`,
// its keep-alive settings) and hyper's HTTP/2 on both ends. What is stood in
// for: the Go server's enforcement, applied by a proxy that reads the frames
// between the two as grpc-go's `handlePing` does. A test of grpc-go itself
// needs a Go toolchain the build image does not carry.
//
// It runs in real time: the call is silent for `SILENCE`, past the first ping
// the platform's interval allows, so the test takes that long.

use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use hyper_util::rt::{TokioExecutor, TokioIo};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::CertificateDer;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::{timeout, Duration, Instant};
use tower::{Service, ServiceExt};

use gateway_key::keys;
use gateway_servicemanager::SpiffeServerCertVerifier;
use gateway_x509::x509::{ImmutableCertChain, X509KeyUsage};

use crate::health::HealthWatcher;
use crate::resolver::Resolver;

/// A generated Go server's `MinTime`: `keepalive_min_time_seconds`' default.
const GO_SERVER_MIN_TIME: Duration = Duration::from_secs(30);
/// grpc-go's `maxPingStrikes`: the strikes it tolerates before GOAWAY.
const MAX_PING_STRIKES: u32 = 2;
/// How long the backend's call writes nothing: past the platform's first ping.
const SILENCE: Duration = Duration::from_secs(35);

const FRAME_DATA: u8 = 0x0;
const FRAME_HEADERS: u8 = 0x1;
const FRAME_PING: u8 = 0x6;
const FLAG_ACK: u8 = 0x1;
const PREFACE_LEN: usize = 24;

/// What the stand-in for grpc-go's enforcement saw.
#[derive(Debug, Default)]
struct Enforcement {
    pings: u32,
    last_ping: Option<Instant>,
    strikes: u32,
    /// The most strikes the connection held at once.
    most_strikes: u32,
    torn_down: bool,
}

impl Enforcement {
    /// grpc-go's `handlePing` for a ping that is not an ack: a strike if it
    /// comes less than `MinTime` after the last (the first never strikes),
    /// GOAWAY past `maxPingStrikes`. Returns whether the connection lives.
    fn client_ping(&mut self, now: Instant) -> bool {
        self.pings += 1;
        if self.last_ping.is_some_and(|last| now - last < GO_SERVER_MIN_TIME) {
            self.strikes += 1;
            self.most_strikes = self.most_strikes.max(self.strikes);
        }
        self.last_ping = Some(now);
        if self.strikes > MAX_PING_STRIKES {
            self.torn_down = true;
        }
        !self.torn_down
    }

    /// grpc-go resets the strikes when it writes HEADERS or DATA.
    fn server_wrote(&mut self) {
        self.strikes = 0;
    }
}

/// Reads HTTP/2 frame headers off one direction of a connection as its bytes
/// pass through.
struct FrameReader {
    preface_left: usize,
    buf: Vec<u8>,
}

impl FrameReader {
    fn new(preface_len: usize) -> Self {
        Self { preface_left: preface_len, buf: Vec::new() }
    }

    /// Takes the next bytes and returns the (type, flags) of each frame they
    /// complete.
    fn push(&mut self, bytes: &[u8]) -> Vec<(u8, u8)> {
        self.buf.extend_from_slice(bytes);
        let preface = self.preface_left.min(self.buf.len());
        self.buf.drain(..preface);
        self.preface_left -= preface;
        let mut frames = Vec::new();
        while self.buf.len() >= 9 {
            let len = u32::from_be_bytes([0, self.buf[0], self.buf[1], self.buf[2]]) as usize;
            if self.buf.len() < 9 + len {
                break;
            }
            frames.push((self.buf[3], self.buf[4]));
            self.buf.drain(..9 + len);
        }
        frames
    }
}

/// Forwards one connection to `backend`, applying grpc-go's ping enforcement
/// to it: past the strikes, both sockets close, as GOAWAY then close would.
async fn enforce(client: TcpStream, backend: std::net::SocketAddr, state: Arc<Mutex<Enforcement>>) {
    let server = TcpStream::connect(backend).await.expect("connect backend");
    let (mut client_rx, mut client_tx) = client.into_split();
    let (mut server_rx, mut server_tx) = server.into_split();
    let upstream = {
        let state = Arc::clone(&state);
        async move {
            let mut frames = FrameReader::new(PREFACE_LEN);
            let mut buf = vec![0u8; 16 * 1024];
            loop {
                let n = match client_rx.read(&mut buf).await {
                    Ok(0) | Err(_) => return,
                    Ok(n) => n,
                };
                for (ty, flags) in frames.push(&buf[..n]) {
                    if ty == FRAME_PING
                        && flags & FLAG_ACK == 0
                        && !state.lock().unwrap().client_ping(Instant::now())
                    {
                        return;
                    }
                }
                if server_tx.write_all(&buf[..n]).await.is_err() {
                    return;
                }
            }
        }
    };
    let downstream = async move {
        let mut frames = FrameReader::new(0);
        let mut buf = vec![0u8; 16 * 1024];
        loop {
            let n = match server_rx.read(&mut buf).await {
                Ok(0) | Err(_) => return,
                Ok(n) => n,
            };
            for (ty, _) in frames.push(&buf[..n]) {
                if ty == FRAME_HEADERS || ty == FRAME_DATA {
                    state.lock().unwrap().server_wrote();
                }
            }
            if client_tx.write_all(&buf[..n]).await.is_err() {
                return;
            }
        }
    };
    // Either direction ending drops all four halves: the connection is gone.
    tokio::select! {
        _ = upstream => {}
        _ = downstream => {}
    }
}

/// A backend whose every call writes nothing for `SILENCE`, then answers OK.
async fn spawn_silent_backend() -> std::net::SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind backend");
    let addr = listener.local_addr().expect("backend addr");
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let service = hyper::service::service_fn(|_req| async {
                    tokio::time::sleep(SILENCE).await;
                    Ok::<_, Infallible>(
                        http::Response::builder()
                            .header("content-type", "application/grpc")
                            .header("grpc-status", "0")
                            .body(http_body_util::Empty::<Bytes>::new())
                            .expect("response"),
                    )
                });
                let _ = hyper::server::conn::http2::Builder::new(TokioExecutor::new())
                    .serve_connection(TokioIo::new(socket), service)
                    .await;
            });
        }
    });
    addr
}

/// The proxy in front of the backend, and what its enforcement saw.
async fn spawn_enforcing_proxy(
    backend: std::net::SocketAddr,
) -> (std::net::SocketAddr, Arc<Mutex<Enforcement>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind proxy");
    let addr = listener.local_addr().expect("proxy addr");
    let state = Arc::new(Mutex::new(Enforcement::default()));
    let seen = Arc::clone(&state);
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            tokio::spawn(enforce(socket, backend, Arc::clone(&state)));
        }
    });
    (addr, seen)
}

/// The resolver dials plaintext here, so its verifier is never consulted.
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
    SpiffeServerCertVerifier::new("keepalive-e2e.test", roots).expect("verifier")
}

#[tokio::test(flavor = "multi_thread")]
async fn a_backend_call_silent_past_the_go_servers_ping_min_time_draws_no_ping_strike() {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let backend = spawn_silent_backend().await;
    let (proxy, enforcement) = spawn_enforcing_proxy(backend).await;
    let resolver = Resolver::plaintext_backends(HealthWatcher::seeded(HashMap::new()), unused_verifier());
    let mut channel = resolver
        .dial_instance(&proxy.to_string(), "silent")
        .await
        .expect("dial the backend through the enforcing proxy");

    let request = http::Request::builder()
        .method("POST")
        .uri("/silent.Silent/Wait")
        .header("content-type", "application/grpc")
        .header("te", "trailers")
        .body(tonic::body::Body::empty())
        .expect("request");
    let response = timeout(SILENCE + Duration::from_secs(15), async {
        channel.ready().await?.call(request).await
    })
    .await
    .expect("the silent call ends");

    let seen = enforcement.lock().unwrap();
    assert!(
        response.is_ok(),
        "the silent call was torn down: {:?} (enforcement saw {seen:?})",
        response.err().map(|e| crate::resolver::error_chain(&e)),
    );
    assert!(
        seen.pings >= 1,
        "the channel sent no keep-alive ping in {SILENCE:?}, so this proved nothing: {seen:?}"
    );
    assert_eq!(
        seen.most_strikes, 0,
        "the channel pinged closer together than a Go server's MinTime ({GO_SERVER_MIN_TIME:?}): {seen:?}"
    );
    assert!(!seen.torn_down, "{seen:?}");
}
