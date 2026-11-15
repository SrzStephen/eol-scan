//! Port of `describeNetworkError` (`net/http.ts`): user-facing text for a failed request.

/// A failed network request, as reported by a [`crate::host::Host`].
///
/// Mirrors the shape `describeNetworkError` inspects on a Node error: `code` is the error's own
/// code (`err.code`), `cause_code` its cause's code (`err.cause.code`, undici wraps TLS failures in
/// `TypeError('fetch failed', { cause })`). Hosts that are not Node (rustls, reqwest) should map
/// certificate failures to the matching OpenSSL-style code (e.g. `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`
/// for an unknown issuer) so the friendly hint is kept.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct NetError {
    pub message: String,
    pub code: Option<String>,
    pub cause_code: Option<String>,
}

impl std::fmt::Display for NetError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&describe_network_error(self))
    }
}

impl std::error::Error for NetError {}

const CERT_CODES: [&str; 5] = [
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "CERT_HAS_EXPIRED",
];

/// Certificate failures get a hint on how to trust a private CA; anything else is the message.
/// User-visible copy: keep byte-identical to the TS version.
pub fn describe_network_error(e: &NetError) -> String {
    // `e.code ?? e.cause.code`: the own code wins whenever it is present.
    let code = e.code.as_deref().or(e.cause_code.as_deref());
    match code {
        Some(c) if CERT_CODES.contains(&c) => format!(
            "{c}: the server certificate is not trusted. Install your CA in the system trust store or set SSL_CERT_FILE / SSL_CERT_DIR."
        ),
        _ => e.message.clone(),
    }
}
