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
        // Stripe paid checkout.session.completed -> MarkPaid
        let stripe_paid = serde_json::json!({
            "id": "evt_paid_1",
            "type": "checkout.session.completed",
            "data": { "object": { "client_reference_id": "ord_1", "payment_status": "paid", "amount_total": 8497 } }
        });
        assert_eq!(
            classify_webhook_event("stripe", &stripe_paid).unwrap(),
            WebhookEventAction::MarkPaid {
                event_id: "evt_paid_1".into(),
                matched_order_id: "ord_1".into(),
                gateway_ref: String::new(),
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
            classify_webhook_event("stripe", &stripe_unpaid).unwrap(),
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
                    classify_webhook_event("stripe", &evt).unwrap(),
                    WebhookEventAction::Ignore { .. }
                ),
                "Expected Stripe event {bad_type} to be ignored"
            );
        }

        // Square COMPLETED -> MarkPaid (whatever its age: Square retries keep created_at); PENDING -> Ignore
        let sq_ok = serde_json::json!({
            "event_id": "sq_evt_1",
            "type": "payment.updated",
            "created_at": "2026-11-27T00:00:00Z",
            "data": { "object": { "payment": { "status": "COMPLETED", "reference_id": "ord_sq_1", "amount_money": { "amount": 5000 } } } }
        });
        assert!(matches!(
            classify_webhook_event("square", &sq_ok).unwrap(),
            WebhookEventAction::MarkPaid { amount_cents: Some(5000), .. }
        ));

        let sq_pending = serde_json::json!({
            "event_id": "sq_evt_2",
            "type": "payment.updated",
            "created_at": "2026-11-27T00:00:00Z",
            "data": { "object": { "payment": { "status": "PENDING", "reference_id": "ord_sq_1" } } }
        });
        assert!(matches!(
            classify_webhook_event("square", &sq_pending).unwrap(),
            WebhookEventAction::Ignore { .. }
        ));

        // M1: PayPal is not a live rail until it is really implemented: its events are refused.
        let pp_ok = serde_json::json!({
            "id": "WH-PP-1",
            "event_type": "PAYMENT.CAPTURE.COMPLETED",
            "resource": { "custom_id": "ord_pp_1", "amount": { "value": "84.97" } }
        });
        assert!(classify_webhook_event("paypal", &pp_ok).is_err());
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

/// Pillar 3 fix wave (2026-11-27 re-verification): N1, M2, I4, I1/N3, I2/N2, M3, M1.
#[cfg(test)]
mod tunnel_fix_wave_tests {
    use super::tunnel_rules::*;

    fn square_completed(created_at: &str) -> serde_json::Value {
        serde_json::json!({
            "event_id": "sq_evt_retry_1",
            "type": "payment.updated",
            "created_at": created_at,
            "data": { "object": { "payment": {
                "status": "COMPLETED",
                "reference_id": "ord_live_1_1",
                "amount_money": { "amount": 5499 }
            } } }
        })
    }

    #[test]
    fn n1_square_retries_of_old_events_are_accepted_for_72h_plus() {
        // Square redelivers failed webhooks for up to 72 h with the ORIGINAL created_at, so the
        // classifier must not look at the event's age at all (signature + event-id dedup stop
        // replays). Ages here are relative to a fixed "now" that the classifier no longer takes.
        for created_at in [
            "2026-11-27T00:00:00Z",      // fresh
            "2026-11-26T23:50:00Z",      // 10 min old (the reviewer's live repro)
            "2026-11-24T01:00:00Z",      // ~71 h old
            "2026-11-23T23:59:00Z",      // just over 72 h old
            "not-a-timestamp",           // never parsed
        ] {
            let evt = square_completed(created_at);
            let action = classify_webhook_event("square", &evt);
            assert!(
                matches!(action, Ok(WebhookEventAction::MarkPaid { amount_cents: Some(5499), .. })),
                "signed Square COMPLETED event created_at={created_at} must be accepted, got {action:?}"
            );
        }
    }

    #[test]
    fn n1_replay_after_dedup_eviction_never_changes_a_paid_order() {
        // Already paid: a replayed (or second) paid event changes nothing, whatever its amount.
        assert_eq!(decide_mark_paid(PAID_ORDER_STATUS, 5499, Some(5499)), MarkPaidDecision::AlreadyPaid);
        assert_eq!(decide_mark_paid(PAID_ORDER_STATUS, 5499, Some(1)), MarkPaidDecision::AlreadyPaid);
        assert_eq!(decide_mark_paid(PAID_ORDER_STATUS, 5499, None), MarkPaidDecision::AlreadyPaid);
        // Unpaid: underpaid stays unpaid; exact / over / unreported amount applies.
        assert!(matches!(decide_mark_paid("AWAITING_PAYMENT", 5499, Some(5498)), MarkPaidDecision::Underpaid { .. }));
        assert_eq!(decide_mark_paid("AWAITING_PAYMENT", 5499, Some(5499)), MarkPaidDecision::Apply);
        assert_eq!(decide_mark_paid("AWAITING_PAYMENT", 5499, Some(6000)), MarkPaidDecision::Apply);
        assert_eq!(decide_mark_paid("AWAITING_PAYMENT", 5499, None), MarkPaidDecision::Apply);
    }

    #[test]
    fn m2_square_matches_by_our_stored_gateway_ref_never_by_square_id_as_our_id() {
        // A payment-link payment: Square sends ITS order id, not our reference_id.
        let evt = serde_json::json!({
            "event_id": "sq_evt_link_1",
            "type": "payment.updated",
            "data": { "object": { "payment": {
                "status": "COMPLETED",
                "order_id": "SQ_ORDER_77",
                "amount_money": { "amount": 5499 }
            } } }
        });
        let action = classify_webhook_event("square", &evt).unwrap();
        let WebhookEventAction::MarkPaid { matched_order_id, gateway_ref, .. } = action else {
            panic!("expected MarkPaid");
        };
        assert_eq!(matched_order_id, "", "Square's order id must never be treated as our order id");
        assert_eq!(gateway_ref, "SQ_ORDER_77");

        let orders = [
            WebhookOrderRef { id: "ord_live_1_1", rail: "square", gateway_ref: "SQ_ORDER_11" },
            // An order whose OUR id happens to equal Square's id string must not match by id.
            WebhookOrderRef { id: "SQ_ORDER_77", rail: "stripe", gateway_ref: "" },
            WebhookOrderRef { id: "ord_live_1_3", rail: "square", gateway_ref: "SQ_ORDER_77" },
        ];
        assert_eq!(find_webhook_order(&orders, "square", &matched_order_id, &gateway_ref), Some(2));
        // Our own id (reference_id / client_reference_id) wins when present.
        assert_eq!(find_webhook_order(&orders, "square", "ord_live_1_1", "SQ_ORDER_77"), Some(0));
        // Same gateway id on another rail never matches; empty refs never match.
        assert_eq!(find_webhook_order(&orders, "stripe", "", "SQ_ORDER_11"), None);
        assert_eq!(find_webhook_order(&orders, "stripe", "", ""), None);
        assert_eq!(find_webhook_order(&orders, "square", "", "SQ_UNKNOWN"), None);

        // Stripe: client_reference_id is ours; the session id is kept as the gateway ref.
        let stripe = serde_json::json!({
            "id": "evt_s_1",
            "type": "checkout.session.completed",
            "data": { "object": { "id": "cs_test_abc", "client_reference_id": "ord_live_1_1", "payment_status": "paid", "amount_total": 5499 } }
        });
        assert!(matches!(
            classify_webhook_event("stripe", &stripe).unwrap(),
            WebhookEventAction::MarkPaid { ref matched_order_id, ref gateway_ref, .. }
                if matched_order_id == "ord_live_1_1" && gateway_ref == "cs_test_abc"
        ));
    }

    #[test]
    fn i4_browser_posts_must_be_json_and_same_origin() {
        // JSON is not a CORS-safelisted type: a cross-site page cannot send it without a preflight.
        for ok in ["application/json", "application/json; charset=utf-8", "Application/JSON"] {
            assert!(is_json_content_type(Some(ok)), "{ok}");
        }
        for bad in [None, Some(""), Some("text/plain"), Some("text/plain;charset=UTF-8"),
                    Some("application/x-www-form-urlencoded"), Some("multipart/form-data; boundary=x"),
                    Some("application/jsonp"), Some("application/json-seq")] {
            assert!(!is_json_content_type(bad), "{bad:?}");
        }

        // The server's own origins: public origin (own server / tunnel), loopback names, LAN URL.
        let own = vec![
            "https://shop.my-own-vps.example".to_string(),
            "https://crimson-nebula-9.trycloudflare.com".to_string(),
            "http://127.0.0.1:8787".to_string(),
            "http://localhost:8787".to_string(),
        ];
        // No Origin (curl, server-to-server) passes; browsers always send Origin on POST.
        assert!(is_allowed_request_origin(None, Some("127.0.0.1:8787"), &own));
        // Our own origins, whatever Host a reverse proxy forwards.
        assert!(is_allowed_request_origin(Some("http://127.0.0.1:8787"), Some("127.0.0.1:8787"), &own));
        assert!(is_allowed_request_origin(Some("HTTP://LOCALHOST:8787"), Some("localhost:8787"), &own));
        assert!(is_allowed_request_origin(Some("https://crimson-nebula-9.trycloudflare.com"), Some("crimson-nebula-9.trycloudflare.com"), &own));
        assert!(is_allowed_request_origin(Some("https://shop.my-own-vps.example"), Some("127.0.0.1:8787"), &own));
        assert!(is_allowed_request_origin(Some("https://shop.my-own-vps.example:443"), Some("127.0.0.1:8787"), &own));
        // Same origin by IP literal (a second LAN interface): an IP Host can't be DNS-rebound.
        assert!(is_allowed_request_origin(Some("http://192.168.1.40:8787"), Some("192.168.1.40:8787"), &own));
        // DNS rebinding: a hostname Host that equals the page's Origin is NOT enough.
        assert!(!is_allowed_request_origin(Some("http://evil.example:8787"), Some("evil.example:8787"), &own));
        // Cross-site pages are refused.
        for evil in ["https://evil.example", "null", "http://127.0.0.1:5194", "http://localhost:8788",
                     "https://shop.my-own-vps.example.evil.example", "https://evil.example/path",
                     "javascript:alert(1)", "http://127.0.0.1:8787 ", "ftp://127.0.0.1:8787",
                     "http://user@127.0.0.1:8787"] {
            assert!(!is_allowed_request_origin(Some(evil), Some("127.0.0.1:8787"), &own), "{evil}");
        }
        // A hostile Host header can't make a hostile Origin look same-origin through injection.
        assert!(!is_allowed_request_origin(Some("http://1.2.3.4"), Some("1.2.3.4\r\nX: 1"), &own));
    }

    #[test]
    fn i1_sandbox_checkout_is_refused_whenever_the_storefront_is_public() {
        use TunnelMode::*;
        // Local, no public address: sandbox may be switched on (it is OFF by default in the UI).
        assert!(validate_sandbox_checkout(LocalOnly, "", true).is_ok());
        assert!(validate_sandbox_checkout(LocalOnly, "", false).is_ok());
        // Cloudflare Quick / Named (third-party relays) or an own public HTTPS address: refused.
        assert!(validate_sandbox_checkout(QuickCloudflare, "", true).is_err());
        assert!(validate_sandbox_checkout(NamedCloudflare, "https://shop.example.com", true).is_err());
        assert!(validate_sandbox_checkout(LocalOnly, "https://shop.my-own-vps.example", true).is_err());
        // Sandbox off is always fine.
        assert!(validate_sandbox_checkout(QuickCloudflare, "", false).is_ok());
        // Runtime gate used by confirm-local.
        assert!(sandbox_checkout_permitted(LocalOnly, "", true));
        assert!(!sandbox_checkout_permitted(LocalOnly, "", false));
        assert!(!sandbox_checkout_permitted(QuickCloudflare, "", true));
        assert!(!sandbox_checkout_permitted(LocalOnly, "https://shop.my-own-vps.example", true));
    }

    #[test]
    fn n3_own_public_url_is_honoured_in_local_mode_and_modes_get_their_public_origin() {
        use TunnelMode::*;
        // Local mode with the merchant's own HTTPS server / VPS: always advertised (no cloudflared).
        assert_eq!(validate_public_origin_for_mode(LocalOnly, "https://Shop.My-Own-VPS.example/").unwrap(), "https://shop.my-own-vps.example");
        assert_eq!(validate_public_origin_for_mode(LocalOnly, "").unwrap(), "");
        assert_eq!(effective_public_origin(LocalOnly, "https://shop.my-own-vps.example", false), "https://shop.my-own-vps.example");
        assert_eq!(public_url_source(LocalOnly, "https://shop.my-own-vps.example"), "self_hosted");
        // Named tunnel: its public address is required and live only while cloudflared runs.
        assert!(validate_public_origin_for_mode(NamedCloudflare, "").is_err());
        assert_eq!(validate_public_origin_for_mode(NamedCloudflare, "https://shop.example.com").unwrap(), "https://shop.example.com");
        assert_eq!(effective_public_origin(NamedCloudflare, "https://shop.example.com", true), "https://shop.example.com");
        assert_eq!(effective_public_origin(NamedCloudflare, "https://shop.example.com", false), "");
        assert_eq!(public_url_source(NamedCloudflare, "https://shop.example.com"), "cloudflare_named");
        // Quick tunnel: makes its own random address, so an own address is refused, not silently ignored.
        assert!(validate_public_origin_for_mode(QuickCloudflare, "https://shop.example.com").is_err());
        assert_eq!(validate_public_origin_for_mode(QuickCloudflare, "").unwrap(), "");
        assert_eq!(effective_public_origin(QuickCloudflare, "https://a-b.trycloudflare.com", true), "https://a-b.trycloudflare.com");
        assert_eq!(effective_public_origin(QuickCloudflare, "https://a-b.trycloudflare.com", false), "");
        assert_eq!(public_url_source(QuickCloudflare, ""), "");
        // Unsafe addresses are still refused in every mode.
        for bad in ["http://shop.example.com", "javascript:alert(1)", "https://evil.com/x?y=1"] {
            assert!(validate_public_origin_for_mode(LocalOnly, bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn m1_paypal_is_not_a_live_rail_and_has_no_webhook_route() {
        assert!(is_live_checkout_rail("square"));
        assert!(is_live_checkout_rail("stripe"));
        assert!(!is_live_checkout_rail("paypal"));
        assert!(!is_live_checkout_rail(""));
        assert_eq!(classify_tunnel_route("POST", "/api/webhooks/paypal", "", None), TunnelRoute::NotFound);
        assert_eq!(classify_tunnel_route("POST", "/api/webhooks/stripe", "", None), TunnelRoute::Webhook { rail: "stripe".into() });
        assert!(classify_webhook_event("paypal", &serde_json::json!({"event_type": "PAYMENT.CAPTURE.COMPLETED"})).is_err());
        assert!(!allowed_payment_gateway_url("https://api-m.paypal.com/v2/checkout/orders"));
    }

    #[test]
    fn m3_return_page_only_claims_a_real_token_checked_order() {
        // Route carries the token; ids and tokens of the wrong shape are dropped.
        assert_eq!(
            classify_tunnel_route("GET", "/checkout/success", "order=ord_live_1_2&token=abcdef0123456789abcdef0123456789", None),
            TunnelRoute::CheckoutReturn { paid: true, order_id: "ord_live_1_2".into(), token: "abcdef0123456789abcdef0123456789".into() }
        );
        assert_eq!(
            classify_tunnel_route("GET", "/checkout/success", "order=<script>&token=x", None),
            TunnelRoute::CheckoutReturn { paid: true, order_id: String::new(), token: String::new() }
        );
        // No verified order (unknown id or bad token): a neutral page, never "received".
        assert_eq!(checkout_return_view(true, None), ReturnView::Unverified);
        assert_eq!(checkout_return_view(true, Some((PAID_ORDER_STATUS, "live_gateway"))), ReturnView::PaymentConfirmed);
        assert_eq!(checkout_return_view(true, Some(("AWAITING_PAYMENT", "live_gateway"))), ReturnView::PaymentProcessing);
        assert_eq!(checkout_return_view(true, Some(("HOLD_SANDBOX_TEST", "local_sandbox_test"))), ReturnView::SandboxRecorded);
        assert_eq!(checkout_return_view(false, None), ReturnView::Cancelled);
        assert_eq!(checkout_return_view(false, Some((PAID_ORDER_STATUS, "live_gateway"))), ReturnView::Cancelled);
    }

    #[test]
    fn i2_rate_limiter_allows_a_burst_then_429s_refills_and_stays_bounded() {
        // 10 checkouts at once, then 10 per minute, per client.
        let mut rl = RateLimiter::new(10, 10, 4);
        let t0 = 1_000_000u64;
        for i in 0..10 {
            assert!(rl.check("1.2.3.4", t0 + i).is_ok(), "burst request {i}");
        }
        let retry = rl.check("1.2.3.4", t0 + 10).unwrap_err();
        assert!((1..=6).contains(&retry), "Retry-After seconds, got {retry}");
        // Another client is unaffected.
        assert!(rl.check("5.6.7.8", t0 + 10).is_ok());
        // One token back after 6 s.
        assert!(rl.check("1.2.3.4", t0 + 6_100).is_ok());
        assert!(rl.check("1.2.3.4", t0 + 6_200).is_err());
        // Never more than max_keys buckets, even under a spray of client keys.
        for i in 0..1000u64 {
            let _ = rl.check(&format!("10.0.{}.{}", i / 256, i % 256), t0 + 7_000 + i);
            assert!(rl.tracked_keys() <= 4);
        }
        // 2600 junk checkouts from one client: only the burst gets through.
        let mut flood = RateLimiter::new(10, 10, 4096);
        let accepted = (0..2600u64).filter(|i| flood.check("9.9.9.9", t0 + i).is_ok()).count();
        assert!(accepted <= 11, "accepted {accepted}");
    }

    #[test]
    fn i2_client_key_trusts_forwarded_headers_only_from_a_loopback_proxy() {
        use std::collections::HashMap;
        use std::net::IpAddr;
        let lo: IpAddr = "127.0.0.1".parse().unwrap();
        let lan: IpAddr = "192.168.1.50".parse().unwrap();
        let mut h = HashMap::new();
        assert_eq!(rate_limit_client_key(lo, &h), "127.0.0.1");
        h.insert("x-forwarded-for".to_string(), "6.6.6.6, 203.0.113.9".to_string());
        // Behind the merchant's own reverse proxy: the hop the proxy added (the last one).
        assert_eq!(rate_limit_client_key(lo, &h), "203.0.113.9");
        // cloudflared: the edge's CF-Connecting-IP wins.
        h.insert("cf-connecting-ip".to_string(), "198.51.100.7".to_string());
        assert_eq!(rate_limit_client_key(lo, &h), "198.51.100.7");
        // A LAN peer cannot pick its own key by sending these headers.
        assert_eq!(rate_limit_client_key(lan, &h), "192.168.1.50");
        // Garbage values are ignored.
        let mut bad = HashMap::new();
        bad.insert("cf-connecting-ip".to_string(), "not-an-ip".to_string());
        bad.insert("x-forwarded-for".to_string(), "<script>".to_string());
        assert_eq!(rate_limit_client_key(lo, &bad), "127.0.0.1");
    }

    #[test]
    fn i2_eviction_never_drops_a_paid_unsynced_order() {
        let v = |synced: bool, status: &'static str, mode: &'static str| OrderSlotView { synced, status, payment_mode: mode };
        // Synced orders go first (they are safe in Commerce Studio).
        let orders = [
            v(false, PAID_ORDER_STATUS, "live_gateway"),
            v(false, "AWAITING_PAYMENT", "hosted_review"),
            v(true, PAID_ORDER_STATUS, "live_gateway"),
        ];
        assert_eq!(choose_order_to_evict(&orders), Some(2));
        // Then unpaid review-page orders (they can never be paid by a gateway)...
        let orders = [
            v(false, PAID_ORDER_STATUS, "live_gateway"),
            v(false, "AWAITING_PAYMENT", "live_gateway"),
            v(false, "HOLD_SANDBOX_TEST", "local_sandbox_test"),
            v(false, "AWAITING_PAYMENT", "hosted_review"),
        ];
        assert_eq!(choose_order_to_evict(&orders), Some(3));
        // ...then no-payment sandbox tests, then unpaid gateway sessions (oldest first).
        assert_eq!(choose_order_to_evict(&orders[..3]), Some(2));
        assert_eq!(choose_order_to_evict(&orders[..2]), Some(1));
        // Only paid, unsynced orders left: nothing may be evicted; new checkouts are refused.
        let paid_only = [v(false, PAID_ORDER_STATUS, "live_gateway"), v(false, PAID_ORDER_STATUS, "live_gateway")];
        assert_eq!(choose_order_to_evict(&paid_only), None);
    }

    #[test]
    fn n2_connection_admission_caps_each_lan_client_but_not_the_local_proxy() {
        // A LAN client: up to the active cap plus a short queue, then refused.
        assert_eq!(conn_admission(0, false), ConnAdmission::Admit);
        assert_eq!(conn_admission(MAX_CONNS_PER_IP + MAX_QUEUED_CONNS_PER_IP - 1, false), ConnAdmission::Admit);
        assert_eq!(conn_admission(MAX_CONNS_PER_IP + MAX_QUEUED_CONNS_PER_IP, false), ConnAdmission::Reject);
        // Loopback is the tunnel / own reverse proxy carrying every public buyer: no per-IP cap.
        assert_eq!(conn_admission(10_000, true), ConnAdmission::Admit);
        assert_eq!(MAX_CONNS_PER_IP, 8);
        assert!(HEADER_READ_TIMEOUT_SECS <= 5);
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
