# Local development builds only — not used in CI/CD.

TACPLUS := env_var_or_default("TACPLUS_BIN", "tacplus")

default: generate

generate:
  #!/usr/bin/env bash
  set -euo pipefail
  {{TACPLUS}} build --tag latest

verify:
  {{TACPLUS}} verify

# What every change must pass: regenerate with the floor's compiler (generated
# code lives only in target/, so generation touching any file git sees is a
# failure), then build and test the gateway and webapp-login. The release
# build is the binary the image ships (target/release/gateway), and the only
# build that trips main.rs's compile_error! should dev-bypass ever be on.
gates:
  #!/usr/bin/env bash
  set -euo pipefail
  # The release images run as the fixed non-root UID/GID the operator's securityContext names (#29).
  for f in Dockerfile Dockerfile.cross; do
    user="$(grep -E '^USER ' "$f" | tail -n1 | awk '{print $2}' || true)"
    test "$user" = "65532:65532" || { echo "$f: the last USER must be 65532:65532, not '${user:-root}'" >&2; exit 1; }
    # Their stage takes the Debian fixes the base tag lags by weeks, from a dated snapshot, and fails the build below the floors (#38, #75).
    stage="$(awk 'toupper($1) == "FROM" { s = "" } { s = s $0 "\n" } END { printf "%s", s }' "$f")"
    for want in 'http://snapshot.debian.org/archive/' 'upgrade -y' 'zlib1g=1:1.3.dfsg+really1.3.1-1+deb13u1' 'libc6=2.41-12+deb13u5' 'libzstd1=1.5.7+dfsg-1+deb13u1'; do
      grep -qF -e "$want" <<<"$stage" || { echo "$f: the release stage's apt step must hold '$want' (#38, #75)" >&2; exit 1; }
    done
  done
  # The image is built of the commit and what the gates build, for each of its
  # platforms (looper#287, #75): the binary in a stage on the build image
  # tacplus.lock pins (move both together), the launcher by release and sha256,
  # never a binary beside the Dockerfile. The launcher's probe is plaintext:
  # HEALTH_PORT is the chassis's plaintext health port, not the TLS 8443.
  pin="$(awk '$1 == "build_image:" { print $2 }' tacplus.lock)"
  grep -qxF "FROM $pin AS build" Dockerfile || { echo "Dockerfile: the gateway's build stage must be 'FROM $pin AS build', tacplus.lock's build_image (#75)" >&2; exit 1; }
  for want in 'COPY --from=build /src/target/release/gateway' 'ADD --chmod=0755 --checksum=sha256:${LAUNCHER_SHA256_amd64}' 'ADD --chmod=0755 --checksum=sha256:${LAUNCHER_SHA256_arm64}' 'COPY --from=launcher /launcher-${TARGETARCH}' 'HEALTH_PORT=8444'; do
    grep -qF -e "$want" Dockerfile || { echo "Dockerfile: must hold '$want' (#75)" >&2; exit 1; }
  done
  if grep -vF -e '--from=' Dockerfile | grep -E '^COPY .*(target/release|launcher-linux)'; then echo "Dockerfile: copies a binary from beside it, built for one machine (#75)" >&2; exit 1; fi
  before="$(git status --porcelain)"
  {{TACPLUS}} build --tag latest
  if [[ "$(git status --porcelain)" != "$before" ]]; then
    echo "gates: generation changed files outside target/:" >&2
    git status --porcelain >&2
    exit 1
  fi
  cargo build --locked --all-targets
  cargo build --locked --release
  cargo test --locked
  (cd webapp-login && npm ci && npm test)
  "{{just_executable()}}" release-context

# What the image COPYs beside the commit, as the gates leave it for a release's
# publish (looper#287, #75): webapp-dist/, web-dist/ and clients/ as staged
# (the fleet builder stages the fleet's; `just webapp`, `just stage-web`), each
# holding only a README when nothing was: this line's gates build no console,
# so its release serves no webapp of its own, no customer web app and offers no
# client downloads.
release-context:
  #!/usr/bin/env bash
  set -euo pipefail
  for d in webapp-dist web-dist clients; do
    mkdir -p "$d"
    [[ -n "$(ls -A "$d")" ]] || echo "Nothing staged: this image's $d/ is empty (just release-context)." > "$d/README"
  done
  echo "release-context: webapp-dist/ ($(find webapp-dist -type f | wc -l) files), web-dist/ ($(find web-dist -type f | wc -l)), clients/ ($(find clients -type f | wc -l))"

clean:
  rm -rf target

# Stage a built customer web app (its vite dist/) as web-dist/, which the image
# serves from /opt/schematic/web, e.g. `just stage-web ../web/dist`.
stage-web dist:
  #!/usr/bin/env bash
  set -euo pipefail
  test -f "{{dist}}/index.html" || { echo "{{dist}}/index.html not found — build the web app first" >&2; exit 1; }
  rm -rf web-dist
  mkdir -p web-dist
  cp -R "{{dist}}/." web-dist/

# The gateway's own web console (webapp/, a tacplus TypeScript client) into
# webapp-dist/, which the image serves from /opt/schematic/webapp. FLEET_PROTO
# is the fleet's merged tree the model generates against.
webapp fleet_proto:
  cd webapp && tacplus build --src "{{fleet_proto}}" && npm ci && npm run build
  rm -rf webapp-dist && cp -R webapp/dist webapp-dist
