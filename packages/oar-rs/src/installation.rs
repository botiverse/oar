//! Local discovery never logs in, updates packages or calls a provider.
use crate::{process::Launch, *};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    ffi::OsString,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::time::Instant;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallationCode {
    VersionUnsupported,
    UnrecognizedExecutable,
    ReadinessFailed,
    UnsupportedPlatform,
    UnsupportedNodeVersion,
    UnsupportedHost,
    DependencyMissing,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallationVia {
    Executable,
    Bundled,
}
#[serde_with::skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Installation {
    Available {
        via: InstallationVia,
        command: Option<PathBuf>,
        version: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        shadowed: Vec<PathBuf>,
    },
    NotFound,
    Unsupported {
        code: InstallationCode,
        via: Option<InstallationVia>,
        command: Option<PathBuf>,
        reason: String,
        installed_version: Option<String>,
        required_version: Option<String>,
    },
}
pub type InstallationSnapshot = Installation;
impl Installation {
    pub fn executable(command: impl Into<PathBuf>, version: Option<String>) -> Self {
        Self::Available {
            via: InstallationVia::Executable,
            command: Some(command.into()),
            version,
            shadowed: vec![],
        }
    }
    pub fn bundled() -> Self {
        Self::Available {
            via: InstallationVia::Bundled,
            command: None,
            version: None,
            shadowed: vec![],
        }
    }
    pub fn missing(reason: impl Into<String>) -> Self {
        Self::Unsupported {
            code: InstallationCode::DependencyMissing,
            via: None,
            command: None,
            reason: reason.into(),
            installed_version: None,
            required_version: None,
        }
    }
    pub fn is_available(&self) -> bool {
        matches!(self, Self::Available { .. })
    }
    pub fn version(&self) -> Option<&str> {
        match self {
            Self::Available { version, .. } => version.as_deref(),
            Self::Unsupported {
                installed_version, ..
            } => installed_version.as_deref(),
            Self::NotFound => None,
        }
    }
    pub fn command(&self) -> Result<&Path> {
        match self {
            Self::Available {
                via: InstallationVia::Executable,
                command: Some(path),
                ..
            } => Ok(path),
            Self::Available { .. } => Err(Error::Unavailable(
                "an executable installation is required".into(),
            )),
            Self::NotFound => Err(Error::Unavailable("no installation found".into())),
            Self::Unsupported { reason, .. } => Err(Error::Unavailable(reason.clone())),
        }
    }
}
#[derive(Debug, Clone, Default)]
pub struct ProbeOptions {
    pub env: Environment,
    pub timeout: Option<Duration>,
}
pub(crate) fn env_value(env: &Environment, key: &str) -> Option<OsString> {
    #[cfg(windows)]
    let value = env
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(key))
        .map(|(_, value)| value);
    #[cfg(not(windows))]
    let value = env.get(key);
    match value {
        Some(v) => v.as_ref().map(OsString::from),
        None => std::env::var_os(key),
    }
}
/// Set or explicitly unset a variable before passing Environment to Command.
/// Windows folds names, so a later "Path" entry could otherwise mask "PATH".
pub(crate) fn set_env_value(env: &mut Environment, key: &str, value: impl Into<Option<String>>) {
    #[cfg(windows)]
    env.retain(|name, _| !name.eq_ignore_ascii_case(key));
    env.insert(key.to_owned(), value.into());
}
/// A missing home must never turn a user-level path into a workspace path.
pub(crate) fn home(env: &Environment) -> Result<PathBuf> {
    let absolute = |p: &PathBuf| p.is_absolute();
    let path = env_value(env, if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from)
        .filter(absolute)
        .or_else(|| std::env::home_dir().filter(absolute));
    // On Unix home_dir() may itself have returned a relative $HOME.
    #[cfg(unix)]
    let path = path.or_else(|| {
        use nix::unistd::{Uid, User};
        User::from_uid(Uid::current())
            .ok()
            .flatten()
            .map(|u| u.dir)
            .filter(absolute)
    });
    path.ok_or_else(|| Error::Unavailable("no absolute user home directory".into()))
}
pub fn executable_name(id: &str) -> &str {
    match id {
        "antigravity" => "agy",
        "factory" => "droid",
        "qoder" => "qodercli",
        "minimax-code" => "mcode",
        "vibe" => "vibe-acp",
        "dim" => "dima",
        "cursor" => "cursor-agent",
        other => other,
    }
}
pub fn executable_override(id: &str) -> String {
    format!("OAR_{}_BIN", id.replace('-', "_").to_ascii_uppercase())
}
mod paths;
pub use paths::*;
mod cache;
pub use cache::clear_installation_cache;
fn search_path(env: &Environment) -> Option<OsString> {
    let paths = env_value(env, "PATH")?;
    // An empty PATH entry also names the current directory on POSIX.
    let mut dirs = std::env::split_paths(&paths)
        .filter(|p| p.is_absolute())
        .peekable();
    dirs.peek()?;
    std::env::join_paths(dirs).ok()
}
fn bare(program: &Path) -> bool {
    program.file_name() == Some(program.as_os_str())
}
pub(crate) fn resolve_bin(program: &Path, env: &Environment) -> Option<PathBuf> {
    let paths = if program.is_absolute() {
        OsString::new()
    } else if bare(program) {
        search_path(env)?
    } else {
        return None;
    };
    which::which_in(program, Some(paths), Path::new(""))
        .ok()
        .filter(|p| p.is_absolute())
}
fn locate(id: &str, env: &Environment) -> Vec<(PathBuf, Vec<PathBuf>)> {
    if let Some(pinned) = env_value(env, &executable_override(id)).filter(|s| !s.is_empty()) {
        return resolve_bin(Path::new(&pinned), env)
            .map(|p| (p, vec![]))
            .into_iter()
            .collect();
    }
    let paths = search_path(env);
    let mut result = vec![];
    let mut on_path = |name: &str| {
        let Some(paths) = paths.as_ref().filter(|_| bare(Path::new(name))) else {
            return;
        };
        // Keep sibling launchers for recovery if the first PATHEXT match
        // cannot be started. Only the public shadow list groups by directory.
        let mut files = HashSet::new();
        let mut candidates = which::which_in_all(name, Some(paths), Path::new(""))
            .into_iter()
            .flatten()
            .filter(|p| {
                if !p.is_absolute() {
                    return false;
                }
                files.insert(p.canonicalize().unwrap_or_else(|_| p.clone()))
            });
        if let Some(first) = candidates.next() {
            result.push((first, candidates.collect()))
        }
    };
    on_path(executable_name(id));
    if id == "dim" {
        on_path("dim-nightly");
        on_path("dimn")
    }
    if id == "morph" {
        on_path("mistermorph")
    }
    let managed = crate::install::npm::packaged(id)
        .then(|| crate::install::npm::managed_candidate(id, env))
        .flatten();
    for path in executable_candidates(id, env).into_iter().chain(managed) {
        if let Some(p) = resolve_bin(&path, env)
            && !result.iter().any(|(first, _)| *first == p)
        {
            result.push((p, vec![]))
        }
    }
    if id == "kimi"
        && let Some(p) = resolve_bin(Path::new("kimi-code"), env)
    {
        result.push((p, vec![]))
    }
    result
}
fn identity(id: &str) -> (&'static [&'static str], &'static str, &'static str) {
    match id {
        "claude" => (&[], "", r"(?i)\(Claude Code\)"),
        "codex" => (
            &["app-server", "--help"],
            r"(?i)usage:\s+codex(?:\.exe)?\s+app-server\b",
            r"(?i)^codex(?:-cli)?\s+\d+\.\d+\.\d+",
        ),
        "grok" => (
            &["agent", "stdio", "--help"],
            r"(?i)usage:\s+grok(?:\.exe)?\s+agent\s+stdio\b",
            r"(?i)^grok\s+\d+\.\d+\.\d+",
        ),
        "kimi" => (
            &["acp", "--help"],
            r"(?im)^\s*usage:\s+kimi(?:\.exe)?\s+acp\b",
            "",
        ),
        "factory" => (
            &["exec", "--help"],
            r"(?i)usage:\s+droid(?:\.exe)?\s+exec\b",
            "",
        ),
        "devin" => (
            &["acp", "--help"],
            "",
            r"^devin\s+(\d+\.\d+\.\d+(?:-[A-Za-z\d.-]+)?)(?:\s+\([0-9a-f]+\))?$",
        ),
        "antigravity" => (
            &["--help"],
            r"(?is)usage of.*(?:--conversation|--print-timeout|--remote-agent|antigravity-cli|agent client protocol)",
            "",
        ),
        "bottega" => (&["--help"], r"(?im)^bottega (?:—|-)", ""),
        "codebuddy" => (
            &["--help"],
            r"(?im)^\s*(?:usage:\s+(?:codebuddy|cbc)|codebuddy code)",
            "",
        ),
        "qoder" => (&["--help"], r"(?i)usage:\s+qodercli|qoder cli", ""),
        "qwen" => (&["--help"], r"(?i)usage:\s+qwen|qwen code", ""),
        "opencode" => (
            &["--help"],
            r"(?im)^\s*opencode(?:\.exe)?\s+(?:acp|<subcommand>|\[project\]|command line interface)",
            "",
        ),
        "muse" => (
            &["serve", "--help"],
            "",
            r"^Muse Code\s+(\d+\.\d+\.\d+(?:-[A-Za-z\d.-]+)?)(?:\s+\([^)]+\))?$",
        ),
        "dsh" => (&["--help"], r"(?i)usage:\s+dsh|DeepSeek Harness", ""),
        "bub" => (
            &["acp", "--help"],
            r"Run Bub as an ACP agent over stdio",
            r"^bub\s+(\d+\.\d+\.\d+\S*)$",
        ),
        "vibe" => (
            &["--help"],
            r"Run Mistral Vibe in ACP mode",
            r"^vibe-acp\s+(\d+\.\d+\.\d+(?:[.-][A-Za-z\d.-]+)?)$",
        ),
        "dim" => (
            &["--help"],
            r"(?m)acp \[--agent ID\]\s+Serve ACP over stdin/stdout",
            r"^dimcode\s+(\d+\.\d+\.\d+(?:-[A-Za-z\d.-]+)?)$",
        ),
        "fx" => (
            &["acp", "--help"],
            r"(?s)Start an ACP server over stdio.*--permission-mode <mode>",
            r"^(\d+\.\d+\.\d+(?:-[\dA-Za-z.+-]+)?)$",
        ),
        "oi" => (
            &["rpc", "--help"],
            r"(?s)oi rpc.*ACP.*--no-save",
            r"^oi (\d+\.\d+\.\d+(?:-[\dA-Za-z.+-]+)?)$",
        ),
        "minimax-code" => (
            &["acp", "--help"],
            r"Run MiniMax Code as an Agent Client Protocol server over stdio",
            r"^(\d+\.\d+\.\d+(?:-[\dA-Za-z.+-]+)?)$",
        ),
        _ => (&[], "", ""),
    }
}
pub fn version_refusal(id: &str, version: Option<&str>) -> Option<String> {
    let v = version.and_then(extract_semver);
    if id == "pi" && !runtimes::pi::stable(version, (1, 4, 0)) {
        return Some("1.4.0".into());
    }
    if id == "opencode"
        && !version.is_some_and(|v| {
            regex::Regex::new(
                r"^(?:opencode\s+)?v?\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$",
            )
            .unwrap()
            .is_match(v)
        })
    {
        return Some(">=1.18.30 <2.0.0 || >=2.0.27 <3.0.0".into());
    }
    if id == "opencode" {
        let accepted = match v.as_ref().map(|x| x.major) {
            Some(1) => version_at_least(version, "1.18.30"),
            Some(2) => version_at_least(version, "2.0.27"),
            _ => false,
        };
        return (!accepted).then(|| ">=1.18.30 <2.0.0 || >=2.0.27 <3.0.0".to_string());
    }
    let required = catalog().runtimes.get(id)?.min_version.as_deref()?;
    let stable = matches!(id, "qoder" | "antigravity" | "pi");
    (!version_at_least(version, required) || (stable && v.is_none_or(|v| !v.pre.is_empty())))
        .then(|| required.into())
}
pub async fn probe_installation(id: &str, options: &ProbeOptions) -> Result<Installation> {
    let q = QueryOptions {
        timeout: options.timeout,
        ..Default::default()
    };
    q.run("installation probe", 60, async {
        let mut first = None;
        let mut version = None;
        for (command, alternatives) in locate(id, &options.env) {
            let snapshot = probe_command(id, command, alternatives, options, &[]).await?;
            if snapshot.is_available() {
                return Ok(snapshot);
            }
            if matches!(
                snapshot,
                Installation::Unsupported {
                    code: InstallationCode::VersionUnsupported,
                    ..
                }
            ) {
                version.get_or_insert(snapshot);
            } else {
                first.get_or_insert(snapshot);
            }
        }
        if first.is_none()
            && version.is_none()
            && crate::install::npm::packaged(id)
            && env_value(&options.env, &executable_override(id)).is_none_or(|s| s.is_empty())
            && let Some(command) = crate::install::npm::global_candidate(id, &options.env).await?
        {
            return probe_command(id, command, vec![], options, &[]).await;
        }
        Ok(version.or(first).unwrap_or(Installation::NotFound))
    })
    .await
}
pub async fn claude_installation(options: &ProbeOptions) -> Result<Installation> {
    probe_installation("claude", options).await
}
pub(crate) async fn probe_command(
    id: &str,
    command: PathBuf,
    alternatives: Vec<PathBuf>,
    options: &ProbeOptions,
    prefix: &[String],
) -> Result<Installation> {
    // Continue down PATH only when launching failed. A working program's
    // identity/version result is authoritative for that name. Pins have no alternatives.
    let mut candidates = std::iter::once(command).chain(alternatives);
    let mut first_failure = None;
    while let Some(command) = candidates.next() {
        match cache::probe(id, command.clone(), options, prefix).await {
            Err(Error::Unavailable(reason)) => {
                first_failure.get_or_insert(Installation::Unsupported {
                    code: InstallationCode::ReadinessFailed,
                    via: Some(InstallationVia::Executable),
                    command: Some(command),
                    reason,
                    installed_version: None,
                    required_version: None,
                });
            }
            Ok(mut found) => {
                if let Installation::Available { shadowed, .. } = &mut found {
                    let folder = |p: &Path| {
                        let parent = p.parent().unwrap_or(p);
                        parent.canonicalize().unwrap_or_else(|_| parent.to_owned())
                    };
                    let mut seen = HashSet::from([folder(&command)]);
                    shadowed.extend(candidates.filter(|p| seen.insert(folder(p))));
                }
                return Ok(found);
            }
            Err(e) => return Err(e),
        }
    }
    Ok(first_failure.unwrap_or(Installation::NotFound))
}
async fn uncached(
    id: &str,
    command: PathBuf,
    options: &ProbeOptions,
    prefix: &[String],
) -> Result<Installation> {
    let budget = options.timeout.unwrap_or(Duration::from_secs(45));
    if budget.is_zero() || budget.as_millis() > i32::MAX as u128 {
        return Err(Error::invalid("probe timeout must fit a positive timer"));
    }
    let deadline = Instant::now() + budget;
    let mut launch = Launch::new(&command)
        .env(&options.env)
        .args(prefix.iter().cloned());
    if id == "pi" {
        launch.env.entry("PI_PACKAGE_DIR".into()).or_insert(None);
    }
    if id == "antigravity"
        && !launch.env.contains_key("AGY_CLI_DISABLE_AUTO_UPDATE")
        && std::env::var_os("AGY_CLI_DISABLE_AUTO_UPDATE").is_none()
    {
        launch
            .env
            .insert("AGY_CLI_DISABLE_AUTO_UPDATE".into(), Some("true".into()));
    }
    let unsupported =
        |code, reason: String, installed_version, required_version| Installation::Unsupported {
            code,
            reason,
            via: Some(InstallationVia::Executable),
            command: Some(command.clone()),
            installed_version,
            required_version,
        };
    let (help, help_pattern, version_pattern) = identity(id);
    if !help.is_empty() {
        let out = launch
            .clone()
            .args(help.iter().copied())
            .capture(deadline.saturating_duration_since(Instant::now()), None)
            .await?;
        let text = format!("{}\n{}", out.stdout, out.stderr);
        if !out.success {
            return Ok(unsupported(
                InstallationCode::ReadinessFailed,
                format!("{id} failed the local help probe (exit {:?})", out.code),
                None,
                None,
            ));
        }
        if !help_pattern.is_empty()
            && !regex::Regex::new(help_pattern)
                .expect("static identity regex")
                .is_match(&text)
        {
            return Ok(unsupported(
                InstallationCode::UnrecognizedExecutable,
                format!("help output did not identify {id}"),
                None,
                None,
            ));
        }
    }
    let mut out = launch
        .clone()
        .args(["--version"])
        .capture(deadline.saturating_duration_since(Instant::now()), None)
        .await?;
    let mut morph_fallback = false;
    if id == "morph" && (!out.success || out.stdout.trim().is_empty()) {
        morph_fallback = true;
        out = launch
            .clone()
            .args(["version"])
            .capture(deadline.saturating_duration_since(Instant::now()), None)
            .await?
    }
    if !out.success && (!version_pattern.is_empty() || version_refusal(id, None).is_some()) {
        return Ok(unsupported(
            InstallationCode::ReadinessFailed,
            "--version failed".into(),
            None,
            None,
        ));
    }
    let stdout = out.stdout.trim();
    let signature = regex::Regex::new(version_pattern).expect("static version regex");
    if !version_pattern.is_empty() && !signature.is_match(stdout) {
        return Ok(unsupported(
            InstallationCode::UnrecognizedExecutable,
            format!("version output did not identify {id}"),
            None,
            None,
        ));
    }
    let version = if !out.success {
        None
    } else if morph_fallback {
        regex::Regex::new(r"(?m)^(?:morph|mistermorph)\s+(\S+)")
            .unwrap()
            .captures(stdout)
            .map(|v| v[1].to_owned())
    } else if id == "antigravity" {
        regex::Regex::new(r"^\d+\.\d+\.\d+(?:-[A-Za-z\d.-]+)?$")
            .unwrap()
            .is_match(stdout)
            .then(|| stdout.to_owned())
    } else if signature.captures_len() > 1 {
        signature.captures(stdout).map(|v| v[1].to_owned())
    } else {
        stdout
            .lines()
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|v| launch.redactor.text(v))
    };
    if let Some(required) = version_refusal(id, version.as_deref()) {
        return Ok(unsupported(
            InstallationCode::VersionUnsupported,
            format!("{id} requires {required}"),
            version,
            Some(required),
        ));
    }
    Ok(Installation::executable(command, version))
}

#[cfg(test)]
mod path_tests {
    use super::*;

    #[test]
    fn user_scoped_discovery_never_uses_the_workspace_as_home() {
        let mut o = SessionOptions::new(tempfile::tempdir().unwrap().path())
            .unset("DSH_HOME")
            .env("CODEX_INSTALL_DIR", "relative/bin")
            .env("APPDATA", "relative");
        let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        for value in [None, Some(""), Some("."), Some("relative")] {
            o.env.insert(key.into(), value.map(str::to_owned));
            let base = home(&o.env).unwrap();
            assert!(base.is_absolute());
            for id in ["claude", "codex", "dsh", "pi"] {
                assert!(
                    executable_candidates(id, &o.env)
                        .iter()
                        .all(|p| p.is_absolute())
                );
            }
            assert_eq!(runtimes::dsh::dsh_home(&o).unwrap(), base.join(".dsh"));
        }
        assert!(runtimes::dsh::dsh_home(&o.env("DSH_HOME", ".dsh")).is_err());
    }

    #[test]
    fn discovery_requires_absolute_directories_and_rejects_relative_overrides() {
        let mut env = Environment::new();
        let exe = std::env::current_exe().unwrap();
        let name = Path::new(exe.file_name().unwrap());
        env.insert(
            "PATH".into(),
            Some(
                std::env::join_paths([".", "", "bin"])
                    .unwrap()
                    .into_string()
                    .unwrap(),
            ),
        );
        assert!(search_path(&env).is_none());
        assert!(resolve_bin(name, &env).is_none());
        assert_eq!(resolve_bin(&exe, &env).unwrap(), exe);
        let parent = exe.parent().unwrap();
        env.insert("PATH".into(), Some(parent.display().to_string()));
        assert_eq!(resolve_bin(name, &env).unwrap(), exe);
        for dir in [".", "..", "bin"] {
            assert!(resolve_bin(&Path::new(dir).join(name), &env).is_none());
        }
        env.insert("OAR_CLAUDE_BIN".into(), Some("./claude".into()));
        assert!(locate("claude", &env).is_empty());
    }
}
