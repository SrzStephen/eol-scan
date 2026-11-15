//! The subset of `picocolors` the table uses, with its exact nesting behaviour.

pub struct Colors {
    enabled: bool,
}

/// picocolors `formatter(open, close, replace)`: re-opens the style after any inner `close`,
/// searching from `open.len()` into the input (picocolors' own quirk).
fn paint(input: &str, open: &str, close: &str, replace: &str) -> String {
    let from = open.len().min(input.len());
    let Some(first) = input
        .get(from..)
        .and_then(|s| s.find(close))
        .map(|i| i + from)
    else {
        return format!("{open}{input}{close}");
    };
    let mut out = String::from(open);
    let mut cursor = 0;
    let mut index = Some(first);
    while let Some(i) = index {
        out.push_str(&input[cursor..i]);
        out.push_str(replace);
        cursor = i + close.len();
        index = input[cursor..].find(close).map(|j| j + cursor);
    }
    out.push_str(&input[cursor..]);
    out.push_str(close);
    out
}

impl Colors {
    pub fn new(enabled: bool) -> Colors {
        Colors { enabled }
    }

    fn f(&self, s: &str, open: &str, close: &str, replace: &str) -> String {
        if self.enabled {
            paint(s, open, close, replace)
        } else {
            s.to_string()
        }
    }

    pub fn bold(&self, s: &str) -> String {
        self.f(s, "\x1b[1m", "\x1b[22m", "\x1b[22m\x1b[1m")
    }
    pub fn dim(&self, s: &str) -> String {
        self.f(s, "\x1b[2m", "\x1b[22m", "\x1b[22m\x1b[2m")
    }
    pub fn red(&self, s: &str) -> String {
        self.f(s, "\x1b[31m", "\x1b[39m", "\x1b[31m")
    }
    pub fn yellow(&self, s: &str) -> String {
        self.f(s, "\x1b[33m", "\x1b[39m", "\x1b[33m")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nests_like_picocolors() {
        let c = Colors::new(true);
        // node -e "const pc=require('picocolors').createColors(true);console.log(JSON.stringify(pc.bold(pc.yellow(pc.dim('x')))))"
        assert_eq!(
            c.bold(&c.yellow(&c.dim("x"))),
            "\x1b[1m\x1b[33m\x1b[2mx\x1b[22m\x1b[1m\x1b[39m\x1b[22m"
        );
        assert_eq!(Colors::new(false).bold("x"), "x");
    }
}
