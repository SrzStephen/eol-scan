//! Port of `packages/core/test/tls.test.ts`, plus loopback-only tests of the native host's TLS
//! verification, error-code mapping and proxy handling. No test leaves 127.0.0.1.
//!
//! Certificates are generated per run with rcgen rather than read from `fixtures/tls`: the fixture
//! server certificate is only valid for two days (2026-11-14..16), so tests built on it would rot.

use std::cell::RefCell;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;

use eol_cli::host::NativeHost;
use eol_cli::tls::{build_ca_bundle, split_pem, CaDeps, TrustKind};
use eol_core::host::{Host, HostError};
use eol_core::net_error::describe_network_error;

fn pem(s: &str) -> String {
    format!("-----BEGIN CERTIFICATE-----\n{s}\n-----END CERTIFICATE-----")
}

fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

/// Deps where nothing exists and every read fails, like a machine with no trust sources.
fn bare(env_: HashMap<String, String>, platform: &str) -> CaDeps<'static> {
    CaDeps {
        env: env_,
        platform: platform.into(),
        system_certs: Box::new(|| Ok(vec![])),
        bundled_certs: Box::new(Vec::new),
        read_file: Box::new(|_| Err("ENOENT".into())),
        read_dir: Box::new(|_| Err("ENOENT".into())),
        exists: Box::new(|_| false),
    }
}

#[test]
fn system_store_is_the_default_source() {
    let (a, b, c) = (pem("AAAA"), pem("BBBB"), pem("CCCC"));
    let (a2, b2) = (a.clone(), b.clone());
    let d = CaDeps {
        system_certs: Box::new(move || Ok(vec![a2.clone(), b2.clone()])),
        bundled_certs: Box::new(move || vec![c.clone()]),
        ..bare(env(&[]), "linux")
    };
    let bundle = build_ca_bundle(&d).unwrap();
    assert_eq!(bundle.ca, [a, b]);
    assert_eq!(bundle.sources.len(), 1);
    assert_eq!(
        (
            bundle.sources[0].kind,
            bundle.sources[0].path.as_deref(),
            bundle.sources[0].count
        ),
        (TrustKind::System, None, 2)
    );
}

#[test]
fn empty_system_store_falls_back_to_first_existing_linux_bundle() {
    let (a, b) = (pem("AAAA"), pem("BBBB"));
    let text = format!("{a}\n{b}");
    let d = CaDeps {
        exists: Box::new(|p| p == "/etc/pki/tls/certs/ca-bundle.crt"),
        read_file: Box::new(move |_| Ok(text.clone())),
        ..bare(env(&[]), "linux")
    };
    let bundle = build_ca_bundle(&d).unwrap();
    assert_eq!(bundle.sources.len(), 1);
    let s = &bundle.sources[0];
    assert_eq!(
        (s.kind, s.path.as_deref(), s.count),
        (
            TrustKind::LinuxBundle,
            Some("/etc/pki/tls/certs/ca-bundle.crt"),
            2
        )
    );
}

#[test]
fn system_store_error_counts_as_empty() {
    let c = pem("CCCC");
    let c2 = c.clone();
    let d = CaDeps {
        system_certs: Box::new(|| Err("boom".into())),
        bundled_certs: Box::new(move || vec![c2.clone()]),
        ..bare(env(&[]), "darwin")
    };
    assert_eq!(build_ca_bundle(&d).unwrap().ca, [c]);
}

#[test]
fn falls_back_to_bundled_roots_with_a_warning() {
    let c = pem("CCCC");
    let c2 = c.clone();
    let d = CaDeps {
        bundled_certs: Box::new(move || vec![c2.clone()]),
        ..bare(env(&[]), "darwin")
    };
    let bundle = build_ca_bundle(&d).unwrap();
    assert_eq!(bundle.ca, [c]);
    assert_eq!(
        bundle.warnings,
        ["System trust store unavailable; using Node.js bundled root certificates."]
    );
    assert_eq!(bundle.sources[0].kind, TrustKind::Bundled);
}

#[test]
fn ssl_cert_file_and_dir_are_added_to_the_system_store() {
    let (a, b, c, d_) = (pem("AAAA"), pem("BBBB"), pem("CCCC"), pem("DDDD"));
    let files: HashMap<String, String> = [
        ("/c/extra.pem", b.clone()),
        ("/d1/a.crt", c.clone()),
        ("/d1/b.0", d_.clone()),
        ("/d1/readme.txt", "x".into()),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v))
    .collect();
    let files2 = files.clone();
    let a2 = a.clone();
    let deps = CaDeps {
        system_certs: Box::new(move || Ok(vec![a2.clone()])),
        exists: Box::new(move |p| files2.contains_key(p) || p == "/d1"),
        read_file: Box::new(move |p| files.get(p).cloned().ok_or_else(|| "ENOENT".to_string())),
        read_dir: Box::new(|p| {
            if p == "/d1" {
                Ok(vec!["a.crt".into(), "b.0".into(), "readme.txt".into()])
            } else {
                Err("ENOENT".into())
            }
        }),
        ..bare(
            env(&[
                ("SSL_CERT_FILE", "/c/extra.pem"),
                ("SSL_CERT_DIR", "/d1:/missing"),
            ]),
            "linux",
        )
    };
    let bundle = build_ca_bundle(&deps).unwrap();
    assert_eq!(bundle.ca, [a, b, c, d_]);
    let kinds: Vec<TrustKind> = bundle.sources.iter().map(|s| s.kind).collect();
    assert_eq!(
        kinds,
        [
            TrustKind::System,
            TrustKind::SslCertFile,
            TrustKind::SslCertDir
        ]
    );
    assert!(bundle
        .warnings
        .contains(&"SSL_CERT_DIR entry /missing could not be read; skipped.".to_string()));
    assert_eq!(bundle.sources[1].path.as_deref(), Some("/c/extra.pem"));
    assert_eq!(
        (bundle.sources[2].path.as_deref(), bundle.sources[2].count),
        (Some("/d1"), 2)
    );
}

#[test]
fn missing_ssl_cert_file_is_a_hard_error() {
    let deps = CaDeps {
        system_certs: Box::new(|| Ok(vec![pem("AAAA")])),
        ..bare(env(&[("SSL_CERT_FILE", "/nope.pem")]), "linux")
    };
    let e = build_ca_bundle(&deps).unwrap_err();
    assert_eq!(
        e.0,
        "SSL_CERT_FILE /nope.pem could not be read or contains no PEM certificates."
    );
}

#[test]
fn ssl_cert_file_without_pem_is_a_hard_error() {
    let deps = CaDeps {
        system_certs: Box::new(|| Ok(vec![pem("AAAA")])),
        read_file: Box::new(|_| Ok("garbage".into())),
        ..bare(env(&[("SSL_CERT_FILE", "/x.pem")]), "linux")
    };
    assert!(build_ca_bundle(&deps)
        .unwrap_err()
        .0
        .contains("SSL_CERT_FILE"));
}

#[test]
fn uses_semicolon_as_ssl_cert_dir_separator_on_win32() {
    let seen = RefCell::new(Vec::<String>::new());
    let deps = CaDeps {
        system_certs: Box::new(|| Ok(vec![pem("AAAA")])),
        read_dir: Box::new(|p| {
            seen.borrow_mut().push(p.to_string());
            Ok(vec![])
        }),
        ..bare(env(&[("SSL_CERT_DIR", "C:\\a;C:\\b")]), "win32")
    };
    build_ca_bundle(&deps).unwrap();
    assert_eq!(*seen.borrow(), ["C:\\a", "C:\\b"]);
}

#[test]
fn win32_dir_files_are_joined_with_backslash() {
    let read = RefCell::new(Vec::<String>::new());
    let deps = CaDeps {
        system_certs: Box::new(|| Ok(vec![pem("AAAA")])),
        read_dir: Box::new(|_| Ok(vec!["x.pem".into()])),
        read_file: Box::new(|p| {
            read.borrow_mut().push(p.to_string());
            Ok(String::new())
        }),
        ..bare(env(&[("SSL_CERT_DIR", "C:\\certs")]), "win32")
    };
    build_ca_bundle(&deps).unwrap();
    assert_eq!(*read.borrow(), ["C:\\certs\\x.pem"]);
}

#[test]
fn removes_duplicates_and_warns_on_unreadable_dir_files() {
    let a = pem("AAAA");
    let (a2, a3) = (a.clone(), a.clone());
    let deps = CaDeps {
        system_certs: Box::new(move || Ok(vec![a2.clone(), a2.clone()])),
        read_dir: Box::new(|_| Ok(vec!["x.pem".into(), "y.pem".into()])),
        read_file: Box::new(move |p| {
            if p.ends_with("y.pem") {
                Err("EACCES".into())
            } else {
                Ok(a3.clone())
            }
        }),
        ..bare(env(&[("SSL_CERT_DIR", "/d")]), "linux")
    };
    let bundle = build_ca_bundle(&deps).unwrap();
    assert_eq!(bundle.ca, [a]);
    assert!(bundle
        .warnings
        .contains(&"SSL_CERT_DIR file /d/y.pem could not be read; skipped.".to_string()));
}

#[test]
fn split_pem_extracts_blocks() {
    let (a, b) = (pem("AAAA"), pem("BBBB"));
    assert_eq!(split_pem(&format!("junk\n{a}\n\n{b}\n")), [a, b]);
}

#[test]
fn native_deps_read_a_ca_file() {
    // A freshly generated CA in a temp file (the old gitignored `fixtures/tls/ca.pem` only existed
    // after the TypeScript test suite had run, so a clean checkout could not pass this test).
    let dir = tempfile::tempdir().unwrap();
    let ca = dir.path().join("ca.pem");
    std::fs::write(&ca, pki(false).ca_pem).unwrap();
    let ca = ca.to_string_lossy().into_owned();
    let bundle = build_ca_bundle(&CaDeps::native(&env(&[("SSL_CERT_FILE", &ca)]))).unwrap();
    let file = bundle
        .sources
        .iter()
        .find(|s| s.kind == TrustKind::SslCertFile)
        .unwrap();
    assert_eq!(file.count, 1);
    assert!(!bundle.ca.is_empty());
}

// ---- loopback TLS ----

struct Pki {
    ca_pem: String,
    leaf_pem: String,
    leaf_key_der: Vec<u8>,
}

fn ca() -> (rcgen::CertificateParams, rcgen::KeyPair, String) {
    let key = rcgen::KeyPair::generate().unwrap();
    let mut p = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
    p.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    p.distinguished_name
        .push(rcgen::DnType::CommonName, "eol-scan test CA");
    let pem = p.self_signed(&key).unwrap().pem();
    (p, key, pem)
}

/// A CA and a leaf for 127.0.0.1 signed by it; `expired` backdates the leaf's validity.
fn pki(expired: bool) -> Pki {
    let (ca_params, ca_key, ca_pem) = ca();
    let issuer = rcgen::Issuer::new(ca_params, ca_key);
    let key = rcgen::KeyPair::generate().unwrap();
    let mut p = rcgen::CertificateParams::new(vec!["127.0.0.1".to_string()]).unwrap();
    p.distinguished_name
        .push(rcgen::DnType::CommonName, "127.0.0.1");
    if expired {
        p.not_before = rcgen::date_time_ymd(2019, 1, 1);
        p.not_after = rcgen::date_time_ymd(2020, 1, 1);
    }
    let leaf = p.signed_by(&key, &issuer).unwrap();
    Pki {
        ca_pem,
        leaf_pem: leaf.pem(),
        leaf_key_der: key.serialize_der(),
    }
}

/// A self-signed leaf for 127.0.0.1.
fn self_signed() -> Pki {
    let key = rcgen::KeyPair::generate().unwrap();
    let mut p = rcgen::CertificateParams::new(vec!["127.0.0.1".to_string()]).unwrap();
    p.distinguished_name
        .push(rcgen::DnType::CommonName, "127.0.0.1");
    let leaf = p.self_signed(&key).unwrap();
    Pki {
        ca_pem: leaf.pem(),
        leaf_pem: leaf.pem(),
        leaf_key_der: key.serialize_der(),
    }
}

fn read_request(s: &mut impl Read) -> String {
    let mut buf = Vec::new();
    let mut b = [0u8; 1024];
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
        match s.read(&mut b) {
            Ok(0) | Err(_) => break,
            Ok(n) => buf.extend_from_slice(&b[..n]),
        }
    }
    String::from_utf8_lossy(&buf).into_owned()
}

const REPLY: &[u8] =
    b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nETag: \"e1\"\r\nConnection: close\r\n\r\nok";

/// Serves `conns` TLS connections on 127.0.0.1; returns the port.
fn tls_server(p: &Pki, conns: usize) -> u16 {
    use rustls::pki_types::pem::PemObject;
    use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let certs = vec![CertificateDer::from_pem_slice(p.leaf_pem.as_bytes()).unwrap()];
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(p.leaf_key_der.clone()));
    let cfg = Arc::new(
        rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(certs, key)
            .unwrap(),
    );
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for stream in listener.incoming().take(conns) {
            let Ok(stream) = stream else { continue };
            let conn = rustls::ServerConnection::new(cfg.clone()).unwrap();
            let mut tls = rustls::StreamOwned::new(conn, stream);
            let req = read_request(&mut tls);
            if !req.is_empty() {
                let _ = tls.write_all(REPLY);
                let _ = tls.flush();
                tls.conn.send_close_notify();
                let _ = tls.flush();
            }
        }
    });
    port
}

/// Plain HTTP server for `conns` connections; each request line is sent on the returned channel.
fn http_server(conns: usize, body: &'static str) -> (u16, std::sync::mpsc::Receiver<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for stream in listener.incoming().take(conns) {
            let Ok(mut s): Result<TcpStream, _> = stream else {
                continue;
            };
            let req = read_request(&mut s);
            let _ = tx.send(req);
            let _ = write!(
                s,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });
    (port, rx)
}

fn host(ca: Vec<String>, env_: &[(&str, &str)]) -> NativeHost {
    NativeHost::new(ca, &env(env_))
}

fn net_error(r: eol_core::host::Result<eol_core::host::Response>) -> eol_core::net_error::NetError {
    match r {
        Err(HostError::Net(e)) => e,
        other => panic!("expected a network error, got {other:?}"),
    }
}

#[test]
fn trusted_private_ca_succeeds() {
    let p = pki(false);
    let port = tls_server(&p, 1);
    let h = host(vec![p.ca_pem.clone()], &[]);
    let r = h
        .fetch(
            &format!("https://127.0.0.1:{port}/products/full"),
            &vec![("If-None-Match".into(), "\"e0\"".into())],
        )
        .unwrap();
    assert_eq!(r.status, 200);
    assert_eq!(r.body, "ok");
    assert_eq!(r.header("etag"), Some("\"e1\""));
}

#[test]
fn ssl_cert_file_bundle_is_trusted_end_to_end() {
    let p = pki(false);
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("ca.pem");
    std::fs::write(&file, &p.ca_pem).unwrap();
    let e = env(&[("SSL_CERT_FILE", &file.to_string_lossy())]);
    let bundle = build_ca_bundle(&CaDeps::native(&e)).unwrap();
    let port = tls_server(&p, 1);
    let h = NativeHost::new(bundle.ca, &e);
    assert_eq!(
        h.fetch(&format!("https://127.0.0.1:{port}/"), &vec![])
            .unwrap()
            .status,
        200
    );
}

#[test]
fn unknown_issuer_maps_to_an_openssl_code_with_the_hint() {
    let p = pki(false);
    let port = tls_server(&p, 1);
    let e = net_error(host(vec![], &[]).fetch(&format!("https://127.0.0.1:{port}/"), &vec![]));
    assert_eq!(e.message, "fetch failed");
    assert_eq!(
        e.cause_code.as_deref(),
        Some("UNABLE_TO_VERIFY_LEAF_SIGNATURE")
    );
    assert_eq!(
        describe_network_error(&e),
        "UNABLE_TO_VERIFY_LEAF_SIGNATURE: the server certificate is not trusted. Install your CA in the system trust store or set SSL_CERT_FILE / SSL_CERT_DIR."
    );
}

#[test]
fn self_signed_leaf_maps_to_depth_zero() {
    let p = self_signed();
    let port = tls_server(&p, 1);
    let e = net_error(host(vec![], &[]).fetch(&format!("https://127.0.0.1:{port}/"), &vec![]));
    assert_eq!(e.cause_code.as_deref(), Some("DEPTH_ZERO_SELF_SIGNED_CERT"));
    assert!(describe_network_error(&e)
        .starts_with("DEPTH_ZERO_SELF_SIGNED_CERT: the server certificate is not trusted."));
}

#[test]
fn expired_certificate_maps_to_cert_has_expired() {
    let p = pki(true);
    let port = tls_server(&p, 1);
    let e = net_error(
        host(vec![p.ca_pem.clone()], &[]).fetch(&format!("https://127.0.0.1:{port}/"), &vec![]),
    );
    assert_eq!(e.cause_code.as_deref(), Some("CERT_HAS_EXPIRED"));
    assert!(describe_network_error(&e).starts_with("CERT_HAS_EXPIRED: "));
}

#[test]
fn connection_refused_is_fetch_failed() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let e = net_error(host(vec![], &[]).fetch(&format!("http://127.0.0.1:{port}/"), &vec![]));
    assert_eq!(describe_network_error(&e), "fetch failed");
    assert_eq!(e.cause_code.as_deref(), Some("ECONNREFUSED"));
}

#[test]
fn http_proxy_from_env_is_used() {
    let (port, rx) = http_server(1, "via proxy");
    let h = host(
        vec![],
        &[("HTTP_PROXY", &format!("http://127.0.0.1:{port}"))],
    );
    let r = h
        .fetch("http://example.invalid/products/full", &vec![])
        .unwrap();
    assert_eq!(r.body, "via proxy");
    let req = rx.recv().unwrap();
    assert!(
        req.starts_with("GET http://example.invalid/products/full HTTP/1.1\r\n"),
        "{req}"
    );
}

#[test]
fn lower_case_proxy_and_no_proxy_are_honoured() {
    let (proxy, proxy_rx) = http_server(1, "via proxy");
    let (direct, direct_rx) = http_server(1, "direct");
    let h = host(
        vec![],
        &[
            ("http_proxy", &format!("http://127.0.0.1:{proxy}")),
            ("no_proxy", "127.0.0.1"),
        ],
    );
    let r = h
        .fetch(&format!("http://127.0.0.1:{direct}/x"), &vec![])
        .unwrap();
    assert_eq!(r.body, "direct");
    assert!(direct_rx.recv().unwrap().starts_with("GET /x HTTP/1.1\r\n"));
    assert!(proxy_rx.try_recv().is_err());
}

#[test]
fn proxies_come_from_the_given_env_only() {
    // No proxy in the host's env: a direct request, whatever the process environment says.
    let (direct, rx) = http_server(1, "direct");
    let r = host(vec![], &[])
        .fetch(&format!("http://127.0.0.1:{direct}/y"), &vec![])
        .unwrap();
    assert_eq!(r.body, "direct");
    assert!(rx.recv().unwrap().starts_with("GET /y HTTP/1.1\r\n"));
}
