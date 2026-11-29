# Gateway

Gateway is the edge proxy of a tacplus fleet. All external traffic
enters the cluster through gateway, which routes REST and gRPC requests to
backend services, serves OIDC discovery and JWKS endpoints, handles token
minting delegation to kernel, and provides SPIFFE-based workload routing.

## Architecture

```
                          ┌──────────────────────────────────────────┐
                          │               gateway                    │
                          │                                          │
  clients ──► HTTPS ──►   │  axum server (HTTP/1.1 + HTTP/2 + H3)   │
                          │    ├── REST handler (/{pkg}/{Svc}/{Rpc}) │
                          │    │     ├── ROUTES table dispatch       │
                          │    │     ├── SPIFFE path routing         │
                          │    │     └── Mint (OIDC, JWKS, tokens)   │
                          │    ├── gRPC proxy (application/grpc)     │
                          │    │     ├── service_id lookup           │
                          │    │     └── SPIFFE fallback             │
                          │    └── SPA / static file serving         │
                          │                                          │
                          │  HealthWatcher (kernel WatchInstances)   │
                          │    ├── service_id → endpoints            │
                          │    └── spiffe_path → endpoints           │
                          │                                          │
                          │  Resolver (round-robin channel dial)     │
                          └──────────────────────────────────────────┘
```

Gateway watches `ServiceHealthState.instances` from kernel to maintain a live
map of healthy service endpoints. Incoming requests are routed by matching
the gRPC method path or REST path against the tacplus-generated `ROUTES` table.
Requests not in the table fall back to SPIFFE path routing.

## Routing

**REST**: Requests to `/{package}/{Service}/{Method}` are matched against the
proto-generated `ROUTES` table; each generated path is registered as an exact
route at the origin root. The handler deserializes JSON, dispatches via
gRPC to the backend service, and returns JSON. Server-streaming RPCs are
supported via `dispatch_stream`.

**W2S stream rotation** (#67): a W2S stream outlives its token by rotating
make-before-break on the backend's `<pkg>.<Svc>Rotating` sibling (tacplus#322),
as a native gRPC stream does. The gateway carries the legs, and a backend
without the sibling is served by the plain method, as before.

- *SSE (server-streaming).* Send `x-tacplus-session: new` with the request to
  open a session. The stream's first event is `event: session`, whose data is
  the session id, then the data events. To rotate (at about 75% of the token's
  lifetime), send a new request to the same path with the fresh token and
  `x-tacplus-session: <id>`. Its body is ignored, because the session holds
  the request. The new stream starts with the same `event: session`. The old
  stream ends with `event: last` (data: the id) after its final data event.
  Read the old stream to `last`, then the new one: nothing is lost, duplicated
  or reordered. A refused rotation is answered before any event, with the REST
  error body `{"error":"","code":N}` and a `grpc-status` header: 401/16 for an
  unknown or ended session (or a bad token), 403/7 for another subject's token.
  If the first response has no `event: session`, the stream does not rotate
  and ends at its token's `exp`. The rotation request must reach the same
  gateway replica.
- *WebSocket (client-streaming, bidi).* Nothing changes until the token runs
  low. Then send `{"type":"rotate","authorization":"Bearer <new>"}` on the
  same socket and carry the new token on the data frames from then on. The
  gateway answers `{"type":"rotated"}` when the new token is the one in force.
  A refused rotation is answered `{"type":"rotated","error":"…","code":N}`
  (`7` another subject, `16` a bad token, `12` a stream that does not rotate),
  and the stream goes on, to its current token's `exp`.

**gRPC proxy**: Requests with `content-type: application/grpc` are forwarded
as raw HTTP/2 frames without deserializing the protobuf body. The target
service is extracted from the gRPC method path (`/package.Service/Method`).

**SPIFFE path routing**: For paths not in the ROUTES table, gateway strips the
leading `/` and uses the remaining path as a SPIFFE service path for endpoint
resolution. Exact match only — no hierarchical fallback. Paths that match no
SPIFFE service either serve the SPA (`GET`/`HEAD`) or return a JSON 404.

**Fleet contributions (`/-/`)**: what the fleet's services contribute to their
gateway (tacplus `docs/USER.md`, "Contributing to the gateway"), written by the
fleet builder beside the gateway's own webapp. No proto route can be under `/-/`
(no proto identifier starts with `-`), and any other path under it is a 404,
never the SPA.

| Path | Serves | From |
|---|---|---|
| `/-/apps/<service>/` | the service's webapp module; an unknown path under it is that module's `index.html` | `WEB_ROOT/-/apps/<service>/` |
| `/-/apps.json` | the index, `[{service, title, version, path}]` sorted by service (`[]` when absent); the signed-in page lists the modules from it | `WEB_ROOT/-/apps.json` |
| `/-/clients/<service>/<client>/<os>/<arch>` | a client binary, to any signed-in user (AnyUser), like `/client/<os>/<arch>` | `/opt/tacplus/clients/<service>/<client>/<client>-<os>-<arch>[.exe]` |

Targets are linux/amd64, linux/arm64, windows/amd64 and darwin/arm64. Every
`index.html` the gateway serves, its own and each module's, carries the
bootstrap object `window.__TACPLUS__` (`{gatewayUrl}`); a module shares the
session through the origin. The gateway's own client is served at
`/client/<os>/<arch>` from `/opt/tacplus/clients/gateway-<os>-<arch>[.exe]`.

## RPCs

### gateway.Mint

| RPC | Description |
|-----|-------------|
| `GetOpenIdConfig` | OIDC discovery document (served locally) |
| `ListJwks` | JSON Web Key Set (served locally from kernel-watched keys) |
| `TokenMint` | Proxied to kernel's MintService |
| `X509Mint` | Proxied to kernel's MintService |

## Configuration

| Field | Default | Description |
|-------|---------|-------------|
| `health_poll_interval_seconds` | 5 | Interval for health endpoint polling |
| `enable_http` | true | Enable HTTP/1.1 + HTTP/2 listener |
| `enable_http3` | true | Enable QUIC/HTTP3 listener |
| `enable_grpc` | true | Enable gRPC proxy |
| `tcp_listener` | 0.0.0.0:8443 | TCP bind address |
| `quic_listener` | 0.0.0.0:8443 | QUIC bind address |

## Key Files

- `src/main.rs` — Server startup, TLS config, axum router assembly
- `src/rest.rs` — REST-to-gRPC dispatch handler and auth middleware
- `src/grpc_proxy.rs` — Raw gRPC byte-level proxy
- `src/health.rs` — HealthWatcher (kernel WatchInstances stream consumer)
- `src/resolver.rs` — Service endpoint resolution and channel dialing
- `src/spa.rs` — Single-page application static file serving
- `src/contributions.rs` — The fleet's contributed modules, their index and clients under `/-/`
- `src/client_download.rs` — Authenticated client downloads
- `src/registry.rs` — Registry.json serving

## Build

```bash
just        # generate + compile
just gates  # generate (checks it writes only target/), build (debug and release), test, stage the image's webapp-dist/, web-dist/, clients/
just clean  # remove build artifacts
just image  # the release image, built twice reproducibly (SOURCE_DATE_EPOCH, rewrite-timestamp), digests compared
```

## Releasing

Releases are tags `vMAJOR.MINOR.PATCH` on main (on a `release/MAJOR.MINOR` branch for a patch to an older
line). The project stays on `0.x` until SeaBeam's launch; on `0.x` a minor may break and a patch never does.
A fix merged to main is released as a patch, a feature as a minor. Fleets pin the release line
`MAJOR.MINOR` (tacplus-dev/tacplus#180).

To cut a release, push an annotated tag:

```bash
git tag -a v0.1.3 -m "gateway 0.1.3: <what changed>" <commit>
git push origin v0.1.3
```

The tag goes on a commit whose build is green (the build pipeline: a merge train's green main, or
`repo-looper --build` of it), and the tag's message says what changed and names that build. The tag starts
`.github/workflows/release.yml`, which creates the GitHub release: the commits since the previous release are
its notes (`ci/release-notes.sh`), and it is marked Latest only when it is the highest release
(`ci/release-latest.sh`), so a patch on an older line never takes Latest. It publishes no image: the gateway's
image is built per fleet, by the fleet builder, from the tag, against the fleet's own contracts and webapp
(tacplus-dev/roadmap decisions/gateway-per-fleet-2026-10-27.md).

A tag pushed without the workflow (v0.1.0, say) is released by running the workflow by hand on `main`:
`gh workflow run release.yml -f version=v0.1.0 -f publish=true`. Without `publish` it is a dry run: it prints
the notes and the Latest flag the release would get, and creates nothing. Neither mode makes or moves a tag.
The rules are tested by `tests/release.rs`.

## Proto

[`services/gateway.proto`](../../proto/services/gateway.proto)
