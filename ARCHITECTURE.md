# Gateway Architecture

This document defines the target architecture for the Schematic gateway. It supersedes the current implementation described in `README.md`.

## Design Principles

1. **Every message is validated and authenticated.** The gateway deserializes every protobuf message (unary and streaming) into its typed form, runs validation, and checks auth. Corrupted types are rejected at the edge. Expired tokens are rejected immediately.
2. **No redundant auth layers.** Native gRPC, unary REST, and SSE REST auth/validation flow through `proxy_grpc`. W2S WebSocket messages are the exception: each JSON data frame carries its own token, so `rest_translation` validates and authorizes each frame before it enters the gRPC request body.
3. **No redundant serialization.** After validation, the gateway forwards the original bytes held in the receive buffer. It does not re-serialize the validated message.
4. **Two logical services, one process.** `proxy_grpc` and `rest_translation` are conceptually separate services co-located in one binary to avoid an extra network hop.

## Logical Layers

```
  REST clients ────┐
                   ├────► gateway :8443 (TLS, HTTP/2 + HTTP/1.1)
  gRPC clients ────┘
                          │
                          ▼
         ┌────────────────────────────────────────────────────────────┐
         │                        axum router                         │
         │                                                            │
         │   content-type: application/grpc ────────────► proxy_grpc  │
         │   /gateway.Mint/* ───────────────► tonic (native Mint)     │
         │   /{pkg}/{Svc}/{Rpc}, /.well-known/* ► rest_translation    │
         │   /* (GET/HEAD) ─────────────────► SPA                     │
         │                                                            │
         └──────────────┬───────────────────────────┬─────────────────┘
                        │                           │
                        ▼                           ▼
  ┌──────────────────────────────┐   ┌──────────────────────────────────┐
  │       rest_translation       │   │           proxy_grpc             │
  │                              │   │                                  │
  │   match route                │   │   extract gRPC frame             │
  │   JSON → proto (*_from_json) │   │   deserialize (*_from_bytes)     │
  │   frame as gRPC              ├──►│   validate type                  │
  │                              │   │   authenticate (every message)   │
  │   unary/SSE delegate auth    │   │   extract trace_id               │
  │   W2S prevalidates frames    │   │   forward original bytes ────────┼──► backend
  │                              │   │                                  │   services
  │   response:                  │   │   response:                      │
  │   proto → JSON (*_to_json)   │◄──┤   return response proto bytes    │◄── backend
  │   return to REST client      │   │                                  │   services
  │                              │   │                                  │
  └──────────────────────────────┘   └──────────────────────────────────┘

  ┌──────────────────────────────────────────────────────────────────────┐
  │                          infrastructure                              │
  │                                                                      │
  │   HealthWatcher ──── Resolver ──── TLS ──── GatewayAuth              │
  │                                                                      │
  └──────────────────────────────────────────────────────────────────────┘
```

### proxy_grpc

Handles all gRPC traffic, both from native gRPC clients and from `rest_translation`.

**Per-message processing (unary and streaming):**

1. **Extract gRPC frame** — Read the 5-byte gRPC header (1 byte compressed flag + 4 bytes big-endian message length), then read the protobuf payload bytes.
2. **Deserialize into typed message** — Using the tacplus-generated `*_from_bytes()` function for the RPC's request type (looked up from the ROUTES table via the gRPC method path).
3. **Validate** — Run proto validation on the typed message. Reject with `INVALID_ARGUMENT` if validation fails.
4. **Authenticate** — Extract the bearer token from the initial HEADERS `authorization` metadata. On every native gRPC message, check:
   - Token signature (via JWK cache)
   - Token expiry (`exp` claim)
   - Audience matches target service
   - Entitlements (for `Entitled` policy routes)

   If the token has expired, return `UNAUTHENTICATED` and close the stream. The client must reconnect with a fresh token. This is the standard gRPC behavior — auth metadata is sent once in the initial HEADERS frame and cannot be updated mid-stream.

   W2S WebSocket streams differ because each inbound data frame carries its own `authorization` value. The gateway validates and authorizes that token per message before forwarding the original protobuf frame to the backend.
5. **Extract trace_id** — If proto field 200 (`trace_id`) is non-empty, publish a `TraceEvent` for the gateway hop.
6. **Forward original bytes** — Write the original gRPC frame bytes (not re-serialized) to the resolved backend channel. The deserialized message from step 2 is discarded after validation.

**Streaming RPCs:**

For server-streaming and bidirectional-streaming RPCs, steps 1-6 are applied to **each message frame** as it arrives. The gateway does not buffer the entire stream — it processes frames one at a time as they are received from the client.

On the response path, frames from the backend are forwarded to the client without deserialization (the gateway trusts backend services).

**Service resolution:**

The target service is identified from the gRPC method path (e.g., `/sentinel.Dashboard/GetDashboard` -> service_id `sentinel`). The Resolver provides a tonic Channel to a healthy instance via round-robin selection from the HealthWatcher's endpoint map. SPIFFE path routing is used as a fallback when the service_id has no direct matches.

### rest_translation

Converts REST HTTP requests into gRPC messages, then delegates to `proxy_grpc`.

**Processing:**

**Routes at the origin root.** Every generated `http_path` (`/{package}/{Service}/{Rpc}`) and `rest_path` alias (`/.well-known/openid-configuration`, `/.well-known/jwks.json`) is registered as an exact axum route; there is no prefix and no catch-all. A request no route claims reaches the fallback: SPIFFE path routing first, then the SPA for `GET`/`HEAD`, and a JSON 404 for any other method. These first path segments are taken by the gateway itself, so no proto package may use them: `b`, `upload`, `realms`, `admin`, `registry`, `client`, `healthz`, `readyz`, `login`, `.well-known`.

**Request path:**

1. **Match route** — Look up the REST path in the tacplus-generated ROUTES table to find the corresponding gRPC method path and request type.
2. **Read HTTP body** — Buffer the JSON request body (or `{}` for GET requests).
3. **Convert JSON to proto** — Using the tacplus-generated `*_from_json()` function for the RPC's request type.
4. **Frame as gRPC** — Wrap the serialized proto bytes in a gRPC frame (5-byte header + payload).
5. **Delegate to proxy_grpc** — Pass the gRPC-framed request to `proxy_grpc` for validation, auth, and forwarding. The `authorization` header from the REST request is passed through as gRPC metadata.

**Response path:**

6. **Receive response bytes** — `proxy_grpc` returns the response protobuf message bytes from the backend.
7. **Convert proto to JSON** — Using the tacplus-generated `*_to_json()` function for the RPC's response type. No hand-written JSON — always use the generated typed helpers.
8. **Return JSON** — Send the JSON response to the REST client.

**Auth boundary.** Unary REST and SSE REST do not validate tokens, check entitlements, or verify message types in `rest_translation`; they delegate to `proxy_grpc`. W2S WebSocket requests validate JSON shape, proto constraints, target namespace, and token authorization per data frame in `rest_translation` because per-message WebSocket tokens cannot be represented as changing gRPC request metadata.

**Server-streaming REST (SSE):** For server-streaming RPCs accessed via REST, `rest_translation` returns a Server-Sent Events (SSE) stream. Each response frame from `proxy_grpc` is converted to JSON using the generated `*_to_json()` helper and sent as an SSE `data:` event. This is how the current `rest_dispatch::dispatch_stream()` works — it must be preserved in the new architecture.

SSE responses inspect backend gRPC trailers. A non-zero gRPC status becomes an SSE `error` event and terminates the stream.

**Bidirectional-streaming REST (WebSocket):** For bidi-streaming RPCs accessed via REST, `rest_translation` upgrades the HTTP connection to a WebSocket. Each client message is JSON, converted to proto via `*_from_json()`, framed as gRPC, and sent through `proxy_grpc`. Each response frame from `proxy_grpc` is converted back to JSON via `*_to_json()` and sent as a WebSocket text message.

Authenticated WebSocket data frames must use a `type=message` envelope with an `authorization` field. If validation, authorization, response serialization, or backend trailer status fails, the gateway sends an error frame and closes the socket.

### Mint (gateway-native service)

The `gateway.Mint` service remains a native tonic service, not proxied. It handles:

- `GetOpenIdConfig` — OIDC discovery (served locally)
- `ListJwks` — JWK set (served locally from kernel-watched keys)
- `TokenMint` — Proxied to kernel's MintService
- `X509Mint` — Proxied to kernel's MintService

Mint is routed before `proxy_grpc` in the axum layer stack (tonic routes take priority).

## Auth Model

### Token Lifecycle on Streams

gRPC sends auth metadata in the initial HEADERS frame only. There is no mechanism to refresh credentials mid-stream. The gateway handles this as follows:

- The bearer token from the initial HEADERS is cached for the lifetime of the stream.
- On **every message frame**, the gateway re-checks the token's `exp` claim against the current time.
- When the token expires, the gateway closes the stream with `UNAUTHENTICATED` (gRPC status code 16).
- The client obtains a fresh token and reconnects. This is standard gRPC client behavior — `CallCredentials` / per-RPC credentials handle this automatically.

A stream that must outlive its token rotates instead (make-before-break, tacplus#322; #26). Each streaming method `/<pkg>.<Svc>/<M>` has a sibling `/<pkg>.<Svc>Rotating/<M>` that the generated server serves, every method bidi of `rotation.Envelope{payload, last, session_id, cursor, fin}` (`sys/rotation.proto`). A logical stream is a session carried by one leg at a time. Each leg opens with a fresh token, and its first envelope names the session (or none, to open one). The sibling has no ROUTES entry: `src/rotation.rs` proxies it on the plain method's route.

- **The token** is checked on the headers by the plain method's policy, before anything is read. A missing, bad or expired token ends the leg at once with `UNAUTHENTICATED`, and so does the token's `exp`, even on an idle leg. Every later envelope re-checks the token, and its payload is validated as the plain method's request type. The payload bytes, which carry the message's `trace_id`, are forwarded unchanged.
- **An opening leg** is routed like any call to a platform service, by name. A method routed by a target-tenant field (#3) has no rotating sibling through the gateway: its opening envelope carries no request, so no tenant to route by, and the gateway answers `UNIMPLEMENTED`, so the client falls back to the plain method. The exception is a tenant-owned service's MCP session carrier (`Broker<Service>McpSession`), whose tenant is the caller token's `tid` (#15): its opening leg goes to that tenant's `<svc>-<tid>` instance, and each message's `McpRequest` is stamped with that tid, one naming another tenant ending the leg. The gateway reads the session id off the backend's first envelope and records it, bound to the instance it dialed and to the opening token's subject (kind, service or user, namespace, `tid`, delegate), before the client sees it.
- **A rotation** goes to the instance that issued its session, never to a fresh pick, and only when its token names the same subject. The id alone authorizes nothing: another subject's token is refused with `PERMISSION_DENIED`, an unknown or ended session with `UNAUTHENTICATED`, both with no description. An auth-disabled method has no subject, so nothing rotates onto it.
- **Pass-through:** both directions are proxied unchanged, including `UNIMPLEMENTED` from a backend without the sibling: the client then falls back to the plain method.
- **The session table** is in-process: a rotation opens on the same connection as the leg it replaces, so it reaches the same gateway. A session is forgotten when its last leg ends.

Both ends of this wire are tacplus' generated code, and `src/e2e_rotation_generated.rs` runs them through the gateway (#68): the generated Rust server of a fixture service (`tests/rotation`, two instances) and its generated TypeScript client, with 3 s tokens. A generated client sees `PERMISSION_DENIED` for another subject's rotation, as it would from the server directly, and `UNAUTHENTICATED` for a session the gateway does not hold, where the server would answer `PERMISSION_DENIED`. The client retries `UNAUTHENTICATED` once with a fresh token, so through the gateway that refusal costs one more token.

A W2S stream rotates on the same legs (#67, tacplus#323). The gateway opens them itself, as the sibling's client (`rotation::W2sLeg`), through the same `rotation::handle`, so the token check, routing by session id, same-subject admission and per-envelope validation are the ones above. It sends a leg's `last` once the session's next leg is admitted, and turns the backend's `last` into the W2S carrier's end of a leg. It sends a request's half-close as `fin` and keeps each leg's body open until the leg ends. The wire is in README.md, "W2S stream rotation".

- **SSE** opts in per request with `x-tacplus-session`. With `new` the request is carried on a new session, and the stream names it first (`event: session`). A rotation is a new request with the fresh token and the session id. The session holds the request, so a rotation's body is not read. Once its leg is admitted, the stream it replaces sends its `last`, and that stream ends with `event: last` after its leg's final event. A refused rotation is answered before any event: 401 with `grpc-status: 16` for an unknown or ended session or a bad token, 403 with `grpc-status: 7` for another subject's token, neither with a description. An SSE rotation is a new HTTP request, so it must reach the gateway that holds the session: the session table is per process (PROPOSALS.md, "The gateway's session table is per process").
- **WebSocket** rotates in place on its one socket. An authenticated stream is opened on the sibling. The client's `{"type":"rotate","authorization":…}` frame opens the next leg with that token, and the gateway answers with `{"type":"rotated"}` once the old leg has been read to its `last`, or with a `rotated` frame carrying `error` and `code` if the rotation was refused. A refused rotation leaves the stream on its current leg. The session id never leaves the gateway.
- **Fallback:** a backend without the sibling (`UNIMPLEMENTED`), a tenant-routed method, or an auth-disabled one (no subject) is served by the plain method, exactly as before. Its SSE stream sends no `event: session`, and its WebSocket refuses a `rotate` with `code` 12, so the client knows the stream does not rotate.

W2S WebSocket streams are message-tokened instead of header-tokened:

- The WebSocket channel may stay open across token rotations. On the rotating sibling the backend leg rotates with it (`rotate`, above); on the plain method the backend leg still ends at its start token's `exp`.
- Every authenticated data frame must carry a current bearer token in its `authorization` field.
- If the identity manager cannot provide a valid token for a message, the client must not send that message.
- Auth-disabled routes are exempt, but message constraints are still validated.

### Auth Policies

Auth policy is determined per-RPC from the tacplus-generated ROUTES table:

| Policy | Behavior |
|--------|----------|
| `NoAuth` | No token required. Message is still validated. |
| `AnyUser` | Token must be valid, not expired, audience matches target service, not a refresh token. |
| `Entitled` | `AnyUser` + entitlement check against the target service's profile cache. |

For routes not in the ROUTES table, the default policy is `Entitled` (most restrictive).

### Auth Target

The gateway checks `aud` (audience) against the **target service**, not "gateway". A token scoped to `sentinel` is valid for `/sentinel.Dashboard/GetDashboard` but not for `/eventbus.Trace/WatchTrace`. This is correct because the gateway is a transparent proxy — the client's intent is to call the backend service.

## Trace Pipeline

`gateway.Config.disable_trace_propagation` defaults to false. Set it to true
in the fleet UniConfig to refuse traced requests at the gateway. The generated
config watch applies changes to the next messages of open streams as well.
The gateway rejects trace query tokens and nonempty request trace IDs before
forwarding them, and suppresses gateway events even for responses completing
after disablement. Already queued events cannot be recalled. Untraced calls
continue normally. Kernel's `trace_roles` controls issuance and watches separately.

A unary call through `proxy_grpc` (gRPC, or REST translated to it) whose request carries a `trace_id` (proto field 200) is a traced hop at the edge:

1. Once the caller's token is verified, the gateway publishes an `EXTERNAL_REQUEST` `TraceEvent`: the `trace_id`, its `TraceRound`, and the verified caller's `tid` and compact subject (`peer`) by the generated `trace_caller`; both are empty for a caller with no verified token (a `NoAuth` route, e.g. a person's login hop), which a tenant's watch shows only as a marker.
2. When the call ends, an `EXTERNAL_RESPONSE` event: the same, plus the gRPC `status` (the backend's, from its trailers; the gateway's own refusal's, or `UNAVAILABLE` for an unreachable backend), `duration_ms` since the request arrived and, on failure, `error` (a code, never the backend's message).
3. Both go through `trace_publish::non_blocking` to the generated publisher (`ServiceManager::create_trace_publisher`, from gateway.proto's `TracePublisher` declaration): a bounded queue a background task drains to eventbus's ephemeral trace topic (`eventbus.TraceEventBus.trace_events`, tacplus-dev/eventbus#63) as the gateway. A full or stopped queue drops and counts the event, logged at most once a minute; a publish never fails or holds up the call.
4. Eventbus fans the events out to the `WatchTrace` streams of the trace, a tenant-scoped watch seeing a hop of another tenant (or of none) as a `CROSSED_CONTEXT` marker.

Streams carry their trace to the backend in every frame but publish no gateway event (PROPOSALS.md). gateway.Mint is served by its own tonic route, not `proxy_grpc`, and publishes no trace event.

### Entry point: `?trace_id=` (#101)

A REST or W2S request over HTTP may name a trace in the reserved query parameter `trace_id` (tacplus-dev/tacplus#265). It carries a **trace token**, never the bare id: a kernel-signed (EdDSA) JWS whose claims are exactly `aud` = `trace`, the 22-character base64url trace id in `trace_id`, `scope`, `requester`, `iat` and `exp` at most an hour later (kernel#113; a person's comes from `kernel.UserMint/MintTraceToken`). Possession is all attaching takes; watching needs a trace role too, and is eventbus's and kernel's check.

- **The edge** (`trace_param::strip`, the outermost layer) takes the parameter off every request's URI before anything routes, forwards (the IdP and blob proxies) or logs it, and marks every response `Referrer-Policy: no-referrer`.
- **The REST leg** verifies the token (`GatewayAuth::trace_of`, with the generated chassis's `verify_trace_token`, tacplus#265: a key of the kernel JWKS, EdDSA or ES256, exactly those claims, `aud`, the hour's cap, `exp`) and sets its trace id into field 200 of the request before it is routed: unary, SSE (rotating or not), each WebSocket frame, the Mint fronts.
- **Refused**, `400` / `INVALID_ARGUMENT`, naming `trace_id` and never repeating the value: a value that is not shaped like a token (or the parameter given twice), and a body whose field 200 names another trace. A token that does not verify is **dropped silently**: the request goes on untraced.

The console takes a `?trace_id=` link's token for its page (held in memory, never stored) and attaches it to every same-origin call (webapp-login's `traceFromLocation`, `attachTrace`); its trace icon (`mountTraceIcon`) requests a token and watches the trace, over a `TraceSource` the app wires to kernel's and eventbus's clients.

## Request Flow

### gRPC Client -> Backend Service

```
1. Client sends HTTP/2 request with content-type: application/grpc
2. axum detects gRPC content-type via middleware
3. Mint routes checked first (tonic router)
4. Non-Mint gRPC -> proxy_grpc
5. proxy_grpc: extract frame -> deserialize -> validate -> auth -> trace -> forward bytes
6. Backend response frames forwarded to client (no deserialization)
```

### REST Client -> Backend Service

```
1. Client sends HTTP/1.1 or HTTP/2 request to /{package}/{Service}/{Method}
2. rest_translation: match route -> read JSON body -> *_from_json() -> frame as gRPC
3. Delegate to proxy_grpc (same path as native gRPC)
4. proxy_grpc: extract frame -> deserialize -> validate -> auth -> trace -> forward bytes
5. proxy_grpc returns response proto bytes
6. rest_translation: *_to_json() -> return JSON to REST client
```

## Infrastructure

### HealthWatcher

Watches `ServiceHealthState.instances` from kernel via a streaming RPC. Maintains two in-memory indexes:

- `service_id -> [endpoints]` — for proto-defined service routing
- `spiffe_path -> [endpoints]` — for workload identity routing

### Resolver

Provides tonic `Channel` objects to healthy backends. Uses round-robin selection across healthy endpoints. All backend connections use mTLS with cluster CAs (bootstrap + dynamic from kernel CaState).

### TLS

- **Frontend**: The cert and key in the gateway's own config (`external_cert_pem` / `external_key_pem`, `EXTERNAL_TLS_MODE_CERT_CHAIN`, the only mode), put there by the deployment's pipeline. Hot-swapped for new handshakes whenever kernel's system-config refresh delivers a new pair, with no restart and no dropped connection; an expired cert or a key that is not its own is refused, at startup and on reload, and the current cert kept (`src/tls.rs`).
- **Backend**: mTLS using bootstrap CAs + dynamic CAs from kernel's `CaState`. All service certs have `SAN DNS:kernel` (from X509Mint).

## File Map (Target)

| File | Responsibility |
|------|---------------|
| `src/main.rs` | Server startup, TLS, router assembly |
| `src/proxy_grpc.rs` | gRPC proxy: frame extraction, typed deserialization, validation, auth, forwarding |
| `src/rest_translation.rs` | REST-to-gRPC conversion, delegates to proxy_grpc |
| `src/auth.rs` | Token verification, entitlement checks (used by proxy_grpc) |
| `src/rotation.rs` | Rotating streams (`<Svc>Rotating`): session-to-instance routing, same-subject admission |
| `src/health.rs` | HealthWatcher (kernel WatchInstances stream) |
| `src/resolver.rs` | Service endpoint resolution, channel dialing |
| `src/mint.rs` | gateway.Mint native tonic service |
| `src/spa.rs` | SPA static file serving |
| `src/registry.rs` | Registry.json serving |
| `src/tls.rs` | TLS config building |

## Changes from Current Implementation

| Current | Target |
|---------|--------|
| `grpc_proxy.rs` forwards raw bytes without deserialization | `proxy_grpc.rs` deserializes every frame for validation and auth |
| REST handler (`rest.rs`) has its own auth middleware | `rest_translation.rs` does no auth — delegates entirely to proxy_grpc |
| Streaming RPCs skip body processing | Streaming RPCs are processed frame-by-frame |
| `to_bytes()` buffers entire body for unary RPCs | Frame-by-frame extraction (works for both unary and streaming) |
| Auth checked once per request | Auth checked on every message frame (catches token expiry) |
| Trace extraction only for non-streaming unary RPCs | Trace extraction on every message frame |
| Duplicate auth code in rest.rs and grpc_proxy.rs | Single auth path in proxy_grpc |
