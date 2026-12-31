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
mod node;
pub(crate) mod npm;
pub(crate) mod plan;
mod progress;
use plan::{Method, Source};
use progress::Stage;
pub use progress::{InstallProgress, InstallProgressObserver};
pub const DEFAULT_INSTALL_TIMEOUT_MS: u64 = 600_000;
#[derive(Clone, Default)]
pub struct InstallOptions {
    pub line: Option<String>,
    pub timeout: Option<Duration>,
    pub env: Environment,
    /// Synchronous observer of executed stages. A panic never cancels an install.
    pub on_progress: Option<InstallProgressObserver>,
}
impl InstallOptions {
    /// Observe each executed step. Stages are zero-based and share one timeout.
    /// Callbacks run synchronously. Return promptly to keep draining installer output.
    ///
    /// ```no_run
    /// use oar::{InstallOptions, Result, pi_runtime};
    /// # async fn example() -> Result<()> {
    /// let options = InstallOptions::default().on_progress(|p| {
    ///     eprintln!("Step {}/{} {}", p.stage_index + 1, p.total_stages, p.phase);
    /// });
    /// let result = pi_runtime().install(&options).await?;
    /// # Ok(())
    /// # }
    /// ```
    pub fn on_progress(
        mut self,
        callback: impl Fn(InstallProgress) + Send + Sync + 'static,
    ) -> Self {
        self.on_progress = Some(std::sync::Arc::new(callback));
        self
    }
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
#[skip_serializing_none]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallStep {
    pub stage: Option<String>,
    pub label: Option<String>,
    pub reason: Option<String>,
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
impl InstallResult {
    /// Vendor-specific reason strings remain available in the original result.
    pub fn known_failure(&self) -> Option<KnownInstallFailureReason> {
        let Self::Failed {
            reason: Some(reason),
            ..
        } = self
        else {
            return None;
        };
        serde_json::from_value(json!(reason)).ok()
    }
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
impl Run {
    fn failed(reason: &'static str, message: &str) -> Self {
        Self {
            command: IsolatedOutput {
                code: None,
                timed_out: reason == "timed_out",
                output: format!("[oar: {message}]\n"),
            },
            reason: Some(reason),
            ran: false,
        }
    }
    fn executed(command: IsolatedOutput) -> Self {
        let reason = if command.timed_out {
            Some("timed_out")
        } else if command.code != Some(0) {
            Some("installer_failed")
        } else {
            None
        };
        Self {
            command,
            reason,
            ran: true,
        }
    }
}

struct Execution<'a> {
    env: Environment,
    deadline: Instant,
    total: Duration,
    stage: Stage<'a>,
}
impl Execution<'_> {
    fn remaining(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }
    fn timeout(&self) -> Run {
        Run::failed(
            "timed_out",
            &format!("stopped the installer after {} ms", self.total.as_millis()),
        )
    }
    async fn command(
        &self,
        launch: Launch,
        input: Option<std::fs::File>,
        npm: bool,
        injected: bool,
    ) -> Result<Run> {
        let remaining = self.remaining();
        if remaining.is_zero() {
            return Ok(self.timeout());
        }
        let observer = |stderr, line: &str| {
            self.stage
                .line(stderr, line, npm, injected, &launch.redactor)
        };
        let result = launch
            .isolated_observed(
                input,
                remaining,
                "installer",
                self.total,
                self.stage.enabled().then_some(&observer),
            )
            .await?;
        Ok(Run::executed(result))
    }
}
async fn run_script(method: &Method, exec: &Execution<'_>) -> Result<Run> {
    use std::io::{Read, Seek};
    let mut env = exec.env.clone();
    let bin = |s: &str| {
        resolve_bin(Path::new(s), &env)
            .ok_or_else(|| Error::Unavailable(format!("missing installer tool {s}")))
    };
    let (launch, input, mut diagnostics) = match &method.method {
        Source::Npm { .. } => return Err(Error::invalid("expected a script installer")),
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
            exec.stage
                .message(format!("Downloading installer script from {url}..."));
            let mut result = Launch::new(curl)
                .env(&env)
                .args(["-fsSL", "-o", &path.to_string_lossy(), "--", url])
                .isolated(None, exec.remaining(), "installer", exec.total)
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
            env.extend(overlay.clone());
            (
                Launch::new(program).env(&env).args(args.clone()),
                Some(file),
                result.output,
            )
        }
    };
    let mut run = exec.command(launch, input, false, false).await?;
    append(&mut diagnostics, &run.command.output);
    run.command.output = diagnostics;
    Ok(run)
}

async fn execute(
    method: &Method,
    steps: &[InstallStep],
    mut npm: Option<npm::Plan>,
    o: &InstallOptions,
    total: Duration,
) -> Run {
    let deadline = Instant::now() + total;
    let mut output = String::new();
    let mut last = Run::failed("installer_failed", "installer has no stages");
    for index in 0..steps.len() {
        let exec = Execution {
            env: updater_env(&o.env),
            deadline,
            total,
            stage: Stage::new(o, steps, index),
        };
        exec.stage.start();
        let run = if exec.remaining().is_zero() {
            Ok(exec.timeout())
        } else if let Some(npm) = &mut npm {
            npm.run(method, &exec).await
        } else {
            run_script(method, &exec).await
        };
        last = run.unwrap_or_else(|err| {
            if matches!(err, Error::Timeout(_)) {
                return exec.timeout();
            }
            let redactor = Launch::new("").env(&exec.env).redactor;
            Run::failed("installer_failed", &redactor.diagnostic(&err.to_string()))
        });
        append(&mut output, &last.command.output);
        exec.stage.finish(last.reason.is_none());
        if last.reason.is_some() {
            break;
        }
    }
    last.command.output = output;
    last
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
        Ok(plan::make(self, o).await?.public())
    }
    pub async fn install(&self, o: &InstallOptions) -> Result<InstallResult> {
        let limit = budget(o.timeout, DEFAULT_INSTALL_TIMEOUT_MS)?;
        if !self.supports("install") {
            return Err(Error::unsupported("install", "runtime has no installer"));
        }
        if let Some(backend) = &self.backend {
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let q = QueryOptions {
                env: o.env.clone(),
                timeout: o.timeout,
                ..Default::default()
            };
            let install = backend.operation("install", &q, json!({"line":o.line}), tx);
            tokio::pin!(install);
            let redactor = Launch::new("").env(&o.env).redactor;
            let dispatch = |value| {
                if let Some(callback) = &o.on_progress
                    && let Ok(mut event) = serde_json::from_value::<InstallProgress>(value)
                {
                    event.sanitize(&redactor);
                    progress::emit(callback, event);
                }
            };
            let result = loop {
                tokio::select! {
                    result = &mut install => break result,
                    Some(value) = rx.recv() => dispatch(value),
                }
            };
            rx.close();
            while let Ok(value) = rx.try_recv() {
                dispatch(value);
            }
            return Ok(serde_json::from_value(result?)?);
        }
        let before = self.probe(&o.probe()).await?;
        if before.is_available() {
            return Ok(InstallResult::AlreadyInstalled {
                line: line_of(&self.id, &before),
                installation: before,
            });
        }
        let Run {
            command,
            reason,
            ran,
        } = match plan::make(self, o).await? {
            plan::Prepared::Unsupported(reason) => return Ok(InstallResult::Unsupported(reason)),
            plan::Prepared::Plan { method, steps, npm } => {
                execute(method, &steps, npm, o, limit).await
            }
        };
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
