//! Edge request limits for the gateway router.
//!
//! Before this existed the router accepted an unbounded number of concurrent
//! requests, at an unbounded rate, with an unbounded request body. All three
//! are reachable by an unauthenticated caller, so all three are capped here,
//! at the outermost layer of the stack.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, SocketAddr};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::error_handling::HandleErrorLayer;
use axum::http::{Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Router;
use gateway_model::s2sm::rest_dispatch::{AuthPolicy, ROUTES};
use tower::util::BoxCloneService;
use tower::{BoxError, ServiceBuilder};
use tower_http::body::Limited;
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::map_request_body::MapRequestBodyLayer;

use crate::proxy_grpc;

/// Concurrent in-flight requests admitted by the router. Beyond this, requests
/// are shed with 503 rather than queued, so an overload sheds load instead of
/// growing an unbounded queue of tasks.
const DEFAULT_MAX_CONCURRENT_REQUESTS: usize = 1024;

/// Requests per second admitted by the router.
const DEFAULT_MAX_REQUESTS_PER_SECOND: u64 = 2000;

/// Requests waiting on the rate limiter before the limiter itself stops being
/// ready and the concurrency/load-shed layer above it starts shedding.
const DEFAULT_RATE_LIMIT_QUEUE: usize = 1024;

/// Largest REST request body the gateway will read. Matches the 10MB gRPC
/// message ceiling the proxy already enforces per message.
const DEFAULT_MAX_REQUEST_BODY_BYTES: usize = 10 * 1024 * 1024;

#[derive(Debug, Clone, Copy)]
pub struct EdgeLimits {
    pub max_concurrent_requests: usize,
    pub max_requests_per_second: u64,
    pub rate_limit_queue: usize,
    pub max_request_body_bytes: usize,
}

impl Default for EdgeLimits {
    fn default() -> Self {
        Self {
            max_concurrent_requests: DEFAULT_MAX_CONCURRENT_REQUESTS,
            max_requests_per_second: DEFAULT_MAX_REQUESTS_PER_SECOND,
            rate_limit_queue: DEFAULT_RATE_LIMIT_QUEUE,
            max_request_body_bytes: DEFAULT_MAX_REQUEST_BODY_BYTES,
        }
    }
}

impl EdgeLimits {
    /// Defaults, with each limit overridable by env var. The limits are a
    /// blunt instrument on a shared edge: an operator who has to raise or
    /// lower one during an incident needs to do it without a rebuild.
    pub fn from_env() -> Self {
        let d = Self::default();
        Self {
            max_concurrent_requests: env_usize(
                "GATEWAY_MAX_CONCURRENT_REQUESTS",
                d.max_concurrent_requests,
            ),
            max_requests_per_second: env_usize(
                "GATEWAY_MAX_REQUESTS_PER_SECOND",
                d.max_requests_per_second as usize,
            ) as u64,
            rate_limit_queue: env_usize("GATEWAY_RATE_LIMIT_QUEUE", d.rate_limit_queue),
            max_request_body_bytes: env_usize(
                "GATEWAY_MAX_REQUEST_BODY_BYTES",
                d.max_request_body_bytes,
            ),
        }
    }
}

fn env_usize(name: &str, default: usize) -> usize {
    match std::env::var(name) {
        Ok(v) => match v.parse::<usize>() {
            Ok(n) if n > 0 => n,
            _ => {
                tracing::warn!(var = name, value = %v, default, "ignoring unparsable limit override");
                default
            }
        },
        Err(_) => default,
    }
}

/// The router with the edge limits wrapped around it, ready to be served.
pub type EdgeService<B> = BoxCloneService<Request<B>, Response, std::convert::Infallible>;

/// Rate + concurrency limiting for the whole router, including the raw gRPC
/// proxy path.
///
/// `load_shed` sits above `concurrency_limit` so an over-limit request is
/// answered 503 immediately instead of waiting for a permit. The rate limiter
/// is `!Clone` and therefore has to sit behind a `Buffer`, which is also what
/// gives it one shared quota across every cloned copy of the service.
///
/// The limits wrap the router from OUTSIDE rather than going through
/// `Router::layer`. `Router::layer` applies the layer once per route — which
/// would make each limit per-route rather than per-gateway — and for a route
/// that is still a bare handler it re-runs the layer on every request, which
/// would hand each request its own semaphore and its own rate quota. Neither
/// is a limit.
pub fn with_edge_limits<B>(router: Router, limits: &EdgeLimits) -> EdgeService<B>
where
    B: http_body::Body<Data = bytes::Bytes> + Send + 'static,
    B::Error: Into<BoxError>,
{
    BoxCloneService::new(
        ServiceBuilder::new()
            .layer(HandleErrorLayer::new(handle_edge_error))
            .load_shed()
            .concurrency_limit(limits.max_concurrent_requests)
            .buffer(limits.rate_limit_queue)
            .rate_limit(limits.max_requests_per_second, Duration::from_secs(1))
            .service(router.into_service::<B>()),
    )
}

/// Cap the request body size.
///
/// Applied to the REST/SPA half of the stack only: gRPC client-streaming
/// bodies are long-lived and legitimately exceed any single-message ceiling,
/// and they are already bounded per message inside `proxy_grpc`.
///
/// `MapRequestBodyLayer` converts the `Limited<Body>` back to `axum::body::Body`
/// because a `Router` is only a `Service<Request<Body>>`.
pub fn with_request_body_limit(router: Router, max_bytes: usize) -> Router {
    router.layer(
        ServiceBuilder::new()
            .layer(RequestBodyLimitLayer::new(max_bytes))
            .layer(MapRequestBodyLayer::new(
                axum::body::Body::new::<Limited<axum::body::Body>>,
            )),
    )
}

/// Per-source-IP request rate for the public sign-in routes, and the burst it
/// allows. One person signing in makes a handful of these calls (providers,
/// session, classify, authorize, callback, mint); a caller spraying addresses
/// at ClassifySignInEmail, or at a sign-in mail send, makes many.
const DEFAULT_SIGN_IN_MAX_RPS_PER_IP: f64 = 0.5;
const DEFAULT_SIGN_IN_BURST_PER_IP: f64 = 30.0;

/// SignInLimit is a per-source-IP limit on oauth's public (NoAuth) routes, on
/// top of the global edge limiter: those routes are the ones an anonymous
/// caller can drive, and ClassifySignInEmail and any sign-in mail send cost
/// work (a DNS lookup, an outbound mail) per call. oauth's own per-address
/// limit bounds one address; this bounds one caller.
///
/// It keys on [`PeerAddr`], for the reason given there, and matches a route by
/// its REST path and by its gRPC path, so a native gRPC caller is limited the
/// same as a browser.
pub struct SignInLimit {
    paths: HashSet<&'static str>,
    per_ip: RateLimiter,
}

impl SignInLimit {
    pub fn from_env() -> Self {
        Self::with_limiter(RateLimiter::from_env(
            "GATEWAY_SIGNIN_MAX_RPS_PER_IP",
            DEFAULT_SIGN_IN_MAX_RPS_PER_IP,
            DEFAULT_SIGN_IN_BURST_PER_IP,
        ))
    }

    fn with_limiter(per_ip: RateLimiter) -> Self {
        let paths = ROUTES
            .iter()
            .filter(|r| r.service_id == "oauth" && r.auth_policy == AuthPolicy::NoAuth)
            .flat_map(|r| [r.http_path, r.grpc_path])
            .filter(|p| !p.is_empty())
            .collect();
        Self { paths, per_ip }
    }

    /// The refusal for a public sign-in call over its source IP's limit, or
    /// None to let the request through. A request with no [`PeerAddr`] is let
    /// through.
    pub fn refusal(&self, req: &Request<Body>) -> Option<Response> {
        if !self.paths.contains(req.uri().path()) {
            return None;
        }
        let PeerAddr(peer) = req.extensions().get::<PeerAddr>().copied()?;
        if self.per_ip.allow(&ip_key(peer.ip())) {
            return None;
        }
        const MESSAGE: &str = "too many sign-in requests from this address";
        if proxy_grpc::is_grpc(req) {
            return Some(proxy_grpc::tonic_status_to_response(
                tonic::Status::resource_exhausted(MESSAGE),
            ));
        }
        Some(
            (
                StatusCode::TOO_MANY_REQUESTS,
                [(axum::http::header::CONTENT_TYPE, "application/json")],
                serde_json::json!({ "error": MESSAGE }).to_string(),
            )
                .into_response(),
        )
    }
}

fn handle_edge_error(err: BoxError) -> std::future::Ready<Response> {
    let response = if err.is::<tower::load_shed::error::Overloaded>() {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "{\"error\":\"gateway overloaded\"}",
        )
            .into_response()
    } else {
        tracing::error!(error = %err, "edge limit layer error");
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "{\"error\":\"internal error\"}",
        )
            .into_response()
    };
    std::future::ready(response)
}

/// Buckets kept before the limiter prunes idle ones. A bound is required: the key
/// space is every source address that calls, which an attacker can widen.
const MAX_TRACKED_KEYS: usize = 20_000;

/// How long a bucket may go untouched before a prune may drop it. Dropping a
/// bucket forgives its accumulated debt, so it has to be comfortably longer than
/// the time it takes a full bucket to refill.
const BUCKET_IDLE_SECS: f64 = 60.0;

/// PeerAddr is the client's socket address, inserted per connection by
/// [`with_peer_addr`].
///
/// It exists because the per-source-IP limit has to key on something a client
/// cannot choose. `X-Forwarded-For` is a request header — any client can send one
/// — so keying on it would let an attacker both evade its own limit and exhaust
/// somebody else's. The peer address is what the socket says.
#[derive(Clone, Copy, Debug)]
pub struct PeerAddr(pub SocketAddr);

/// Wraps a finished edge service so every request carries its connection's
/// [`PeerAddr`].
///
/// `axum_server::serve` takes a `MakeService<SocketAddr, _>`, which is any
/// `Service<SocketAddr>` returning the per-connection service — so this is the
/// documented seam rather than a hook prised open. The gateway serves its router
/// through `tower::make::Shared`, which discards the address; this keeps
/// everything else about that wiring identical and only stops discarding it.
pub fn with_peer_addr<S>(service: S) -> impl tower::Service<SocketAddr, Response = PeerAddrService<S>, Error = std::convert::Infallible, Future = std::future::Ready<Result<PeerAddrService<S>, std::convert::Infallible>>> + Clone
where
    S: Clone,
{
    tower::service_fn(move |peer: SocketAddr| {
        std::future::ready(Ok(PeerAddrService { inner: service.clone(), peer }))
    })
}

/// The per-connection service [`with_peer_addr`] produces: it stamps `PeerAddr`
/// into the request's extensions and delegates.
#[derive(Clone)]
pub struct PeerAddrService<S> {
    inner: S,
    peer: SocketAddr,
}

impl<S, B> tower::Service<Request<B>> for PeerAddrService<S>
where
    S: tower::Service<Request<B>>,
{
    type Response = S::Response;
    type Error = S::Error;
    type Future = S::Future;

    fn poll_ready(
        &mut self,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, mut req: Request<B>) -> Self::Future {
        req.extensions_mut().insert(PeerAddr(self.peer));
        self.inner.call(req)
    }
}

/// ip_key is the per-IP bucket key. The whole address, v4 or v6: a /64's worth of
/// v6 addresses is one host's, but narrowing that is a policy decision the edge
/// limiter does not make either.
pub(crate) fn ip_key(ip: IpAddr) -> String {
    ip.to_string()
}

/// A token-bucket limiter over string keys.
///
/// A bucket rather than a fixed window because a fixed window lets twice the rate
/// through across a boundary, and because a client's requests arrive in a clump
/// that a burst allowance should absorb rather than refuse.
pub(crate) struct RateLimiter {
    rate_per_sec: f64,
    burst: f64,
    buckets: Mutex<HashMap<String, Bucket>>,
}

struct Bucket {
    tokens: f64,
    last: Instant,
}

impl RateLimiter {
    pub(crate) fn new(rate_per_sec: f64, burst: f64) -> Self {
        Self {
            rate_per_sec,
            burst,
            buckets: Mutex::new(HashMap::new()),
        }
    }

    /// Defaults, overridable by env var, like `limits::EdgeLimits`: an operator
    /// raising or lowering a limit during an incident must not need a rebuild. The
    /// burst scales with the rate so one knob moves both.
    pub(crate) fn from_env(var: &str, default_rate: f64, default_burst: f64) -> Self {
        let rate = match std::env::var(var) {
            Ok(v) => match v.parse::<f64>() {
                Ok(n) if n > 0.0 => n,
                _ => {
                    tracing::warn!(var, value = %v, default_rate, "ignoring unparsable rate limit");
                    default_rate
                }
            },
            Err(_) => default_rate,
        };
        Self::new(rate, default_burst * (rate / default_rate))
    }

    /// Takes one token, or refuses.
    pub(crate) fn allow(&self, key: &str) -> bool {
        let now = Instant::now();
        let mut buckets = self.buckets.lock().expect("rate limiter mutex poisoned");
        if buckets.len() >= MAX_TRACKED_KEYS && !buckets.contains_key(key) {
            prune(&mut buckets, now);
            if buckets.len() >= MAX_TRACKED_KEYS {
                // The table is full of live buckets. Refusing is the safe answer:
                // the alternative is letting the key space grow without bound,
                // which is the thing being defended against.
                return false;
            }
        }
        let bucket = buckets.entry(key.to_string()).or_insert(Bucket {
            tokens: self.burst,
            last: now,
        });
        let elapsed = now.duration_since(bucket.last).as_secs_f64();
        bucket.last = now;
        bucket.tokens = (bucket.tokens + elapsed * self.rate_per_sec).min(self.burst);
        if bucket.tokens < 1.0 {
            return false;
        }
        bucket.tokens -= 1.0;
        true
    }
}

/// Drops buckets that have been idle long enough that dropping them forgives no
/// real debt (an idle bucket has refilled to full anyway).
fn prune(buckets: &mut HashMap<String, Bucket>, now: Instant) {
    buckets.retain(|_, b| now.duration_since(b.last).as_secs_f64() < BUCKET_IDLE_SECS);
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::{get, post};
    use std::time::Instant;
    use tower::ServiceExt;

    fn test_limits() -> EdgeLimits {
        EdgeLimits {
            max_concurrent_requests: 1024,
            max_requests_per_second: 10_000,
            rate_limit_queue: 1024,
            max_request_body_bytes: 1024,
        }
    }

    fn get_request(path: &str) -> axum::http::Request<axum::body::Body> {
        axum::http::Request::builder()
            .uri(path)
            .body(axum::body::Body::empty())
            .unwrap()
    }

    /// N in flight is served, N+1 is shed with 503 rather than queued.
    #[tokio::test]
    async fn concurrency_limit_sheds_the_request_over_the_limit() {
        let service: EdgeService<axum::body::Body> = with_edge_limits(
            Router::new().route(
                "/slow",
                get(|| async {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    "ok"
                }),
            ),
            &EdgeLimits {
                max_concurrent_requests: 1,
                ..test_limits()
            },
        );

        let first = tokio::spawn({
            let service = service.clone();
            async move { service.oneshot(get_request("/slow")).await.unwrap() }
        });
        // Let the first request take the only permit.
        tokio::time::sleep(Duration::from_millis(50)).await;

        let second = service.clone().oneshot(get_request("/slow")).await.unwrap();
        assert_eq!(
            second.status(),
            StatusCode::SERVICE_UNAVAILABLE,
            "the request over the concurrency limit must be shed"
        );

        assert_eq!(
            first.await.unwrap().status(),
            StatusCode::OK,
            "the in-flight request must still be served"
        );
    }

    /// The rate limiter actually paces requests: six requests at 2/s cannot
    /// all complete inside the first window.
    #[tokio::test]
    async fn rate_limit_paces_requests() {
        let service: EdgeService<axum::body::Body> = with_edge_limits(
            Router::new().route("/fast", get(|| async { "ok" })),
            &EdgeLimits {
                max_requests_per_second: 2,
                ..test_limits()
            },
        );

        let start = Instant::now();
        for _ in 0..6 {
            let response = service.clone().oneshot(get_request("/fast")).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
        }
        let elapsed = start.elapsed();

        assert!(
            elapsed >= Duration::from_millis(1500),
            "6 requests at 2/s must take at least two window resets, took {elapsed:?}"
        );
    }

    fn sign_in_request(path: &str, ip: [u8; 4], grpc: bool) -> Request<Body> {
        let mut builder = Request::builder().method("POST").uri(path);
        if grpc {
            builder = builder.header("content-type", "application/grpc");
        }
        let mut req = builder.body(Body::empty()).unwrap();
        req.extensions_mut()
            .insert(PeerAddr(std::net::SocketAddr::from((ip, 443))));
        req
    }

    /// Every public oauth route is limited per source IP, by its REST path and
    /// by its gRPC path alike; past the burst a browser gets 429 and a gRPC
    /// caller RESOURCE_EXHAUSTED, and another address is unaffected.
    #[test]
    fn sign_in_routes_are_limited_per_source_ip() {
        let limit = SignInLimit::with_limiter(RateLimiter::new(0.001, 2.0));
        for path in [
            "/oauth/Auth/ClassifySignInEmail",
            "/oauth.Auth/ClassifySignInEmail",
            "/oauth/Auth/Authorize",
            "/oauth/Auth/BrokerFormPostCallback",
        ] {
            assert!(limit.paths.contains(path), "{path} must be limited");
        }

        let caller = [203, 0, 113, 7];
        assert!(limit.refusal(&sign_in_request("/oauth/Auth/ClassifySignInEmail", caller, false)).is_none());
        assert!(limit.refusal(&sign_in_request("/oauth.Auth/ClassifySignInEmail", caller, true)).is_none());

        let rest = limit
            .refusal(&sign_in_request("/oauth/Auth/Authorize", caller, false))
            .expect("the call past the burst must be refused");
        assert_eq!(rest.status(), StatusCode::TOO_MANY_REQUESTS);

        let grpc = limit
            .refusal(&sign_in_request("/oauth.Auth/ClassifySignInEmail", caller, true))
            .expect("a gRPC caller shares the same address's budget");
        assert_eq!(grpc.headers().get("grpc-status").unwrap(), "8", "RESOURCE_EXHAUSTED");

        assert!(
            limit.refusal(&sign_in_request("/oauth/Auth/ClassifySignInEmail", [198, 51, 100, 1], false)).is_none(),
            "another address has its own budget"
        );
    }

    /// The sign-in page's company lookup and binding step (#19) are public
    /// oauth routes like the rest: the generic proxy forwards them, and each
    /// address's calls to them count against its sign-in budget.
    #[test]
    fn the_company_sign_in_and_binding_step_are_limited() {
        let limit = SignInLimit::with_limiter(RateLimiter::new(0.001, 1.0));
        for path in [
            "/oauth/Auth/AuthorizeSignInDomain",
            "/oauth.Auth/AuthorizeSignInDomain",
            "/oauth/Auth/MintBoundSignIn",
            "/oauth.Auth/MintBoundSignIn",
        ] {
            assert!(limit.paths.contains(path), "{path} must be limited");
        }
        let caller = [203, 0, 113, 9];
        assert!(limit.refusal(&sign_in_request("/oauth/Auth/MintBoundSignIn", caller, false)).is_none());
        assert!(
            limit.refusal(&sign_in_request("/oauth.Auth/MintBoundSignIn", caller, true)).is_some(),
            "a binding call past the burst is refused"
        );
    }

    /// Only oauth's public routes are limited: an authenticated oauth route and
    /// any other service's route are not, however many times one address calls.
    #[test]
    fn other_routes_are_not_sign_in_limited() {
        let limit = SignInLimit::with_limiter(RateLimiter::new(0.001, 1.0));
        let authenticated = ROUTES
            .iter()
            .find(|r| r.service_id == "oauth" && r.auth_policy != AuthPolicy::NoAuth)
            .expect("oauth has an authenticated route");
        let other = ROUTES
            .iter()
            .find(|r| r.service_id != "oauth" && !r.http_path.is_empty())
            .expect("another service has a REST route");
        for path in [authenticated.http_path, authenticated.grpc_path, other.http_path, "/"] {
            for _ in 0..3 {
                assert!(limit.refusal(&sign_in_request(path, [203, 0, 113, 7], false)).is_none(), "{path} must not be limited");
            }
        }
    }

    /// A body over the cap is rejected; one under it is served.
    #[tokio::test]
    async fn request_body_limit_rejects_oversized_bodies() {
        let router = with_request_body_limit(
            Router::new().route(
                "/echo",
                post(|body: bytes::Bytes| async move { body.len().to_string() }),
            ),
            16,
        );

        let request = |len: usize| {
            axum::http::Request::builder()
                .method("POST")
                .uri("/echo")
                .header("content-length", len.to_string())
                .body(axum::body::Body::from(vec![b'x'; len]))
                .unwrap()
        };

        let ok = router.clone().oneshot(request(8)).await.unwrap();
        assert_eq!(ok.status(), StatusCode::OK, "a body under the cap is served");

        let too_big = router.clone().oneshot(request(64)).await.unwrap();
        assert_eq!(
            too_big.status(),
            StatusCode::PAYLOAD_TOO_LARGE,
            "a body over the cap is rejected"
        );
    }

    #[test]
    fn a_bucket_allows_its_burst_then_refuses() {
        let limiter = RateLimiter::new(1.0, 3.0);
        for i in 0..3 {
            assert!(limiter.allow("k"), "request {i} is inside the burst");
        }
        assert!(!limiter.allow("k"), "the request past the burst must be refused");
        // A different key has its own bucket.
        assert!(limiter.allow("other"));
    }

    #[test]
    fn a_bucket_refills_over_time() {
        // 20/s refills a token every 50ms: slow enough that the back-to-back
        // second call cannot refill on a loaded machine, as 1ms at 1000/s did.
        let limiter = RateLimiter::new(20.0, 1.0);
        assert!(limiter.allow("k"));
        assert!(!limiter.allow("k"));
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert!(limiter.allow("k"), "100ms at 20/s must have refilled the bucket");
    }

    #[test]
    fn idle_buckets_are_pruned() {
        let mut buckets = HashMap::new();
        let now = Instant::now();
        buckets.insert("fresh".to_string(), Bucket { tokens: 0.0, last: now });
        buckets.insert(
            "stale".to_string(),
            Bucket {
                tokens: 0.0,
                last: now - std::time::Duration::from_secs_f64(BUCKET_IDLE_SECS + 1.0),
            },
        );
        prune(&mut buckets, now);
        assert!(buckets.contains_key("fresh"));
        assert!(!buckets.contains_key("stale"), "an idle bucket must be dropped");
    }
}
