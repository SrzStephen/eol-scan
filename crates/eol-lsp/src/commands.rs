//! Port of `packages/cli/src/lsp/commands.ts` plus the config discovery the TS server got from
//! `findConfigFile` (`config/load.ts`). All file access goes through the [`Host`].
//!
//! Probing contract (in addition to the one documented on [`Host`]): to test whether a path
//! exists the server calls `read_file` on it and looks at the error text, which must follow Node's
//! `fs` messages (both the native host and a Node worker produce them):
//! - `ENOENT…` / `ENOTDIR…`: the path does not exist;
//! - `EISDIR…`: the path is a directory;
//! - anything else (`EACCES…`): the path exists but cannot be read.

use eol_core::config::append::{append_ignore, AddIgnoreArgs as Rule};
use eol_core::host::{Host, HostError};

use crate::protocol::AddIgnoreArgs;
use crate::uri::{file_uri_to_path, join, parent, trim_trailing_slashes};

pub const CONFIG_FILE: &str = ".eolrc.toml";

enum Probe {
    Missing,
    Dir,
    File(Result<String, String>),
}

fn probe(host: &dyn Host, path: &str) -> Probe {
    match host.read_file(path) {
        Ok(t) => Probe::File(Ok(t)),
        Err(HostError::Io(m)) if m.starts_with("ENOENT") || m.starts_with("ENOTDIR") => {
            Probe::Missing
        }
        Err(HostError::Io(m)) if m.starts_with("EISDIR") => Probe::Dir,
        Err(e) => Probe::File(Err(e.to_string())),
    }
}

/// TS `defaultStopDir`: the nearest ancestor (or `dir` itself) containing `.git`.
fn git_root(host: &dyn Host, dir: &str) -> Option<String> {
    let mut cur = Some(dir);
    while let Some(d) = cur {
        if !matches!(probe(host, &join(d, ".git")), Probe::Missing) {
            return Some(d.to_string());
        }
        cur = parent(d);
    }
    None
}

/// A located config file: its path and its text (or the read error).
pub struct FoundConfig {
    pub path: String,
    pub text: Result<String, String>,
}

/// TS `findConfigFile(startDir)`: the nearest `.eolrc.toml` *file* from `start_dir` upwards, not
/// above the enclosing git root.
pub fn find_config_file(host: &dyn Host, start_dir: &str) -> Option<FoundConfig> {
    let start = trim_trailing_slashes(start_dir);
    let stop = git_root(host, start);
    let mut dir = start;
    loop {
        let candidate = join(dir, CONFIG_FILE);
        if let Probe::File(text) = probe(host, &candidate) {
            return Some(FoundConfig {
                path: candidate,
                text,
            });
        }
        if stop.as_deref() == Some(dir) {
            return None;
        }
        dir = parent(dir)?;
    }
}

/// The config file's text, or `None` when it does not exist. Any other read error is returned so
/// nothing overwrites the file.
pub fn read_config_text(host: &dyn Host, path: &str) -> Result<Option<String>, String> {
    match host.read_file(path) {
        Ok(t) => Ok(Some(t)),
        Err(HostError::Io(m)) if m.starts_with("ENOENT") => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// Appends an `[[ignore]]` rule to the folder's config (or a new `.eolrc.toml` at the folder
/// root). Returns the path written.
pub fn execute_add_ignore(
    args: &AddIgnoreArgs,
    host: &dyn Host,
    write: &dyn Fn(&str, &str) -> Result<(), String>,
) -> Result<String, String> {
    let folder = file_uri_to_path(&args.folder_uri);
    let path = find_config_file(host, &folder)
        .map(|f| f.path)
        .unwrap_or_else(|| join(trim_trailing_slashes(&folder), CONFIG_FILE));
    let existing = read_config_text(host, &path)?;
    let rule = Rule {
        product: args.product.clone(),
        cycle: args.cycle.clone(),
        file: args.file.clone(),
        until: args.until.clone(),
        reason: args.reason.clone(),
    };
    write(
        &path,
        &append_ignore(existing.as_deref().unwrap_or(""), &rule),
    )?;
    Ok(path)
}
