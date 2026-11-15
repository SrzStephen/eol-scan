//! The `eol-scan` command line, parsed exactly as commander 15 parses the TS CLI's definition in
//! `packages/cli/src/run.ts` (same help text, error messages, suggestions and precedence).

use std::cmp::Ordering;
use std::io::Write;

use crate::format::table::locale_cmp;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailOn {
    None,
    Orange,
    Yellow,
    Red,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Table,
    Json,
    Sarif,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Options {
    pub fail_on: FailOn,
    pub format: Format,
    pub output: Option<String>,
    pub offline: bool,
    pub refresh: bool,
    pub config: Option<String>,
    pub today: Option<String>,
    pub debug_tls: bool,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            fail_on: FailOn::None,
            format: Format::Table,
            output: None,
            offline: false,
            refresh: false,
            config: None,
            today: None,
            debug_tls: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Parsed {
    Run {
        paths: Vec<String>,
        opts: Options,
    },
    /// Help, version or a usage error has been written; exit with this code.
    Exit(i32),
}

/// `commander --help` output for the TS CLI (commander 15, 80 columns), verbatim.
pub const HELP: &str = "Usage: eol-scan [options] [paths...]

Scan a repository for end-of-life software versions

Arguments:
  paths              directories or files to scan (default: current directory)

Options:
  --fail-on <level>  exit 1 when findings at or above this level exist (choices:
                     \"none\", \"orange\", \"yellow\", \"red\", default: \"none\")
  --format <fmt>     output format (choices: \"table\", \"json\", \"sarif\", default:
                     \"table\")
  --output <file>    write the report to a file instead of stdout
  --offline          use cached endoflife.date data only
  --refresh          ignore the cache TTL and refetch
  --config <path>    path to an .eolrc.toml
  --today <date>     treat this YYYY-MM-DD date as today
  --debug-tls        print the TLS trust sources to stderr
  -V, --version      output the version number
  -h, --help         display help for command
";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Opt {
    FailOn,
    Format,
    Output,
    Offline,
    Refresh,
    Config,
    Today,
    DebugTls,
    Version,
}

struct Spec {
    opt: Opt,
    short: Option<&'static str>,
    long: &'static str,
    /// commander's `option.flags`, used in error messages.
    flags: &'static str,
    required_value: bool,
    choices: &'static [&'static str],
}

/// The option table of run.ts, in declaration order (help and version last, as commander lists them).
const SPECS: [Spec; 9] = [
    Spec {
        opt: Opt::FailOn,
        short: None,
        long: "--fail-on",
        flags: "--fail-on <level>",
        required_value: true,
        choices: &["none", "orange", "yellow", "red"],
    },
    Spec {
        opt: Opt::Format,
        short: None,
        long: "--format",
        flags: "--format <fmt>",
        required_value: true,
        choices: &["table", "json", "sarif"],
    },
    Spec {
        opt: Opt::Output,
        short: None,
        long: "--output",
        flags: "--output <file>",
        required_value: true,
        choices: &[],
    },
    Spec {
        opt: Opt::Offline,
        short: None,
        long: "--offline",
        flags: "--offline",
        required_value: false,
        choices: &[],
    },
    Spec {
        opt: Opt::Refresh,
        short: None,
        long: "--refresh",
        flags: "--refresh",
        required_value: false,
        choices: &[],
    },
    Spec {
        opt: Opt::Config,
        short: None,
        long: "--config",
        flags: "--config <path>",
        required_value: true,
        choices: &[],
    },
    Spec {
        opt: Opt::Today,
        short: None,
        long: "--today",
        flags: "--today <date>",
        required_value: true,
        choices: &[],
    },
    Spec {
        opt: Opt::DebugTls,
        short: None,
        long: "--debug-tls",
        flags: "--debug-tls",
        required_value: false,
        choices: &[],
    },
    Spec {
        opt: Opt::Version,
        short: Some("-V"),
        long: "--version",
        flags: "-V, --version",
        required_value: false,
        choices: &[],
    },
];

/// Long flags commander offers as suggestions (visible options, including help).
const SUGGESTABLE: [&str; 10] = [
    "--fail-on",
    "--format",
    "--output",
    "--offline",
    "--refresh",
    "--config",
    "--today",
    "--debug-tls",
    "--version",
    "--help",
];

fn find(arg: &str) -> Option<&'static Spec> {
    SPECS.iter().find(|s| s.long == arg || s.short == Some(arg))
}

fn maybe_option(arg: &str) -> bool {
    arg.len() > 1 && arg.starts_with('-')
}

/// `/^-(\d+|\d*\.\d+)(e[+-]?\d+)?$/`
fn negative_number(arg: &str) -> bool {
    let Some(s) = arg.strip_prefix('-') else {
        return false;
    };
    let (mant, exp) = match s.find('e') {
        Some(i) => (&s[..i], Some(&s[i + 1..])),
        None => (s, None),
    };
    let digits = |t: &str| !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit());
    let mant_ok = digits(mant)
        || mant
            .split_once('.')
            .is_some_and(|(a, b)| (a.is_empty() || digits(a)) && digits(b));
    let exp_ok = match exp {
        None => true,
        Some(e) => digits(e.strip_prefix(['+', '-']).unwrap_or(e)),
    };
    mant_ok && exp_ok
}

/// commander's `editDistance` (optimal string alignment, capped).
fn edit_distance(a: &[char], b: &[char]) -> usize {
    const MAX: usize = 3;
    if a.len().abs_diff(b.len()) > MAX {
        return a.len().max(b.len());
    }
    let mut d = vec![vec![0usize; b.len() + 1]; a.len() + 1];
    for (i, row) in d.iter_mut().enumerate() {
        row[0] = i;
    }
    for (j, cell) in d[0].iter_mut().enumerate() {
        *cell = j;
    }
    for j in 1..=b.len() {
        for i in 1..=a.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            d[i][j] = (d[i - 1][j] + 1)
                .min(d[i][j - 1] + 1)
                .min(d[i - 1][j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                d[i][j] = d[i][j].min(d[i - 2][j - 2] + 1);
            }
        }
    }
    d[a.len()][b.len()]
}

/// commander's `suggestSimilar` for an unknown `--flag`.
fn suggest(word: &str) -> String {
    let Some(w) = word.strip_prefix("--") else {
        return String::new();
    };
    let w: Vec<char> = w.chars().collect();
    let mut best = 3usize;
    let mut similar: Vec<&str> = Vec::new();
    for cand in SUGGESTABLE {
        let c: Vec<char> = cand[2..].chars().collect();
        if c.len() <= 1 {
            continue;
        }
        let dist = edit_distance(&w, &c);
        let len = w.len().max(c.len());
        let similarity = (len as f64 - dist as f64) / len as f64;
        if similarity > 0.4 {
            match dist.cmp(&best) {
                Ordering::Less => {
                    best = dist;
                    similar = vec![cand];
                }
                Ordering::Equal => similar.push(cand),
                Ordering::Greater => {}
            }
        }
    }
    similar.sort_by(|a, b| locale_cmp(&a[2..], &b[2..]));
    match similar.len() {
        0 => String::new(),
        1 => format!("\n(Did you mean {}?)", similar[0]),
        _ => format!("\n(Did you mean one of {}?)", similar.join(", ")),
    }
}

/// `outputError`: commander's message without its `error: ` prefix, after `eol-scan: `.
fn usage_error(err: &mut dyn Write, msg: &str) -> Parsed {
    let _ = writeln!(err, "eol-scan: {msg}");
    Parsed::Exit(2)
}

pub fn parse(argv: &[String], version: &str, out: &mut dyn Write, err: &mut dyn Write) -> Parsed {
    let mut opts = Options::default();
    let mut operands: Vec<String> = Vec::new();
    let mut unknown: Vec<String> = Vec::new();
    let mut to_unknown = false;

    // Apply one option; `Some(exit)` ends parsing (version shown, or an invalid choice).
    let mut emit = |spec: &Spec,
                    value: Option<&str>,
                    out: &mut dyn Write,
                    err: &mut dyn Write|
     -> Option<Parsed> {
        if let Some(v) = value {
            if !spec.choices.is_empty() && !spec.choices.contains(&v) {
                return Some(usage_error(
                    err,
                    &format!(
                        "option '{}' argument '{v}' is invalid. Allowed choices are {}.",
                        spec.flags,
                        spec.choices.join(", ")
                    ),
                ));
            }
        }
        let v = value.unwrap_or_default().to_string();
        match spec.opt {
            Opt::FailOn => {
                opts.fail_on = match v.as_str() {
                    "orange" => FailOn::Orange,
                    "yellow" => FailOn::Yellow,
                    "red" => FailOn::Red,
                    _ => FailOn::None,
                }
            }
            Opt::Format => {
                opts.format = match v.as_str() {
                    "json" => Format::Json,
                    "sarif" => Format::Sarif,
                    _ => Format::Table,
                }
            }
            Opt::Output => opts.output = Some(v),
            Opt::Offline => opts.offline = true,
            Opt::Refresh => opts.refresh = true,
            Opt::Config => opts.config = Some(v),
            Opt::Today => opts.today = Some(v),
            Opt::DebugTls => opts.debug_tls = true,
            Opt::Version => {
                let _ = writeln!(out, "{version}");
                return Some(Parsed::Exit(0));
            }
        }
        None
    };

    let mut i = 0;
    let mut group: Option<String> = None;
    while i < argv.len() || group.is_some() {
        let arg = match group.take() {
            Some(g) => g,
            None => {
                i += 1;
                argv[i - 1].clone()
            }
        };
        if arg == "--" {
            if to_unknown {
                unknown.push(arg);
                unknown.extend(argv[i..].iter().cloned());
            } else {
                operands.extend(argv[i..].iter().cloned());
            }
            break;
        }
        if maybe_option(&arg) {
            if let Some(spec) = find(&arg) {
                let r = if spec.required_value {
                    let Some(value) = argv.get(i) else {
                        return usage_error(
                            err,
                            &format!("option '{}' argument missing", spec.flags),
                        );
                    };
                    i += 1;
                    emit(spec, Some(value), out, err)
                } else {
                    emit(spec, None, out, err)
                };
                if let Some(p) = r {
                    return p;
                }
                continue;
            }
        }
        let b = arg.as_bytes();
        if b.len() > 2 && b[0] == b'-' && b[1] != b'-' {
            let c = arg[1..].chars().next().unwrap();
            if let Some(spec) = find(&format!("-{c}")) {
                let rest = &arg[1 + c.len_utf8()..];
                let r = if spec.required_value {
                    emit(spec, Some(rest), out, err)
                } else {
                    group = Some(format!("-{rest}"));
                    emit(spec, None, out, err)
                };
                if let Some(p) = r {
                    return p;
                }
                continue;
            }
        }
        if let Some(eq) = arg.find('=').filter(|&eq| arg.starts_with("--") && eq > 2) {
            if let Some(spec) = find(&arg[..eq]).filter(|s| s.required_value) {
                if let Some(p) = emit(spec, Some(&arg[eq + 1..]), out, err) {
                    return p;
                }
                continue;
            }
        }
        if !to_unknown && maybe_option(&arg) && !negative_number(&arg) {
            to_unknown = true;
        }
        if to_unknown {
            unknown.push(arg);
        } else {
            operands.push(arg);
        }
    }

    if unknown.iter().any(|a| a == "-h" || a == "--help") {
        let _ = out.write_all(HELP.as_bytes());
        return Parsed::Exit(0);
    }
    if let Some(flag) = unknown.first() {
        let suggestion = if flag.starts_with("--") {
            suggest(flag)
        } else {
            String::new()
        };
        return usage_error(err, &format!("unknown option '{flag}'{suggestion}"));
    }
    Parsed::Run {
        paths: operands,
        opts,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(a: &[&str]) -> (Parsed, String, String) {
        let mut o = Vec::new();
        let mut e = Vec::new();
        let argv: Vec<String> = a.iter().map(|s| s.to_string()).collect();
        let r = parse(&argv, "0.2.0", &mut o, &mut e);
        (
            r,
            String::from_utf8(o).unwrap(),
            String::from_utf8(e).unwrap(),
        )
    }

    #[test]
    fn defaults_and_values() {
        let (r, _, _) = p(&[
            "a",
            "--format=json",
            "--fail-on",
            "red",
            "--offline",
            "b",
            "--today=2026-01-01",
        ]);
        let Parsed::Run { paths, opts } = r else {
            panic!()
        };
        assert_eq!(paths, ["a", "b"]);
        assert_eq!(
            (
                opts.format,
                opts.fail_on,
                opts.offline,
                opts.today.as_deref()
            ),
            (Format::Json, FailOn::Red, true, Some("2026-01-01"))
        );
    }

    #[test]
    fn negative_numbers_are_operands() {
        let (r, _, _) = p(&["-1", "-2.5e3"]);
        assert_eq!(
            r,
            Parsed::Run {
                paths: vec!["-1".into(), "-2.5e3".into()],
                opts: Options::default()
            }
        );
        assert!(!negative_number("-"));
        assert!(!negative_number("-1e"));
        assert!(negative_number("-.5"));
    }

    #[test]
    fn suggestions() {
        assert_eq!(suggest("--offline=1"), "\n(Did you mean --offline?)");
        assert_eq!(suggest("--of"), "");
        assert_eq!(suggest("--debug"), "");
        assert_eq!(suggest("--fail"), "\n(Did you mean --fail-on?)");
        assert_eq!(suggest("--form"), "\n(Did you mean --format?)");
        assert_eq!(suggest("--confi"), "\n(Did you mean --config?)");
    }

    #[test]
    fn dash_alone_is_an_operand() {
        let (r, _, _) = p(&["-"]);
        assert_eq!(
            r,
            Parsed::Run {
                paths: vec!["-".into()],
                opts: Options::default()
            }
        );
    }
}
