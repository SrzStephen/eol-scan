//! The native `eol-scan` CLI: a [`host::NativeHost`] over the filesystem and reqwest/rustls, the
//! catalog cache, the report formatters and the entry point.

pub mod args;
pub mod cache;
pub mod format;
pub mod host;
pub mod run;
pub mod tls;
