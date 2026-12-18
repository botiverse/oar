//! Vendor installation plans. Discovery and planning do not install anything.
//! Only an explicit call to Runtime::install can execute an installation.
use crate::{
    installation::{env_value, home, resolve_bin},
    process::{IsolatedOutput, Launch},
    *,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use serde_with::skip_serializing_none;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::Duration,
};
use tokio::time::Instant;
pub(crate) mod plan;
use plan::{Method, Source, lookup};
pub const DEFAULT_INSTALL_TIMEOUT_MS: u64 = 600_000;
#[derive(Clone, Default)]
pub struct InstallOptions {
    pub line: Option<String>,
    pub timeout: Option<Duration>,
    pub env: Environment,
}
impl InstallOptions {
    pub fn line(mut self, line: impl Into<String>) -> Self {
        self.line = Some(line.into());
        self
    }
    pub fn env(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.insert(key.into(), Some(value.into()));
        self
    }
    fn probe(&self) -> ProbeOptions {
        ProbeOptions {
            env: self.env.clone(),
            timeout: None,
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallStep {
    pub command: Vec<String>,
    pub display: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallLine {
    pub line: String,
    pub description: String,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallUnsupportedReason {
    Platform,
    RequiresPrivileges,
    RequiresGui,
    MissingTool,
    LocationUnknown,
    Configuration,
    Bundled,
    LineRequired,
    UnknownLine,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallUnsupported {
    pub reason: InstallUnsupportedReason,
    pub detail: Option<String>,
    pub steps: Option<Vec<InstallStep>>,
    pub source: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum InstallPlan {
    Plan {
        steps: Vec<InstallStep>,
        source: String,
        network: bool,
        privileges: bool,
    },
    Unsupported(InstallUnsupported),
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    rename_all = "snake_case",
    tag = "kind",
    rename_all_fields = "camelCase"
)]
pub enum InstallResult {
    Installed {
        installation: Installation,
        line: Option<String>,
        output: String,
    },
    AlreadyInstalled {
        installation: Installation,
        line: Option<String>,
    },
    Failed {
        reason: Option<String>,
        #[serialize_always]
        exit_code: Option<i32>,
        output: String,
        probe_code: Option<InstallationCode>,
    },
    Unsupported(InstallUnsupported),
}
pub(crate) fn budget(timeout: Option<Duration>, fallback: u64) -> Result<Duration> {
    let d = timeout.unwrap_or(Duration::from_millis(fallback));
    if d.as_millis() == 0 || d.as_millis() > i32::MAX as u128 {
        return Err(Error::invalid(
            "timeout must be between 1 and 2147483647 milliseconds",
        ));
    }
    Ok(d)
}
pub(crate) fn updater_env(env: &Environment) -> Environment {
    let mut out = env.clone();
    for key in std::env::vars_os()
        .filter_map(|(k, _)| k.into_string().ok())
        .chain(env.keys().cloned())
    {
        let k = key.to_ascii_lowercase();
        if ["npm_config_user_agent", "npm_lifecycle_", "npm_package_"]
            .iter()
            .any(|s| k.starts_with(s))
            || matches!(
                k.as_str(),
                "npm_execpath" | "npm_node_execpath" | "npm_command"
            )
        {
            out.insert(key, None);
        }
    }
    out
}
fn line_of(id: &str, installation: &Installation) -> Option<String> {
    (id == "opencode")
        .then(|| {
            installation
                .version()
                .and_then(extract_semver)
                .filter(|v| matches!(v.major, 1 | 2))
                .map(|v| format!("v{}", v.major))
        })
        .flatten()
}
fn append(out: &mut String, s: &str) {
    if !out.is_empty() && !out.ends_with('\n') && !s.is_empty() {
        out.push('\n')
    }
    out.push_str(s)
}
struct Run {
    command: IsolatedOutput,
    reason: Option<&'static str>,
    ran: bool,
}
async fn run(method: &Method, env: &Environment, limit: Duration) -> Result<Run> {
    use std::io::{Read, Seek};
    let start = Instant::now();
    let mut env = updater_env(env);
    let mut diagnostics = String::new();
    let bin = |s: &str| {
        resolve_bin(Path::new(s), &env)
            .ok_or_else(|| Error::Unavailable(format!("missing installer tool {s}")))
    };
    let (exec, input) = match &method.method {
        Source::Npm { .. } => {
            let args = method.step().command;
            (
                Launch::new(bin("npm")?)
                    .env(&env)
                    .args(args.into_iter().skip(1)),
                None,
            )
        }
        Source::Script {
            url,
            shell,
            args,
            env: overlay,
            ..
        } => {
            let curl = bin("curl")?;
            let program = bin(shell)?;
            let dir = tempfile::Builder::new()
                .prefix("oar-install-script-")
                .tempdir()?;
            let path = dir.path().join("install.sh");
            let mut result = Launch::new(curl)
                .env(&env)
                .args(["-fsSL", "-o", &path.to_string_lossy(), "--", url])
                .isolated(None, limit, "installer", limit)
                .await?;
            if result.code != Some(0) {
                let reason = if result.timed_out {
                    "timed_out"
                } else {
                    "download_failed"
                };
                return Ok(Run {
                    command: result,
                    reason: Some(reason),
                    ran: false,
                });
            }
            let file = std::fs::symlink_metadata(&path)
                .ok()
                .filter(|m| m.is_file())
                .and_then(|_| std::fs::File::open(&path).ok());
            let mut sample = [0u8; 512];
            let mut file = file;
            let count = if let Some(f) = file.as_mut() {
                f.read(&mut sample)?
            } else {
                0
            };
            if !sample[..count].starts_with(b"#!") {
                let hint = String::from_utf8_lossy(&sample[..count])
                    .trim_start_matches('\u{feff}')
                    .trim_start()
                    .to_ascii_lowercase();
                let reason = if count == 0 {
                    "was empty or missing"
                } else if hint.contains("<html") || hint.contains("<!doctype html") {
                    "looks like HTML"
                } else {
                    "did not start with #!"
                };
                append(
                    &mut result.output,
                    &format!(
                        "[oar: downloaded installer from {url} {reason}, refusing to execute]\n"
                    ),
                );
                result.code = None;
                return Ok(Run {
                    command: result,
                    reason: Some("non_script_response"),
                    ran: false,
                });
            }
            let mut file = file.expect("verified script file");
            file.rewind()?;
            diagnostics = result.output;
            env.extend(overlay.clone());
            (
                Launch::new(program).env(&env).args(args.clone()),
                Some(file),
            )
        }
    };
    let remaining = limit.saturating_sub(start.elapsed());
    if remaining.is_zero() {
        return Ok(Run {
            command: IsolatedOutput {
                timed_out: true,
                code: None,
                output: diagnostics,
            },
            reason: Some("timed_out"),
            ran: false,
        });
    }
    let mut command = exec.isolated(input, remaining, "installer", limit).await?;
    append(&mut diagnostics, &command.output);
    command.output = diagnostics;
    let reason = if command.timed_out {
        Some("timed_out")
    } else if command.code != Some(0) {
        Some("installer_failed")
    } else {
        None
    };
    Ok(Run {
        command,
        reason,
        ran: true,
    })
}
impl Runtime {
    pub async fn install_plan(&self, o: &InstallOptions) -> Result<InstallPlan> {
        budget(o.timeout, DEFAULT_INSTALL_TIMEOUT_MS)?;
        if let Some(backend) = &self.backend
            && self.supports("installPlan")
        {
            let (tx, _) = tokio::sync::mpsc::unbounded_channel();
            let q = QueryOptions {
                env: o.env.clone(),
                timeout: o.timeout,
                ..Default::default()
            };
            return Ok(serde_json::from_value(
                backend
                    .operation("installPlan", &q, json!({"line":o.line}), tx)
                    .await?,
            )?);
        }
        plan::make(self, o).await
    }
    pub async fn install(&self, o: &InstallOptions) -> Result<InstallResult> {
        let limit = budget(o.timeout, DEFAULT_INSTALL_TIMEOUT_MS)?;
        if !self.supports("install") {
            return Err(Error::unsupported("install", "runtime has no installer"));
        }
        if let Some(backend) = &self.backend {
            let (tx, _) = tokio::sync::mpsc::unbounded_channel();
            let q = QueryOptions {
                env: o.env.clone(),
                timeout: o.timeout,
                ..Default::default()
            };
            return Ok(serde_json::from_value(
                backend
                    .operation("install", &q, json!({"line":o.line}), tx)
                    .await?,
            )?);
        }
        let before = self.probe(&o.probe()).await?;
        if before.is_available() {
            return Ok(InstallResult::AlreadyInstalled {
                line: line_of(&self.id, &before),
                installation: before,
            });
        }
        if let InstallPlan::Unsupported(reason) = self.install_plan(o).await? {
            return Ok(InstallResult::Unsupported(reason));
        }
        let method = lookup(&self.id, o.line.as_deref())
            .ok_or_else(|| Error::invalid("missing installer recipe"))?;
        let Run {
            command,
            reason,
            ran,
        } = run(method, &o.env, limit).await?;
        let mut output = command.output;
        let mut failure = reason.map(String::from);
        let mut probe_code = None;
        if ran {
            match self.probe(&o.probe()).await {
                Ok(available @ Installation::Available { .. }) => {
                    return Ok(InstallResult::Installed {
                        line: line_of(&self.id, &available),
                        installation: available,
                        output,
                    });
                }
                Ok(Installation::Unsupported { code, .. }) if failure.is_none() => {
                    probe_code = Some(code);
                    failure = Some("unusable_after_install".into())
                }
                Ok(Installation::NotFound) if failure.is_none() => {
                    failure = Some("not_found_after_install".into())
                }
                Err(_) => append(
                    &mut output,
                    "[oar: the installation probe after the installer failed]\n",
                ),
                _ => {}
            }
        }
        Ok(InstallResult::Failed {
            reason: failure,
            exit_code: command.code,
            output,
            probe_code,
        })
    }
}
