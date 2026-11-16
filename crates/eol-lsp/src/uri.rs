//! `file:` URI helpers: ports of the Node/JS functions the TS server used (`encodeURIComponent`,
//! `decodeURIComponent`, `pathToFileURL`, `fileURLToPath`). Paths use `/` separators (the
//! [`eol_core::host::Host`] path contract); a Windows drive path is `c:/x`.

const HEX: &[u8; 16] = b"0123456789ABCDEF";

fn encode(s: &str, keep: impl Fn(u8) -> bool) -> String {
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        if keep(b) {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 15) as usize] as char);
        }
    }
    out
}

/// JS `encodeURIComponent`.
pub fn encode_uri_component(s: &str) -> String {
    encode(s, |b| {
        b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b)
    })
}

/// JS `decodeURIComponent`, lenient: malformed escapes are kept literally and invalid UTF-8 is
/// replaced (JS throws a `URIError` instead).
pub fn decode_uri_component(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = |c: u8| (c as char).to_digit(16);
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Node `pathToFileURL(path).href` for an absolute `/`-separated path.
pub fn path_to_file_uri(path: &str) -> String {
    let encoded = encode(path, |b| {
        b > 0x20 && b < 0x7f && !b"\"#%<>?`{}\\".contains(&b)
    });
    if encoded.starts_with('/') {
        format!("file://{encoded}")
    } else {
        // `c:/x` -> `file:///c:/x`
        format!("file:///{encoded}")
    }
}

/// Node `fileURLToPath(uri)` with `/` separators: `file:///a%20b` -> `/a b`, `file:///c:/x` ->
/// `c:/x`, `file://server/share` -> `//server/share`. A non-`file:` URI is returned decoded as is
/// (Node throws).
pub fn file_uri_to_path(uri: &str) -> String {
    let Some(rest) = uri
        .strip_prefix("file://")
        .or_else(|| uri.strip_prefix("FILE://"))
    else {
        return decode_uri_component(uri);
    };
    let (host, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let path = decode_uri_component(path);
    if !host.is_empty() && !host.eq_ignore_ascii_case("localhost") {
        return format!("//{host}{path}");
    }
    let b = path.as_bytes();
    if b.len() >= 3 && b[0] == b'/' && b[1].is_ascii_alphabetic() && b[2] == b':' {
        return path[1..].to_string();
    }
    path
}

/// Drop trailing `/` (keeping a root such as `/` or `c:/`).
pub fn trim_trailing_slashes(path: &str) -> &str {
    let t = path.trim_end_matches('/');
    if t.is_empty() || t.ends_with(':') {
        &path[..(t.len() + 1).min(path.len())]
    } else {
        t
    }
}

/// `join(dir, name)` for `/`-separated paths.
pub fn join(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

/// The parent directory (`/a/b` -> `/a`, `/a` -> `/`, `c:/a` -> `c:/`); `None` at a root.
pub fn parent(dir: &str) -> Option<&str> {
    if dir.ends_with('/') {
        return None;
    }
    let i = dir.rfind('/')?;
    let up = &dir[..i];
    if up.is_empty() || up.ends_with(':') {
        Some(&dir[..=i])
    } else {
        Some(up)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_component() {
        assert_eq!(
            encode_uri_component("a b/ü😀@+#"),
            "a%20b%2F%C3%BC%F0%9F%98%80%40%2B%23"
        );
        assert_eq!(encode_uri_component("A-z_0.!~*'()"), "A-z_0.!~*'()");
    }

    #[test]
    fn decode_component() {
        assert_eq!(decode_uri_component("a%20b%C3%BC%F0%9F%98%80"), "a bü😀");
        assert_eq!(decode_uri_component("100%"), "100%");
        assert_eq!(decode_uri_component("%zz%4"), "%zz%4");
        assert_eq!(decode_uri_component("%2f"), "/");
    }

    #[test]
    fn path_uri_round_trip() {
        assert_eq!(
            path_to_file_uri("/ws/a b/ü#?.txt"),
            "file:///ws/a%20b/%C3%BC%23%3F.txt"
        );
        assert_eq!(path_to_file_uri("/x/@+,;=$&"), "file:///x/@+,;=$&");
        assert_eq!(path_to_file_uri("c:/Users/x"), "file:///c:/Users/x");
        assert_eq!(
            file_uri_to_path("file:///ws/a%20b/%C3%BC%23%3F.txt"),
            "/ws/a b/ü#?.txt"
        );
        assert_eq!(file_uri_to_path("file:///c%3A/Users/x"), "c:/Users/x");
        assert_eq!(file_uri_to_path("file:///C:/x"), "C:/x");
        assert_eq!(
            file_uri_to_path("file://server/share/x"),
            "//server/share/x"
        );
        assert_eq!(file_uri_to_path("file://localhost/etc"), "/etc");
        assert_eq!(file_uri_to_path("file:///"), "/");
    }

    #[test]
    fn path_parts() {
        assert_eq!(trim_trailing_slashes("/r//"), "/r");
        assert_eq!(trim_trailing_slashes("/"), "/");
        assert_eq!(trim_trailing_slashes("c:/"), "c:/");
        assert_eq!(join("/", "a"), "/a");
        assert_eq!(join("/r", "a"), "/r/a");
        assert_eq!(parent("/a/b"), Some("/a"));
        assert_eq!(parent("/a"), Some("/"));
        assert_eq!(parent("/"), None);
        assert_eq!(parent("c:/a"), Some("c:/"));
        assert_eq!(parent("c:/"), None);
        assert_eq!(parent("rel"), None);
    }
}
