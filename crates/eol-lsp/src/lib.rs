//! The eol-scan language server (port of `packages/cli/src/lsp`).
//!
//! The core ([`Server`]) is transport-agnostic and builds for `wasm32-unknown-unknown`: it handles
//! one `lsp_server::Message` per [`Server::handle`] call and emits messages through a callback;
//! `async` work runs on a caller-supplied spawner. [`run_server`] (native only) drives it over an
//! `lsp_server::Connection`.

pub mod code_actions;
pub mod commands;
pub mod diagnostics;
pub mod protocol;
pub mod server;
pub mod uri;
pub mod workspace;

#[cfg(not(target_arch = "wasm32"))]
pub mod native;

pub use protocol::{message_from_json, message_to_json};
pub use server::{
    CatalogLoad, CatalogRequest, Flow, LoadCatalogFn, LocalFuture, Output, Server, ServerDeps,
    SleepFn, Spawner, TodayFn, WriteFileFn, DEFAULT_CATALOG_CHECK_MS, DEFAULT_DEBOUNCE_MS,
};

#[cfg(not(target_arch = "wasm32"))]
pub use native::{run_server, run_server_with_output, sleep};
