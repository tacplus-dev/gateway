# Local development builds only — not used in CI/CD.

TACPLUS := env_var_or_default("TACPLUS_BIN", "tacplus")
# The fleet whose merged protos (build/proto) the gates build the console
# against: fleet-seatrials 8f410de, its relock on kernel 61e8312 and oauth 7bc9ee7,
# whose oauth.proto carries Auth.MintBoundSignIn and CallbackResponse.binding_pending
# (oauth#67, kernel#26), the page's binding step (#19).
FLEET_REPO := "https://github.com/tacplus-dev/fleet-seatrials.git"
FLEET_COMMIT := "8f410de1202c27f86b2b9a8dd0df0bea067bc445"

default: generate

generate:
  #!/usr/bin/env bash
  set -euo pipefail
  {{TACPLUS}} build --tag latest

verify:
  {{TACPLUS}} verify

# What every change must pass: regenerate with the floor's compiler (generated
# code lives only in target/, so generation touching any file git sees is a
# failure), then build and test the gateway and webapp-login, and build the
# console against the fleet's merged protos (FLEET_COMMIT), and leave what the
# image COPYs beside the commit (release-context, then release-binaries, the
# binary for each platform of the image). The release builds are the only ones
# that trip main.rs's compile_error! should dev-bypass ever be on.
gates:
  #!/usr/bin/env bash
  set -euo pipefail
  # The release image runs as the fixed non-root UID/GID the operator's securityContext names (#29).
  user="$(grep -E '^USER ' Dockerfile | tail -n1 | awk '{print $2}' || true)"
  test "$user" = "65532:65532" || { echo "Dockerfile: the last USER must be 65532:65532, not '${user:-root}'" >&2; exit 1; }
  # Its stage takes the Debian fixes the base tag lags by weeks, from a dated snapshot, and fails the build below the floors (#38, #75, #107).
  stage="$(awk 'toupper($1) == "FROM" { s = "" } { s = s $0 "\n" } END { printf "%s", s }' Dockerfile)"
  for want in 'http://snapshot.debian.org/archive/' 'upgrade -y' 'zlib1g=1:1.3.dfsg+really1.3.1-1+deb13u1' 'libc6=2.41-12+deb13u6' 'libzstd1=1.5.7+dfsg-1+deb13u1' 'libssl3t64=3.5.10-1~deb13u1' 'openssl-provider-legacy=3.5.10-1~deb13u1'; do
    grep -qF -e "$want" <<<"$stage" || { echo "Dockerfile: the release stage's apt step must hold '$want' (#38, #75)" >&2; exit 1; }
  done
  # The image is built of the commit and what the gates build, for each of its
  # platforms (looper#287, #75): the binary the gates cross-build for each
  # (release-binaries), copied by TARGETARCH, the launcher by release and
  # sha256, never a binary built for one machine (target/release, a bin/ path
  # without ${TARGETARCH}). The launcher's probe is plaintext: HEALTH_PORT is
  # the chassis's plaintext health port, not the TLS 8443.
  for want in 'COPY bin/gateway-linux-${TARGETARCH} /usr/local/bin/gateway' 'ADD --chmod=0755 --checksum=sha256:${LAUNCHER_SHA256_amd64}' 'ADD --chmod=0755 --checksum=sha256:${LAUNCHER_SHA256_arm64}' 'COPY --from=launcher /launcher-${TARGETARCH}' 'HEALTH_PORT=8444'; do
    grep -qF -e "$want" Dockerfile || { echo "Dockerfile: must hold '$want' (#75)" >&2; exit 1; }
  done
  copies="$(awk '/^[[:space:]]*#/ { next } { l = l $0 } /\\[[:space:]]*$/ { sub(/\\[[:space:]]*$/, " ", l); next } { print l; l = "" }' Dockerfile | grep -E '^(COPY|ADD) ' | grep -vF -e '--from=' || true)"
  while read -r ins args; do
    read -ra w <<<"$args"
    ((${#w[@]} > 1)) || continue
    for a in "${w[@]:0:${#w[@]}-1}"; do
      [[ "$a" != --* && "$a" != *://* ]] || continue
      if [[ "$a" == *target/release* || "$a" == *launcher-linux* || ( "$a" =~ ^(\./)?bin/ && "$a" != *'${TARGETARCH}'* ) ]]; then
        echo "Dockerfile: $ins $a copies a binary from beside it, built for one machine (#75)" >&2; exit 1
      fi
    done
  done <<<"$copies"
  before="$(git status --porcelain)"
  {{TACPLUS}} build --tag latest
  if [[ "$(git status --porcelain)" != "$before" ]]; then
    echo "gates: generation changed files outside target/:" >&2
    git status --porcelain >&2
    exit 1
  fi
  cargo build --locked --all-targets
  cargo build --locked --release
  # Rotation through the gateway with a generated backend and client (#68):
  # e2e_rotation_generated runs the fixture this builds, and fails without it.
  "{{just_executable()}}" rotation-fixture
  GATEWAY_ROTATION_E2E=1 cargo test --locked
  (cd webapp-login && npm ci && npm test)
  # The console's model, generated against the fleet's merged protos, type-checks and builds (#2).
  # webapp/ is a tacplus project of its own, whose pin is the gateway's: they move together.
  cmp -s tacplus.lock webapp/tacplus.lock || { echo "webapp/tacplus.lock must be tacplus.lock: move both with \`tacplus pin\`" >&2; exit 1; }
  fleet="$(mktemp -d)"
  git -C "$fleet" init -q
  git -C "$fleet" fetch -q --depth 1 "{{FLEET_REPO}}" "{{FLEET_COMMIT}}"
  git -C "$fleet" checkout -q FETCH_HEAD
  (cd webapp && {{TACPLUS}} build --src "$fleet/build/proto" && npm ci)
  # A build's verdict quotes the log's last two lines: on a type error, the
  # first of tsc's is the line before just's own.
  log="$(mktemp)"
  (cd webapp && npm run build) > "$log" 2>&1 || { cat "$log"; echo "webapp: $(grep -c 'error TS' "$log") type error(s), the first: $(grep -m1 'error TS' "$log")" >&2; exit 1; }
  cat "$log"
  "{{just_executable()}}" release-context
  "{{just_executable()}}" release-binaries

# What the image COPYs beside the commit, as the gates leave it for a release's
# publish (looper#287, #75): the console they built as webapp-dist/, and a
# web-dist/ and clients/ holding only a README unless one was staged (the
# fleet builder stages the fleet's: a release of this repository serves no
# customer web app and offers no client downloads).
release-context:
  #!/usr/bin/env bash
  set -euo pipefail
  test -f webapp/dist/index.html || { echo "webapp/dist/index.html not found: build the console first (just gates)" >&2; exit 1; }
  rm -rf webapp-dist && cp -R webapp/dist webapp-dist
  for d in web-dist clients; do
    mkdir -p "$d"
    [[ -n "$(ls -A "$d")" ]] || echo "Nothing staged: this image's $d/ is empty (just release-context)." > "$d/README"
  done
  echo "release-context: webapp-dist/ ($(find webapp-dist -type f | wc -l) files), web-dist/ ($(find web-dist -type f | wc -l)), clients/ ($(find clients -type f | wc -l))"

# The binary the image ships, one per platform it is built for: the release
# pipeline builds linux/amd64 and linux/arm64 in one `docker buildx build` from
# what the gates built (looper#287, #75), so the gates cross-build both (static
# musl, with cargo-zigbuild and zig, which tacplus.lock's build image carries;
# the flags of the fleet gateway's `rust:` client recipe, tacplus#195) and put
# each where the Dockerfile COPYs it by TARGETARCH: bin/gateway-linux-<arch>,
# untracked.
release-binaries:
  #!/usr/bin/env bash
  set -euo pipefail
  mkdir -p bin
  for pair in amd64=x86_64-unknown-linux-musl arm64=aarch64-unknown-linux-musl; do
    arch="${pair%%=*}" triple="${pair#*=}"
    cargo zigbuild --release --locked --target "$triple"
    cp "target/$triple/release/gateway" "bin/gateway-linux-$arch"
  done

# The rotation fixture (tests/rotation, #68): tacplus' ViewerService generated
# as a Rust server (built as rotation-fixture-server, a workspace of its own)
# and as a TypeScript client (with the client script beside it), which
# src/e2e_rotation_generated.rs runs through the gateway. Its pin and its
# dependencies.yaml are the gateway's: they move together.
rotation-fixture:
  #!/usr/bin/env bash
  set -euo pipefail
  cmp -s tacplus.lock tests/rotation/tacplus.lock || { echo "tests/rotation/tacplus.lock must be tacplus.lock: move both with \`tacplus pin\`" >&2; exit 1; }
  cmp -s proto/dependencies.yaml tests/rotation/proto/dependencies.yaml || { echo "tests/rotation/proto/dependencies.yaml must be proto/dependencies.yaml" >&2; exit 1; }
  cd tests/rotation
  {{TACPLUS}} build --tag latest
  {{TACPLUS}} build --tag latest -c tacplus-typescript.yaml
  cargo build --locked --release --manifest-path server/Cargo.toml --target-dir ../../target/rotation-fixture
  cd target/typescript/model
  # The generated client's package carries no lockfile (tacplus' cross-test installs it the same way).
  npm install --no-audit --no-fund --loglevel=error
  npm run build
  cp ../../../rotation_client.mjs .

clean:
  rm -rf target bin

# Stage a built customer web app (its vite dist/) as web-dist/, which the image
# serves from /opt/tacplus/web, e.g. `just stage-web ../web/dist`.
stage-web dist:
  #!/usr/bin/env bash
  set -euo pipefail
  test -f "{{dist}}/index.html" || { echo "{{dist}}/index.html not found — build the web app first" >&2; exit 1; }
  rm -rf web-dist
  mkdir -p web-dist
  cp -R "{{dist}}/." web-dist/

# The gateway's own web console (webapp/, a tacplus TypeScript client) into
# webapp-dist/, which the image serves from /opt/tacplus/webapp. FLEET_PROTO
# is the fleet's merged tree the model generates against.
webapp fleet_proto:
  cd webapp && {{TACPLUS}} build --src "{{fleet_proto}}" && npm ci && npm run build
  rm -rf webapp-dist && cp -R webapp/dist webapp-dist

# The release image, as the fleet builder builds it (see Dockerfile): twice,
# from scratch, at the last commit's SOURCE_DATE_EPOCH with rewritten
# timestamps, failing unless both digests are the same. Needs the Dockerfile's
# inputs beside it: bin/gateway-linux-<arch> and webapp-dist/, web-dist/ and
# clients/ (`just gates` leaves them).
image:
  #!/usr/bin/env bash
  set -euo pipefail
  export SOURCE_DATE_EPOCH="$(git log -1 --format=%ct)"
  out="$(mktemp -d)"
  for i in 1 2; do
    docker buildx build --no-cache --build-arg SOURCE_DATE_EPOCH \
      --output "type=oci,dest=$out/image-$i.tar,rewrite-timestamp=true" \
      --metadata-file "$out/meta-$i.json" .
  done
  a="$(jq -r '."containerimage.digest"' "$out/meta-1.json")"
  b="$(jq -r '."containerimage.digest"' "$out/meta-2.json")"
  [[ "$a" == "$b" ]] || { echo "image: not reproducible: $a vs $b" >&2; exit 1; }
  echo "image: $a ($out/image-1.tar)"
