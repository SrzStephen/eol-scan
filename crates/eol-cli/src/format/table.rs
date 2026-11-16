//! The `--format table` report: findings grouped by tier and headline, for a terminal.

use std::cmp::Ordering;
use std::collections::HashMap;

use eol_core::engine::{IgnoredBy, InventoryItem, ScanResult};
use eol_core::types::Tier;

use super::colors::Colors;

/// `TIER_RANK`: `--fail-on` thresholds.
pub fn tier_rank(t: Tier) -> Option<u8> {
    match t {
        Tier::Orange => Some(1),
        Tier::Yellow => Some(2),
        Tier::Red => Some(3),
        Tier::Ok | Tier::Unknown => None,
    }
}

#[derive(Debug, Clone, Default)]
pub struct TableOptions {
    pub color: bool,
    pub catalog_warning: Option<String>,
    pub hint: bool,
}

fn line_no(i: &InventoryItem) -> u32 {
    i.anchor_range.start.line + 1
}

fn row(i: &InventoryItem, text: &str) -> String {
    format!("  {}:{}  {}", i.anchor_file, line_no(i), text)
}

/// The message without its ` (context)` part (first occurrence, as `String.prototype.replace`).
pub fn headline(i: &InventoryItem) -> String {
    if i.context.is_empty() {
        i.message.clone()
    } else {
        i.message.replacen(&format!(" ({})", i.context), "", 1)
    }
}

/// JS `a < b` on strings (UTF-16 code unit order).
fn js_cmp(a: &str, b: &str) -> Ordering {
    if a.is_ascii() && b.is_ascii() {
        a.cmp(b)
    } else {
        a.encode_utf16().cmp(b.encode_utf16())
    }
}

/// ASCII characters in ICU root-collation primary order (as `localeCompare` sorts them in Node);
/// letters appear lower-case first, upper-case follows with the same primary weight.
const ICU_ASCII: &str = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789aAbBcCdDeEfFgGhHiIjJkKlLmMnNoOpPqQrRsStTuUvVwWxXyYzZ";

/// (primary, tertiary) weights of one character for [`locale_cmp`].
fn weights(c: char) -> (u32, u32) {
    if c.is_ascii_alphabetic() {
        let lower = c.to_ascii_lowercase();
        let idx = ICU_ASCII.find(lower).unwrap_or(0) as u32;
        return (idx, u32::from(c.is_ascii_uppercase()));
    }
    if let Some(idx) = ICU_ASCII.find(c) {
        if c.is_ascii() {
            return (idx as u32, 0);
        }
    }
    // Outside ASCII: after every ASCII character, by lower-cased code point.
    let lower = c.to_lowercase().next().unwrap_or(c);
    (ICU_ASCII.len() as u32 + lower as u32, u32::from(lower != c))
}

/// Approximation of `String.prototype.localeCompare` (ICU root collation) that is exact for the
/// printable ASCII paths eol-scan reports: primary weights first (case-insensitive, punctuation
/// before digits before letters), then case (lower before upper). Non-ASCII characters sort after
/// ASCII by code point; ICU's full multi-level tables for them are not reproduced.
pub fn locale_cmp(a: &str, b: &str) -> Ordering {
    let pa: Vec<(u32, u32)> = a.chars().map(weights).collect();
    let pb: Vec<(u32, u32)> = b.chars().map(weights).collect();
    let prim = pa.iter().map(|w| w.0).cmp(pb.iter().map(|w| w.0));
    prim.then_with(|| pa.iter().map(|w| w.1).cmp(pb.iter().map(|w| w.1)))
}

struct Group<'a> {
    key: String,
    items: Vec<&'a InventoryItem>,
    date: Option<String>,
}

fn group_items<'a>(items: &[&'a InventoryItem]) -> Vec<Group<'a>> {
    let mut groups: Vec<Group<'a>> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for &i in items {
        let key = headline(i);
        let n = *index.entry(key.clone()).or_insert_with(|| {
            groups.push(Group {
                key,
                items: vec![],
                date: None,
            });
            groups.len() - 1
        });
        let g = &mut groups[n];
        g.items.push(i);
        if let Some(d) = i.date() {
            if g.date
                .as_ref()
                .is_none_or(|gd| js_cmp(d, gd) == Ordering::Less)
            {
                g.date = Some(d.to_string());
            }
        }
    }
    for g in &mut groups {
        g.items.sort_by(|a, b| {
            locale_cmp(&a.anchor_file, &b.anchor_file)
                .then(a.anchor_range.start.line.cmp(&b.anchor_range.start.line))
        });
    }
    groups.sort_by(|a, b| {
        if a.date != b.date {
            return match (&a.date, &b.date) {
                (None, _) => Ordering::Greater,
                (_, None) => Ordering::Less,
                (Some(x), Some(y)) => js_cmp(x, y),
            };
        }
        b.items
            .len()
            .cmp(&a.items.len())
            .then_with(|| js_cmp(&a.key, &b.key))
    });
    groups
}

pub fn format_table(result: &ScanResult, opts: &TableOptions) -> String {
    let c = Colors::new(opts.color);
    let live: Vec<&InventoryItem> = result
        .items
        .iter()
        .filter(|i| i.ignored_by.is_none())
        .collect();
    let ignored: Vec<&InventoryItem> = result
        .items
        .iter()
        .filter(|i| i.ignored_by.is_some())
        .collect();
    let no_reason: Vec<&InventoryItem> = ignored
        .iter()
        .copied()
        .filter(|i| {
            matches!(
                i.ignored_by,
                Some(IgnoredBy::Config {
                    has_reason: false,
                    ..
                })
            )
        })
        .collect();

    type Paint = fn(&Colors, &str) -> String;
    let groups: [(&str, Tier, Paint); 4] = [
        ("End of life", Tier::Red, |c, s| c.red(s)),
        ("Expiring soon", Tier::Yellow, |c, s| c.yellow(s)),
        ("Active support ended", Tier::Orange, |c, s| {
            c.yellow(&c.dim(s))
        }),
        ("Unrecognised", Tier::Unknown, |c, s| c.dim(s)),
    ];

    let mut lines: Vec<String> = Vec::new();
    let mut counts: HashMap<Tier, usize> = HashMap::new();
    for (title, tier, paint) in groups {
        let items: Vec<&InventoryItem> =
            live.iter().copied().filter(|i| i.tier() == tier).collect();
        counts.insert(tier, items.len());
        if items.is_empty() {
            continue;
        }
        lines.push(c.bold(&paint(&c, &format!("{title} ({})", items.len()))));
        if tier == Tier::Unknown {
            for i in &items {
                lines.push(row(i, &i.message));
            }
        } else {
            for grp in group_items(&items) {
                let first = grp.items[0];
                if grp.items.len() == 1 {
                    lines.push(row(first, &first.message));
                    continue;
                }
                lines.push(format!(
                    "  {}   {}",
                    c.bold(&grp.key),
                    c.dim(&format!("{} locations", grp.items.len()))
                ));
                for i in &grp.items {
                    lines.push(format!(
                        "    {}:{}  {}",
                        i.anchor_file,
                        line_no(i),
                        i.context
                    ));
                }
            }
        }
        lines.push(String::new());
    }
    if !no_reason.is_empty() {
        lines.push(c.bold(&format!("Ignored without a reason ({})", no_reason.len())));
        for i in &no_reason {
            let text = format!(
                "{} {}",
                i.product.as_deref().unwrap_or(&i.name),
                i.cycle().unwrap_or(&i.raw_version)
            );
            lines.push(row(i, &text));
        }
        lines.push(String::new());
    }
    let n = |t: Tier| counts.get(&t).copied().unwrap_or(0);
    lines.push(format!(
        "{} end of life · {} expiring soon · {} active support ended · {} ignored ({} without reason)",
        n(Tier::Red),
        n(Tier::Yellow),
        n(Tier::Orange),
        ignored.len(),
        no_reason.len()
    ));
    if opts.hint && !live.is_empty() {
        lines.push(c.dim("Gate CI with --fail-on red · ignore inline with an eol-ignore comment"));
    }
    if let Some(w) = &opts.catalog_warning {
        lines.push(c.dim(&format!("Note: {w}")));
    }
    format!("{}\n", lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locale_cmp_matches_node_for_ascii() {
        let mut v = vec![
            "a", "A", "b", "B", "a.b", "ab", "a-b", "a_b", "a1", "a/b", "a b",
        ];
        v.sort_by(|a, b| locale_cmp(a, b));
        assert_eq!(
            v,
            ["a", "A", "a b", "a_b", "a-b", "a.b", "a/b", "a1", "ab", "b", "B"]
        );
    }
}
