//! Account quota projections and explicit limit reset operations.
use super::*;
mod types;
use AccountUsageReauthReason as Reauth;
use AccountUsageSnapshot as Snapshot;
use AccountUsageUnsupportedReason as Unsupported;
use AccountUsageWindow as Window;
use AccountUsageWindowScope as Scope;
pub use types::*;
const HOUR: u64 = 3_600_000;
const WEEK: u64 = 168 * HOUR;
pub fn used_ratio_of(n: f64) -> f64 {
    if !n.is_finite() || n <= 0.0 {
        0.0
    } else if n >= 1.0 {
        1.0
    } else {
        (format!("{n:.6}").parse::<f64>().unwrap_or(n)).min(0.999999)
    }
}
pub fn used_ratio_from_percent(n: f64) -> f64 {
    used_ratio_of(n / 100.)
}
pub fn used_ratio_from_counts(used: f64, limit: f64) -> f64 {
    if !used.is_finite() || !limit.is_finite() || limit <= 0. || used <= 0. {
        0.
    } else if used >= limit {
        1.
    } else {
        used_ratio_of(used / limit)
    }
}
pub fn used_ratio_from_remaining(n: f64) -> f64 {
    if !n.is_finite() {
        0.
    } else if n <= 0. {
        1.
    } else {
        used_ratio_of(1. - n).min(0.999999)
    }
}
fn instant(v: &Value) -> Option<UtcInstant> {
    let date = chrono::DateTime::parse_from_rfc3339(v.as_str()?).ok()?;
    Some(utc_instant_from_date(date))
}
fn millis(ms: f64) -> Option<UtcInstant> {
    if ms.abs() > 8.64e15 {
        return None;
    }
    utc_instant_from_millis(ms as i64)
}
fn epoch(v: &Value) -> Option<UtcInstant> {
    let n = v.as_f64()?;
    millis(if n >= 1e12 { n } else { n * 1000. })
}
fn short(v: &Value, k: &str) -> Option<String> {
    trimmed(v, k).filter(|s| s.chars().count() <= 80)
}
fn minute_label(minutes: Option<f64>, codex: bool) -> String {
    let Some(n) = minutes.filter(|n| *n > 0.) else {
        return if codex { "Usage limit" } else { "Usage window" }.into();
    };
    for (divisor, name) in [(10080., "week"), (1440., "day"), (60., "hour")] {
        if n % divisor == 0. && (codex || name != "week") {
            let units = n / divisor;
            return format!("{units} {name}{}", if units == 1. { "" } else { "s" });
        }
    }
    format!("{n} minutes")
}
fn duration(minutes: Option<f64>) -> Option<u64> {
    minutes.filter(|n| *n > 0.).map(|n| (n * 60_000.) as u64)
}
fn available(windows: Vec<Window>) -> AvailableUsage {
    AvailableUsage {
        rate_limited: windows.iter().any(|w| w.used_ratio >= 1.),
        windows,
        ..Default::default()
    }
}
pub(crate) mod codex;
pub use codex::{project_codex_usage, project_limit_reset_outcome, project_limit_resets};
pub(super) mod antigravity;
pub(super) mod controls;
pub use antigravity::{
    project_antigravity_credits, project_antigravity_tier, project_antigravity_token_email,
    project_antigravity_usage,
};
pub use controls::{project_claude_usage, project_grok_usage, project_muse_usage};

mod remote;
pub use remote::{
    minimax_data_directory, project_factory_usage, project_kimi_native_usage, project_kimi_usage,
    project_minimax_code_usage,
};
impl Runtime {
    pub async fn account_usage(
        &self,
        ins: &Installation,
        o: &AccountUsageReadOptions,
    ) -> Result<Snapshot> {
        if !self.supports("accountUsage") {
            return Ok(Snapshot::unsupported(Unsupported::CapabilityUnavailable));
        }
        let q = &o.query;
        let id = self.id.as_str();
        let seconds = match id {
            "codex" => 8,
            "minimax-code" => 15,
            "muse" => 20,
            _ => 30,
        };
        q.run("account usage", seconds, async {
            if let Some(b) = &self.backend {
                return custom(
                    &**b,
                    "accountUsage",
                    q,
                    json!({"installation":ins,"limitResetDetails":o.limit_reset_details}),
                )
                .await;
            }
            if ins.command().is_err() {
                return Ok(Snapshot::unsupported(Unsupported::UnsupportedInstallation));
            }
            match id {
                "claude" => controls::claude(ins, q).await,
                "codex" => codex::usage(ins, o).await,
                "grok" => controls::grok(ins, q).await,
                "muse" => controls::muse(ins, q).await,
                "antigravity" => antigravity::usage(self, ins, q).await,
                _ => remote::usage(id, ins, q).await,
            }
        })
        .await
    }
}
mod reset;
pub use reset::claude_five_hour_limit_of;
