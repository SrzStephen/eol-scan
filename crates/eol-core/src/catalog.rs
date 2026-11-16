//! The endoflife.date catalog: products by name, alias resolution, codenames, and the alias-table
//! check the nightly job runs.

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use crate::types::{Ecosystem, Product, RawCatalogFile};

const ALIASES: &str = include_str!("../data/aliases.json");

/// The embedded alias table as parsed JSON.
pub fn aliases_json() -> Value {
    serde_json::from_str(ALIASES).expect("aliases.json is valid JSON")
}

pub(crate) fn eco_str(e: Ecosystem) -> &'static str {
    match e {
        Ecosystem::Runtime => "runtime",
        Ecosystem::Docker => "docker",
        Ecosystem::Npm => "npm",
        Ecosystem::Pypi => "pypi",
        Ecosystem::Gem => "gem",
        Ecosystem::Composer => "composer",
        Ecosystem::Maven => "maven",
        Ecosystem::Nuget => "nuget",
        Ecosystem::Golang => "golang",
    }
}

/// Decode `%XX` escapes as UTF-8, like `decodeURIComponent`; `None` on malformed input.
fn decode_uri_component(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            if !hex.bytes().all(|c| c.is_ascii_hexdigit()) {
                return None;
            }
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Case-insensitive replace of every `%40` with `@`.
fn replace_pct40(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = String::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && s.get(i..i + 3)
                .is_some_and(|t| t.eq_ignore_ascii_case("%40"))
        {
            out.push('@');
            i += 3;
        } else {
            let ch = s[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

/// `pkg:<type>/<namespace/name>`: lower-cased, %40 decoded, qualifiers/version/subpath stripped,
/// docker `library/` removed.
pub fn normalise_purl(purl: &str) -> String {
    let mut s = purl.trim();
    if s.len() >= 4 && s.is_char_boundary(4) && s[..4].eq_ignore_ascii_case("pkg:") {
        s = s[4..].trim_start_matches('/');
    }
    let s = s.split('#').next().unwrap_or("");
    let s = s.split('?').next().unwrap_or("");
    let (ty, rest) = match s.find('/') {
        Some(i) => (&s[..i], &s[i + 1..]),
        None => (s, ""),
    };
    let ty = ty.to_lowercase();
    let mut rest = decode_uri_component(rest).unwrap_or_else(|| replace_pct40(rest));
    if let Some(at) = rest.rfind('@') {
        if at > 0 {
            rest.truncate(at); // version; a leading scope '@' (index 0) is kept
        }
    }
    let mut rest = rest.to_lowercase();
    if ty == "docker" {
        if let Some(r) = rest.strip_prefix("library/") {
            rest = r.to_string();
        }
    }
    format!("pkg:{ty}/{rest}")
}

pub struct Catalog {
    pub schema_version: String,
    pub generated_at: String,
    products: Vec<Product>,
    by_name: HashMap<String, usize>,
    by_purl: HashMap<String, usize>,
    /// ecosystem -> alias -> product name
    tables: HashMap<String, HashMap<String, String>>,
    codenames: HashMap<String, Vec<(String, String)>>,
}

fn str_map(v: &Value) -> Vec<(String, String)> {
    v.as_object()
        .map(|o| {
            o.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                .collect()
        })
        .unwrap_or_default()
}

impl Catalog {
    pub fn build(raw: RawCatalogFile) -> Catalog {
        let products = raw.result;
        let mut by_name = HashMap::new();
        let mut by_purl = HashMap::new();
        for (i, p) in products.iter().enumerate() {
            by_name.insert(p.name.clone(), i);
            for id in &p.identifiers {
                if id.kind != "purl" {
                    continue;
                }
                by_purl.entry(normalise_purl(&id.id)).or_insert(i);
            }
        }
        let mut tables = HashMap::new();
        let mut codenames = HashMap::new();
        if let Value::Object(top) = aliases_json() {
            for (k, v) in &top {
                if k == "codenames" {
                    if let Value::Object(o) = v {
                        for (product, m) in o {
                            codenames.insert(product.clone(), str_map(m));
                        }
                    }
                } else {
                    tables.insert(k.clone(), str_map(v).into_iter().collect());
                }
            }
        }
        Catalog {
            schema_version: raw.schema_version,
            generated_at: raw.generated_at,
            products,
            by_name,
            by_purl,
            tables,
            codenames,
        }
    }

    pub fn get(&self, name: &str) -> Option<&Product> {
        self.by_name.get(name).map(|&i| &self.products[i])
    }

    pub fn resolve(&self, ecosystem: Ecosystem, name: &str) -> Option<&Product> {
        let mut n = name;
        if ecosystem == Ecosystem::Docker {
            if let Some(r) = n
                .strip_prefix("index.docker.io/")
                .or_else(|| n.strip_prefix("docker.io/"))
            {
                n = r;
            }
            n = n.strip_prefix("library/").unwrap_or(n);
        }
        let eco = eco_str(ecosystem);
        let key = normalise_purl(&format!("pkg:{eco}/{n}"));
        if let Some(&i) = self.by_purl.get(&key) {
            return Some(&self.products[i]);
        }
        if let Some(table) = self.tables.get(eco) {
            let target = table
                .get(n)
                .or_else(|| table.get(&n.to_lowercase()))
                .filter(|t| !t.is_empty());
            if let Some(t) = target {
                return self.get(t);
            }
        }
        if ecosystem == Ecosystem::Runtime {
            return self.get(n).or_else(|| self.get(&n.to_lowercase()));
        }
        None
    }

    pub fn codenames(&self, product: &str) -> Vec<(String, String)> {
        self.codenames.get(product).cloned().unwrap_or_default()
    }

    pub fn all(&self) -> &[Product] {
        &self.products
    }
}

/// Port of `checkAliases`: alias targets / detector product ids absent from the catalog.
pub fn check_aliases(
    raw: &RawCatalogFile,
    aliases: &Value,
    detector_products: &[&str],
) -> Vec<String> {
    let names: HashSet<&str> = raw.result.iter().map(|p| p.name.as_str()).collect();
    let mut problems = Vec::new();
    if let Value::Object(top) = aliases {
        for (eco, map) in top {
            let Value::Object(map) = map else { continue };
            if eco == "codenames" {
                for product in map.keys() {
                    if !names.contains(product.as_str()) {
                        problems.push(format!("aliases.codenames[\"{product}\"] not in catalog"));
                    }
                }
                continue;
            }
            for (key, target) in map {
                if let Some(t) = target.as_str() {
                    if !names.contains(t) {
                        problems.push(format!("aliases.{eco}[\"{key}\"] → \"{t}\" not in catalog"));
                    }
                }
            }
        }
    }
    for p in detector_products {
        if !names.contains(p) {
            problems.push(format!("detector product \"{p}\" not in catalog"));
        }
    }
    problems
}
