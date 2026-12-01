//! The app's Tauri-free modules, compiled on their own so `cargo test` can run them.

#[path = "../../src/native_build_rules.rs"]
pub mod native_build_rules;

#[path = "../../src/local_ai_stream_rules.rs"]
pub mod local_ai_stream_rules;

#[path = "../../src/addition_csp_rules.rs"]
pub mod addition_csp_rules;

#[path = "../../src/addition_sessions_rules.rs"]
pub mod addition_sessions_rules;

#[path = "../../src/sentinel_runner_rules.rs"]
pub mod sentinel_runner_rules;

#[path = "../../src/repair_rules.rs"]
pub mod repair_rules;

#[path = "../../src/aunlock_devices_rules.rs"]
pub mod aunlock_devices_rules;

#[path = "../../src/aunlock_recover_rules.rs"]
pub mod aunlock_recover_rules;

#[path = "../../src/tunnel_rules.rs"]
pub mod tunnel_rules;

#[path = "../../src/agency_rules.rs"]
pub mod agency_rules;

#[cfg(test)]
mod tunnel_hardening_tests {
    use super::tunnel_rules::*;

    #[test]
    fn http_head_rejects_cl_plus_te_smuggling_and_accepts_clean_chunked() {
        // RFC 9112 §6.3 smuggling attack: both Content-Length and Transfer-Encoding MUST be rejected
        let cl_te = b"POST /api/webhooks/stripe HTTP/1.1\r\nHost: shop.example.com\r\nContent-Length: 10\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n";
        assert!(parse_http_head(cl_te).is_err());

        // Reverse order TE + CL MUST also be rejected
        let te_cl = b"POST /api/webhooks/stripe HTTP/1.1\r\nTransfer-Encoding: chunked\r\nContent-Length: 0\r\n\r\n";
        assert!(parse_http_head(te_cl).is_err());

        // Unsupported transfer encoding / duplicate TE MUST be rejected
        let bad_te = b"POST /api/webhooks/stripe HTTP/1.1\r\nTransfer-Encoding: gzip, chunked\r\n\r\n";
        assert!(parse_http_head(bad_te).is_err());
        let dup_te = b"POST /api/webhooks/stripe HTTP/1.1\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n\r\n";
        assert!(parse_http_head(dup_te).is_err());

        // Non-digit Content-Length MUST be rejected
        let sign_cl = b"POST /api/stores/demo/checkout HTTP/1.1\r\nContent-Length: +12\r\n\r\n";
        assert!(parse_http_head(sign_cl).is_err());

        // Valid chunked request head MUST succeed with chunked == true
        let ok_chunked = b"POST /api/webhooks/stripe HTTP/1.1\r\nHost: shop.trycloudflare.com\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n";
        let head = parse_http_head(ok_chunked).unwrap();
        assert!(head.chunked);
        assert_eq!(head.content_length, 0);
    }

    #[test]
    fn chunked_decoder_handles_multi_chunk_extensions_trailers_and_rejects_malformed_or_oversize() {
        let wire = b"7;ext=1\r\n{\"id\":\"\r\n7\r\nevt_1\"}\r\n0\r\n\r\n";
        let decoded = decode_chunked_body(wire, 1024).unwrap();
        assert_eq!(
            decoded,
            ChunkDecodeState::Complete {
                body: b"{\"id\":\"evt_1\"}".to_vec(),
                consumed: wire.len(),
            }
        );

        // With trailer header
        let with_trailer = b"4\r\ntest\r\n0\r\nX-Check: 1\r\n\r\n";
        let decoded_t = decode_chunked_body(with_trailer, 1024).unwrap();
        assert_eq!(
            decoded_t,
            ChunkDecodeState::Complete {
                body: b"test".to_vec(),
                consumed: with_trailer.len(),
            }
        );

        // Incomplete chunk returns Incomplete
        let partial = b"5\r\nhel";
        assert_eq!(decode_chunked_body(partial, 1024).unwrap(), ChunkDecodeState::Incomplete);

        // Oversize chunk rejected immediately
        let huge = b"100000\r\nabcd\r\n0\r\n\r\n";
        assert!(decode_chunked_body(huge, 1024).is_err());

        // Missing CRLF after payload rejected
        let bad_crlf = b"4\r\ntestXX0\r\n\r\n";
        assert!(decode_chunked_body(bad_crlf, 1024).is_err());

        // Bad hex size rejected
        let bad_hex = b"ZZ\r\nab\r\n0\r\n\r\n";
        assert!(decode_chunked_body(bad_hex, 1024).is_err());
    }

    #[test]
    fn square_timestamp_freshness_enforces_300s_replay_window() {
        // 1970-01-01T00:00:00Z == 0
        assert_eq!(parse_rfc3339_utc_secs("1970-01-01T00:00:00Z"), Some(0));
        // 2026-11-27T02:00:00Z with offset +02:00 equals 2026-11-27T00:00:00Z
        let utc = parse_rfc3339_utc_secs("2026-11-27T00:00:00Z").unwrap();
        let plus2 = parse_rfc3339_utc_secs("2026-11-27T02:00:00.500+02:00").unwrap();
        assert_eq!(utc, plus2);

        // Fresh timestamp passes
        assert!(validate_square_event_freshness(Some("2026-11-27T00:00:00Z"), utc + 120).is_ok());
        // Absent timestamp passes (optional per spec)
        assert!(validate_square_event_freshness(None, utc + 9999).is_ok());
        // Stale > 300s rejected
        assert!(validate_square_event_freshness(Some("2026-11-27T00:00:00Z"), utc + 301).is_err());
        // Far future > 300s rejected
        assert!(validate_square_event_freshness(Some("2026-11-27T00:00:00Z"), utc - 301).is_err());
        // Malformed / non-ASCII UTF-8 timestamp rejected without panic
        assert!(validate_square_event_freshness(Some("not-a-timestamp"), utc).is_err());
        assert!(validate_square_event_freshness(Some("🚀🚀🚀🚀🚀🚀🚀🚀"), utc).is_err());
    }

    #[test]
    fn custom_public_url_and_host_header_reject_xss_and_poisoning() {
        assert_eq!(
            validate_custom_public_url("https://Shop.Example.COM/").unwrap(),
            "https://shop.example.com"
        );
        assert_eq!(validate_custom_public_url("").unwrap(), "");
        assert!(validate_custom_public_url("javascript:alert(1)").is_err());
        assert!(validate_custom_public_url("http://insecure.example.com").is_err());
        assert!(validate_custom_public_url("https://evil.com/steal?x=1").is_err());
        assert!(validate_custom_public_url("https://user@evil.com").is_err());
        assert!(validate_custom_public_url("//evil.com").is_err());

        assert_eq!(validate_host_header("127.0.0.1:8787").as_deref(), Some("127.0.0.1:8787"));
        assert_eq!(validate_host_header("shop.trycloudflare.com").as_deref(), Some("shop.trycloudflare.com"));
        assert_eq!(validate_host_header("evil.com/path"), None);
        assert_eq!(validate_host_header("evil.com@good.com"), None);
        assert_eq!(validate_host_header("evil.com\r\nX-Injected: 1"), None);
    }

    #[test]
    fn webhook_event_classifier_enforces_strict_paid_event_allowlist() {
        let now = parse_rfc3339_utc_secs("2026-11-27T00:00:00Z").unwrap();

        // Stripe paid checkout.session.completed -> MarkPaid
        let stripe_paid = serde_json::json!({
            "id": "evt_paid_1",
            "type": "checkout.session.completed",
            "data": { "object": { "client_reference_id": "ord_1", "payment_status": "paid", "amount_total": 8497 } }
        });
        assert_eq!(
            classify_webhook_event("stripe", &stripe_paid, now).unwrap(),
            WebhookEventAction::MarkPaid {
                event_id: "evt_paid_1".into(),
                matched_order_id: "ord_1".into(),
                amount_cents: Some(8497),
            }
        );

        // Stripe unpaid checkout.session.completed -> Ignore
        let stripe_unpaid = serde_json::json!({
            "id": "evt_unpaid_1",
            "type": "checkout.session.completed",
            "data": { "object": { "client_reference_id": "ord_1", "payment_status": "unpaid" } }
        });
        assert!(matches!(
            classify_webhook_event("stripe", &stripe_unpaid, now).unwrap(),
            WebhookEventAction::Ignore { .. }
        ));

        // Stripe expired / failed / refunded / dispute / charge.succeeded -> Ignore
        for bad_type in [
            "checkout.session.expired",
            "payment_intent.payment_failed",
            "charge.refunded",
            "charge.dispute.created",
            "charge.succeeded",
        ] {
            let evt = serde_json::json!({
                "id": format!("evt_{bad_type}"),
                "type": bad_type,
                "data": { "object": { "client_reference_id": "ord_1", "payment_status": "paid" } }
            });
            assert!(
                matches!(
                    classify_webhook_event("stripe", &evt, now).unwrap(),
                    WebhookEventAction::Ignore { .. }
                ),
                "Expected Stripe event {bad_type} to be ignored"
            );
        }

        // Square COMPLETED with fresh timestamp -> MarkPaid; PENDING -> Ignore; stale -> Err
        let sq_ok = serde_json::json!({
            "event_id": "sq_evt_1",
            "type": "payment.updated",
            "created_at": "2026-11-27T00:00:00Z",
            "data": { "object": { "payment": { "status": "COMPLETED", "reference_id": "ord_sq_1", "amount_money": { "amount": 5000 } } } }
        });
        assert!(matches!(
            classify_webhook_event("square", &sq_ok, now + 10).unwrap(),
            WebhookEventAction::MarkPaid { amount_cents: Some(5000), .. }
        ));
        assert!(classify_webhook_event("square", &sq_ok, now + 900).is_err());

        let sq_pending = serde_json::json!({
            "event_id": "sq_evt_2",
            "type": "payment.updated",
            "created_at": "2026-11-27T00:00:00Z",
            "data": { "object": { "payment": { "status": "PENDING", "reference_id": "ord_sq_1" } } }
        });
        assert!(matches!(
            classify_webhook_event("square", &sq_pending, now + 10).unwrap(),
            WebhookEventAction::Ignore { .. }
        ));

        // PayPal capture completed -> MarkPaid; denied -> Ignore
        let pp_ok = serde_json::json!({
            "id": "WH-PP-1",
            "event_type": "PAYMENT.CAPTURE.COMPLETED",
            "resource": { "custom_id": "ord_pp_1", "amount": { "value": "84.97" } }
        });
        assert_eq!(
            classify_webhook_event("paypal", &pp_ok, now).unwrap(),
            WebhookEventAction::MarkPaid {
                event_id: "WH-PP-1".into(),
                matched_order_id: "ord_pp_1".into(),
                amount_cents: Some(8497),
            }
        );
        let pp_bad = serde_json::json!({
            "id": "WH-PP-2",
            "event_type": "PAYMENT.CAPTURE.DENIED",
            "resource": { "custom_id": "ord_pp_1" }
        });
        assert!(matches!(
            classify_webhook_event("paypal", &pp_bad, now).unwrap(),
            WebhookEventAction::Ignore { .. }
        ));
    }

    #[test]
    fn head_routes_and_raw_bytes_hmac_work_cleanly() {
        assert_eq!(classify_tunnel_route("HEAD", "/health", "", None), TunnelRoute::Health);
        assert_eq!(
            classify_tunnel_route("HEAD", "/s/neon-drop", "", None),
            TunnelRoute::StorefrontHtml { slug: "neon-drop".into() }
        );

        let now = 1_795_500_000i64;
        let secret = "whsec_raw_bytes_test";
        let raw_bytes: &[u8] = &[0x7b, 0xff, 0xfe, 0x7d]; // invalid UTF-8 bytes
        let mut msg = format!("{now}.").into_bytes();
        msg.extend_from_slice(raw_bytes);
        let mac = hmac_sha256(secret.as_bytes(), &msg);
        let hdr = format!("t={now},v1={}", hex_encode(&mac));
        assert!(verify_stripe_signature_bytes(secret, raw_bytes, &hdr, now + 5).is_ok());
    }
}

#[cfg(test)]
mod agency_rules_tests {
    use super::agency_rules::*;
    use std::fs;

    #[test]
    fn channel_url_allows_known_hosts_and_normalizes_case() {
        for host in ALLOWED_CHANNEL_HOSTS {
            let url = format!("https://{}/v1/test?x=1", host.to_ascii_uppercase());
            assert_eq!(validate_channel_url(&url, false).unwrap(), *host);
        }
        assert_eq!(
            validate_channel_url("https://API.GITHUB.COM/users/octocat", false).unwrap(),
            "api.github.com"
        );
    }

    #[test]
    fn channel_url_rejects_scheme_userinfo_port_and_control_smuggling() {
        for bad in [
            "http://api.github.com/user",
            "HTTPS://api.github.com/user",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://",
            "https:///path",
            "https://user@api.github.com/user",
            "https://user:pass@api.github.com/user",
            "https://api.github.com:443/user",
            "https://api.github.com:8443/user",
            "https://api.github.com/user -K evil",
            "https://api.github.com/user\"evil",
            "https://api.github.com/user'evil",
            "https://api.github.com/user\\evil",
            "https://api.github.com/user\r\nX-Inject: 1",
            "https://api.github.com/user\0",
        ] {
            assert!(
                validate_channel_url(bad, true).is_err(),
                "expected smuggling/invalid URL to be rejected: {bad:?}"
            );
        }
    }

    #[test]
    fn channel_url_blocks_internal_localhost_and_arpa_hosts_even_with_custom_webhook() {
        for internal in [
            "https://localhost/hook",
            "https://LOCALHOST/hook",
            "https://sub.localhost/hook",
            "https://localhost.localdomain/hook",
            "https://host.localdomain/hook",
            "https://printer.local/hook",
            "https://metadata.google.internal/computeMetadata/v1/",
            "https://1.0.0.127.in-addr.arpa/hook",
            "https://localhost./hook",
            "https://api.github.com./hook",
        ] {
            assert!(
                validate_channel_url(internal, true).is_err(),
                "expected internal host to be blocked: {internal}"
            );
        }
    }

    #[test]
    fn channel_url_blocks_ipv4_ipv6_decimal_hex_and_octal_obfuscation() {
        for ip_like in [
            "https://127.0.0.1/hook",
            "https://10.0.0.1/hook",
            "https://172.16.0.1/hook",
            "https://192.168.1.1/hook",
            "https://169.254.169.254/latest/meta-data",
            "https://0.0.0.0/hook",
            "https://[::1]/hook",
            "https://[fe80::1]/hook",
            "https://2130706433/hook",
            "https://0x7f000001/hook",
            "https://0177.0.0.1/hook",
            "https://0x7f.0.0.1/hook",
            "https://0177.0000.0000.0001/hook",
            "https://127.1/hook",
        ] {
            assert!(
                validate_channel_url(ip_like, true).is_err(),
                "expected IP/obfuscated host to be blocked: {ip_like}"
            );
        }
    }

    #[test]
    fn channel_url_enforces_custom_webhook_flag_and_public_fqdn() {
        // Unknown host rejected when allow_custom_webhook is false
        assert!(validate_channel_url("https://hooks.example.com/events", false).is_err());
        assert!(validate_channel_url("https://api.github.com.evil.com/x", false).is_err());

        // Valid public FQDN accepted when allow_custom_webhook is true
        assert_eq!(
            validate_channel_url("https://Hooks.Example.COM/events", true).unwrap(),
            "hooks.example.com"
        );

        // Invalid FQDNs rejected even when allow_custom_webhook is true
        for bad_fqdn in [
            "https://intranet/hook",
            "https://bad..example.com/hook",
            "https://-bad.example.com/hook",
            "https://bad.example.123/hook",
            "https://bad.a/hook",
        ] {
            assert!(
                validate_channel_url(bad_fqdn, true).is_err(),
                "expected invalid FQDN to be rejected: {bad_fqdn}"
            );
        }
    }

    #[test]
    fn curl_config_rejects_forbidden_headers_and_crlf_injection() {
        for forbidden in [
            "Host",
            "cookie",
            "Set-Cookie",
            "Transfer-Encoding",
            "Content-Length",
            "Proxy-Authorization",
            "Proxy-Connection",
            "Connection",
            "Upgrade",
            "TE",
            "Forwarded",
            "X-Forwarded-For",
            "X-Forwarded-Host",
            "X-Forwarded-Proto",
            "Expect",
        ] {
            assert!(
                build_agency_curl_config(&[(forbidden.into(), "val".into())], None).is_err(),
                "expected forbidden header {forbidden} to be rejected"
            );
        }

        // Invalid names / values
        assert!(build_agency_curl_config(&[("Bad Name".into(), "1".into())], None).is_err());
        assert!(build_agency_curl_config(&[("".into(), "1".into())], None).is_err());
        assert!(build_agency_curl_config(&[("X-Api-Key".into(), "abc\r\nHost: evil".into())], None).is_err());
        assert!(build_agency_curl_config(&[("X-Api-Key".into(), "abc\0def".into())], None).is_err());
    }

    #[test]
    fn curl_config_rejects_at_body_and_oversize_and_quotes_cleanly() {
        assert!(build_agency_curl_config(&[], Some("@C:/Windows/win.ini")).is_err());
        assert!(build_agency_curl_config(&[], Some("bad\0body")).is_err());

        let too_big = "a".repeat(MAX_AGENCY_BODY_BYTES + 1);
        assert!(build_agency_curl_config(&[], Some(&too_big)).is_err());

        let cfg = build_agency_curl_config(
            &[
                ("Authorization".into(), "Bearer sec_123".into()),
                ("Content-Type".into(), "application/json".into()),
            ],
            Some("{\"msg\":\"hi\\n\\\"world\\\"\"}"),
        )
        .unwrap();
        assert!(cfg.contains("header = \"Authorization: Bearer sec_123\"\n"));
        assert!(cfg.contains("header = \"Content-Type: application/json\"\n"));
        assert!(cfg.contains("data-binary = \"{\\\"msg\\\":\\\"hi\\\\n\\\\\\\"world\\\\\\\"\\\"}\"\n"));
    }

    #[test]
    fn sha256_and_constant_time_hex_eq_enforce_exact_64_lowercase_hex() {
        let h = compute_sha256_hex(b"novaura-agency-test");
        assert_eq!(h.len(), 64);
        assert!(constant_time_hex_eq(&h, &h));

        let mut flipped = h.clone();
        let last = flipped.pop().unwrap();
        flipped.push(if last == '0' { '1' } else { '0' });
        assert!(!constant_time_hex_eq(&h, &flipped));
        assert!(!constant_time_hex_eq(&h, &h.to_ascii_uppercase()));
        assert!(!constant_time_hex_eq(&h, "deadbeef"));
        assert!(!constant_time_hex_eq(&"z".repeat(64), &"z".repeat(64)));
    }

    #[test]
    fn validate_test_drive_exe_path_enforces_sandbox_root_ext_and_sha256() {
        let slug = format!("agency_ut_{}", std::process::id());
        let root = std::env::temp_dir()
            .join("novaura-cybeni-native")
            .join(&slug);
        let outside_dir = std::env::temp_dir().join(format!("agency_outside_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside_dir);
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();

        let payload = b"MZ-dummy-native-binary";
        let expected_hash = compute_sha256_hex(payload);

        let valid_exe = root.join("app.exe");
        fs::write(&valid_exe, payload).unwrap();

        let outside_exe = outside_dir.join("evil.exe");
        fs::write(&outside_exe, payload).unwrap();

        let non_exe = root.join("script.bat");
        fs::write(&non_exe, payload).unwrap();

        // Happy path
        let resolved = validate_test_drive_exe_path(
            valid_exe.to_str().unwrap(),
            &slug,
            &expected_hash,
        )
        .unwrap();
        assert!(resolved.is_file());

        // Traversal / outside directory rejected
        let traversal_attempt = format!("{}/../../{}/evil.exe", root.display(), outside_dir.file_name().unwrap().to_string_lossy());
        assert!(validate_test_drive_exe_path(&traversal_attempt, &slug, &expected_hash).is_err());
        assert!(validate_test_drive_exe_path(outside_exe.to_str().unwrap(), &slug, &expected_hash).is_err());

        // Bad slugs rejected
        for bad_slug in ["", "../escape", "a/b", "a\\b", "-leading", ".hidden", "Bad$Slug", &"a".repeat(65)] {
            assert!(
                validate_test_drive_exe_path(valid_exe.to_str().unwrap(), bad_slug, &expected_hash).is_err(),
                "expected bad slug to be rejected: {bad_slug}"
            );
        }

        // Mixed-case native slug (matching native_build_rules::sanitize_slug) stays jailed & succeeds
        let mixed_slug = format!("MyApp_Test-{}", std::process::id());
        let mixed_root = std::env::temp_dir()
            .join("novaura-cybeni-native")
            .join(&mixed_slug);
        let _ = fs::remove_dir_all(&mixed_root);
        fs::create_dir_all(&mixed_root).unwrap();
        let mixed_exe = mixed_root.join("MyApp.exe");
        fs::write(&mixed_exe, payload).unwrap();
        assert!(
            validate_test_drive_exe_path(mixed_exe.to_str().unwrap(), &mixed_slug, &expected_hash).is_ok()
        );
        // Traversal out of mixed-case slug root still rejected
        assert!(
            validate_test_drive_exe_path(outside_exe.to_str().unwrap(), &mixed_slug, &expected_hash).is_err()
        );
        let _ = fs::remove_dir_all(&mixed_root);

        // Wrong extension rejected on Windows
        #[cfg(windows)]
        assert!(validate_test_drive_exe_path(non_exe.to_str().unwrap(), &slug, &expected_hash).is_err());

        // SHA-256 mismatch rejected
        let wrong_hash = "0".repeat(64);
        assert!(validate_test_drive_exe_path(valid_exe.to_str().unwrap(), &slug, &wrong_hash).is_err());
        assert!(validate_test_drive_exe_path(valid_exe.to_str().unwrap(), &slug, "short").is_err());

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside_dir);
    }

    #[test]
    fn test_drive_args_and_timeout_enforce_strict_bounds() {
        let ok_args: Vec<String> = (0..16).map(|i| format!("--arg-{i}")).collect();
        assert_eq!(sanitize_test_drive_args(&ok_args).unwrap().len(), 16);

        let too_many: Vec<String> = (0..17).map(|i| format!("--arg-{i}")).collect();
        assert!(sanitize_test_drive_args(&too_many).is_err());

        let too_long = vec!["x".repeat(257)];
        assert!(sanitize_test_drive_args(&too_long).is_err());

        let nul_arg = vec!["--flag=a\0b".to_string()];
        assert!(sanitize_test_drive_args(&nul_arg).is_err());

        assert_eq!(clamp_test_drive_timeout_ms(None), 8_000);
        assert_eq!(clamp_test_drive_timeout_ms(Some(0)), 500);
        assert_eq!(clamp_test_drive_timeout_ms(Some(499)), 500);
        assert_eq!(clamp_test_drive_timeout_ms(Some(12_345)), 12_345);
        assert_eq!(clamp_test_drive_timeout_ms(Some(999_999)), 30_000);
    }

    #[test]
    fn non_public_ip_classifier_blocks_private_cgnat_metadata_ula_and_v4_mapped_v6() {
        use std::net::IpAddr;

        for blocked in [
            "0.0.0.0",
            "0.10.0.1",
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "172.31.255.254",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "100.127.255.254",
            "224.0.0.1",
            "255.255.255.255",
            "198.18.0.1",
            "198.19.255.254",
            "240.0.0.1",
            "::",
            "::1",
            "fc00::1",
            "fd12:3456:789a::1",
            "fe80::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "::ffff:169.254.169.254",
            "::ffff:100.64.0.1",
        ] {
            let ip: IpAddr = blocked.parse().unwrap();
            assert!(is_non_public_ip(ip), "expected {blocked} to be classified non-public");
        }

        for public in [
            "1.1.1.1",
            "8.8.8.8",
            "100.128.0.1",
            "172.32.0.1",
            "140.82.112.4",
            "2606:4700:4700::1111",
            "::ffff:1.1.1.1",
        ] {
            let ip: IpAddr = public.parse().unwrap();
            assert!(!is_non_public_ip(ip), "expected {public} to be classified public");
        }
    }

    #[test]
    fn redact_url_secrets_scrubs_bot_tokens_and_query_params() {
        let tg = "curl error on https://api.telegram.org/bot123456789:AAF_secretTokenHere/sendMessage?chat_id=42&api_key=xyz";
        let redacted = redact_url_secrets(tg);
        assert!(!redacted.contains("123456789"));
        assert!(!redacted.contains("AAF_secretTokenHere"));
        assert!(!redacted.contains("api_key=xyz"));
        assert!(redacted.contains("/bot[REDACTED]/sendMessage?[REDACTED]"), "{redacted}");

        let clean = "Channel dispatch failed: TLS handshake timed out";
        assert_eq!(redact_url_secrets(clean), clean);
    }
}
