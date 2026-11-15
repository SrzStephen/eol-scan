//! The native [`Host`]: filesystem walking and reading, and HTTP(S) through reqwest + rustls.

use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::Duration;

use eol_core::host::{Headers, Host, HostError, Response, Timestamp};
use eol_core::net_error::NetError;
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};

use crate::tls::{client_config, CertCode};

/// Proxy settings, as `createFetch` (undici `EnvHttpProxyAgent`) reads them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct ProxyEnv {
    https: Option<String>,
    http: Option<String>,
    no_proxy: Option<String>,
}

impl ProxyEnv {
    fn from_env(env: &HashMap<String, String>) -> ProxyEnv {
        // `??` in TS: an empty upper-case value still wins over the lower-case one, then counts as unset.
        let pick = |upper: &str, lower: &str| {
            env.get(upper)
                .or_else(|| env.get(lower))
                .filter(|v| !v.is_empty())
                .cloned()
        };
        let http = pick("HTTP_PROXY", "http_proxy");
        // undici: HTTPS requests use the HTTP proxy when no HTTPS proxy is configured.
        let https = pick("HTTPS_PROXY", "https_proxy").or_else(|| http.clone());
        ProxyEnv {
            https,
            http,
            no_proxy: pick("NO_PROXY", "no_proxy"),
        }
    }
}

/// Filesystem + network access for a CLI run.
///
/// `fetch` trusts the given CA bundle (see [`crate::tls::client_config`]) and uses only the proxy
/// variables from the given environment. The HTTP client is built on first use, so offline runs never
/// touch TLS.
pub struct NativeHost {
    ca: Vec<String>,
    proxy: ProxyEnv,
    client: OnceLock<Result<reqwest::blocking::Client, NetError>>,
}

impl NativeHost {
    pub fn new(ca: Vec<String>, env: &HashMap<String, String>) -> NativeHost {
        NativeHost {
            ca,
            proxy: ProxyEnv::from_env(env),
            client: OnceLock::new(),
        }
    }

    fn client(&self) -> Result<&reqwest::blocking::Client, NetError> {
        self.client
            .get_or_init(|| self.build_client())
            .as_ref()
            .map_err(Clone::clone)
    }

    fn build_client(&self) -> Result<reqwest::blocking::Client, NetError> {
        let fail = |e: &dyn std::fmt::Display| NetError {
            message: e.to_string(),
            ..NetError::default()
        };
        let tls = client_config(&self.ca).map_err(|e| fail(&e))?;
        let no_proxy = self
            .proxy
            .no_proxy
            .as_deref()
            .and_then(reqwest::NoProxy::from_string);
        let mut b = reqwest::blocking::Client::builder()
            .tls_backend_preconfigured(tls)
            .no_proxy() // only the proxies configured below; never the process environment
            .user_agent(concat!("eol-scan/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(10))
            // undici's header/body timeouts are 300 s each; the blocking client has one overall limit.
            .timeout(Duration::from_secs(300));
        if let Some(p) = &self.proxy.https {
            b = b.proxy(
                reqwest::Proxy::https(p)
                    .map_err(|e| fail(&e))?
                    .no_proxy(no_proxy.clone()),
            );
        }
        if let Some(p) = &self.proxy.http {
            b = b.proxy(
                reqwest::Proxy::http(p)
                    .map_err(|e| fail(&e))?
                    .no_proxy(no_proxy.clone()),
            );
        }
        b.build().map_err(|e| fail(&e))
    }
}

type DynError = dyn std::error::Error + 'static;

/// Every error in the chain under `e`, including the payloads of (nested) `io::Error`s, whose
/// `source()` skips them.
fn flatten_chain<'a>(e: &'a DynError, out: &mut Vec<&'a DynError>) {
    let mut cur = Some(e);
    while let Some(err) = cur {
        out.push(err);
        if let Some(inner) = err
            .downcast_ref::<std::io::Error>()
            .and_then(|io| io.get_ref())
        {
            flatten_chain(inner as &DynError, out);
        }
        cur = err.source();
    }
}

/// The OpenSSL-style / errno-style code for a failed request, found by walking the error chain.
fn error_code(e: &DynError) -> Option<String> {
    let mut chain = Vec::new();
    flatten_chain(e, &mut chain);
    for err in &chain {
        if let Some(c) = err.downcast_ref::<CertCode>() {
            return Some(c.code.to_string());
        }
        if let Some(rustls::Error::InvalidCertificate(ce)) = err.downcast_ref::<rustls::Error>() {
            if let rustls::CertificateError::Other(o) = ce {
                if let Some(c) = o.0.downcast_ref::<CertCode>() {
                    return Some(c.code.to_string());
                }
            }
            return crate::tls::openssl_code(ce, &[], &[]).map(String::from);
        }
    }
    for err in &chain {
        if let Some(io) = err.downcast_ref::<std::io::Error>() {
            use std::io::ErrorKind::*;
            match io.kind() {
                ConnectionRefused => return Some("ECONNREFUSED".into()),
                ConnectionReset => return Some("ECONNRESET".into()),
                TimedOut => return Some("ETIMEDOUT".into()),
                _ => {}
            }
        }
    }
    let text = chain
        .iter()
        .map(|e| e.to_string())
        .collect::<Vec<_>>()
        .join("\n");
    if text.contains("dns error") || text.contains("failed to lookup address") {
        return Some("ENOTFOUND".into());
    }
    None
}

/// A reqwest failure in the shape `describe_network_error` expects: undici reports every failed
/// request as `TypeError('fetch failed')` with the real cause's code on `cause`.
fn net_error(e: &reqwest::Error) -> NetError {
    let code = error_code(e).or_else(|| e.is_timeout().then(|| "ETIMEDOUT".into()));
    NetError {
        message: "fetch failed".into(),
        code: None,
        cause_code: code,
    }
}

/// The text of a Node `fs` error (`ENOENT: no such file or directory, open '/x'`).
pub fn node_fs_error(e: &std::io::Error, syscall: &str, path: &str) -> String {
    use std::io::ErrorKind::*;
    let (code, desc) = match e.kind() {
        NotFound => ("ENOENT", "no such file or directory"),
        PermissionDenied => ("EACCES", "permission denied"),
        IsADirectory => ("EISDIR", "illegal operation on a directory"),
        NotADirectory => ("ENOTDIR", "not a directory"),
        AlreadyExists => ("EEXIST", "file already exists"),
        ReadOnlyFilesystem => ("EROFS", "read-only file system"),
        _ => {
            let msg = e.to_string();
            let msg = msg.split(" (os error").next().unwrap_or(&msg).to_string();
            return format!("{msg}, {syscall} '{path}'");
        }
    };
    if syscall == "read" {
        format!("{code}: {desc}, read")
    } else {
        format!("{code}: {desc}, {syscall} '{path}'")
    }
}

/// `readFileSync(p, 'utf8')`: lossy UTF-8, with Node's error text (a directory fails on `read`).
pub fn read_text(p: &std::path::Path) -> Result<String, String> {
    let ps = p.to_string_lossy();
    std::fs::read(p)
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .map_err(|e| {
            let syscall = if e.kind() == std::io::ErrorKind::IsADirectory {
                "read"
            } else {
                "open"
            };
            node_fs_error(&e, syscall, &ps)
        })
}

/// The literal directory prefix of a glob the engine built (`{escaped root}/pattern`): everything
/// before the first unescaped metacharacter, cut back to the last `/`. `globset::escape` writes
/// metacharacters as one-character classes (`[*]`), which are unescaped here.
fn literal_base(glob: &str) -> String {
    let b: Vec<char> = glob.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            '[' if i + 2 < b.len() && b[i + 2] == ']' => {
                out.push(b[i + 1]);
                i += 3;
            }
            '*' | '?' | '[' | ']' | '{' | '}' | '\\' => break,
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    match out.rfind('/') {
        Some(j) => out[..=j].to_string(),
        None => String::new(),
    }
}

fn glob_set(globs: &[&str]) -> GlobSet {
    let mut b = GlobSetBuilder::new();
    for g in globs {
        if let Ok(g) = GlobBuilder::new(g).literal_separator(true).build() {
            b.add(g);
        }
    }
    b.build().unwrap_or_else(|_| GlobSet::empty())
}

impl Host for NativeHost {
    fn fetch(&self, url: &str, headers: &Headers) -> eol_core::host::Result<Response> {
        let client = self.client()?;
        let mut req = client.get(url);
        for (k, v) in headers {
            req = req.header(k.as_str(), v.as_str());
        }
        let res = req.send().map_err(|e| HostError::Net(net_error(&e)))?;
        let status = res.status().as_u16();
        let headers: Headers = res
            .headers()
            .iter()
            .map(|(k, v)| {
                (
                    k.as_str().to_string(),
                    String::from_utf8_lossy(v.as_bytes()).into_owned(),
                )
            })
            .collect();
        let body = res.bytes().map_err(|e| HostError::Net(net_error(&e)))?;
        Ok(Response {
            status,
            headers,
            body: String::from_utf8_lossy(&body).into_owned(),
        })
    }

    fn read_file(&self, path: &str) -> eol_core::host::Result<String> {
        read_text(std::path::Path::new(path)).map_err(HostError::Io)
    }

    /// Walks each literal base directory of the positive globs, pruning directories that match a
    /// negated glob, following symlinks (loops are skipped). Like tinyglobby/fdir with
    /// `suppressErrors`, unreadable entries and a missing root are skipped, never an error.
    fn list_files(&self, globs: &[String]) -> eol_core::host::Result<Vec<String>> {
        let (neg, pos): (Vec<&str>, Vec<&str>) = globs
            .iter()
            .map(String::as_str)
            .partition(|g| g.starts_with('!'));
        let neg: Vec<&str> = neg.iter().map(|g| &g[1..]).collect();
        let pos_set = glob_set(&pos);
        let neg_set = glob_set(&neg);
        let mut bases: Vec<String> = pos.iter().map(|g| literal_base(g)).collect();
        bases.sort();
        bases.dedup();
        // A base inside another base is covered by the outer walk.
        let outer: Vec<String> = bases
            .iter()
            .filter(|b| !bases.iter().any(|o| o != *b && b.starts_with(o.as_str())))
            .cloned()
            .collect();

        let mut out = Vec::new();
        for base in outer {
            let walk_root = if base.is_empty() {
                ".".to_string()
            } else {
                base.clone()
            };
            let walker = walkdir::WalkDir::new(&walk_root)
                .follow_links(true)
                .min_depth(1)
                .into_iter();
            let walker = walker.filter_entry(|e| {
                if !e.file_type().is_dir() {
                    return true;
                }
                let p = join_rel(&base, e.path(), &walk_root);
                !neg_set.is_match(&p) && !neg_set.is_match(format!("{p}/"))
            });
            for entry in walker.flatten() {
                if entry.file_type().is_dir() {
                    continue;
                }
                let p = join_rel(&base, entry.path(), &walk_root);
                if pos_set.is_match(&p) && !neg_set.is_match(&p) {
                    out.push(p);
                }
            }
        }
        Ok(out)
    }

    fn now(&self) -> Timestamp {
        let ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        Timestamp(ms)
    }
}

/// `{base}{path relative to the walk root}` with `/` separators, echoing the base's spelling.
fn join_rel(base: &str, path: &std::path::Path, walk_root: &str) -> String {
    let rel = path.strip_prefix(walk_root).unwrap_or(path);
    let rel: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    format!("{base}{}", rel.join("/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fs_error_text() {
        let e = std::io::Error::from(std::io::ErrorKind::NotFound);
        assert_eq!(
            node_fs_error(&e, "open", "/x"),
            "ENOENT: no such file or directory, open '/x'"
        );
        let e = std::io::Error::from(std::io::ErrorKind::IsADirectory);
        assert_eq!(
            node_fs_error(&e, "read", "/x"),
            "EISDIR: illegal operation on a directory, read"
        );
        let d = tempfile::tempdir().unwrap();
        let h = NativeHost::new(vec![], &HashMap::new());
        let missing = d.path().join("nope").to_string_lossy().into_owned();
        assert_eq!(
            h.read_file(&missing),
            Err(HostError::Io(format!(
                "ENOENT: no such file or directory, open '{missing}'"
            )))
        );
        std::fs::write(d.path().join("bad"), b"a\xffb").unwrap();
        assert_eq!(
            h.read_file(&d.path().join("bad").to_string_lossy())
                .unwrap(),
            "a\u{fffd}b"
        );
    }

    #[test]
    fn literal_base_unescapes_globset_escapes() {
        assert_eq!(literal_base("/r/**/.nvmrc"), "/r/");
        assert_eq!(
            literal_base(&format!("{}**/x", globset::escape("/w/[a]*/"))),
            "/w/[a]*/"
        );
        assert_eq!(literal_base("C:/w/x/*.yml"), "C:/w/x/");
        assert_eq!(literal_base("**/x"), "");
    }

    #[test]
    fn proxy_env_follows_undici() {
        let e = |pairs: &[(&str, &str)]| {
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect::<HashMap<_, _>>()
        };
        let p = ProxyEnv::from_env(&e(&[("http_proxy", "http://h"), ("NO_PROXY", "x")]));
        assert_eq!(
            p,
            ProxyEnv {
                https: Some("http://h".into()),
                http: Some("http://h".into()),
                no_proxy: Some("x".into())
            }
        );
        let p = ProxyEnv::from_env(&e(&[
            ("HTTPS_PROXY", "http://s"),
            ("https_proxy", "http://t"),
        ]));
        assert_eq!((p.https.as_deref(), p.http), (Some("http://s"), None));
        assert_eq!(
            ProxyEnv::from_env(&e(&[("HTTP_PROXY", "")])),
            ProxyEnv::default()
        );
    }

    #[test]
    fn list_files_walks_prunes_and_echoes_the_root() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().to_string_lossy().replace('\\', "/");
        for f in [
            "a/.nvmrc",
            "node_modules/x/.nvmrc",
            ".nvmrc",
            "b/c/.nvmrc",
            "b/c/other",
        ] {
            let p = d.path().join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "16").unwrap();
        }
        let prefix = globset::escape(&format!("{root}/"));
        let h = NativeHost::new(vec![], &HashMap::new());
        let mut got = h
            .list_files(&[
                format!("{prefix}**/.nvmrc"),
                format!("!{prefix}**/node_modules/**"),
            ])
            .unwrap();
        got.sort();
        assert_eq!(
            got,
            [
                format!("{root}/.nvmrc"),
                format!("{root}/a/.nvmrc"),
                format!("{root}/b/c/.nvmrc")
            ]
        );
        // Missing root: empty, not an error.
        assert_eq!(
            h.list_files(&[format!("{prefix}nope/**/x")]).unwrap(),
            Vec::<String>::new()
        );
    }

    #[cfg(unix)]
    #[test]
    fn list_files_skips_unreadable_dirs_and_symlink_loops() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let root = d.path().to_string_lossy().into_owned();
        std::fs::create_dir_all(d.path().join("locked")).unwrap();
        std::fs::write(d.path().join("locked/.nvmrc"), "16").unwrap();
        std::fs::write(d.path().join(".nvmrc"), "16").unwrap();
        std::os::unix::fs::symlink(d.path(), d.path().join("loop")).unwrap();
        std::fs::set_permissions(
            d.path().join("locked"),
            std::fs::Permissions::from_mode(0o000),
        )
        .unwrap();
        let h = NativeHost::new(vec![], &HashMap::new());
        let got = h.list_files(&[format!("{}**/.nvmrc", globset::escape(&format!("{root}/")))]);
        std::fs::set_permissions(
            d.path().join("locked"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        let got = got.unwrap();
        assert!(got.contains(&format!("{root}/.nvmrc")), "{got:?}");
    }
}
