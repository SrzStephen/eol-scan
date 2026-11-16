//! Port of `packages/cli/test/table.test.ts`.

mod common;

use common::*;
use eol_cli::format::{format_table, TableOptions};
use eol_core::engine::{InventoryItem, ScanResult};
use eol_core::types::Tier;

fn plain() -> TableOptions {
    TableOptions {
        color: false,
        ..TableOptions::default()
    }
}

fn n24(ctx: &str) -> String {
    format!("nodejs 24 active support ended on 2026-10-20; security fixes only until 2028-04-30 ({ctx}). Latest supported: 26 (until 2029-04-30).")
}

fn node24(file: &str, line: u32, ctx: &str) -> InventoryItem {
    let mut i = mk(file, line);
    i.context = ctx.into();
    i.message = n24(ctx);
    i.product = Some("nodejs".into());
    release(&mut i).cycle = "24".into();
    release(&mut i).date = Some("2026-10-20".into());
    i
}

fn grouped() -> ScanResult {
    ScanResult {
        items: vec![
            node24("release.yml", 9, "setup-node b"),
            node24("nightly.yml", 2, "setup-node c"),
            node24("release.yml", 3, "setup-node a"),
            node24("ci.yml", 5, "setup-node d"),
        ],
        errors: vec![],
    }
}

#[test]
fn groups_by_tier_in_urgency_order_with_summary() {
    assert_eq!(
        format_table(&sample_result(), &plain()),
        "End of life (1)
  .nvmrc:1  nodejs 16 reached end of life on 2023-09-11 (.nvmrc).

Expiring soon (1)
  docker-compose.yml:3  postgresql 14 reaches end of life on 2026-11-12 (in 24 days) (docker image).

Active support ended (1)
  .python-version:1  python 3.13 active support ended on 2027-10-01; security fixes only until 2029-10-31 (.python-version).

Unrecognised (1)
  tools.txt:1  frobnicate is not tracked by endoflife.date (tools.txt).

Ignored without a reason (1)
  legacy/.nvmrc:1  nodejs 12

1 end of life · 1 expiring soon · 1 active support ended · 1 ignored (1 without reason)
"
    );
}

#[test]
fn omits_unrecognised_without_unknown_items() {
    let mut r = sample_result();
    r.items.retain(|i| i.tier() != Tier::Unknown);
    assert!(!format_table(&r, &plain()).contains("Unrecognised"));
}

#[test]
fn ansi_only_with_colour() {
    let on = TableOptions {
        color: true,
        ..TableOptions::default()
    };
    assert!(format_table(&sample_result(), &on).contains('\u{1b}'));
    assert!(!format_table(&sample_result(), &plain()).contains('\u{1b}'));
}

#[test]
fn coloured_output_matches_picocolors() {
    // node: formatTable(sampleResult, { color: true }) — first and orange headings.
    let on = TableOptions {
        color: true,
        ..TableOptions::default()
    };
    let out = format_table(&sample_result(), &on);
    assert!(
        out.starts_with("\x1b[1m\x1b[31mEnd of life (1)\x1b[39m\x1b[22m\n"),
        "{out:?}"
    );
    assert!(
        out.contains(
            "\x1b[1m\x1b[33m\x1b[2mActive support ended (1)\x1b[22m\x1b[1m\x1b[39m\x1b[22m\n"
        ),
        "{out:?}"
    );
}

#[test]
fn groups_repeated_findings() {
    let out = format_table(&grouped(), &plain());
    assert!(out.contains("nodejs 24 active support ended on 2026-10-20"));
    assert!(out.contains("4 locations"));
    assert_eq!(out.matches("Latest supported: 26").count(), 1);
    let locs: Vec<&str> = out
        .lines()
        .filter(|l| l.starts_with("    ") && !l[4..].starts_with(' '))
        .map(|l| l.trim().split(' ').next().unwrap())
        .collect();
    assert_eq!(
        locs,
        [
            "ci.yml:6",
            "nightly.yml:3",
            "release.yml:4",
            "release.yml:10"
        ]
    );
}

#[test]
fn single_location_group_on_one_line() {
    assert!(format_table(&sample_result(), &plain())
        .contains("\n  .nvmrc:1  nodejs 16 reached end of life on 2023-09-11 (.nvmrc).\n"));
}

fn red(file: &str, ctx: &str, msg: &str, date: Option<&str>) -> InventoryItem {
    let mut i = mk(file, 0);
    i.context = ctx.into();
    i.message = msg.into();
    release(&mut i).tier = Tier::Red;
    release(&mut i).date = date.map(String::from);
    i
}

#[test]
fn range_and_exact_findings_are_not_merged() {
    let r = ScanResult {
        items: vec![
            red(
                "a.yml",
                "x",
                "nodejs 18 reached end of life on 2025-04-30 (x).",
                Some("2025-04-30"),
            ),
            red(
                "b.yml",
                "y",
                "nodejs 18 (range >=18) may reach end of life on 2025-04-30 (y).",
                Some("2025-04-30"),
            ),
        ],
        errors: vec![],
    };
    let out = format_table(&r, &plain());
    assert!(!out.contains("locations"));
    assert!(out.contains("a.yml:1  "));
    assert!(out.contains("b.yml:1  "));
}

#[test]
fn group_order_date_then_count_then_name_undated_last() {
    let t = |file: &str, msg: &str, date: Option<&str>| {
        red(file, file, &format!("{msg} ({file})."), date)
    };
    let r = ScanResult {
        items: vec![
            t("u.yml", "zzz undated", None),
            t("a1.yml", "bbb one", Some("2024-01-01")),
            t("a2.yml", "aaa two", Some("2024-01-01")),
            t("a3.yml", "aaa two", Some("2024-01-01")),
            t("a4.yml", "ccc one", Some("2024-01-01")),
            t("e.yml", "early", Some("2020-01-01")),
        ],
        errors: vec![],
    };
    let out = format_table(&r, &plain());
    let heads: Vec<&str> = out
        .lines()
        .filter(|l| l.starts_with("  ") && !l[2..].starts_with(' ') && !l.starts_with("  End"))
        .map(|l| l.trim().split([' ', ':']).next().unwrap())
        .collect();
    assert_eq!(heads, ["e.yml", "aaa", "a1.yml", "a4.yml", "u.yml"]);
}

const HINT: &str = "Gate CI with --fail-on red · ignore inline with an eol-ignore comment";

#[test]
fn hint_only_when_requested_and_findings_exist() {
    assert!(!format_table(&sample_result(), &plain()).contains(HINT));
    let with = format_table(
        &sample_result(),
        &TableOptions {
            hint: true,
            ..plain()
        },
    );
    assert_eq!(with.trim_end().lines().last(), Some(HINT));
    let empty = ScanResult {
        items: vec![],
        errors: vec![],
    };
    assert!(!format_table(
        &empty,
        &TableOptions {
            hint: true,
            ..plain()
        }
    )
    .contains(HINT));
}
