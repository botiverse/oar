//! Read-only update checks and explicitly invoked vendor updaters.
use crate::{
    install::{budget, updater_env},
    installation::{env_value, home},
    process::Launch,
    runtimes::{first_string, key, text},
    *,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use serde_with::skip_serializing_none;
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
mod sources;
pub use sources::{
    ClaudeInstallMethod, antigravity_release_source, claude_install_method, devin_release_source,
    project_release,
};
pub const DEFAULT_UPDATE_CHECK_TIMEOUT_MS: u64 = 20_000;
pub const DEFAULT_UPGRADE_TIMEOUT_MS: u64 = 600_000;

pub type UpdateCheckOptions = QueryOptions;
pub type UpgradeOptions = QueryOptions;
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateCheckUnavailableReason {
    UnsupportedInstallation,
    PackageManager,
    UnmanagedInstallation,
    UpdatesDisabled,
    LookupFailed,
    VersionUnreadable,
}
use UpdateCheckUnavailableReason::*;
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum UpdateCheck {
    Ok {
        installed: String,
        latest: String,
        update_available: bool,
        channel: Option<String>,
        source: String,
    },
    Unavailable {
        reason: UpdateCheckUnavailableReason,
        detail: Option<String>,
        source: Option<String>,
        installed: Option<String>,
        latest: Option<String>,
    },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpgradeFailure {
    TimedOut,
    PermissionDenied,
    Unknown,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpgradeUnsupported {
    UnsupportedInstallation,
    RequiresTerminal,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum UpgradeResult {
    Upgraded {
        from: String,
        to: String,
        output: String,
    },
    Current {
        version: String,
        check: UpdateCheck,
    },
    Unchanged {
        version: String,
        output: String,
    },
    Failed {
        #[serialize_always]
        exit_code: Option<i32>,
        output: String,
        reason: Option<UpgradeFailure>,
    },
    Unsupported {
        reason: UpgradeUnsupported,
        detail: Option<String>,
    },
}
fn unavailable(
    reason: UpdateCheckUnavailableReason,
    detail: impl Into<String>,
    source: Option<&str>,
) -> UpdateCheck {
    UpdateCheck::Unavailable {
        reason,
        detail: Some(detail.into()),
        source: source.map(String::from),
        installed: None,
        latest: None,
    }
}
fn unsupported(detail: Option<String>) -> UpgradeResult {
    UpgradeResult::Unsupported {
        reason: UpgradeUnsupported::UnsupportedInstallation,
        detail,
    }
}
pub fn release_version(s: &str) -> Option<String> {
    static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"\bv?(\d+\.\d+\.\d+(?:-[\w.]+)?)\b").unwrap()
    });
    RE.captures(s)?.get(1).map(|s| s.as_str().to_owned())
}
fn compared(
    installed: &str,
    raw: &str,
    source: &str,
    channel: Option<String>,
    available: Option<bool>,
) -> UpdateCheck {
    match release_version(raw) {
        None => unavailable(
            VersionUnreadable,
            "No release version in the update response",
            Some(source),
        ),
        Some(latest) => UpdateCheck::Ok {
            installed: installed.into(),
            update_available: available.unwrap_or(latest != installed),
            latest,
            source: source.into(),
            channel,
        },
    }
}
fn executable(ins: &Installation) -> Option<&Path> {
    match ins {
        Installation::Available {
            via: InstallationVia::Executable,
            command: Some(p),
            ..
        }
        | Installation::Unsupported {
            code: InstallationCode::VersionUnsupported,
            via: Some(InstallationVia::Executable),
            command: Some(p),
            ..
        } => Some(p),
        _ => None,
    }
}
pub fn project_codex_update_status(installed: &str, v: &Value) -> UpdateCheck {
    const SOURCE: &str = "codex doctor --json";
    let details = &v["checks"]["updates.status"]["details"];
    let latest = details["latest version"].as_str();
    if details["update action"] == "manual or unknown" {
        let latest = latest.and_then(release_version);
        return UpdateCheck::Unavailable {
            reason: UnmanagedInstallation,
            detail: Some("codex update cannot update this copy".into()),
            source: Some(SOURCE.into()),
            installed: latest.as_ref().map(|_| installed.into()),
            latest,
        };
    }
    let Some(latest) = latest else {
        return unavailable(
            LookupFailed,
            "codex doctor --json reports no latest version",
            Some(SOURCE),
        );
    };
    let status = key(details, "latest version status");
    let available = if status.contains("newer version is available") {
        Some(true)
    } else if status.contains("not older") {
        Some(false)
    } else {
        None
    };
    compared(installed, latest, SOURCE, None, available)
}
pub fn project_grok_update_check(installed: &str, v: &Value) -> UpdateCheck {
    const SOURCE: &str = "grok update --check --json";
    if let Some(message) = first_string(v, &["error"]) {
        return unavailable(LookupFailed, message, Some(SOURCE));
    }
    let Some(latest) = v["latestVersion"].as_str() else {
        return unavailable(
            LookupFailed,
            "grok reported no latest version",
            Some(SOURCE),
        );
    };
    compared(
        installed,
        latest,
        SOURCE,
        text(v, "channel"),
        v["updateAvailable"].as_bool(),
    )
}
pub fn project_factory_update_check(installed: &str, output: &str) -> UpdateCheck {
    const SOURCE: &str = "droid update --check";
    if let Some(version) = output.lines().find_map(|s| {
        s.strip_prefix("Update available: ")
            .filter(|s| !s.contains(char::is_whitespace))
    }) {
        return compared(installed, version, SOURCE, None, None);
    }
    if output.contains("Already up to date!") {
        return compared(installed, installed, SOURCE, None, None);
    }
    let message = output.lines().map(str::trim).find(|s| {
        !s.is_empty() && !s.starts_with("Droid Update") && !s.starts_with("Current version")
    });
    unavailable(
        LookupFailed,
        message.unwrap_or("droid update --check reported no version"),
        Some(SOURCE),
    )
}
async fn version_now(path: &Path, o: &QueryOptions) -> Option<String> {
    let out = Launch::new(path)
        .env(&o.env)
        .cwd(&o.cwd)
        .args(["--version"])
        .capture(Duration::from_secs(30), None)
        .await
        .ok()?;
    out.success.then(|| release_version(&out.stdout)).flatten()
}
async fn check(id: &str, ins: &Installation, o: &QueryOptions) -> Result<UpdateCheck> {
    let Some(path) = executable(ins) else {
        return Ok(unavailable(
            UnsupportedInstallation,
            "Updates require a machine-installed executable",
            None,
        ));
    };
    let Some(installed) = ins.version().and_then(release_version) else {
        return Ok(unavailable(
            VersionUnreadable,
            "Installed version unavailable",
            None,
        ));
    };
    let args: &[&str] = match id {
        "codex" => &["doctor", "--json"],
        "grok" => &["update", "--check", "--json"],
        "factory" => &["update", "--check"],
        _ => return Ok(sources::lookup(id, path, &installed, o).await),
    };
    let launch = Launch::new(path)
        .cwd(&o.cwd)
        .env(&updater_env(&o.env))
        .args(args.iter().copied());
    let out = launch
        .capture(o.timeout.unwrap_or(Duration::from_secs(20)), None)
        .await?;
    let mut v = serde_json::from_str::<Value>(&out.stdout).unwrap_or_default();
    launch.redactor.value(&mut v);
    Ok(match id {
        "codex" => project_codex_update_status(&installed, &v),
        "grok" => project_grok_update_check(&installed, &v),
        _ if out.success => project_factory_update_check(
            &installed,
            &format!("{}\n{}", launch.redactor.text(&out.stdout), out.stderr),
        ),
        _ => unavailable(
            LookupFailed,
            "droid update --check failed",
            Some("droid update --check"),
        ),
    })
}
impl Runtime {
    pub async fn check_update(
        &self,
        ins: &Installation,
        o: &UpdateCheckOptions,
    ) -> Result<UpdateCheck> {
        if !self.supports("checkUpdate") {
            return Ok(unavailable(
                UnsupportedInstallation,
                "This runtime has no update check",
                None,
            ));
        }
        let result = o
            .run("update check", 20, async {
                if let Some(b) = &self.backend {
                    let (tx, _) = tokio::sync::mpsc::unbounded_channel();
                    return Ok(serde_json::from_value(
                        b.operation("checkUpdate", o, json!({"installation":ins}), tx)
                            .await?,
                    )?);
                }
                check(&self.id, ins, o).await
            })
            .await;
        match result {
            Ok(check) => Ok(check),
            Err(e @ (Error::Cancelled | Error::Invalid(_))) => Err(e),
            Err(Error::Timeout(_)) => Ok(unavailable(LookupFailed, "Update check timed out", None)),
            Err(_) => Ok(unavailable(LookupFailed, "Update check failed", None)),
        }
    }
    pub async fn upgrade(&self, ins: &Installation, o: &UpgradeOptions) -> Result<UpgradeResult> {
        let limit = budget(o.timeout, DEFAULT_UPGRADE_TIMEOUT_MS)?;
        if !self.supports("upgrade") {
            return Ok(unsupported(Some("No native upgrade method".into())));
        }
        if let Some(b) = &self.backend {
            let (tx, _) = tokio::sync::mpsc::unbounded_channel();
            return Ok(serde_json::from_value(
                b.operation("upgrade", o, json!({"installation":ins}), tx)
                    .await?,
            )?);
        }
        let Some(path) = executable(ins) else {
            return Ok(unsupported(Some(
                "Native upgrade requires an executable".into(),
            )));
        };
        let id = self.id.as_str();
        if id == "kimi"
            && ins
                .version()
                .is_some_and(|v| !version_at_least(Some(v), "0.43.0"))
        {
            return Ok(UpgradeResult::Unsupported {
                reason: UpgradeUnsupported::RequiresTerminal,
                detail: Some(
                    "Run kimi upgrade in a terminal for versions older than 0.43.0".into(),
                ),
            });
        }
        let mut q = o.clone();
        if id == "claude" {
            q.env = runtimes::stream::claude_env(&o.session())
        }
        if id == "pi" {
            q.env.entry("PI_PACKAGE_DIR".into()).or_insert(None);
        }
        q.env = updater_env(&q.env);
        let signal = q.signal.clone().unwrap_or_default();
        if signal.is_cancelled() {
            return Err(Error::Cancelled);
        }
        let managed = if id == "pi" {
            tokio::select! {
                biased;
                _ = signal.cancelled() => return Err(Error::Cancelled),
                binding = crate::install::npm::pi_upgrade(path, &mut q.env, limit) => binding?,
            }
        } else {
            None
        };
        let mut before = version_now(path, &q).await;
        if id == "opencode" {
            before = before.or_else(|| ins.version().and_then(release_version));
            if before
                .as_deref()
                .and_then(extract_semver)
                .is_none_or(|v| v.major != 2)
            {
                return Ok(unsupported(Some(
                    "Native OpenCode upgrade requires the v2 release line".into(),
                )));
            }
        } else {
            let current = Installation::executable(
                path,
                before.clone().or_else(|| ins.version().map(String::from)),
            );
            q.timeout = Some(limit.min(Duration::from_secs(20)));
            let check = self.check_update(&current, &q).await?;
            match &check {
                UpdateCheck::Ok {
                    update_available: false,
                    installed,
                    ..
                } => {
                    return Ok(UpgradeResult::Current {
                        version: installed.clone(),
                        check,
                    });
                }
                UpdateCheck::Ok { installed, .. } => before = Some(installed.clone()),
                UpdateCheck::Unavailable {
                    reason: UnsupportedInstallation | PackageManager | UnmanagedInstallation,
                    detail,
                    ..
                } => return Ok(unsupported(detail.clone())),
                _ => {}
            }
        }
        let args: &[&str] = match id {
            "opencode" => &["upgrade"],
            "kimi" => &["upgrade", "-y"],
            "pi" => &["update", "--self", "--no-approve"],
            _ => &["update"],
        };
        let launch = Launch::new(path)
            .env(&q.env)
            .cwd(&q.cwd)
            .args(args.iter().copied());
        let run = tokio::select! {
            biased;
            _=signal.cancelled()=>return Err(Error::Cancelled),
            r=launch.isolated(None,limit,"updater",limit)=>r?
        };
        let after = version_now(path, &q).await;
        let output = run.output;
        if let (Some(from), Some(to)) = (before, after.clone())
            && from != to
        {
            if let Some(binding) = managed {
                binding.sync()?;
            }
            return Ok(UpgradeResult::Upgraded { from, to, output });
        }
        if let Some(version) = after
            && run.code == Some(0)
        {
            return Ok(UpgradeResult::Unchanged { version, output });
        }
        if id == "codex"
            && run.code.is_some_and(|c| c != 0)
            && output
                .lines()
                .any(|s| s.starts_with("Error: Could not detect the Codex installation method."))
        {
            return Ok(unsupported(Some(
                "codex update cannot update this copy".into(),
            )));
        }
        let reason = if run.timed_out {
            UpgradeFailure::TimedOut
        } else if output.lines().any(|s| {
            matches!(
                s.trim_end(),
                "npm error code EACCES"
                    | "npm error code EPERM"
                    | "npm ERR! code EACCES"
                    | "npm ERR! code EPERM"
            )
        }) {
            UpgradeFailure::PermissionDenied
        } else {
            UpgradeFailure::Unknown
        };
        Ok(UpgradeResult::Failed {
            exit_code: run.code,
            output,
            reason: Some(reason),
        })
    }
}
