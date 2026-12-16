// Copyright (c) 2026 Jody Scott
// SPDX-License-Identifier: Apache-2.0

use gateway_model::types::services::gateway::{redact_config, Config};

#[test]
fn gateway_view_hides_only_the_private_key() {
    let cfg = Config {
        external_cert_pem: "public-chain".into(),
        external_key_pem: "private-sentinel".into(),
        ..Default::default()
    };
    let view = redact_config(&cfg);
    assert_eq!(view.external_key_pem, "REDACTED");
    assert!(view.external_key_pem_redacted);
    assert_eq!(view.external_cert_pem, "public-chain");
    assert_eq!(cfg.external_key_pem, "private-sentinel");
    assert!(!cfg.external_key_pem_redacted);

    let empty = redact_config(&Config::default());
    assert!(empty.external_key_pem.is_empty());
    assert!(!empty.external_key_pem_redacted);
}
