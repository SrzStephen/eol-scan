//! TLS trust: the CA bundle assembled from the system store, `SSL_CERT_FILE` and `SSL_CERT_DIR`
//! (with their warnings and errors), plus the rustls side: a client config on the platform verifier that trusts the assembled bundle, and
//! the mapping of certificate failures onto the OpenSSL-style codes Node reports, so that
//! [`eol_core::net_error::describe_network_error`] keeps its hint.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::Arc;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, DigitallySignedStruct, OtherError, SignatureScheme};

pub const LINUX_BUNDLE_PATHS: [&str; 4] = [
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/ca-bundle.pem",
    "/etc/ssl/cert.pem",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrustKind {
    System,
    LinuxBundle,
    Bundled,
    SslCertFile,
    SslCertDir,
}

impl fmt::Display for TrustKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            TrustKind::System => "system",
            TrustKind::LinuxBundle => "linux-bundle",
            TrustKind::Bundled => "bundled",
            TrustKind::SslCertFile => "SSL_CERT_FILE",
            TrustKind::SslCertDir => "SSL_CERT_DIR",
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustSource {
    pub kind: TrustKind,
    pub path: Option<String>,
    pub count: usize,
}

/// PEM certificates (deduplicated, first occurrence kept), where they came from, and warnings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaBundle {
    pub ca: Vec<String>,
    pub sources: Vec<TrustSource>,
    pub warnings: Vec<String>,
}

/// TS `CaError`: an unusable `SSL_CERT_FILE` (fatal, exit 2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaError(pub String);

impl fmt::Display for CaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for CaError {}

/// A path-taking dependency of [`CaDeps`] that can fail with a message.
pub type PathFn<'a, T> = Box<dyn Fn(&str) -> Result<T, String> + 'a>;

/// TS `CaDeps`: everything `build_ca_bundle` touches, injectable for tests.
pub struct CaDeps<'a> {
    pub env: HashMap<String, String>,
    /// Node's `process.platform` spelling: `linux`, `darwin`, `win32`, ...
    pub platform: String,
    pub system_certs: Box<dyn Fn() -> Result<Vec<String>, String> + 'a>,
    pub bundled_certs: Box<dyn Fn() -> Vec<String> + 'a>,
    pub read_file: PathFn<'a, String>,
    pub read_dir: PathFn<'a, Vec<String>>,
    pub exists: Box<dyn Fn(&str) -> bool + 'a>,
}

/// `process.platform` for the running OS.
pub fn node_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        os => os,
    }
}

impl CaDeps<'static> {
    /// The real machine: OS trust store, Mozilla roots as the bundled fallback, the filesystem.
    pub fn native(env: &HashMap<String, String>) -> CaDeps<'static> {
        CaDeps {
            env: env.clone(),
            platform: node_platform().to_string(),
            system_certs: Box::new(native_system_certs),
            bundled_certs: Box::new(|| {
                webpki_root_certs::TLS_SERVER_ROOT_CERTS
                    .iter()
                    .map(|c| der_to_pem(c))
                    .collect()
            }),
            read_file: Box::new(|p| {
                std::fs::read(p)
                    .map(|b| String::from_utf8_lossy(&b).into_owned())
                    .map_err(|e| e.to_string())
            }),
            read_dir: Box::new(|p| {
                let mut names: Vec<String> = std::fs::read_dir(p)
                    .map_err(|e| e.to_string())?
                    .filter_map(|e| e.ok())
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .collect();
                names.sort(); // libuv's scandir sorts entries
                Ok(names)
            }),
            exists: Box::new(|p| std::path::Path::new(p).exists()),
        }
    }
}

/// Node's `tls.getCACertificates('system')`.
///
/// `rustls-native-certs` reads the OS store, except that it substitutes `SSL_CERT_FILE` /
/// `SSL_CERT_DIR` from the process environment when either is set. Those are added separately by
/// [`build_ca_bundle`], so on Linux-like systems the store is then read from the usual bundle paths
/// instead; on macOS and Windows verification goes through the OS verifier regardless and this
/// list only feeds `--debug-tls` and the empty-store fallback.
fn native_system_certs() -> Result<Vec<String>, String> {
    let env_override =
        std::env::var_os("SSL_CERT_FILE").is_some() || std::env::var_os("SSL_CERT_DIR").is_some();
    let linux_like = cfg!(all(
        unix,
        not(target_vendor = "apple"),
        not(target_os = "android")
    ));
    if env_override && linux_like {
        const MORE: [&str; 3] = [
            "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
            "/etc/pki/tls/cacert.pem",
            "/usr/local/share/certs/ca-root-nss.crt",
        ];
        for p in LINUX_BUNDLE_PATHS.iter().chain(MORE.iter()) {
            if let Ok(b) = std::fs::read(p) {
                let certs = split_pem(&String::from_utf8_lossy(&b));
                if !certs.is_empty() {
                    return Ok(certs);
                }
            }
        }
        return Ok(vec![]);
    }
    let r = rustls_native_certs::load_native_certs();
    if r.certs.is_empty() && !r.errors.is_empty() {
        return Err(r
            .errors
            .iter()
            .map(|e| e.to_string())
            .collect::<Vec<_>>()
            .join("; "));
    }
    Ok(r.certs.iter().map(|c| der_to_pem(c)).collect())
}

const BEGIN: &str = "-----BEGIN CERTIFICATE-----";
const END: &str = "-----END CERTIFICATE-----";

/// `/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g`
pub fn split_pem(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(b) = rest.find(BEGIN) {
        let after = &rest[b + BEGIN.len()..];
        let Some(e) = after.find(END) else { break };
        let end = b + BEGIN.len() + e + END.len();
        out.push(rest[b..end].to_string());
        rest = &rest[end..];
    }
    out
}

/// `/\.(pem|crt|cer)$|\.\d+$/`
fn is_cert_file(name: &str) -> bool {
    if name.ends_with(".pem") || name.ends_with(".crt") || name.ends_with(".cer") {
        return true;
    }
    match name.rfind('.') {
        Some(i) => {
            let digits = &name[i + 1..];
            !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
        }
        None => false,
    }
}

/// `path.posix.join` / `path.win32.join` for a directory and a plain file name.
fn join(dir: &str, name: &str, win: bool) -> String {
    if win {
        let d = dir.replace('/', "\\");
        let d = d.trim_end_matches('\\');
        format!("{d}\\{name}")
    } else {
        let d = dir.trim_end_matches('/');
        format!("{d}/{name}")
    }
}

/// Port of `buildCaBundle`.
pub fn build_ca_bundle(d: &CaDeps) -> Result<CaBundle, CaError> {
    let mut ca: Vec<String> = Vec::new();
    let mut sources: Vec<TrustSource> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    let env = |k: &str| d.env.get(k).filter(|v| !v.is_empty()).cloned();

    let base = (d.system_certs)().unwrap_or_default();
    if !base.is_empty() {
        sources.push(TrustSource {
            kind: TrustKind::System,
            path: None,
            count: base.len(),
        });
        ca.extend(base);
    } else {
        let mut found = false;
        if d.platform == "linux" {
            for p in LINUX_BUNDLE_PATHS {
                if !(d.exists)(p) {
                    continue;
                }
                let certs = (d.read_file)(p).map(|t| split_pem(&t)).unwrap_or_default();
                if certs.is_empty() {
                    continue;
                }
                sources.push(TrustSource {
                    kind: TrustKind::LinuxBundle,
                    path: Some(p.to_string()),
                    count: certs.len(),
                });
                ca.extend(certs);
                found = true;
                break;
            }
        }
        if !found {
            let certs = (d.bundled_certs)();
            sources.push(TrustSource {
                kind: TrustKind::Bundled,
                path: None,
                count: certs.len(),
            });
            ca.extend(certs);
            // User-visible copy kept byte-identical to the TS CLI.
            warnings.push(
                "System trust store unavailable; using Node.js bundled root certificates.".into(),
            );
        }
    }

    if let Some(file) = env("SSL_CERT_FILE") {
        let certs = (d.read_file)(&file)
            .map(|t| split_pem(&t))
            .unwrap_or_default();
        if certs.is_empty() {
            return Err(CaError(format!(
                "SSL_CERT_FILE {file} could not be read or contains no PEM certificates."
            )));
        }
        sources.push(TrustSource {
            kind: TrustKind::SslCertFile,
            path: Some(file),
            count: certs.len(),
        });
        ca.extend(certs);
    }

    if let Some(dir_var) = env("SSL_CERT_DIR") {
        let win = d.platform == "win32";
        for dir in dir_var
            .split(if win { ';' } else { ':' })
            .filter(|s| !s.is_empty())
        {
            let names = match (d.read_dir)(dir) {
                Ok(n) => n,
                Err(_) => {
                    warnings.push(format!(
                        "SSL_CERT_DIR entry {dir} could not be read; skipped."
                    ));
                    continue;
                }
            };
            let mut certs = Vec::new();
            for name in names.iter().filter(|n| is_cert_file(n)) {
                let p = join(dir, name, win);
                match (d.read_file)(&p) {
                    Ok(t) => certs.extend(split_pem(&t)),
                    Err(_) => {
                        warnings.push(format!("SSL_CERT_DIR file {p} could not be read; skipped."))
                    }
                }
            }
            sources.push(TrustSource {
                kind: TrustKind::SslCertDir,
                path: Some(dir.to_string()),
                count: certs.len(),
            });
            ca.extend(certs);
        }
    }

    let mut seen = HashSet::new();
    ca.retain(|c| seen.insert(c.clone()));
    Ok(CaBundle {
        ca,
        sources,
        warnings,
    })
}

fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for (i, shift) in [18u32, 12, 6, 0].iter().enumerate() {
            if i <= chunk.len() {
                out.push(T[((n >> shift) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// A DER certificate as a PEM block (64-column base64, like Node's certificate strings).
pub fn der_to_pem(der: &[u8]) -> String {
    let b = base64(der);
    let lines: Vec<&str> = b
        .as_bytes()
        .chunks(64)
        .map(|c| std::str::from_utf8(c).unwrap())
        .collect();
    format!("{BEGIN}\n{}\n{END}", lines.join("\n"))
}

// ---- rustls client configuration ----

/// One DER TLV: (tag, contents, rest).
fn tlv(b: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let tag = *b.first()?;
    let l0 = *b.get(1)?;
    let (len, hdr) = if l0 < 0x80 {
        (usize::from(l0), 2)
    } else {
        let n = usize::from(l0 & 0x7f);
        if n == 0 || n > 4 {
            return None;
        }
        let mut len = 0usize;
        for i in 0..n {
            len = (len << 8) | usize::from(*b.get(2 + i)?);
        }
        (len, 2 + n)
    };
    let end = hdr.checked_add(len)?;
    Some((tag, b.get(hdr..end)?, b.get(end..)?))
}

/// `(issuer, subject)` DER of a certificate.
fn issuer_subject(cert: &[u8]) -> Option<(&[u8], &[u8])> {
    let (_, c, _) = tlv(cert)?;
    let (_, tbs, _) = tlv(c)?;
    let (tag, _, mut rest) = tlv(tbs)?;
    if tag == 0xa0 {
        rest = tlv(rest)?.2; // serial follows the explicit version
    }
    let (_, _, rest) = tlv(rest)?; // signature algorithm
    let (_, issuer, rest) = tlv(rest)?;
    let (_, _, rest) = tlv(rest)?; // validity
    let (_, subject, _) = tlv(rest)?;
    Some((issuer, subject))
}

fn self_issued(cert: &[u8]) -> bool {
    issuer_subject(cert).is_some_and(|(i, s)| i == s)
}

/// The OpenSSL verify-error code Node would report for a certificate failure. For an unknown
/// issuer the chain decides, as in OpenSSL: a lone self-signed leaf, a self-signed root the server
/// sent, a lone leaf whose issuer is unknown, or an incomplete chain.
pub fn openssl_code(
    e: &CertificateError,
    end_entity: &[u8],
    intermediates: &[&[u8]],
) -> Option<&'static str> {
    Some(match e {
        CertificateError::UnknownIssuer => {
            if intermediates.is_empty() {
                if self_issued(end_entity) {
                    "DEPTH_ZERO_SELF_SIGNED_CERT"
                } else {
                    "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
                }
            } else if intermediates.last().is_some_and(|c| self_issued(c)) {
                "SELF_SIGNED_CERT_IN_CHAIN"
            } else {
                "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"
            }
        }
        CertificateError::Expired | CertificateError::ExpiredContext { .. } => "CERT_HAS_EXPIRED",
        CertificateError::NotValidYet | CertificateError::NotValidYetContext { .. } => {
            "CERT_NOT_YET_VALID"
        }
        CertificateError::Revoked => "CERT_REVOKED",
        CertificateError::BadSignature => "CERT_SIGNATURE_FAILURE",
        CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. } => {
            "ERR_TLS_CERT_ALTNAME_INVALID"
        }
        _ => return None,
    })
}

/// macOS's verifier reports most failures as an opaque `Other("<description>: <OSStatus>")`.
/// Recover the ones we have a code for from the trailing status.
fn apple_status_error(ce: &CertificateError) -> Option<CertificateError> {
    let CertificateError::Other(o) = ce else {
        return None;
    };
    let text = o.0.to_string();
    let status: i32 = text.rsplit(": ").next()?.trim().parse().ok()?;
    match status {
        -67818 => Some(CertificateError::Expired), // errSecCertificateExpired
        -67819 => Some(CertificateError::NotValidYet), // errSecCertificateNotValidYet
        -67843 => Some(CertificateError::UnknownIssuer), // errSecNotTrusted
        -67808 => Some(CertificateError::UnknownIssuer), // errSecVerifyActionFailed (untrusted root)
        _ => None,
    }
}

/// A certificate failure tagged with its OpenSSL-style code (carried inside
/// `CertificateError::Other` so it survives the trip through hyper and reqwest).
#[derive(Debug)]
pub struct CertCode {
    pub code: &'static str,
    pub detail: String,
}

impl fmt::Display for CertCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.detail)
    }
}

impl std::error::Error for CertCode {}

/// The platform verifier, with failures re-tagged by [`openssl_code`] (needs the chain).
#[derive(Debug)]
struct CodedVerifier {
    inner: rustls_platform_verifier::Verifier,
}

impl ServerCertVerifier for CodedVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        self.inner
            .verify_server_cert(end_entity, intermediates, server_name, ocsp, now)
            .map_err(|e| {
                let rustls::Error::InvalidCertificate(ce) = &e else {
                    return e;
                };
                let inter: Vec<&[u8]> = intermediates.iter().map(|c| c.as_ref()).collect();
                let ce = &apple_status_error(ce).unwrap_or_else(|| ce.clone());
                match openssl_code(ce, end_entity.as_ref(), &inter) {
                    Some(code) => rustls::Error::InvalidCertificate(CertificateError::Other(
                        OtherError(Arc::new(CertCode {
                            code,
                            detail: e.to_string(),
                        })),
                    )),
                    None => e,
                }
            })
    }

    fn verify_tls12_signature(
        &self,
        m: &[u8],
        c: &CertificateDer<'_>,
        d: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls12_signature(m, c, d)
    }

    fn verify_tls13_signature(
        &self,
        m: &[u8],
        c: &CertificateDer<'_>,
        d: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls13_signature(m, c, d)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.inner.supported_verify_schemes()
    }
}

/// A rustls client config: the platform verifier (OS trust store) plus every certificate of the
/// bundle as an extra root, as the TS CLI hands its whole bundle to undici as `ca`.
pub fn client_config(ca: &[String]) -> Result<rustls::ClientConfig, rustls::Error> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    // Unparsable certificates are skipped (one bad entry must not disable TLS altogether).
    let roots: Vec<CertificateDer<'static>> = ca
        .iter()
        .filter_map(|p| CertificateDer::from_pem_slice(p.as_bytes()).ok())
        .filter(|der| rustls::RootCertStore::empty().add(der.clone()).is_ok())
        .collect();
    let inner = rustls_platform_verifier::Verifier::new_with_extra_roots(roots, provider.clone())?;
    let mut cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(CodedVerifier { inner }))
        .with_no_client_auth();
    cfg.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Ok(cfg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_and_pem_round_trip() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
        let der = webpki_root_certs::TLS_SERVER_ROOT_CERTS[0].as_ref();
        let pem = der_to_pem(der);
        assert!(pem.lines().all(|l| l.len() <= 64));
        assert_eq!(
            CertificateDer::from_pem_slice(pem.as_bytes())
                .unwrap()
                .as_ref(),
            der
        );
    }

    #[test]
    fn mozilla_roots_are_self_issued() {
        assert!(webpki_root_certs::TLS_SERVER_ROOT_CERTS
            .iter()
            .all(|c| self_issued(c.as_ref())));
    }

    #[test]
    fn simple_codes() {
        let c = |e: CertificateError| openssl_code(&e, &[], &[]);
        assert_eq!(c(CertificateError::Expired), Some("CERT_HAS_EXPIRED"));
        assert_eq!(c(CertificateError::NotValidYet), Some("CERT_NOT_YET_VALID"));
        assert_eq!(c(CertificateError::Revoked), Some("CERT_REVOKED"));
        assert_eq!(
            c(CertificateError::NotValidForName),
            Some("ERR_TLS_CERT_ALTNAME_INVALID")
        );
        assert_eq!(c(CertificateError::BadEncoding), None);
        // Not parseable as a certificate: not self-issued.
        assert_eq!(
            c(CertificateError::UnknownIssuer),
            Some("UNABLE_TO_VERIFY_LEAF_SIGNATURE")
        );
        let root = webpki_root_certs::TLS_SERVER_ROOT_CERTS[0].as_ref();
        assert_eq!(
            openssl_code(&CertificateError::UnknownIssuer, &[], &[&[1, 2], root]),
            Some("SELF_SIGNED_CERT_IN_CHAIN")
        );
        assert_eq!(
            openssl_code(&CertificateError::UnknownIssuer, &[], &[&[1, 2]]),
            Some("UNABLE_TO_GET_ISSUER_CERT_LOCALLY")
        );
        assert_eq!(
            openssl_code(&CertificateError::UnknownIssuer, root, &[]),
            Some("DEPTH_ZERO_SELF_SIGNED_CERT")
        );
    }

    #[test]
    fn cert_file_names() {
        for n in ["a.pem", "a.crt", "a.cer", "abcd1234.0", "x.12"] {
            assert!(is_cert_file(n), "{n}");
        }
        for n in ["readme.txt", "a.", "pem", "a.0x"] {
            assert!(!is_cert_file(n), "{n}");
        }
    }
}
