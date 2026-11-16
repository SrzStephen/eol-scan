//! Port of `engine/scan.ts`: collect files, run detectors, resolve products and precedence,
//! classify, apply ignores, sort.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use serde::ser::SerializeMap;
use serde::{Deserialize, Serialize, Serializer};

use super::collect::{collect_files, Root};
use super::{has_inline_ignore, js_cmp, resolve_precedence};
use crate::catalog::Catalog;
use crate::classify::classify;
use crate::config::ignore::{match_ignore, IgnoreKey};
use crate::config::Config;
use crate::detectors::{default_registry, DetectContext, Finding, Registry, SourceFile};
use crate::host::{Host, HostError};
use crate::matcher::match_cycle;
use crate::messages::{format_message, latest_supported, unknown_message, MessageInput};
use crate::types::{ClassKind, Ecosystem, Range, Source, Tier};

/// Files larger than this (in UTF-8 bytes) are not handed to detectors; the scan records a
/// [`ScanError`] for them instead. TS has no cap; detectors have none either, so this bounds the
/// work a single pathological file can cause. Generous: well above the 20 MB lockfiles the
/// detectors are tested against. Hosts should refuse a file whose size on disk exceeds it with an
/// [`HostError::TooLarge`] instead of reading it (a file that large always decodes to more UTF-8
/// bytes).
pub const MAX_FILE_BYTES: usize = 50 * 1024 * 1024;

/// `{ cycle, eolFrom }` of the newest supported release.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LatestCycle {
    pub cycle: String,
    pub eol_from: Option<String>,
}

/// TS `{ kind: 'config'; index; line; hasReason } | { kind: 'inline' }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum IgnoredBy {
    Config {
        index: usize,
        line: u32,
        #[serde(rename = "hasReason")]
        has_reason: bool,
    },
    Inline,
}

/// One inventory row (TS `InventoryItem`). Serialises with the same keys, omissions and key order
/// as the TS object literal (which differs between known and `unknown` items).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InventoryItem {
    pub id: String,
    pub detector: String,
    pub ecosystem: Ecosystem,
    pub name: String,
    pub raw_version: String,
    #[serde(default)]
    pub version: Option<String>,
    pub source: Source,
    pub context: String,
    pub file: String,
    pub range: Range,
    pub anchor_file: String,
    pub anchor_range: Range,
    #[serde(default)]
    pub product: Option<String>,
    #[serde(default)]
    pub product_label: Option<String>,
    #[serde(default)]
    pub cycle: Option<String>,
    #[serde(default)]
    pub release_date: Option<String>,
    #[serde(default)]
    pub latest_patch: Option<String>,
    pub tier: Tier,
    #[serde(default)]
    pub kind: Option<ClassKind>,
    #[serde(default)]
    pub date: Option<String>,
    #[serde(default)]
    pub days_until: Option<i64>,
    pub message: String,
    #[serde(default)]
    pub link: Option<String>,
    #[serde(default)]
    pub latest: Option<LatestCycle>,
    #[serde(default)]
    pub ignored_by: Option<IgnoredBy>,
}

impl Serialize for InventoryItem {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut m = s.serialize_map(None)?;
        macro_rules! opt {
            ($k:literal, $v:expr) => {
                if let Some(v) = &$v {
                    m.serialize_entry($k, v)?;
                }
            };
        }
        m.serialize_entry("id", &self.id)?;
        m.serialize_entry("detector", &self.detector)?;
        m.serialize_entry("ecosystem", &self.ecosystem)?;
        m.serialize_entry("name", &self.name)?;
        m.serialize_entry("rawVersion", &self.raw_version)?;
        m.serialize_entry("source", &self.source)?;
        m.serialize_entry("context", &self.context)?;
        m.serialize_entry("file", &self.file)?;
        m.serialize_entry("range", &self.range)?;
        m.serialize_entry("anchorFile", &self.anchor_file)?;
        m.serialize_entry("anchorRange", &self.anchor_range)?;
        opt!("version", self.version);
        if self.tier == Tier::Unknown {
            m.serialize_entry("tier", &self.tier)?;
            opt!("product", self.product);
            opt!("productLabel", self.product_label);
            opt!("link", self.link);
            m.serialize_entry("message", &self.message)?;
            // Never set on unknown items by `scan`; written so serialisation stays lossless.
            opt!("cycle", self.cycle);
            opt!("releaseDate", self.release_date);
            opt!("latestPatch", self.latest_patch);
            opt!("kind", self.kind);
            opt!("date", self.date);
            opt!("daysUntil", self.days_until);
            opt!("latest", self.latest);
        } else {
            opt!("product", self.product);
            opt!("productLabel", self.product_label);
            opt!("cycle", self.cycle);
            opt!("releaseDate", self.release_date);
            opt!("latestPatch", self.latest_patch);
            m.serialize_entry("tier", &self.tier)?;
            opt!("kind", self.kind);
            opt!("date", self.date);
            opt!("daysUntil", self.days_until);
            m.serialize_entry("message", &self.message)?;
            opt!("link", self.link);
            opt!("latest", self.latest);
        }
        opt!("ignoredBy", self.ignored_by);
        m.end()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScanError {
    pub file: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScanResult {
    pub items: Vec<InventoryItem>,
    pub errors: Vec<ScanError>,
}

pub struct ScanOptions<'a> {
    /// Paths given to the host are `{root}/{relative path}` (see [`Host`]).
    pub root: String,
    /// Restrict the scan to these files (relative to `root`, or absolute).
    pub files: Option<Vec<String>>,
    pub config: Config,
    pub catalog: &'a Catalog,
    /// `YYYY-MM-DD`.
    pub today: String,
}

enum Loaded {
    Text(Rc<str>),
    Unreadable,
    /// Contains a NUL byte: skipped silently.
    Binary,
    TooLarge,
}

/// Root-relative file reads through the host, each file read at most once per scan (TS `textCache`).
struct Files<'a> {
    host: &'a dyn Host,
    root: Root,
    cache: RefCell<HashMap<String, Rc<Loaded>>>,
}

impl Files<'_> {
    fn get(&self, rel: &str) -> Rc<Loaded> {
        if let Some(l) = self.cache.borrow().get(rel) {
            return l.clone();
        }
        let l = Rc::new(match self.host.read_file(&self.root.join(rel)) {
            // The host refused an over-cap file before reading it (see `Host::read_file`).
            Err(HostError::TooLarge { .. }) => Loaded::TooLarge,
            Err(_) => Loaded::Unreadable,
            Ok(t) if t.contains('\0') => Loaded::Binary,
            Ok(t) if t.len() > MAX_FILE_BYTES => Loaded::TooLarge,
            Ok(t) => Loaded::Text(t.into()),
        });
        self.cache.borrow_mut().insert(rel.to_string(), l.clone());
        l
    }
}

impl DetectContext for Files<'_> {
    fn read_file(&self, rel: &str) -> Option<Rc<str>> {
        match &*self.get(rel) {
            Loaded::Text(t) => Some(t.clone()),
            _ => None,
        }
    }
}

/// Scan with every detector ([`default_registry`]).
pub fn scan(host: &dyn Host, opts: &ScanOptions) -> ScanResult {
    scan_with(host, opts, default_registry())
}

/// Scan with the given detectors (TS `ScanOptions.detectors`).
pub fn scan_with(host: &dyn Host, opts: &ScanOptions, registry: &Registry) -> ScanResult {
    let ScanOptions {
        root,
        config,
        catalog,
        today,
        ..
    } = opts;
    let mut errors = Vec::new();
    let collected = collect_files(
        host,
        root,
        registry,
        config,
        opts.files.as_deref(),
        &mut errors,
    );
    let files = Files {
        host,
        root: Root::new(root),
        cache: RefCell::new(HashMap::new()),
    };

    let mut findings: Vec<Finding> = Vec::new();
    for c in &collected {
        let loaded = files.get(&c.path);
        let text = match &*loaded {
            Loaded::Text(t) => t,
            Loaded::Binary => continue,
            Loaded::Unreadable => {
                errors.push(ScanError {
                    file: c.path.clone(),
                    message: "Could not read file".into(),
                });
                continue;
            }
            Loaded::TooLarge => {
                errors.push(ScanError {
                    file: c.path.clone(),
                    message: format!(
                        "File is too large to scan (over {} MiB)",
                        MAX_FILE_BYTES / (1024 * 1024)
                    ),
                });
                continue;
            }
        };
        let file = SourceFile {
            path: c.path.clone(),
            text: text.clone(),
        };
        // Every detector runs; one failing does not stop the others (TS try/catch per detector).
        for &i in &c.detectors {
            match registry.detectors()[i].detect(&file, &files) {
                Ok(found) => findings.extend(found),
                Err(e) => errors.push(ScanError {
                    file: c.path.clone(),
                    message: e.message,
                }),
            }
        }
    }

    let findings: Vec<Finding> = findings
        .into_iter()
        .filter_map(|mut f| {
            if f.product.is_none() {
                f.product = catalog
                    .resolve(f.ecosystem, &f.name)
                    .map(|p| p.name.clone());
                if f.product.is_none() && f.optional {
                    return None;
                }
            }
            Some(f)
        })
        .collect();
    let findings = resolve_precedence(findings);

    let mut items: Vec<InventoryItem> = findings
        .into_iter()
        .map(|f| to_item(f, &files, config, catalog, today))
        .collect();

    items.sort_by(|a, b| {
        js_cmp(&a.anchor_file, &b.anchor_file)
            .then(a.anchor_range.start.line.cmp(&b.anchor_range.start.line))
            .then_with(|| js_cmp(&a.file, &b.file))
            .then(a.range.start.line.cmp(&b.range.start.line))
            .then(a.range.start.character.cmp(&b.range.start.character))
            .then_with(|| js_cmp(&a.id, &b.id))
    });
    ScanResult { items, errors }
}

fn to_item(
    f: Finding,
    files: &Files,
    config: &Config,
    catalog: &Catalog,
    today: &str,
) -> InventoryItem {
    let (anchor_file, anchor_range) = match f.anchor {
        Some(a) => (a.file, a.range),
        None => (f.file.clone(), f.range),
    };
    let product = f.product.as_deref().and_then(|p| catalog.get(p));
    let release = match (product, &f.version) {
        (Some(p), Some(v)) => match_cycle(p, v, &catalog.codenames(&p.name)),
        _ => None,
    };
    let shown_version = f.version.as_deref().unwrap_or(&f.raw_version);
    let mut item = InventoryItem {
        id: String::new(),
        detector: f.detector,
        ecosystem: f.ecosystem,
        name: f.name,
        raw_version: f.raw_version.clone(),
        version: f.version.clone(),
        source: f.source,
        context: f.context,
        file: f.file,
        range: f.range,
        anchor_file,
        anchor_range,
        product: None,
        product_label: None,
        cycle: None,
        release_date: None,
        latest_patch: None,
        tier: Tier::Unknown,
        kind: None,
        date: None,
        days_until: None,
        message: String::new(),
        link: None,
        latest: None,
        ignored_by: None,
    };
    match (product, release) {
        (Some(product), Some(release)) => {
            let c = classify(release, today, &config.tiers);
            let latest = if c.tier == Tier::Ok {
                None
            } else {
                latest_supported(product, today)
            };
            item.id = format!(
                "{}:{}:{}:{shown_version}",
                item.anchor_file, item.anchor_range.start.line, product.name
            );
            item.product = Some(product.name.clone());
            item.product_label = Some(product.label.clone());
            item.cycle = Some(release.name.clone());
            item.release_date = Some(release.release_date.clone());
            item.latest_patch = release.latest.as_ref().map(|l| l.name.clone());
            item.message = format_message(&MessageInput {
                product: &product.name,
                cycle: &release.name,
                source: item.source,
                context: &item.context,
                release,
                classification: &c,
                latest,
            });
            item.tier = c.tier;
            item.kind = c.kind;
            item.date = c.date;
            item.days_until = c.days_until;
            item.link = Some(format!("https://endoflife.date/{}", product.name));
            item.latest = latest.map(|l| LatestCycle {
                cycle: l.name.clone(),
                eol_from: l.eol_from.clone(),
            });
        }
        _ => {
            item.id = format!(
                "{}:{}:{}:{shown_version}",
                item.anchor_file,
                item.anchor_range.start.line,
                f.product.as_deref().unwrap_or(&item.name)
            );
            item.product = f.product.clone();
            if let Some(p) = product {
                item.product_label = Some(p.label.clone());
                item.link = Some(format!("https://endoflife.date/{}", p.name));
            }
            item.message = unknown_message(
                &item.name,
                &item.raw_version,
                &item.context,
                product.is_some(),
            );
        }
    }

    let inline = match &*files.get(&item.anchor_file) {
        Loaded::Text(t) => has_inline_ignore(t, item.anchor_range.start.line),
        _ => false,
    };
    if inline {
        item.ignored_by = Some(IgnoredBy::Inline);
    } else if let Some(rule) = match_ignore(
        &IgnoreKey {
            file: &item.anchor_file,
            product: item.product.as_deref(),
            cycle: item.cycle.as_deref(),
        },
        &config.ignore,
        today,
    ) {
        item.ignored_by = Some(IgnoredBy::Config {
            index: rule.index,
            line: rule.line,
            has_reason: rule.reason.is_some_and(|r| !r.is_empty()),
        });
    }
    item
}
