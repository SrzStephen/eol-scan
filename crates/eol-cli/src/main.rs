//! `eol-scan` binary (port of `packages/cli/src/scan-main.ts`).

use std::collections::HashMap;
use std::io::{IsTerminal, Write};

use eol_cli::run::{run_cli, CliDeps, CliIo};
use eol_core::host::Timestamp;

fn now() -> Timestamp {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Timestamp(ms)
}

fn main() {
    let argv: Vec<String> = std::env::args_os()
        .skip(1)
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    let env: HashMap<String, String> = std::env::vars_os()
        .map(|(k, v)| {
            (
                k.to_string_lossy().into_owned(),
                v.to_string_lossy().into_owned(),
            )
        })
        .collect();
    let cwd = std::env::current_dir().unwrap_or_else(|_| ".".into());
    let stdout = std::io::stdout();
    let stderr = std::io::stderr();
    let is_tty = stdout.is_terminal();
    let stderr_is_tty = stderr.is_terminal();
    let mut out = stdout.lock();
    let mut err = stderr.lock();
    let code = {
        let mut io = CliIo {
            stdout: &mut out,
            stderr: &mut err,
            is_tty,
            stderr_is_tty,
            env,
            cwd,
            now: &now,
        };
        run_cli(&argv, &mut io, &CliDeps::default())
    };
    let _ = out.flush();
    let _ = err.flush();
    std::process::exit(code);
}
