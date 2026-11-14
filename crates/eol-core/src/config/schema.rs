//! Minimal JSON-Schema (2020-12 subset) validator over the embedded `eolrc.schema.json`.
//!
//! It reports the *first* error with the exact wording and evaluation order Ajv uses
//! (`allErrors: false`), because the TS implementation surfaces `errors[0]`.

use std::collections::BTreeMap;
use std::fmt;

use serde::de::{MapAccess, Visitor};
use serde::{Deserialize, Deserializer};
use toml::Value;

use crate::dates::days_between;

/// Object whose key order is the document order (serde_json maps are sorted).
#[derive(Debug, Default)]
struct Ordered(Vec<(String, Schema)>);

impl<'de> Deserialize<'de> for Ordered {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Ordered;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a map")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut m: A) -> Result<Ordered, A::Error> {
                let mut v = Vec::new();
                while let Some(kv) = m.next_entry::<String, Schema>()? {
                    v.push(kv);
                }
                Ok(Ordered(v))
            }
        }
        d.deserialize_map(V)
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Schema {
    #[serde(rename = "type")]
    ty: Option<String>,
    #[serde(rename = "enum")]
    enumeration: Option<Vec<String>>,
    #[serde(rename = "$ref")]
    reference: Option<String>,
    #[serde(rename = "anyOf")]
    any_of: Vec<Schema>,
    required: Vec<String>,
    properties: Ordered,
    #[serde(rename = "additionalProperties")]
    additional_properties: Option<bool>,
    items: Option<Box<Schema>>,
    #[serde(rename = "minProperties")]
    min_properties: Option<usize>,
    minimum: Option<f64>,
    #[serde(rename = "exclusiveMinimum")]
    exclusive_minimum: Option<f64>,
    format: Option<String>,
    #[serde(rename = "$defs")]
    defs: BTreeMap<String, Schema>,
}

#[derive(Debug, PartialEq)]
pub struct SchemaError {
    /// Path segments from the root (object keys and array indices as strings).
    pub path: Vec<String>,
    pub message: String,
}

type Res = Result<(), SchemaError>;

fn fail(path: &[String], message: impl Into<String>) -> Res {
    Err(SchemaError {
        path: path.to_vec(),
        message: message.into(),
    })
}

fn num(v: &Value) -> Option<f64> {
    match v {
        Value::Integer(i) => Some(*i as f64),
        Value::Float(f) => Some(*f),
        _ => None,
    }
}

fn type_ok(ty: &str, v: &Value) -> bool {
    match ty {
        "object" => v.is_table(),
        "array" => v.is_array(),
        "string" => v.is_str(),
        "boolean" => v.is_bool(),
        "number" => num(v).is_some(),
        "integer" => num(v).is_some_and(|n| n.fract() == 0.0),
        _ => true,
    }
}

fn is_date(s: &str) -> bool {
    days_between(s, s).is_some()
}

struct Ctx<'a> {
    root: &'a Schema,
}

impl Ctx<'_> {
    fn resolve<'s>(&'s self, s: &'s Schema) -> &'s Schema {
        match s
            .reference
            .as_deref()
            .and_then(|r| r.strip_prefix("#/$defs/"))
        {
            Some(name) => self.root.defs.get(name).unwrap_or(s),
            None => s,
        }
    }

    fn validate(&self, s: &Schema, v: &Value, path: &mut Vec<String>) -> Res {
        let s = self.resolve(s);
        if let Some(ty) = &s.ty {
            if !type_ok(ty, v) {
                return fail(path, format!("must be {ty}"));
            }
        }
        if let Some(e) = &s.enumeration {
            if !v.as_str().is_some_and(|x| e.iter().any(|y| y == x)) {
                return fail(path, "must be equal to one of the allowed values");
            }
        }
        if !s.any_of.is_empty() {
            let mut first = None;
            for b in &s.any_of {
                match self.validate(b, v, path) {
                    Ok(()) => {
                        first = None;
                        break;
                    }
                    Err(e) => {
                        first.get_or_insert(e);
                    }
                }
            }
            if let Some(e) = first {
                return Err(e);
            }
        }
        if let Some(n) = num(v) {
            if let Some(m) = s.minimum {
                if n < m {
                    return fail(path, format!("must be >= {m}"));
                }
            }
            if let Some(m) = s.exclusive_minimum {
                if n <= m {
                    return fail(path, format!("must be > {m}"));
                }
            }
        }
        if let (Some("date"), Some(x)) = (s.format.as_deref(), v.as_str()) {
            if !is_date(x) {
                return fail(path, "must match format \"date\"");
            }
        }
        if let (Some(items), Some(arr)) = (&s.items, v.as_array()) {
            for (i, x) in arr.iter().enumerate() {
                path.push(i.to_string());
                let r = self.validate(items, x, path);
                path.pop();
                r?;
            }
        }
        if let Some(t) = v.as_table() {
            if let Some(min) = s.min_properties {
                if t.len() < min {
                    return fail(path, format!("must NOT have fewer than {min} properties"));
                }
            }
            for r in &s.required {
                if !t.contains_key(r) {
                    return fail(path, format!("must have required property '{r}'"));
                }
            }
            if s.additional_properties == Some(false) {
                if let Some(extra) = t
                    .keys()
                    .find(|k| !s.properties.0.iter().any(|(p, _)| p == *k))
                {
                    let mut p = path.clone();
                    p.push(extra.clone());
                    return fail(&p, "must NOT have additional properties");
                }
            }
            for (k, sub) in &s.properties.0 {
                if let Some(x) = t.get(k) {
                    path.push(k.clone());
                    let r = self.validate(sub, x, path);
                    path.pop();
                    r?;
                }
            }
        }
        Ok(())
    }
}

/// Validate `data` against the schema text; `Err` carries Ajv's first error.
pub fn validate(schema_json: &str, data: &Value) -> Res {
    let root: Schema = serde_json::from_str(schema_json).expect("embedded schema is valid");
    Ctx { root: &root }.validate(&root, data, &mut Vec::new())
}

/// `a.b[0].c` rendering used by the TS loader (`(root)` when empty is applied by the caller).
pub fn render_path(path: &[String]) -> String {
    let mut out = String::new();
    for (i, seg) in path.iter().enumerate() {
        if i > 0 && !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_digit()) {
            out.push_str(&format!("[{seg}]"));
        } else {
            if i > 0 {
                out.push('.');
            }
            out.push_str(seg);
        }
    }
    out
}
