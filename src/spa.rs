use std::borrow::Cow;
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, LazyLock, OnceLock, RwLock};

use axum::http::uri::Authority;
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};

use gateway_model::types::services::gateway::gateway::WebBundle;

use crate::registry::Registry;

/// Bootstrap config injected into index.html as `window.__TACPLUS__`, the
/// gateway's own webapp's and every contributed module's alike (#21): a module
/// shares the session by sharing the origin, the refresh token and this object.
/// Web clients (w2sm) read this to discover the gateway URL for gRPC-over-REST.
static BOOTSTRAP_SCRIPT: OnceLock<String> = OnceLock::new();

// TODO: Support dynamic gateway URL discovery for load balancer/proxy scenarios.

/// Initialize the bootstrap config script tag. Call once at startup.
pub fn init_bootstrap(gateway_url: &str) {
    let json = serde_json::json!({
        "gatewayUrl": gateway_url,
    });
    let script = format!(
        "<script>window.__TACPLUS__={}</script>",
        serde_json::to_string(&json).unwrap()
    );
    BOOTSTRAP_SCRIPT.set(script).ok();
}

/// Inject bootstrap config into HTML by inserting before </head>.
fn inject_bootstrap(html: &[u8]) -> Vec<u8> {
    let script = match BOOTSTRAP_SCRIPT.get() {
        Some(s) => s,
        None => return html.to_vec(),
    };
    let html_str = String::from_utf8_lossy(html);
    match html_str.find("</head>") {
        Some(pos) => {
            let mut out = String::with_capacity(html_str.len() + script.len());
            out.push_str(&html_str[..pos]);
            out.push_str(script);
            out.push_str(&html_str[pos..]);
            out.into_bytes()
        }
        None => html.to_vec(),
    }
}

/// Embedded web assets from dist/ directory.
/// In development, this may be empty — SPA will return a placeholder.
#[derive(rust_embed::Embed)]
#[folder = "dist/"]
#[allow(dead_code)]
struct WebAssets;

/// WEB_ROOT env var: when set, serve SPA files from disk instead of embedded assets.
/// This enables frontend development without rebuilding the gateway binary.
static WEB_ROOT: OnceLock<Option<PathBuf>> = OnceLock::new();

pub fn web_root() -> &'static Option<PathBuf> {
    WEB_ROOT.get_or_init(|| std::env::var("WEB_ROOT").ok().map(PathBuf::from))
}

/// Gateway Config.web_bundles, keyed by lowercased hostname. Replaced on every
/// gateway config update, so a bundle added after startup is served without a
/// restart. A request holds its own Arc, never the lock, across the file read.
static WEB_BUNDLES: LazyLock<RwLock<Arc<HashMap<String, PathBuf>>>> =
    LazyLock::new(|| RwLock::new(Arc::new(HashMap::new())));

/// Serve `bundles` from now on. Returns whether they differ from what was
/// being served, so a caller fed every watch event can log only real changes.
pub fn set_web_bundles(bundles: &[WebBundle]) -> bool {
    let next = bundles_by_host(bundles);
    let mut current = WEB_BUNDLES.write().unwrap();
    if **current == next {
        return false;
    }
    *current = Arc::new(next);
    true
}

fn bundles_by_host(bundles: &[WebBundle]) -> HashMap<String, PathBuf> {
    bundles
        .iter()
        .map(|b| (b.hostname.to_ascii_lowercase(), PathBuf::from(&b.dir)))
        .collect()
}

/// Serve static files — from the bundle configured for the request's host if
/// there is one, else from WEB_ROOT on disk if set, otherwise from embedded dist/.
/// Falls back to index.html for SPA client-side routing.
pub async fn spa_handler(uri: Uri, headers: &HeaderMap) -> Response {
    let bundles = WEB_BUNDLES.read().unwrap().clone();
    serve(&bundles, uri, headers).await
}

async fn serve(bundles: &HashMap<String, PathBuf>, uri: Uri, headers: &HeaderMap) -> Response {
    let path = uri.path().trim_start_matches('/');

    if let Some(root) = request_host(&uri, headers).and_then(|host| bundles.get(&host)) {
        return serve_from_disk(root, path).await;
    }

    if let Some(root) = web_root() {
        return serve_from_disk(root, path).await;
    }

    serve_from_embedded(path)
}

/// The request's hostname, lowercased and without its port. HTTP/2 carries it
/// in `:authority`, which hyper puts in the URI; HTTP/1.1 carries it in `Host`.
fn request_host(uri: &Uri, headers: &HeaderMap) -> Option<String> {
    let authority = match uri.authority() {
        Some(authority) => authority.clone(),
        None => headers.get(header::HOST)?.to_str().ok()?.parse::<Authority>().ok()?,
    };
    Some(authority.host().to_ascii_lowercase())
}

/// Where a request path lands inside the web root, once `..`, absolute paths
/// and symlinks have been resolved.
enum Resolved {
    /// A real path, canonicalized and confirmed to be under the root.
    UnderRoot(PathBuf),
    /// Nothing readable there. The SPA fallback applies, as before.
    Missing,
    /// The path pointed outside the root. Serve nothing.
    Escaped,
}

/// Resolve a request path against the web root, refusing anything that leaves it.
///
/// `root.join(path)` on a raw request path let `../` walk out of the web root
/// and serve any file the gateway process can read. Both checks are needed:
/// the component scan rejects the escapes that are visible in the request, and
/// canonicalizing catches the ones that only appear once a symlink inside the
/// root is followed. Nothing percent-decodes the path on the way here, so an
/// encoded `%2e%2e` stays a literal file name and cannot smuggle a `..` past
/// the component scan.
async fn resolve_under_root(root: &Path, path: &str) -> Resolved {
    if Path::new(path)
        .components()
        .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
    {
        return Resolved::Escaped;
    }

    let Ok(root) = tokio::fs::canonicalize(root).await else {
        return Resolved::Missing;
    };
    let Ok(resolved) = tokio::fs::canonicalize(root.join(path)).await else {
        return Resolved::Missing;
    };
    if resolved.starts_with(&root) {
        Resolved::UnderRoot(resolved)
    } else {
        Resolved::Escaped
    }
}

async fn serve_from_disk(root: &Path, path: &str) -> Response {
    match serve_dir(root, path).await {
        Some(response) => response,
        None => placeholder_response(),
    }
}

/// Serve `path` from `root`, falling back to `root`'s own index.html (with the
/// bootstrap config injected) for SPA client-side routing. `None` when there is
/// neither: the caller decides what an empty root means, the gateway's webapp a
/// placeholder, a contributed module a 404 (never the gateway's index.html).
pub(crate) async fn serve_dir(root: &Path, path: &str) -> Option<Response> {
    // Try exact file from disk
    let file_path = match resolve_under_root(root, path).await {
        Resolved::UnderRoot(file_path) => Some(file_path),
        Resolved::Missing => None,
        Resolved::Escaped => {
            tracing::warn!(path = %path, root = %root.display(), "static file request outside its root rejected");
            return Some((StatusCode::BAD_REQUEST, "invalid path").into_response());
        }
    };
    // The root's own index.html, asked for by name, is the fallback's: bootstrap injected (#104).
    let index = tokio::fs::canonicalize(root.join("index.html")).await.ok();
    let file_path = file_path.filter(|file_path| Some(file_path) != index.as_ref());
    if let Some(file_path) = file_path {
        if let Ok(data) = tokio::fs::read(&file_path).await {
            let mime = mime_guess::from_path(path).first_or_octet_stream();
            return Some(
                (
                    StatusCode::OK,
                    [
                        (header::CONTENT_TYPE, mime.as_ref().to_string()),
                        (header::CACHE_CONTROL, "no-cache".to_string()),
                    ],
                    data,
                )
                    .into_response(),
            );
        }
    }

    // SPA fallback: serve index.html with injected bootstrap config
    let index_path = root.join("index.html");
    let data = tokio::fs::read(&index_path).await.ok()?;
    Some(
        (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "text/html; charset=utf-8".to_string()),
                (header::CACHE_CONTROL, "no-cache".to_string()),
            ],
            inject_bootstrap(&data),
        )
            .into_response(),
    )
}

fn serve_from_embedded(path: &str) -> Response {
    serve_assets(path, |p| WebAssets::get(p).map(|file| file.data))
}

/// `serve_from_embedded` over `asset`, the embedded file lookup.
fn serve_assets(path: &str, asset: impl Fn(&str) -> Option<Cow<'static, [u8]>>) -> Response {
    // Try to serve the exact file; index.html is the fallback's, bootstrap injected (#104)
    if let Some(data) = asset(path).filter(|_| !names_the_index(path)) {
        let mime = mime_guess::from_path(path).first_or_octet_stream();
        return (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, mime.as_ref().to_string()),
                (header::CACHE_CONTROL, "public, max-age=3600".to_string()),
            ],
            data.to_vec(),
        )
            .into_response();
    }

    // SPA fallback: serve index.html for all unmatched routes, with bootstrap config
    if let Some(index) = asset("index.html") {
        return (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "text/html; charset=utf-8".to_string())],
            inject_bootstrap(&index),
        )
            .into_response();
    }

    placeholder_response()
}

/// True when `path` names the root's index.html (`index.html`, `./index.html`).
fn names_the_index(path: &str) -> bool {
    Path::new(path)
        .components()
        .filter(|c| !matches!(c, Component::CurDir))
        .eq([Component::Normal("index.html".as_ref())])
}

fn placeholder_response() -> Response {
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/html; charset=utf-8".to_string())],
        "<!DOCTYPE html><html><head><title>Gateway</title></head><body><h1>Gateway</h1><p>Web UI not built. Run the frontend build to populate dist/.</p></body></html>".to_string(),
    )
        .into_response()
}

/// Serve embedded registry files: registry.json, registry.schema.json, AGENT.md.
pub async fn registry_handler(uri: axum::http::Uri) -> Response {
    let name = uri.path().trim_start_matches("/registry/");

    match name {
        "registry.json" => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "application/json".to_string()),
                (header::CACHE_CONTROL, "public, max-age=3600".to_string()),
            ],
            Registry::registry_json().to_string(),
        )
            .into_response(),
        "registry.schema.json" => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "application/json".to_string()),
                (header::CACHE_CONTROL, "public, max-age=3600".to_string()),
            ],
            Registry::registry_schema_json().to_string(),
        )
            .into_response(),
        "AGENT.md" => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "text/markdown; charset=utf-8".to_string()),
                (header::CACHE_CONTROL, "public, max-age=3600".to_string()),
            ],
            Registry::agent_md().to_string(),
        )
            .into_response(),
        _ => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A throwaway web root with one real asset in it, plus a secret sitting
    /// next to the root that a `../` must never reach.
    struct Fixture {
        dir: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("gateway-spa-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(dir.join("root")).expect("root");
            std::fs::write(dir.join("root/app.js"), b"console.log(1)").expect("asset");
            std::fs::write(dir.join("root/index.html"), b"<html><head></head></html>")
                .expect("index");
            std::fs::write(dir.join("secret.txt"), b"SECRET").expect("secret");
            Self { dir }
        }

        fn root(&self) -> PathBuf {
            self.dir.join("root")
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    async fn body_of(response: Response) -> Vec<u8> {
        axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .expect("body")
            .to_vec()
    }

    /// The finding: `root.join(path)` on the raw request path let `..` walk out
    /// of WEB_ROOT and serve any file the gateway process could read.
    #[tokio::test]
    async fn a_path_that_escapes_the_web_root_is_rejected() {
        let fixture = Fixture::new();

        for path in [
            "../secret.txt",
            "../../etc/passwd",
            "assets/../../secret.txt",
            "/etc/passwd",
        ] {
            let response = serve_from_disk(&fixture.root(), path).await;
            assert_eq!(
                response.status(),
                StatusCode::BAD_REQUEST,
                "{path} must be rejected outright, not resolved"
            );
            let body = body_of(response).await;
            assert!(
                !body.windows(6).any(|w| w == b"SECRET"),
                "{path} must not serve anything from outside the root"
            );
        }
    }

    #[tokio::test]
    async fn a_normal_in_root_path_is_still_served() {
        let fixture = Fixture::new();

        let response = serve_from_disk(&fixture.root(), "app.js").await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(body_of(response).await, b"console.log(1)");
    }

    /// A path inside the root that simply is not there still falls back to
    /// index.html — that is SPA client-side routing, not an escape.
    #[tokio::test]
    async fn a_missing_in_root_path_still_falls_back_to_index() {
        let fixture = Fixture::new();

        let response = serve_from_disk(&fixture.root(), "dashboard/settings").await;
        assert_eq!(response.status(), StatusCode::OK);
        assert!(body_of(response).await.starts_with(b"<html>"));
    }

    /// A response's status, Content-Type and body.
    async fn parts_of(response: Response) -> (StatusCode, Option<axum::http::HeaderValue>, Vec<u8>) {
        let status = response.status();
        let content_type = response.headers().get(header::CONTENT_TYPE).cloned();
        (status, content_type, body_of(response).await)
    }

    /// Asking for the root's index.html by name is served what the SPA
    /// fallback serves, bootstrap included (#104); another file is served as is.
    #[tokio::test]
    async fn an_explicit_index_html_is_served_as_the_fallback_is() {
        init_bootstrap("");
        let fixture = Fixture::new();
        let fallback = parts_of(serve_from_disk(&fixture.root(), "dashboard/settings").await).await;
        assert!(String::from_utf8_lossy(&fallback.2).contains("window.__TACPLUS__="));

        for path in ["index.html", "./index.html"] {
            let explicit = parts_of(serve_from_disk(&fixture.root(), path).await).await;
            assert_eq!(explicit, fallback, "{path}: {}", String::from_utf8_lossy(&explicit.2));
        }
        assert_eq!(body_of(serve_from_disk(&fixture.root(), "app.js").await).await, b"console.log(1)");
    }

    /// The same for the embedded dist/ (#104), over assets given here.
    #[tokio::test]
    async fn an_explicit_embedded_index_html_is_served_as_the_fallback_is() {
        init_bootstrap("");
        let asset = |path: &str| match path {
            "index.html" => Some(Cow::Borrowed(&b"<html><head></head>embedded</html>"[..])),
            "app.js" => Some(Cow::Borrowed(&b"console.log(1)"[..])),
            _ => None,
        };
        let fallback = parts_of(serve_assets("dashboard/settings", asset)).await;
        assert!(String::from_utf8_lossy(&fallback.2).contains("window.__TACPLUS__="));

        let explicit = parts_of(serve_assets("index.html", asset)).await;
        assert_eq!(explicit, fallback, "{}", String::from_utf8_lossy(&explicit.2));
        let other = serve_assets("app.js", asset);
        assert_eq!(other.headers()[header::CACHE_CONTROL], "public, max-age=3600");
        assert_eq!(body_of(other).await, b"console.log(1)");
    }

    /// A symlink inside the root pointing out of it is the escape the component
    /// scan alone cannot see; only the canonicalized comparison catches it.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_symlink_out_of_the_web_root_is_rejected() {
        let fixture = Fixture::new();
        std::os::unix::fs::symlink(fixture.dir.join("secret.txt"), fixture.root().join("escape"))
            .expect("symlink");

        let response = serve_from_disk(&fixture.root(), "escape").await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_ne!(body_of(response).await, b"SECRET");
    }

    /// Two bundles, as in production: console and the customer web app, each
    /// with its own asset and its own index.html.
    struct Bundles {
        console: Fixture,
        app: Fixture,
    }

    impl Bundles {
        fn new() -> Self {
            let bundles = Self { console: Fixture::new(), app: Fixture::new() };
            std::fs::write(bundles.console.root().join("index.html"), b"<html><head></head>console</html>")
                .expect("console index");
            std::fs::write(bundles.app.root().join("index.html"), b"<html><head></head>app</html>")
                .expect("app index");
            std::fs::write(bundles.app.root().join("app.js"), b"app bundle").expect("app asset");
            bundles
        }

        fn config(&self) -> HashMap<String, PathBuf> {
            bundles_by_host(&[
                WebBundle {
                    hostname: "console.example.com".into(),
                    dir: self.console.root().display().to_string(),
                    ..Default::default()
                },
                WebBundle {
                    hostname: "App.Dev.Example.Com".into(),
                    dir: self.app.root().display().to_string(),
                    ..Default::default()
                },
            ])
        }
    }

    fn host(value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, value.parse().expect("host"));
        headers
    }

    async fn served(bundles: &Bundles, uri: &str, headers: HeaderMap) -> Vec<u8> {
        let response = serve(&bundles.config(), uri.parse().expect("uri"), &headers).await;
        assert_eq!(response.status(), StatusCode::OK, "{uri}");
        body_of(response).await
    }

    #[tokio::test]
    async fn each_hostname_is_served_its_own_bundle() {
        let bundles = Bundles::new();

        assert_eq!(served(&bundles, "/app.js", host("app.dev.example.com")).await, b"app bundle");
        assert_eq!(served(&bundles, "/app.js", host("console.example.com")).await, b"console.log(1)");
    }

    /// Browsers send the port when it is not the default, and DNS names are
    /// case-insensitive; neither may change which bundle is picked.
    #[tokio::test]
    async fn the_port_and_case_of_the_host_do_not_matter() {
        let bundles = Bundles::new();

        for value in ["app.dev.example.com:8443", "APP.DEV.EXAMPLE.COM", "App.Dev.Example.Com:443"] {
            assert_eq!(served(&bundles, "/app.js", host(value)).await, b"app bundle", "{value}");
        }
    }

    /// HTTP/2 has no Host header: the hostname arrives as `:authority`, which
    /// is the URI's authority by the time the handler sees it.
    #[tokio::test]
    async fn an_http2_authority_selects_the_bundle_without_a_host_header() {
        let bundles = Bundles::new();

        let body = served(&bundles, "https://app.dev.example.com:443/app.js", HeaderMap::new()).await;
        assert_eq!(body, b"app bundle");
    }

    /// Client-side routes fall back to the index.html of the bundle the host
    /// picked, not to some other bundle's.
    #[tokio::test]
    async fn the_spa_fallback_is_per_bundle() {
        let bundles = Bundles::new();

        let app = served(&bundles, "/dashboard/settings", host("app.dev.example.com")).await;
        assert!(app.ends_with(b"app</html>"), "{}", String::from_utf8_lossy(&app));
        let console = served(&bundles, "/dashboard/settings", host("console.example.com")).await;
        assert!(console.ends_with(b"console</html>"), "{}", String::from_utf8_lossy(&console));
    }

    /// A host with no bundle, or no host at all, is served exactly what it was
    /// served before bundles existed.
    #[tokio::test]
    async fn an_unknown_host_keeps_the_existing_behaviour() {
        let bundles = Bundles::new();
        let before = body_of(serve(&HashMap::new(), "/app.js".parse().unwrap(), &HeaderMap::new()).await).await;

        for headers in [host("app.example.com"), host("203.0.113.7:8443"), HeaderMap::new()] {
            let body = served(&bundles, "/app.js", headers).await;
            assert_eq!(body, before);
            assert_ne!(body, b"app bundle");
        }
    }

    /// The registry is mounted at `/registry/{file}`, which is the prefix
    /// `registry_handler` strips. Under the old prefixed mount it never
    /// matched and every file 404'd.
    #[tokio::test]
    async fn registry_files_resolve_under_the_root_mount() {
        let ok = registry_handler("/registry/registry.json".parse().unwrap()).await;
        assert_eq!(ok.status(), StatusCode::OK);
        let missing = registry_handler("/registry/nope.json".parse().unwrap()).await;
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    }
}
