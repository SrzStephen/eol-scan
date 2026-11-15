//! Port of `packages/cli/src/lsp/code-actions.ts`. Diagnostics come from the client as JSON and are
//! echoed back unchanged in each action's `diagnostics`.

use serde_json::{json, Map, Value};

use crate::diagnostics::DIAGNOSTIC_SOURCE;
use crate::protocol::commands;
use crate::uri::decode_uri_component;

/// Comment delimiters for a file format.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CommentPrefix {
    pub open: &'static str,
    pub close: &'static str,
}

const HASH: CommentPrefix = CommentPrefix {
    open: "#",
    close: "",
};
const SLASH: CommentPrefix = CommentPrefix {
    open: "//",
    close: "",
};
const XML: CommentPrefix = CommentPrefix {
    open: "<!--",
    close: "-->",
};

fn by_ext(ext: &str) -> Option<CommentPrefix> {
    Some(match ext {
        "yml" | "yaml" | "tf" | "tfvars" | "toml" | "sh" | "properties" | "cfg" | "txt" => HASH,
        "kts" | "gradle" | "jsonc" | "mod" => SLASH,
        "csproj" | "fsproj" | "vbproj" | "props" | "targets" | "xml" | "html" => XML,
        _ => return None,
    })
}

fn by_name(base: &str) -> Option<CommentPrefix> {
    Some(match base {
        ".tool-versions" | "Pipfile" | "Gemfile" => HASH,
        "devcontainer.json" | ".devcontainer.json" => SLASH,
        _ => return None,
    })
}

/// `^(Dockerfile|Containerfile)(\..*)?$` or `/\.dockerfile$/i`.
fn is_dockerfile(base: &str) -> bool {
    let named = ["Dockerfile", "Containerfile"].iter().any(|n| {
        base.strip_prefix(n)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
    });
    named || base.to_ascii_lowercase().ends_with(".dockerfile")
}

/// The comment delimiters for a file, or `None` when its format has no comments (e.g. `.nvmrc`,
/// `package.json`).
pub fn comment_prefix_for(path: &str) -> Option<CommentPrefix> {
    let base = path.rsplit('/').next().unwrap_or(path);
    if let Some(p) = by_name(base) {
        return Some(p);
    }
    if is_dockerfile(base) {
        return Some(HASH);
    }
    let dot = base.rfind('.')?;
    if dot == 0 {
        return None;
    }
    by_ext(&base[dot + 1..].to_lowercase())
}

fn str_of<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

fn quickfix(title: &str, d: &Value) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("title".into(), json!(title));
    m.insert("kind".into(), json!("quickfix"));
    m.insert("diagnostics".into(), json!([d]));
    m
}

pub fn code_actions_for(diagnostics: &[Value], doc_uri: &str, file_text: &str) -> Vec<Value> {
    let mut actions = Vec::new();
    for d in diagnostics {
        if str_of(d, "source") != Some(DIAGNOSTIC_SOURCE) {
            continue;
        }
        let Some(data) = d.get("data").filter(|x| x.is_object()) else {
            continue;
        };
        if str_of(data, "itemId").is_none_or(str::is_empty) {
            continue;
        }
        let product = str_of(data, "product");
        let cycle = str_of(data, "cycle");

        if let Some(product) = product {
            let label = match cycle {
                Some(c) => format!("{product} {c}"),
                None => product.to_string(),
            };
            let title = format!("Ignore {label} in .eolrc.toml");
            let mut args = Map::new();
            if let Some(f) = data.get("folderUri") {
                args.insert("folderUri".into(), f.clone());
            }
            args.insert("product".into(), json!(product));
            if let Some(c) = cycle {
                args.insert("cycle".into(), json!(c));
            }
            let mut a = quickfix(&title, d);
            a.insert(
                "command".into(),
                json!({ "title": title, "command": commands::ADD_IGNORE, "arguments": [args] }),
            );
            actions.push(Value::Object(a));
        }

        let base = decode_uri_component(doc_uri.rsplit('/').next().unwrap_or(doc_uri));
        if let Some(prefix) = comment_prefix_for(&base) {
            let line = d
                .pointer("/range/start/line")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let text_line = file_text
                .split('\n')
                .nth(line as usize)
                .map(|l| l.strip_suffix('\r').unwrap_or(l))
                .unwrap_or("");
            let indent_len = text_line
                .bytes()
                .take_while(|b| *b == b' ' || *b == b'\t')
                .count();
            let close = if prefix.close.is_empty() {
                String::new()
            } else {
                format!(" {}", prefix.close)
            };
            let new_text = format!(
                "{}{} eol-ignore{close}\n",
                &text_line[..indent_len],
                prefix.open
            );
            let pos = json!({ "line": line, "character": 0 });
            let mut changes = Map::new();
            changes.insert(
                doc_uri.into(),
                json!([{ "range": { "start": pos, "end": pos }, "newText": new_text }]),
            );
            let mut a = quickfix("Add eol-ignore comment", d);
            a.insert("edit".into(), json!({ "changes": changes }));
            actions.push(Value::Object(a));
        }

        if let Some(link) = data.get("link").filter(|l| !l.is_null()) {
            let title = format!("Open {} on endoflife.date", product.unwrap_or("product"));
            let mut a = quickfix(&title, d);
            a.insert(
                "command".into(),
                json!({ "title": title, "command": commands::OPEN_URL, "arguments": [link] }),
            );
            actions.push(Value::Object(a));
        }
    }
    actions
}
