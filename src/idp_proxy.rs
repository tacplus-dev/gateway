use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::body::Body;
use axum::response::Response;
use http::{HeaderMap, Request, StatusCode};
use http_body_util::BodyExt;
use hyper_util::rt::TokioIo;
use rustls::RootCertStore;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, DigitallySignedStruct, Error as TlsError, SignatureScheme};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;

// Keycloak service was removed; keep path constants here to avoid changing routing logic.
const GATEWAY_PROXY_PATH_REALMS: &str = "/realms";
const GATEWAY_PROXY_PATH_ADMIN: &str = "/admin";

use crate::health::HealthWatcher;

/// IdpProxy HTTPS-proxies requests to the Keycloak IDP service.
///
/// Keycloak's subprocess listens on port 9443 (HTTPS) using a kernel-issued
/// TLS certificate. The cert is signed by the kernel root CA and uses a SPIFFE
/// URI SAN (spiffe://local/dev/keycloak/keycloak0) — not a DNS SAN. The
/// KernelCaVerifier below validates the chain against the kernel root CA while
/// skipping DNS hostname matching.
///
/// Gateway routes /realms/* and /admin/* through this proxy instead of the
/// gRPC path. This is the only non-gRPC backend proxy in the gateway.
pub struct IdpProxy {
    health: HealthWatcher,
    tls_connector: TlsConnector,
    counter: AtomicUsize,
}

impl IdpProxy {
    /// Creates an IdpProxy from the kernel CA PEM bundle.
    pub fn new(health: HealthWatcher, ca_pem_bundle: &str) -> Result<Self, String> {
        let connector = build_tls_connector(ca_pem_bundle)
            .map_err(|e| format!("IdpProxy: failed to build TLS connector: {e}"))?;
        Ok(Self {
            health,
            tls_connector: connector,
            counter: AtomicUsize::new(0),
        })
    }

    /// Returns true if the request path starts with an IDP proxy prefix.
    pub fn is_idp_request(path: &str) -> bool {
        path == GATEWAY_PROXY_PATH_REALMS || path.starts_with(&format!("{}/", GATEWAY_PROXY_PATH_REALMS))
            || path == GATEWAY_PROXY_PATH_ADMIN || path.starts_with(&format!("{}/", GATEWAY_PROXY_PATH_ADMIN))
    }

    /// Forwards an incoming HTTP request to the Keycloak backend over HTTPS.
    pub async fn handle(&self, req: Request<Body>) -> Response<Body> {
        // health.get_endpoints("keycloak") returns the gRPC wrapper port (8443).
        // Keycloak's HTTPS subprocess listens on port 9443 — same host, different port.
        // The subprocess cert is kernel-issued (SAN DNS:kernel), trusted by this gateway.
        let endpoints: Vec<String> = self.health.get_endpoints("keycloak")
            .into_iter()
            .filter_map(|ep| ep.split(':').next().map(|host| format!("{}:9443", host)))
            .collect();
        if endpoints.is_empty() {
            tracing::warn!("idp_proxy: no healthy keycloak endpoints");
            return error_response(StatusCode::SERVICE_UNAVAILABLE, "IDP service unavailable");
        }

        // Round-robin across healthy endpoints.
        let idx = self.counter.fetch_add(1, Ordering::Relaxed) % endpoints.len();
        let endpoint = &endpoints[idx];

        match self.proxy_request(req, endpoint).await {
            Ok(resp) => resp,
            Err(e) => {
                tracing::error!(error = %e, endpoint = %endpoint, "idp_proxy: request failed");
                error_response(StatusCode::BAD_GATEWAY, "IDP request failed")
            }
        }
    }

    async fn proxy_request(
        &self,
        req: Request<Body>,
        endpoint: &str,
    ) -> Result<Response<Body>, Box<dyn std::error::Error + Send + Sync>> {
        let (parts, body) = req.into_parts();

        // Collect the incoming body.
        let body_bytes = body.collect().await?.to_bytes();

        // Connect to the Keycloak HTTPS endpoint over TLS.
        // Kernel-issued certs use SPIFFE URI SANs; KernelCaVerifier validates
        // the chain while skipping DNS name matching.
        let server_name = ServerName::try_from("keycloak0")
            .map_err(|e| format!("invalid server name: {e}"))?;
        let tcp = TcpStream::connect(endpoint).await?;
        let tls_stream = self.tls_connector.connect(server_name, tcp).await?;

        exchange(tls_stream, parts, body_bytes, endpoint).await
    }
}

/// Sends the request over an established connection to the backend and streams
/// its response back. Both bodies are re-framed on this hop (the request is sent
/// as a `Full`, the response streamed by hyper), so the hop-by-hop headers go no
/// further than the connection they came on, in either direction.
async fn exchange<T>(
    stream: T,
    parts: http::request::Parts,
    body_bytes: bytes::Bytes,
    endpoint: &str,
) -> Result<Response<Body>, Box<dyn std::error::Error + Send + Sync>>
where
    T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let io = TokioIo::new(stream);

    // Build an HTTP/1.1 connection over the stream (TLS to Keycloak).
    let (mut sender, conn) = hyper::client::conn::http1::handshake(io).await?;
    tokio::spawn(async move {
        if let Err(e) = conn.await {
            tracing::debug!(error = %e, "idp_proxy: backend connection closed");
        }
    });

    // Reconstruct the request for the backend.
    let uri_str = format!("https://{}{}", endpoint, parts.uri.path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or(""));
    let backend_uri: http::Uri = uri_str.parse()?;

    let mut backend_req = Request::builder()
        .method(parts.method.clone())
        .uri(backend_uri)
        .version(http::Version::HTTP_11);

    // Extract the original Host header (external FQDN) for X-Forwarded-Host.
    let original_host = parts.headers.get(http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    // Copy the end-to-end request headers, replacing Host with the backend endpoint.
    for (name, value) in forwardable(&parts.headers) {
        backend_req = backend_req.header(name, value);
    }
    backend_req = backend_req.header(http::header::HOST, endpoint);

    // Inject X-Forwarded-* headers so Keycloak constructs correct external URLs.
    if !original_host.is_empty() {
        backend_req = backend_req.header("X-Forwarded-Host", original_host.as_str());
    }
    backend_req = backend_req.header("X-Forwarded-Proto", "https");
    backend_req = backend_req.header("X-Forwarded-Port", "443");

    let backend_req = backend_req.body(
        http_body_util::Full::new(body_bytes).boxed()
    )?;

    let backend_resp = sender.send_request(backend_req).await?;

    // Stream the response back.
    let (resp_parts, resp_body) = backend_resp.into_parts();
    let response_body = resp_body
        .map_err(|e| axum::Error::new(e))
        .boxed_unsync();

    let mut resp = Response::builder().status(resp_parts.status);
    for (name, value) in forwardable(&resp_parts.headers) {
        resp = resp.header(name, value);
    }

    Ok(resp.body(Body::new(response_body))?)
}

/// A TLS verifier that validates the kernel CA chain but skips DNS hostname
/// matching. Kernel-issued service certs carry SPIFFE URI SANs, so standard
/// WebPki hostname verification always fails. K8s DNS routing guarantees we
/// are connected to the correct pod; the CA chain is still fully verified.
///
/// Security note: rustls's WebPkiServerVerifier validates the certificate chain
/// via verify_for_usage() before checking the server name, so swallowing
/// NotValidForName does NOT bypass chain validation.
#[derive(Debug)]
struct KernelCaVerifier {
    inner: Arc<dyn ServerCertVerifier>,
}

impl ServerCertVerifier for KernelCaVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        match self.inner.verify_server_cert(end_entity, intermediates, server_name, ocsp_response, now) {
            Ok(v) => Ok(v),
            // Kernel-issued certs use SPIFFE URI SANs — no DNS SAN is present.
            // The chain was already validated above; only the name match fails.
            // rustls 0.23.37+ uses NotValidForNameContext (with context data) over
            // the older NotValidForName; catch both.
            Err(TlsError::InvalidCertificate(CertificateError::NotValidForName))
            | Err(TlsError::InvalidCertificate(CertificateError::NotValidForNameContext { .. })) => {
                Ok(ServerCertVerified::assertion())
            }
            Err(e) => Err(e),
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        self.inner.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        self.inner.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.inner.supported_verify_schemes()
    }
}

/// Build a TlsConnector from a PEM CA bundle (kernel root chain).
fn build_tls_connector(ca_pem_bundle: &str) -> Result<TlsConnector, Box<dyn std::error::Error>> {
    let mut root_store = RootCertStore::empty();
    for cert in CertificateDer::pem_slice_iter(ca_pem_bundle.as_bytes()) {
        root_store.add(cert?)?;
    }
    let inner = rustls::client::WebPkiServerVerifier::builder(Arc::new(root_store))
        .build()
        .map_err(|e| format!("WebPkiServerVerifier: {e}"))?;
    let verifier = KernelCaVerifier { inner };
    let config = rustls::ClientConfig::builder()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth();
    Ok(TlsConnector::from(Arc::new(config)))
}

fn error_response(status: StatusCode, msg: &'static str) -> Response<Body> {
    Response::builder()
        .status(status)
        .body(Body::from(msg))
        .unwrap()
}

/// The headers that may cross the hop: everything except the hop-by-hop ones and
/// Host.
///
/// Hop-by-hop headers describe THIS connection, not the message, and forwarding
/// them is how a proxy ends up advertising a framing or a keep-alive the next hop
/// did not agree to. `Content-Length` is deliberately NOT in this list — it is
/// end-to-end and a request body's length has to reach the backend.
pub(crate) fn forwardable(headers: &HeaderMap) -> impl Iterator<Item = (&http::HeaderName, &http::HeaderValue)> {
    headers.iter().filter(|(name, _)| {
        !matches!(
            name.as_str(),
            "connection"
                | "keep-alive"
                | "proxy-authenticate"
                | "proxy-authorization"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
                | "host"
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::{header, Method};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn find_headers_end(buf: &[u8]) -> Option<usize> {
        buf.windows(4).position(|w| w == b"\r\n\r\n").map(|i| i + 4)
    }

    /// A chunked, keep-alive sign-in POST reaches Keycloak re-framed by this hop:
    /// no transfer-encoding, connection, keep-alive or te of the client's, Host
    /// the backend's and the X-Forwarded-* headers set. Keycloak's own
    /// connection headers do not reach the client either.
    #[tokio::test]
    async fn hop_by_hop_headers_do_not_cross_the_idp_hop() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let backend = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut received = Vec::new();
            let mut buf = vec![0u8; 4096];
            loop {
                let n = stream.read(&mut buf).await.unwrap();
                assert!(n > 0, "the proxy closed before sending the request");
                received.extend_from_slice(&buf[..n]);
                if let Some(end) = find_headers_end(&received) {
                    if received.len() - end >= 5 {
                        break;
                    }
                }
            }
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nKeep-Alive: timeout=5\r\n\
                      Content-Type: text/html\r\nContent-Length: 2\r\n\r\nok",
                )
                .await
                .unwrap();
            received
        });

        let req = Request::builder()
            .method(Method::POST)
            .uri("/realms/fleet/login-actions/authenticate")
            .header(header::HOST, "console.example.com")
            .header(header::TRANSFER_ENCODING, "chunked")
            .header(header::CONNECTION, "keep-alive")
            .header("keep-alive", "timeout=5")
            .header(header::TE, "trailers")
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(())
            .unwrap();
        let (parts, ()) = req.into_parts();
        let stream = TcpStream::connect(&addr).await.unwrap();

        let resp = exchange(stream, parts, bytes::Bytes::from_static(b"a=b&c"), &addr)
            .await
            .expect("exchange");
        assert_eq!(resp.status(), StatusCode::OK);
        for dropped in ["connection", "keep-alive"] {
            assert!(resp.headers().get(dropped).is_none(), "the backend's {dropped} must not reach the client");
        }
        assert_eq!(resp.headers().get(header::CONTENT_TYPE).unwrap(), "text/html");
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(&body[..], b"ok");

        let received = backend.await.unwrap();
        let end = find_headers_end(&received).unwrap();
        let head = String::from_utf8_lossy(&received[..end]).to_lowercase();
        for dropped in ["transfer-encoding:", "connection:", "keep-alive:", "te:"] {
            assert!(
                !head.lines().any(|l| l.starts_with(dropped)),
                "the client's {dropped} must not be forwarded:\n{head}"
            );
        }
        assert!(head.contains(&format!("host: {addr}\r\n")), "Host must be the backend's:\n{head}");
        assert!(head.contains("x-forwarded-host: console.example.com\r\n"), "{head}");
        assert!(head.contains("x-forwarded-proto: https\r\n"), "{head}");
        assert!(head.contains("content-type: application/x-www-form-urlencoded\r\n"), "{head}");
        assert!(head.contains("content-length: 5\r\n"), "the re-framed body is sent by its length:\n{head}");
        assert_eq!(&received[end..], b"a=b&c");
    }

    #[test]
    fn hop_by_hop_headers_do_not_cross_the_hop() {
        let mut headers = http::HeaderMap::new();
        headers.insert(header::HOST, "console.example.com".parse().unwrap());
        headers.insert(header::CONNECTION, "keep-alive".parse().unwrap());
        headers.insert(header::TRANSFER_ENCODING, "chunked".parse().unwrap());
        headers.insert(header::CONTENT_LENGTH, "1234".parse().unwrap());
        headers.insert(header::RANGE, "bytes=0-99".parse().unwrap());

        let forwarded: Vec<String> = forwardable(&headers).map(|(n, _)| n.to_string()).collect();
        assert!(forwarded.contains(&"content-length".to_string()), "a body's length is end-to-end");
        assert!(forwarded.contains(&"range".to_string()), "Range is end-to-end");
        for dropped in ["host", "connection", "transfer-encoding"] {
            assert!(!forwarded.contains(&dropped.to_string()), "{dropped} must not be forwarded");
        }
    }
}
