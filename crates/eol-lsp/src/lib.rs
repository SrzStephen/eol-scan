//! The eol-scan language server (port of `packages/cli/src/lsp`).

pub mod code_actions;
pub mod commands;
pub mod diagnostics;
pub mod protocol;
pub mod uri;
pub mod workspace;

pub use protocol::{message_from_json, message_to_json};
