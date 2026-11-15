use std::collections::BTreeMap;
use std::path::{Path as FsPath, PathBuf};

use eol_core::types::{Position, Range};
use eol_core::yaml::{parse_yaml, NodeKind, PathSeg, ScalarKind, ScalarStyle, YamlDoc, YamlNode};
use serde_json::Value;

fn r(sl: u32, sc: u32, el: u32, ec: u32) -> Range {
    Range {
        start: Position {
            line: sl,
            character: sc,
        },
        end: Position {
            line: el,
            character: ec,
        },
    }
}

fn doc(text: &str) -> YamlDoc {
    parse_yaml(text).unwrap_or_else(|e| panic!("parse failed: {e}"))
}

/// Value node at a key path of the first document.
fn at<'a>(d: &'a YamlDoc, path: &[&str]) -> &'a YamlNode {
    let mut n = &d.documents[0];
    for k in path {
        n = match k.parse::<usize>() {
            Ok(i) if n.as_seq().is_some() => &n.as_seq().unwrap()[i],
            _ => n.get(k).unwrap_or_else(|| panic!("no key {k}")),
        };
    }
    n
}

fn range_of(d: &YamlDoc, path: &[&str]) -> Range {
    at(d, path).range().expect("scalar with a range")
}

#[test]
fn scalar_position_in_block_map() {
    let d = doc("services:\n  db:\n    image: postgres:13\n");
    assert_eq!(range_of(&d, &["services", "db", "image"]), r(2, 11, 2, 22));
    assert_eq!(
        at(&d, &["services", "db", "image"]).text(),
        Some("postgres:13")
    );
}

#[test]
fn quoted_scalar_range_excludes_quotes() {
    let d = doc("a: \"redis:6.2\"\nb: 'it''s'\nc: \"x\\\"y\"\n");
    assert_eq!(range_of(&d, &["a"]), r(0, 4, 0, 13));
    assert_eq!(range_of(&d, &["b"]), r(1, 4, 1, 9));
    assert_eq!(at(&d, &["b"]).text(), Some("it's"));
    assert_eq!(range_of(&d, &["c"]), r(2, 4, 2, 8));
    assert_eq!(at(&d, &["c"]).text(), Some("x\"y"));
}

#[test]
fn multi_document_stream() {
    let d = doc("a: 1\n---\nb: two\n...\n---\n- c\n");
    assert_eq!(d.documents.len(), 3);
    assert_eq!(
        d.documents[1].get("b").unwrap().range(),
        Some(r(2, 3, 2, 6))
    );
    assert_eq!(
        d.documents[2].as_seq().unwrap()[0].range(),
        Some(r(5, 2, 5, 3))
    );
}

#[test]
fn anchors_and_aliases_do_not_crash() {
    let d = doc(".d: &d\n  image: node:18\nbuild:\n  <<: *d\n  tag: &t v1\nx: *t\n");
    assert!(at(&d, &["build", "<<"]).is_alias());
    assert!(at(&d, &["x"]).is_alias());
    assert_eq!(range_of(&d, &["build", "tag"]), r(4, 10, 4, 12));
    assert_eq!(range_of(&d, &[".d", "image"]), r(1, 9, 1, 16));
}

#[test]
fn malformed_yaml_is_err() {
    for bad in [
        "services: [\n",
        "a: b: c\n",
        "k: \"open\n",
        "x: @foo\n",
        "- a\nb: c\n",
    ] {
        assert!(parse_yaml(bad).is_err(), "{bad:?} should fail");
    }
}

#[test]
fn duplicate_keys_are_err_like_ts() {
    for bad in [
        "a: 1\na: 2\n",
        "1: a\n1.0: b\n",
        "b: {a: 1, a: 2}\n",
        "\"a\": 1\na: 2\n",
        "x:\n  <<: 1\n  <<: 2\n",
    ] {
        assert!(parse_yaml(bad).is_err(), "{bad:?} should fail");
    }
    // Same key in different maps / different types is fine.
    assert!(parse_yaml("a: {k: 1}\nb: {k: 2}\n\"1\": x\n1: y\n").is_ok());
}

#[test]
fn unknown_alias_is_tolerated_as_alias_node() {
    let d = doc("a: *nope\nb: [*gone, 1]\n");
    assert!(at(&d, &["a"]).is_alias());
    assert!(at(&d, &["b", "0"]).is_alias());
    assert_eq!(range_of(&d, &["b", "1"]), r(1, 11, 1, 12));
    // An anchor from an earlier document is unknown in the next one (TS accepts it too).
    let d = doc("a: &x 1\n---\nb: *x\n");
    assert!(d.documents[1].get("b").unwrap().is_alias());
}

#[test]
fn bom_is_skipped_but_counted() {
    let d = doc("\u{feff}image: node:18\n");
    let (k, v) = &d.documents[0].as_map().unwrap()[0];
    assert_eq!(k.text(), Some("image"));
    assert_eq!(k.range(), Some(r(0, 1, 0, 6)));
    assert_eq!(v.range(), Some(r(0, 8, 0, 15)));
}

#[test]
fn crlf_line_endings() {
    let d = doc("a:\r\n  b: \"x\"\r\n  c: |\r\n    l1\r\n    l2\r\nd: e\r\n");
    assert_eq!(range_of(&d, &["a", "b"]), r(1, 6, 1, 7));
    // Block scalar: starts at the indicator, ends after the last content line break (TS).
    assert_eq!(range_of(&d, &["a", "c"]), r(2, 5, 5, 0));
    assert_eq!(at(&d, &["a", "c"]).text(), Some("l1\nl2\n"));
    assert_eq!(range_of(&d, &["d"]), r(5, 3, 5, 4));
}

#[test]
fn astral_characters_count_as_two_utf16_units() {
    let d = doc("x: \u{1D11E}\u{1F600} a\ny: \"\u{1F600}\" # c\n\u{e9}: v\n");
    assert_eq!(range_of(&d, &["x"]), r(0, 3, 0, 9));
    assert_eq!(range_of(&d, &["y"]), r(1, 4, 1, 6));
    assert_eq!(range_of(&d, &["\u{e9}"]), r(2, 3, 2, 4));
}

#[test]
fn implicit_empty_scalar_has_no_range() {
    let d = doc("a:\nb: x\n");
    let a = at(&d, &["a"]);
    assert_eq!(a.as_scalar().unwrap().kind, ScalarKind::Null);
    assert_eq!(a.range(), None);
    assert_eq!(a.text(), None);
}

#[test]
fn scalar_resolution_and_text() {
    let d = doc(
        "s: 3.10\nn: ~\nb: True\ni: 0x1F\nq: \"3.10\"\nt: !!str 1\nu: !!int \"42\"\nr: !Ref P\n",
    );
    let k = |p: &str| at(&d, &[p]).as_scalar().unwrap().kind;
    assert_eq!(k("s"), ScalarKind::Float);
    assert_eq!(k("n"), ScalarKind::Null);
    assert_eq!(k("b"), ScalarKind::Bool(true));
    assert_eq!(k("i"), ScalarKind::Int);
    assert_eq!(k("q"), ScalarKind::Str);
    assert_eq!(k("t"), ScalarKind::Str);
    assert_eq!(k("u"), ScalarKind::Int);
    assert_eq!(k("r"), ScalarKind::Str);
    // Numbers keep their source spelling (TS yaml-images `text`), bools print like JS.
    assert_eq!(at(&d, &["s"]).text(), Some("3.10"));
    assert_eq!(at(&d, &["b"]).text(), Some("true"));
    assert_eq!(at(&d, &["r"]).tag.as_deref(), Some("!Ref"));
    assert_eq!(at(&d, &["t"]).tag.as_deref(), Some("tag:yaml.org,2002:str"));
}

#[test]
fn walk_visits_mapping_values_and_items_with_key_paths() {
    let d = doc("a:\n  - x\n  - k: v\n1: n\n---\nz: 1\n");
    let mut seen = Vec::new();
    d.walk(&mut |path, node| {
        let p: Vec<String> = path
            .iter()
            .map(|s| match s {
                PathSeg::Key(k) => k.clone(),
                PathSeg::Index(i) => format!("[{i}]"),
            })
            .collect();
        let what = match &node.kind {
            NodeKind::Scalar(s) => s.value.clone(),
            NodeKind::Map(_) => "{}".into(),
            NodeKind::Seq(_) => "[]".into(),
            NodeKind::Alias => "*".into(),
        };
        seen.push(format!("{}={what}", p.join(".")));
    });
    assert_eq!(
        seen,
        ["a=[]", "a.[0]=x", "a.[1]={}", "a.[1].k=v", "1=n", "z=1"]
    );
}

// Ported from packages/core/test/detectors/yaml-images.test.ts (the parts that exercise positions).
#[test]
fn ported_yaml_images_positions() {
    let d = doc("services:\n  db:\n    image: postgres:${PG_VERSION:-13}\n  cache:\n    image: \"redis:6.2\"\n  app:\n    build: .\n");
    assert_eq!(range_of(&d, &["services", "db", "image"]).start.line, 2);
    assert_eq!(
        range_of(&d, &["services", "cache", "image"]),
        r(4, 12, 4, 21)
    );

    let k8s = "apiVersion: v1\nkind: Pod\nspec:\n  containers:\n    - name: a\n      image: nginx:1.20\n---\nkind: Deployment\nspec:\n  template:\n    spec:\n      initContainers:\n        - image: busybox:1.36\n";
    let mut images = Vec::new();
    doc(k8s).walk(&mut |path, n| {
        if matches!(path.last(), Some(PathSeg::Key(k)) if k == "image") {
            images.push((n.text().unwrap().to_string(), n.range().unwrap().start.line));
        }
    });
    assert_eq!(
        images,
        [
            ("nginx:1.20".to_string(), 5),
            ("busybox:1.36".to_string(), 12)
        ]
    );

    let helm = doc("image:\n  repository: bitnami/postgresql\n  tag: \"13.11.0\"\n");
    assert_eq!(range_of(&helm, &["image", "tag"]), r(2, 8, 2, 15));
}

// ---------------------------------------------------------------------------------------------
// Parity with the TS util over the YAML fixtures (frozen snapshot captured from the TS yaml util).
// ---------------------------------------------------------------------------------------------

/// Files the TS parser and this port deliberately disagree on (documented in yaml.rs).
const KNOWN_DIVERGENT: &[&str] = &[
    // lone `\r` line break: TS rejects, yaml-rust2 accepts.
    "crates/eol-core/tests/data/yaml/divergent/lone-cr.yml",
    "crates/eol-core/tests/data/yaml/divergent/lone-cr.yml#crlf",
];

fn repo_root() -> PathBuf {
    FsPath::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .unwrap()
}

fn collect(dir: &FsPath, root: &FsPath, out: &mut Vec<String>) {
    for e in std::fs::read_dir(dir).unwrap() {
        let p = e.unwrap().path();
        if p.is_dir() {
            collect(&p, root, out);
        } else if matches!(p.extension().and_then(|x| x.to_str()), Some("yml" | "yaml")) {
            out.push(
                p.strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/"),
            );
        }
    }
}

/// Every YAML under fixtures/ and tests/data/yaml/ (the set the snapshot was captured over).
fn yaml_files(root: &FsPath) -> Vec<String> {
    let mut v = Vec::new();
    collect(&root.join("fixtures"), root, &mut v);
    collect(&root.join("crates/eol-core/tests/data/yaml"), root, &mut v);
    v.sort();
    v
}

/// Scalars in document order (keys before values), as TS `YAML.visit` reports them.
fn scalars<'a>(n: &'a YamlNode, out: &mut Vec<&'a YamlNode>) {
    match &n.kind {
        NodeKind::Scalar(_) => out.push(n),
        NodeKind::Map(pairs) => {
            for (k, v) in pairs {
                scalars(k, out);
                scalars(v, out);
            }
        }
        NodeKind::Seq(items) => items.iter().for_each(|i| scalars(i, out)),
        NodeKind::Alias => {}
    }
}

fn style_name(s: ScalarStyle) -> &'static str {
    match s {
        ScalarStyle::Plain => "PLAIN",
        ScalarStyle::SingleQuoted => "QUOTE_SINGLE",
        ScalarStyle::DoubleQuoted => "QUOTE_DOUBLE",
        ScalarStyle::Literal => "BLOCK_LITERAL",
        ScalarStyle::Folded => "BLOCK_FOLDED",
    }
}

fn type_name(k: ScalarKind) -> &'static str {
    match k {
        ScalarKind::Null => "null",
        ScalarKind::Bool(_) => "boolean",
        ScalarKind::Int | ScalarKind::Float => "number",
        ScalarKind::Str => "string",
    }
}

fn pos(v: &Value) -> Position {
    Position {
        line: v[0].as_u64().unwrap() as u32,
        character: v[1].as_u64().unwrap() as u32,
    }
}

#[test]
fn ts_parity_snapshot() {
    let root = repo_root();
    let snap: BTreeMap<String, Value> = serde_json::from_str(
        &std::fs::read_to_string(root.join("crates/eol-core/tests/data/yaml/ts-snapshot.json"))
            .unwrap(),
    )
    .unwrap();
    // The snapshot is frozen: the TypeScript yaml util that produced it was removed with the TS
    // engine (its generator, regen.sh/ts-dump.ts, is in git history before the cut-over). YAML files
    // added since are not in it and are covered by the Rust tests only; every snapshotted file must
    // still exist and still agree.
    let present = yaml_files(&root);
    let files: Vec<String> = snap
        .keys()
        .filter(|k| !k.ends_with("#crlf"))
        .cloned()
        .collect();
    for f in &files {
        assert!(
            present.contains(f),
            "{f} is in ts-snapshot.json but no longer exists"
        );
        assert!(snap.contains_key(&format!("{f}#crlf")), "{f}#crlf missing");
    }

    let (mut total, mut exact, mut implicit_empty) = (0, 0, 0);
    let mut bad = Vec::new();
    for f in &files {
        let lf = std::fs::read_to_string(root.join(f)).unwrap();
        let crlf = lf.replace("\r\n", "\n").replace('\n', "\r\n");
        for (key, text) in [(f.clone(), lf), (format!("{f}#crlf"), crlf)] {
            let ts = &snap[&key];
            let ours = parse_yaml(&text);
            if KNOWN_DIVERGENT.contains(&key.as_str()) {
                assert!(
                    ts.get("error").is_some() != ours.is_err(),
                    "{key} no longer diverges; drop it from KNOWN_DIVERGENT"
                );
                continue;
            }
            match (ts.get("error").is_some(), ours) {
                (true, Err(_)) => continue,
                (true, Ok(_)) => {
                    bad.push(format!("{key}: TS rejects, Rust accepts"));
                    continue;
                }
                (false, Err(e)) => {
                    bad.push(format!("{key}: TS accepts, Rust rejects: {e}"));
                    continue;
                }
                (false, Ok(d)) => {
                    let mut ns = Vec::new();
                    d.documents.iter().for_each(|n| scalars(n, &mut ns));
                    let want = ts["scalars"].as_array().unwrap();
                    if want.len() != ns.len() {
                        bad.push(format!(
                            "{key}: scalar count ts={} rust={}",
                            want.len(),
                            ns.len()
                        ));
                        continue;
                    }
                    for (i, (w, n)) in want.iter().zip(ns).enumerate() {
                        total += 1;
                        let s = n.as_scalar().unwrap();
                        let here = format!("{key}#{i} {:?}", s.value);
                        if w["style"] != style_name(s.style) {
                            bad.push(format!(
                                "{here}: style ts={} rust={:?}",
                                w["style"], s.style
                            ));
                        }
                        if w["source"] != s.value.as_str() {
                            bad.push(format!("{here}: source ts={}", w["source"]));
                        }
                        if w["type"] != type_name(s.kind) {
                            bad.push(format!("{here}: type ts={}", w["type"]));
                        }
                        if w["tag"].as_str() != n.tag.as_deref() {
                            bad.push(format!("{here}: tag ts={} rust={:?}", w["tag"], n.tag));
                        }
                        let tr = Range {
                            start: pos(&w["s"]),
                            end: pos(&w["e"]),
                        };
                        match s.range {
                            Some(rr) if rr == tr => exact += 1,
                            // Port rule: an implicit empty scalar (`key:`) has no range; TS gives
                            // a zero-width one. Detectors never read null values.
                            None if w["type"] == "null"
                                && w["source"] == ""
                                && tr.start == tr.end =>
                            {
                                implicit_empty += 1
                            }
                            other => bad.push(format!("{here}: range ts={tr:?} rust={other:?}")),
                        }
                    }
                }
            }
        }
    }
    assert!(
        bad.is_empty(),
        "{} mismatches:\n{}",
        bad.len(),
        bad.join("\n")
    );
    assert_eq!(exact + implicit_empty, total);
    assert!(total > 700, "corpus unexpectedly small: {total}");
    eprintln!("ts parity: {exact}/{total} exact, {implicit_empty} implicit-empty (no range)");
}

fn unknown_aliases(n: usize) -> String {
    let mut s = String::new();
    for i in 0..n {
        s.push_str(&format!("k{i}: *a{i}\n"));
    }
    s
}

fn time_parse(text: &str) -> std::time::Duration {
    let t = std::time::Instant::now();
    let d = parse_yaml(text).expect("unknown aliases are tolerated");
    let el = t.elapsed();
    let m = d.documents[0].as_map().unwrap();
    assert!(m.iter().all(|(_, v)| v.is_alias()));
    el
}

#[test]
fn unknown_aliases_parse_in_linear_time() {
    // Warm up, then compare: doubling the input must not quadruple the time.
    time_parse(&unknown_aliases(500));
    let t2 = time_parse(&unknown_aliases(2_000));
    let t4 = time_parse(&unknown_aliases(4_000));
    let ratio = t4.as_secs_f64() / t2.as_secs_f64().max(1e-3);
    assert!(ratio < 3.0, "2k: {t2:?}, 4k: {t4:?}, ratio {ratio:.2}");
    let t20 = time_parse(&unknown_aliases(20_000));
    assert!(t20.as_secs() < 5, "20k unknown aliases took {t20:?}");
    eprintln!("unknown aliases: 2k {t2:?}, 4k {t4:?} (ratio {ratio:.2}), 20k {t20:?}");
}

#[test]
fn unknown_alias_positions_of_neighbours_are_unchanged() {
    let d = doc("a: *nope\nb: &k v\nc: *k\nd: [*x, *y, 'q']\n");
    assert!(at(&d, &["a"]).is_alias());
    assert_eq!(range_of(&d, &["b"]), r(1, 6, 1, 7));
    assert!(at(&d, &["c"]).is_alias());
    assert!(at(&d, &["d", "0"]).is_alias());
    assert!(at(&d, &["d", "1"]).is_alias());
    assert_eq!(range_of(&d, &["d", "2"]), r(3, 13, 3, 14));
    // An alias used before its anchor is defined is unknown at that point.
    let d = doc("a: *later\nb: &later 1\nc: *later\n");
    assert!(at(&d, &["a"]).is_alias());
    assert!(at(&d, &["c"]).is_alias());
    assert_eq!(range_of(&d, &["b"]), r(1, 10, 1, 11));
    // Text in quotes and comments that looks like an alias is untouched.
    let d = doc("a: '*q'\nb: *u # *c\nc: \"*d\"\n");
    assert_eq!(at(&d, &["a"]).text(), Some("*q"));
    assert!(at(&d, &["b"]).is_alias());
    assert_eq!(at(&d, &["c"]).text(), Some("*d"));
}
