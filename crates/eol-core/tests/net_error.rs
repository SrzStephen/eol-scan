//! Port of the `describeNetworkError` part of `http.test.ts`.

use eol_core::net_error::{describe_network_error, NetError};

fn e(message: &str, code: Option<&str>, cause_code: Option<&str>) -> NetError {
    NetError {
        message: message.into(),
        code: code.map(String::from),
        cause_code: cause_code.map(String::from),
    }
}

const HINT: &str = ": the server certificate is not trusted. Install your CA in the system trust store or set SSL_CERT_FILE / SSL_CERT_DIR.";

#[test]
fn adds_certificate_hint() {
    assert_eq!(
        describe_network_error(&e("x", Some("UNABLE_TO_GET_ISSUER_CERT_LOCALLY"), None)),
        "UNABLE_TO_GET_ISSUER_CERT_LOCALLY: the server certificate is not trusted. Install your CA in the system trust store or set SSL_CERT_FILE / SSL_CERT_DIR."
    );
}

#[test]
fn reads_cause_code() {
    let s = describe_network_error(&e("fetch failed", None, Some("CERT_HAS_EXPIRED")));
    assert!(s.starts_with("CERT_HAS_EXPIRED: "), "{s}");
}

#[test]
fn falls_back_to_message() {
    assert_eq!(describe_network_error(&e("boom", None, None)), "boom");
}

#[test]
fn every_certificate_code_gets_the_hint() {
    for c in [
        "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
        "SELF_SIGNED_CERT_IN_CHAIN",
        "DEPTH_ZERO_SELF_SIGNED_CERT",
        "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        "CERT_HAS_EXPIRED",
    ] {
        assert_eq!(
            describe_network_error(&e("x", Some(c), None)),
            format!("{c}{HINT}")
        );
    }
}

#[test]
fn own_code_wins_over_cause_code_like_nullish_coalescing() {
    // `e.code ?? e.cause.code`: a non-certificate own code hides a certificate cause code.
    assert_eq!(
        describe_network_error(&e(
            "refused",
            Some("ECONNREFUSED"),
            Some("CERT_HAS_EXPIRED")
        )),
        "refused"
    );
}
