# Local development builds only — not used in CI/CD.

TACPLUS := env_var_or_default("TACPLUS_BIN", "tacplus")
# The fleet whose merged protos (build/proto) the gates build the console
# against: tacplus-dev/fleet-seatrials, at its relock to 2.6 (fleet-seatrials#1).
FLEET_REPO := "https://github.com/tacplus-dev/fleet-seatrials.git"
FLEET_COMMIT := "4730899829a799ac107970ba511a0177c25d6492"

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
# console against the fleet's merged protos (FLEET_COMMIT). The release
# build is the binary the image ships (target/release/gateway), and the only
# build that trips main.rs's compile_error! should dev-bypass ever be on.
gates:
  #!/usr/bin/env bash
  set -euo pipefail
  # The release image runs as the fixed non-root UID/GID the operator's securityContext names (#29).
  user="$(grep -E '^USER ' Dockerfile | tail -n1 | awk '{print $2}' || true)"
  test "$user" = "65532:65532" || { echo "Dockerfile: the last USER must be 65532:65532, not '${user:-root}'" >&2; exit 1; }
  # Its stage takes the Debian fixes the base tag lags by weeks, from a dated snapshot, and fails the build below the floors (#38, #75).
  stage="$(awk 'toupper($1) == "FROM" { s = "" } { s = s $0 "\n" } END { printf "%s", s }' Dockerfile)"
  for want in 'http://snapshot.debian.org/archive/' 'upgrade -y' 'zlib1g=1:1.3.dfsg+really1.3.1-1+deb13u1' 'libc6=2.41-12+deb13u5' 'libzstd1=1.5.7+dfsg-1+deb13u1'; do
    grep -qF -e "$want" <<<"$stage" || { echo "Dockerfile: the release stage's apt step must hold '$want' (#38, #75)" >&2; exit 1; }
  done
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

clean:
  rm -rf target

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
# inputs beside it (target/release/gateway, webapp-dist/, web-dist/, clients/,
# launcher-linux-<arch>).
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
