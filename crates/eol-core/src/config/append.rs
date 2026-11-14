//! Port of `config/append.ts`. Pure text append, so existing formatting and comments are untouched.

use super::SCHEMA_URL;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AddIgnoreArgs {
    pub product: Option<String>,
    pub cycle: Option<String>,
    pub file: Option<String>,
    /// `YYYY-MM-DD`, written as a bare TOML date.
    pub until: Option<String>,
    pub reason: Option<String>,
}

fn quote(s: &str) -> String {
    serde_json::to_string(s).expect("string serialisation cannot fail")
}

pub fn append_ignore(existing: &str, rule: &AddIgnoreArgs) -> String {
    let mut block = String::from("[[ignore]]\n");
    for (k, v) in [
        ("product", &rule.product),
        ("cycle", &rule.cycle),
        ("file", &rule.file),
    ] {
        if let Some(v) = v {
            block.push_str(&format!("{k} = {}\n", quote(v)));
        }
    }
    if let Some(u) = &rule.until {
        block.push_str(&format!("until = {u}\n"));
    }
    if let Some(r) = &rule.reason {
        block.push_str(&format!("reason = {}\n", quote(r)));
    }
    if existing.is_empty() {
        return format!("#:schema {SCHEMA_URL}\n\n{block}");
    }
    format!("{}\n\n{block}", existing.trim_end())
}
