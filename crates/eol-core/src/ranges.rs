//! Port of `ranges.ts`: the lowest version a dependency range admits.
//!
//! The npm flavor re-implements the subset of node-semver (`validRange` / `minVersion`) the TS
//! code relies on, since no semver crate is allowed in core.

use std::cmp::Ordering;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RangeFlavor {
    Npm,
    Pep440,
    Ruby,
    Composer,
}

/// Lowest version a range admits, or `None` when it has no lower bound (or cannot be parsed).
pub fn lower_bound(range: &str, flavor: RangeFlavor) -> Option<String> {
    match flavor {
        RangeFlavor::Npm => npm_lower_bound(range),
        _ => loose_lower_bound(range),
    }
}

// ---------------------------------------------------------------- pep440 / ruby / composer

fn is_ws(c: char) -> bool {
    c.is_whitespace()
}

/// `range.replace(/(>=|<=|~>|~=|==|!=|[<>^~=])\s+/g, '$1')`
fn join_operators(range: &str) -> String {
    const OPS: [&str; 6] = [">=", "<=", "~>", "~=", "==", "!="];
    let mut out = String::with_capacity(range.len());
    let mut i = 0;
    while i < range.len() {
        let rest = &range[i..];
        let mut op_len = None;
        for op in OPS {
            if rest.starts_with(op) {
                op_len = Some(op.len());
                break;
            }
        }
        if op_len.is_none() {
            if let Some(c) = rest.chars().next() {
                if "<>^~=".contains(c) {
                    op_len = Some(1);
                }
            }
        }
        // Regex backtracking: a shorter operator alternative only matters for the single-char class,
        // and every 2-char operator starts with a char from that class, so try that too.
        let candidates: Vec<usize> = match op_len {
            Some(2) => vec![2, 1],
            Some(n) => vec![n],
            None => vec![],
        };
        let mut matched = false;
        for n in candidates {
            if n == 1 && !"<>^~=".contains(rest.chars().next().unwrap_or(' ')) {
                continue;
            }
            let after = &rest[n..];
            let trimmed = after.trim_start_matches(is_ws);
            if trimmed.len() < after.len() {
                out.push_str(&rest[..n]);
                i += n + (after.len() - trimmed.len());
                matched = true;
                break;
            }
        }
        if !matched {
            let c = rest.chars().next().unwrap();
            out.push(c);
            i += c.len_utf8();
        }
    }
    out
}

fn parse_u64(s: &str) -> u64 {
    s.parse().unwrap_or(u64::MAX)
}

/// `/^(>=|>|~=|~>|\^|~|==|=)?v?\d/`
fn clause_starts_with_version(clause: &str) -> bool {
    let mut rest = clause;
    for op in [">=", ">", "~=", "~>", "^", "~", "==", "="] {
        if let Some(r) = clause.strip_prefix(op) {
            rest = r;
            break;
        }
    }
    let rest = rest.strip_prefix('v').unwrap_or(rest);
    rest.chars().next().is_some_and(|c| c.is_ascii_digit())
}

/// `/\d+(?:\.\d+)*/` first match.
fn first_dotted_number(s: &str) -> Option<&str> {
    let b = s.as_bytes();
    let start = b.iter().position(u8::is_ascii_digit)?;
    let mut end = start;
    loop {
        while end < b.len() && b[end].is_ascii_digit() {
            end += 1;
        }
        if end + 1 < b.len() && b[end] == b'.' && b[end + 1].is_ascii_digit() {
            end += 1;
        } else {
            break;
        }
    }
    Some(&s[start..end])
}

fn compare_segments(a: &[u64], b: &[u64]) -> Ordering {
    for i in 0..a.len().max(b.len()) {
        let o = a
            .get(i)
            .copied()
            .unwrap_or(0)
            .cmp(&b.get(i).copied().unwrap_or(0));
        if o != Ordering::Equal {
            return o;
        }
    }
    Ordering::Equal
}

fn loose_lower_bound(range: &str) -> Option<String> {
    let normalised = join_operators(range);
    let mut best: Option<(Vec<u64>, &str)> = None;
    for alt in normalised.split('|') {
        for clause in alt.split(|c: char| c == ',' || is_ws(c)) {
            if clause.is_empty() || clause.starts_with('<') || clause.starts_with("!=") {
                continue;
            }
            if !clause_starts_with_version(clause) {
                continue;
            }
            let Some(m) = first_dotted_number(clause) else {
                continue;
            };
            let segs: Vec<u64> = m.split('.').map(parse_u64).collect();
            let better = match &best {
                Some((b, _)) => compare_segments(&segs, b) == Ordering::Less,
                None => true,
            };
            if better {
                best = Some((segs, m));
            }
        }
    }
    best.map(|(_, t)| t.to_string())
}

// ---------------------------------------------------------------- npm

#[derive(Debug, Clone, PartialEq, Eq)]
enum Ident {
    Num(u64),
    Str(String),
}

impl Ord for Ident {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Ident::Num(a), Ident::Num(b)) => a.cmp(b),
            (Ident::Num(_), Ident::Str(_)) => Ordering::Less,
            (Ident::Str(_), Ident::Num(_)) => Ordering::Greater,
            (Ident::Str(a), Ident::Str(b)) => a.cmp(b),
        }
    }
}
impl PartialOrd for Ident {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Version {
    nums: [u64; 3],
    pre: Vec<Ident>,
}

impl Version {
    fn new(major: u64, minor: u64, patch: u64) -> Self {
        Version {
            nums: [major, minor, patch],
            pre: Vec::new(),
        }
    }
}

impl Ord for Version {
    fn cmp(&self, other: &Self) -> Ordering {
        self.nums
            .cmp(&other.nums)
            .then_with(|| match (self.pre.is_empty(), other.pre.is_empty()) {
                (true, true) => Ordering::Equal,
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                (false, false) => self.pre.cmp(&other.pre),
            })
    }
}
impl PartialOrd for Version {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.nums[0], self.nums[1], self.nums[2])?;
        for (i, id) in self.pre.iter().enumerate() {
            f.write_str(if i == 0 { "-" } else { "." })?;
            match id {
                Ident::Num(n) => write!(f, "{n}")?,
                Ident::Str(s) => f.write_str(s)?,
            }
        }
        Ok(())
    }
}

/// A possibly partial version such as `1`, `1.2`, `1.x`, `1.2.3-beta.1`.
struct Partial {
    major: Option<u64>,
    minor: Option<u64>,
    patch: Option<u64>,
    pre: Vec<Ident>,
}

impl Partial {
    fn zero_filled(&self) -> Version {
        let mut v = Version::new(
            self.major.unwrap_or(0),
            self.minor.unwrap_or(0),
            self.patch.unwrap_or(0),
        );
        v.pre = self.pre.clone();
        v
    }
}

fn parse_partial(s: &str) -> Option<Partial> {
    let s = s.strip_prefix('=').unwrap_or(s);
    let s = s
        .strip_prefix('v')
        .or_else(|| s.strip_prefix('V'))
        .unwrap_or(s);
    let s = s.split('+').next().unwrap_or("");
    let (core, pre) = match s.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (s, None),
    };
    let mut parts: [Option<u64>; 3] = [None; 3];
    let mut wild = core.is_empty();
    if !core.is_empty() {
        let segs: Vec<&str> = core.split('.').collect();
        if segs.len() > 3 {
            return None;
        }
        for (i, seg) in segs.iter().enumerate() {
            if matches!(*seg, "x" | "X" | "*") {
                wild = true;
            } else if wild {
                // a number after a wildcard is ignored by semver
            } else if !seg.is_empty() && seg.bytes().all(|c| c.is_ascii_digit()) {
                parts[i] = Some(parse_u64(seg));
            } else {
                return None;
            }
        }
    }
    let pre = match pre {
        None => Vec::new(),
        Some(p) => {
            let mut ids = Vec::new();
            for id in p.split('.') {
                if id.is_empty() || !id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-') {
                    return None;
                }
                ids.push(if id.bytes().all(|c| c.is_ascii_digit()) {
                    Ident::Num(parse_u64(id))
                } else {
                    Ident::Str(id.to_string())
                });
            }
            ids
        }
    };
    Some(Partial {
        major: parts[0],
        minor: parts[1],
        patch: parts[2],
        pre,
    })
}

#[derive(Debug)]
enum Bound {
    Lower(Version),
    /// (version, inclusive)
    Upper(Version, bool),
    /// Matches nothing (e.g. `>*`).
    Never,
}

fn lower(v: Version) -> Bound {
    Bound::Lower(v)
}
fn upper_excl(maj: u64, min: u64, pat: u64) -> Bound {
    Bound::Upper(Version::new(maj, min, pat), false)
}

/// Bounds for a lone `<op><partial>` clause, or `None` if the operator is unknown.
fn clause_bounds(op: &str, p: &Partial) -> Vec<Bound> {
    let Some(maj) = p.major else {
        // Wildcard major: `*`, `>=*`, `<=*` match everything; `>*` / `<*` nothing.
        return if matches!(op, ">" | "<") {
            vec![Bound::Never]
        } else {
            Vec::new()
        };
    };
    let z = p.zero_filled();
    match op {
        "" | "=" => match (p.minor, p.patch) {
            (None, _) => vec![lower(z), upper_excl(maj + 1, 0, 0)],
            (Some(min), None) => vec![lower(z), upper_excl(maj, min + 1, 0)],
            _ => vec![lower(z.clone()), Bound::Upper(z, true)],
        },
        "^" => match (p.minor, p.patch) {
            (None, _) => vec![lower(z), upper_excl(maj + 1, 0, 0)],
            (Some(min), None) if maj == 0 => vec![lower(z), upper_excl(0, min + 1, 0)],
            (Some(_), None) => vec![lower(z), upper_excl(maj + 1, 0, 0)],
            (Some(_), Some(_)) if maj > 0 => vec![lower(z), upper_excl(maj + 1, 0, 0)],
            (Some(min), Some(_)) if min > 0 => vec![lower(z), upper_excl(0, min + 1, 0)],
            (Some(_), Some(pat)) => vec![lower(z), upper_excl(0, 0, pat + 1)],
        },
        "~" | "~>" => match p.minor {
            None => vec![lower(z), upper_excl(maj + 1, 0, 0)],
            Some(min) => vec![lower(z), upper_excl(maj, min + 1, 0)],
        },
        ">=" => vec![lower(z)],
        ">" => match (p.minor, p.patch) {
            (None, _) => vec![lower(Version::new(maj + 1, 0, 0))],
            (Some(min), None) => vec![lower(Version::new(maj, min + 1, 0))],
            _ => {
                let mut v = z;
                if v.pre.is_empty() {
                    v.nums[2] += 1;
                } else {
                    v.pre.push(Ident::Num(0));
                }
                vec![lower(v)]
            }
        },
        "<" => vec![Bound::Upper(z, false)],
        "<=" => match (p.minor, p.patch) {
            (None, _) => vec![upper_excl(maj + 1, 0, 0)],
            (Some(min), None) => vec![upper_excl(maj, min + 1, 0)],
            _ => vec![Bound::Upper(z, true)],
        },
        _ => Vec::new(),
    }
}

fn split_op(word: &str) -> (&str, &str) {
    for op in [">=", "<=", "~>", ">", "<", "^", "~", "="] {
        if let Some(rest) = word.strip_prefix(op) {
            return (op, rest);
        }
    }
    ("", word)
}

fn is_op_only(word: &str) -> bool {
    !word.is_empty() && word.chars().all(|c| "<>=~^".contains(c))
}

/// Parses one `||` alternative into bounds; `None` when invalid.
fn parse_set(set: &str) -> Option<Vec<Bound>> {
    // Glue standalone operators to the following word: `>= 14` -> `>=14`.
    let raw: Vec<&str> = set.split_whitespace().collect();
    let mut words: Vec<String> = Vec::new();
    let mut i = 0;
    while i < raw.len() {
        if is_op_only(raw[i]) {
            let next = raw.get(i + 1)?;
            words.push(format!("{}{}", raw[i], next));
            i += 2;
        } else {
            words.push(raw[i].to_string());
            i += 1;
        }
    }
    let mut bounds = Vec::new();
    let mut i = 0;
    while i < words.len() {
        if words.get(i + 1).map(String::as_str) == Some("-") {
            let from = parse_partial(&words[i])?;
            let to = parse_partial(words.get(i + 2)?)?;
            bounds.extend(clause_bounds(">=", &from));
            bounds.extend(clause_bounds("<=", &to));
            i += 3;
            continue;
        }
        let (op, rest) = split_op(&words[i]);
        let p = parse_partial(rest)?;
        bounds.extend(clause_bounds(op, &p));
        i += 1;
    }
    Some(bounds)
}

fn npm_lower_bound(range: &str) -> Option<String> {
    let mut any_lower = false;
    let mut best: Option<Version> = None;
    for set in range.split("||") {
        let bounds = parse_set(set)?;
        let mut low = Version::new(0, 0, 0);
        let mut satisfiable = true;
        for b in &bounds {
            match b {
                Bound::Lower(v) => {
                    any_lower = true;
                    if *v > low {
                        low = v.clone();
                    }
                }
                Bound::Never => satisfiable = false,
                Bound::Upper(..) => {}
            }
        }
        for b in &bounds {
            if let Bound::Upper(u, inclusive) = b {
                let ok = if *inclusive { low <= *u } else { low < *u };
                satisfiable &= ok;
            }
        }
        let better = match &best {
            Some(b) => low < *b,
            None => true,
        };
        if satisfiable && better {
            best = Some(low);
        }
    }
    if any_lower {
        best.map(|v| v.to_string())
    } else {
        None
    }
}
