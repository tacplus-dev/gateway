//! The release builds `Dockerfile` for linux/amd64 and linux/arm64 in one `docker buildx build`, from the commit
//! and what its gates built (tacplus-dev/looper's publish, looper#287, #75): a binary the gates built for their
//! runner's machine alone, copied by a path that is not per platform, would ship in the other platform's image too
//! and not run there, and the release refuses it. So the gates cross-build both platforms' static binaries with
//! cargo-zigbuild (justfile: release-binaries) to bin/gateway-linux-<arch>, and the image copies its platform's by
//! `${TARGETARCH}`, building nothing itself (no stage compiles the gateway under emulation).

use std::path::Path;

fn read(name: &str) -> String {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(name);
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

/// The Dockerfile's instructions, one per entry: comments and blank lines dropped, continuations joined.
fn instructions() -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for line in read("Dockerfile").lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        match t.strip_suffix('\\') {
            Some(part) => {
                cur.push_str(part.trim_end());
                cur.push(' ');
            }
            None => {
                cur.push_str(t);
                out.push(std::mem::take(&mut cur));
            }
        }
    }
    out
}

#[test]
fn copies_its_platforms_binary_by_targetarch() {
    let all = instructions();
    // Everything the image takes from its build context: its platform's binary and the gates' (or the fleet
    // builder's) web and client trees.
    let context: Vec<&String> = all
        .iter()
        .filter(|i| i.starts_with("COPY ") || i.starts_with("ADD "))
        .filter(|i| !i.contains("--from=") && !i.contains("://"))
        .collect();
    assert_eq!(
        context,
        [
            "COPY bin/gateway-linux-${TARGETARCH} /usr/local/bin/gateway",
            "COPY webapp-dist/ /opt/tacplus/webapp/",
            "COPY web-dist/ /opt/tacplus/web/",
            "COPY clients/ /opt/tacplus/clients/",
        ],
        "the image copies from its context only its platform's binary and the web and client trees: {all:#?}"
    );
    let arg = all.iter().position(|i| i == "ARG TARGETARCH");
    let copy = all.iter().position(|i| i.starts_with("COPY bin/gateway-linux-"));
    let last_from = all.iter().rposition(|i| i.starts_with("FROM "));
    assert!(arg > last_from && arg < copy, "ARG TARGETARCH in the last stage before the binary's COPY: {all:#?}");
    // The binary comes from the gates, never from a stage that compiles it (under QEMU for the other platform).
    let gateway: Vec<&String> = all.iter().filter(|i| i.contains("/usr/local/bin/gateway")).collect();
    assert_eq!(gateway, [context[0]], "the image's gateway is not the gates' binary: {all:#?}");
    assert!(!all.iter().any(|i| i.starts_with("RUN ") && i.contains("cargo")), "a stage builds the gateway: {all:#?}");
}

/// The gates build what the image copies: both platforms' static binaries, each put at the path the Dockerfile
/// reads for its TARGETARCH.
#[test]
fn the_gates_build_the_binary_for_both_platforms() {
    let justfile = read("justfile");
    let recipe = |name: &str| {
        justfile
            .split_once(&format!("\n{name}:"))
            .map(|(_, r)| r.split("\n\n").next().unwrap().to_string())
            .unwrap_or_else(|| panic!("no {name} recipe in {justfile}"))
    };
    let gates = recipe("gates");
    assert!(gates.contains("set -euo pipefail"), "a failed build must fail the gates: {gates}");
    assert_eq!(
        gates.lines().last().map(str::trim),
        Some(r#""{{just_executable()}}" release-binaries"#),
        "the gates do not end by building the binaries: {gates}"
    );
    let binaries = recipe("release-binaries");
    assert!(binaries.contains("set -euo pipefail"), "a failed build must fail the gates: {binaries}");
    assert!(binaries.contains("cargo zigbuild --release --locked --target \"$triple\""), "{binaries}");
    for (arch, triple) in [("amd64", "x86_64-unknown-linux-musl"), ("arm64", "aarch64-unknown-linux-musl")] {
        assert!(binaries.contains(&format!("{arch}={triple}")), "no {arch} build for {triple}: {binaries}");
    }
    assert!(binaries.contains(r#"cp "target/$triple/release/gateway" "bin/gateway-linux-$arch""#), "{binaries}");
    // The binaries are the gates' outputs, never committed, and reach the image's build context.
    assert!(read(".gitignore").lines().any(|l| matches!(l.trim(), "bin/" | "/bin/")), "bin/ is not ignored");
    for l in read(".dockerignore").lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')) {
        let pattern = l.trim_start_matches('/');
        assert!(
            !(pattern.starts_with("bin") || pattern.starts_with('*') || pattern == "."),
            "{l} keeps the binaries out of the build context"
        );
    }
}
