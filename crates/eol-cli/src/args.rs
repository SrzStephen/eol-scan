//! The `eol-scan` command line.

use std::io::Write;

use clap::error::ErrorKind;
use clap::{Parser, ValueEnum};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, ValueEnum)]
pub enum FailOn {
    #[default]
    None,
    Orange,
    Yellow,
    Red,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, ValueEnum)]
pub enum Format {
    #[default]
    Table,
    Json,
    Sarif,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, clap::Args)]
pub struct Options {
    /// Exit 1 when findings at or above this level exist
    #[arg(long, value_name = "LEVEL", value_enum, default_value_t)]
    pub fail_on: FailOn,
    /// Output format
    #[arg(long, value_name = "FMT", value_enum, default_value_t)]
    pub format: Format,
    /// Write the report to a file instead of stdout
    #[arg(long, value_name = "FILE")]
    pub output: Option<String>,
    /// Use cached endoflife.date data only
    #[arg(long)]
    pub offline: bool,
    /// Ignore the cache TTL and refetch
    #[arg(long)]
    pub refresh: bool,
    /// Path to an .eolrc.toml
    #[arg(long, value_name = "PATH")]
    pub config: Option<String>,
    /// Treat this YYYY-MM-DD date as today
    #[arg(long, value_name = "DATE")]
    pub today: Option<String>,
    /// Print the TLS trust sources to stderr
    #[arg(long)]
    pub debug_tls: bool,
}

/// Scan a repository for end-of-life software versions
#[derive(Debug, Parser)]
#[command(
    name = "eol-scan",
    disable_version_flag = true,
    args_override_self = true
)]
struct Cli {
    /// Directories or files to scan (default: current directory)
    paths: Vec<String>,
    #[command(flatten)]
    opts: Options,
    /// Print the version number
    #[arg(short = 'V', long, action = clap::ArgAction::Version)]
    version: (),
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

/// Parse `argv` (without the program name). Help and the version go to `out` (exit 0), usage
/// errors to `err` (exit 2).
pub fn parse(
    argv: &[String],
    version: &'static str,
    out: &mut dyn Write,
    err: &mut dyn Write,
) -> Parsed {
    use clap::CommandFactory;
    let cmd = Cli::command().version(version);
    let args = std::iter::once("eol-scan".to_string()).chain(argv.iter().cloned());
    let matches = match cmd.try_get_matches_from(args) {
        Ok(m) => m,
        Err(e) => {
            let text = e.render().to_string();
            return match e.kind() {
                ErrorKind::DisplayHelp | ErrorKind::DisplayVersion => {
                    let _ = out.write_all(text.as_bytes());
                    Parsed::Exit(0)
                }
                _ => {
                    let _ = err.write_all(text.as_bytes());
                    Parsed::Exit(2)
                }
            };
        }
    };
    let cli = <Cli as clap::FromArgMatches>::from_arg_matches(&matches)
        .expect("matches come from Cli::command()");
    Parsed::Run {
        paths: cli.paths,
        opts: cli.opts,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(a: &[&str]) -> (Parsed, String, String) {
        let mut o = Vec::new();
        let mut e = Vec::new();
        let argv: Vec<String> = a.iter().map(|s| s.to_string()).collect();
        let r = parse(&argv, "0.3.0", &mut o, &mut e);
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
        assert_eq!(
            p(&[]).0,
            Parsed::Run {
                paths: vec![],
                opts: Options::default()
            }
        );
    }

    #[test]
    fn dash_and_double_dash_operands() {
        let (r, _, _) = p(&["-", "--", "--bogus"]);
        assert_eq!(
            r,
            Parsed::Run {
                paths: vec!["-".into(), "--bogus".into()],
                opts: Options::default()
            }
        );
    }

    #[test]
    fn help_version_and_usage_errors() {
        for flag in ["--help", "-h"] {
            let (r, out, err) = p(&[flag]);
            assert_eq!((r, err.as_str()), (Parsed::Exit(0), ""));
            assert!(out.starts_with("Scan a repository for end-of-life software versions\n"));
        }
        for flag in ["--version", "-V"] {
            assert_eq!(
                p(&[flag]),
                (Parsed::Exit(0), "eol-scan 0.3.0\n".into(), String::new())
            );
        }
        let (r, out, err) = p(&["--fail-on", "purple"]);
        assert_eq!((r, out.as_str()), (Parsed::Exit(2), ""));
        assert!(
            err.contains("invalid value 'purple' for '--fail-on <LEVEL>'"),
            "{err}"
        );
        let (_, _, err) = p(&["--formt", "json"]);
        assert!(err.contains("unexpected argument '--formt'"), "{err}");
        assert!(err.contains("'--format'"), "suggests --format: {err}");
    }
}
