//! Every endoflife.date product id hard-coded in the detectors (port of `products.ts`).
//! Hand-maintained; `tests/check_aliases.rs` fails if a detector source uses a catalog product id
//! that is missing here. The nightly alias check verifies they still exist.
//!
//! Tasks 8/9: add the product ids their detectors use.

pub const DETECTOR_PRODUCTS: &[&str] = &[
    "nodejs",
    "python",
    "ruby",
    "go",
    "rust",
    "dotnet",
    "dotnetfx",
    "eclipse-temurin",
    "amazon-corretto",
    "azul-zulu",
    "debian",
    "ubuntu",
    "alpine-linux",
    "terraform",
    "aws-lambda",
    "amazon-rds-postgresql",
    "amazon-rds-mysql",
    "amazon-eks",
    "github-actions-runner-images",
    "php",
];
