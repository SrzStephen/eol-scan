//! Port of `messages.ts`. User-visible copy: keep strings byte-identical to the TS version.

use crate::classify::classify;
use crate::types::{
    Classification, Product, Release, Severity, Source, Tier, TierConfig, TierSetting,
    YellowSetting,
};

pub struct MessageInput<'a> {
    pub product: &'a str,
    pub cycle: &'a str,
    pub source: Source,
    pub context: &'a str,
    pub release: &'a Release,
    pub classification: &'a Classification,
    pub latest: Option<&'a Release>,
}

const DEFAULT_TIERS: TierConfig = TierConfig {
    red: TierSetting {
        enabled: true,
        severity: Severity::Error,
    },
    yellow: YellowSetting {
        enabled: true,
        severity: Severity::Warning,
        days: 30,
    },
    orange: TierSetting {
        enabled: true,
        severity: Severity::Information,
    },
};

/// Newest release classified ok with every tier enabled at defaults.
pub fn latest_supported<'a>(product: &'a Product, today: &str) -> Option<&'a Release> {
    product
        .releases
        .iter()
        .find(|r| classify(r, today, &DEFAULT_TIERS).tier == Tier::Ok)
}

pub fn format_message(m: &MessageInput) -> String {
    let c = m.classification;
    let subject = format!("{} {}", m.product, m.cycle);
    let range = m.source == Source::Range;
    let lead = if range {
        format!("allows {subject}, ")
    } else {
        format!("{subject} ")
    };
    let body = match c.tier {
        Tier::Red => {
            let verb = match &c.date {
                Some(d) => format!("reached end of life on {d}"),
                None => "has reached end of life".to_string(),
            };
            if range {
                format!("{lead}which {verb}")
            } else {
                format!("{lead}{verb}")
            }
        }
        Tier::Yellow => {
            let n = c.days_until.unwrap_or(0);
            let date = c.date.as_deref().unwrap_or("undefined");
            let verb = format!(
                "reaches end of life on {date} (in {n} {})",
                if n == 1 { "day" } else { "days" }
            );
            if range {
                format!("{lead}which {verb}")
            } else {
                format!("{lead}{verb}")
            }
        }
        Tier::Orange => {
            let ended = match &c.date {
                Some(d) => format!("active support ended on {d}"),
                None => "active support has ended".to_string(),
            };
            let until = m
                .release
                .eol_from
                .as_ref()
                .map(|e| format!(" until {e}"))
                .unwrap_or_default();
            let lead = if range { format!("{lead}whose ") } else { lead };
            format!("{lead}{ended}; security fixes only{until}")
        }
        _ => format!("{subject} is supported"),
    };
    let mut out = format!("{body} ({}).", m.context);
    if let Some(l) = m.latest {
        let until = l
            .eol_from
            .as_ref()
            .map(|e| format!(" (until {e})"))
            .unwrap_or_default();
        out.push_str(&format!(" Latest supported: {}{until}.", l.name));
    }
    out
}

pub fn unknown_message(
    name: &str,
    raw_version: &str,
    context: &str,
    product_known: bool,
) -> String {
    if product_known {
        format!("Could not match {name} {raw_version} to an endoflife.date release ({context}).")
    } else {
        format!("{name} is not tracked by endoflife.date ({context}).")
    }
}
