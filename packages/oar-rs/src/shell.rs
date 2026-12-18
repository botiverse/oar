//! Opt-in private login-shell capture. Neither errors nor Debug implementations
//! include profile output, arguments, or environment values.
use crate::{Environment, process::Launch};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    ffi::OsStr,
    io::Write,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::io::AsyncReadExt;
use tokio_util::sync::CancellationToken;

const MAX_BYTES: usize = 2 * 1024 * 1024;
const CRITICAL: &[&str] = &[
    "HOME",
    "PATH",
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
];

#[derive(Clone, Default)]
pub struct UserShellEnvironmentOptions {
    pub command: Option<PathBuf>,
    pub args: Vec<String>,
    pub timeout: Option<Duration>,
    pub signal: Option<CancellationToken>,
    /// Explicit override for applications which provide their own shell path.
    pub shell: Option<PathBuf>,
}
#[derive(Clone)]
pub struct UserShellEnvironment {
    pub env: Environment,
    pub changed_variables: Vec<String>,
}
impl std::fmt::Debug for UserShellEnvironment {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UserShellEnvironment")
            .field("changed_variables", &self.changed_variables)
            .finish_non_exhaustive()
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[serde(rename_all = "snake_case")]
pub enum UserShellEnvironmentError {
    #[error("reading a login shell environment is unsupported on this platform")]
    UnsupportedPlatform,
    #[error("SHELL does not name a login shell")]
    ShellNotSet,
    #[error("the login shell could not be executed")]
    ShellUnavailable,
    #[error("the login shell exited unsuccessfully")]
    ShellFailed,
    #[error("the login shell did not finish within its deadline")]
    TimedOut,
    #[error("reading the login shell environment was cancelled")]
    Cancelled,
    #[error("the shell did not return one complete environment snapshot")]
    InvalidOutput,
    #[error("shell output exceeded the size limit")]
    OutputTooLarge,
    #[error("invalid command arguments or timeout")]
    InvalidOptions,
}
use UserShellEnvironmentError as Failure;
type Result<T> = std::result::Result<T, Failure>;

fn quote(arg: &str, dialect: &str) -> String {
    match dialect {
        "powershell" => format!("'{}'", arg.replace('\'', "''")),
        "fish" => format!("'{}'", arg.replace('\\', "\\\\").replace('\'', "\\'")),
        "nu" => {
            let mut hashes = String::from("#");
            while arg.contains(&format!("'{hashes}")) {
                hashes.push('#')
            }
            format!("r{hashes}'{arg}'{hashes}")
        }
        _ => format!("'{}'", arg.replace('\'', "'\"'\"'")),
    }
}
fn shell_command(
    shell: &Path,
    command: Option<&Path>,
    args: &[String],
    marker: &str,
) -> Result<Vec<String>> {
    let name = shell
        .file_name()
        .and_then(OsStr::to_str)
        .unwrap_or_default();
    let dialect = match name {
        "pwsh" | "powershell" | "pwsh-preview" | "powershell-preview" => "powershell",
        other => other,
    };
    let launch = |args: &[&str]| {
        let prefix = match dialect {
            "powershell" => "& ",
            "nu" => "^",
            _ => "",
        };
        format!(
            "{prefix}{}",
            args.iter()
                .map(|v| quote(v, dialect))
                .collect::<Vec<_>>()
                .join(" ")
        )
    };
    let script = if let Some(command) = command {
        let mut words = vec![command.to_str().ok_or(Failure::InvalidOptions)?];
        words.extend(args.iter().map(String::as_str));
        words.push(marker);
        launch(&words)
    } else {
        if !args.is_empty() {
            return Err(Failure::InvalidOptions);
        }
        // Use a single external process for the framed NUL-separated dump.
        // The random marker is a literal positional argument, never shell code.
        launch(&[
            "/bin/sh",
            "-c",
            r#"printf '%s' "$1" && /usr/bin/env -0 && printf '%s' "$1""#,
            "oar",
            marker,
        ])
    };
    Ok(if dialect == "powershell" {
        vec!["-Login".into(), "-Command".into(), script]
    } else {
        vec!["-i".into(), "-l".into(), "-c".into(), script]
    })
}
fn variables() -> BTreeMap<String, String> {
    std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect()
}
/// Only call from an explicitly selected child subcommand. Writes private
/// environment data to the parent's capture pipe.
pub fn write_shell_environment_capture(marker: &str) -> std::io::Result<()> {
    let mut out = std::io::stdout().lock();
    out.write_all(marker.as_bytes())?;
    serde_json::to_writer(&mut out, &variables())?;
    out.write_all(marker.as_bytes())?;
    out.flush()
}
fn parse(output: &str, marker: &str, json: bool) -> Result<BTreeMap<String, String>> {
    if marker.is_empty() {
        return Err(Failure::InvalidOutput);
    }
    let mut pieces = output.split(marker);
    pieces.next();
    let data = pieces.next().ok_or(Failure::InvalidOutput)?;
    if pieces.next().is_none() || pieces.next().is_some() {
        return Err(Failure::InvalidOutput);
    }
    let env: BTreeMap<String, String> = if json {
        serde_json::from_str(data).map_err(|_| Failure::InvalidOutput)?
    } else {
        let mut result = BTreeMap::new();
        for pair in data
            .strip_suffix('\0')
            .ok_or(Failure::InvalidOutput)?
            .split('\0')
        {
            let (name, value) = pair.split_once('=').ok_or(Failure::InvalidOutput)?;
            result.insert(name.into(), value.into());
        }
        result
    };
    if env
        .iter()
        .any(|(k, v)| k.is_empty() || k.contains(['=', '\0']) || v.contains('\0'))
    {
        return Err(Failure::InvalidOutput);
    }
    Ok(env)
}
pub fn parse_shell_environment(output: &str, marker: &str) -> Result<BTreeMap<String, String>> {
    parse(output, marker, true)
}
async fn capture(launch: &Launch) -> Result<String> {
    let (mut child, mut group) = launch.spawn().map_err(|_| Failure::ShellUnavailable)?;
    drop(child.stdin.take());
    let mut stdout = child.stdout.take().ok_or(Failure::ShellUnavailable)?;
    let mut stderr = child.stderr.take().ok_or(Failure::ShellUnavailable)?;
    let mut out = Vec::new();
    let mut nbytes = 0;
    let mut a = [0; 8192];
    let mut b = [0; 8192];
    let (mut done_out, mut done_err, mut status) = (false, false, None);
    let mut drain_until = None;
    while !done_out || !done_err || status.is_none() {
        tokio::select! {
            _ = async { tokio::time::sleep_until(drain_until.unwrap()).await }, if drain_until.is_some() =>
                return Err(Failure::InvalidOutput),
            result=stdout.read(&mut a),if !done_out=>{
                let read=result.map_err(|_|Failure::InvalidOutput)?;
                done_out=read==0;nbytes+=read;out.extend_from_slice(&a[..read])
            }
            result=stderr.read(&mut b),if !done_err=>{
                let read=result.map_err(|_|Failure::InvalidOutput)?;
                done_err=read==0;nbytes+=read
            }
            exit=child.wait(),if status.is_none()=>{
                status = Some(exit.map_err(|_|Failure::ShellFailed)?);
                group.kill();
                drain_until = Some(tokio::time::Instant::now() + crate::process::PIPE_CLOSE);
            }
        }
        if nbytes > MAX_BYTES {
            return Err(Failure::OutputTooLarge);
        }
    }
    if status.is_none_or(|s| !s.success()) {
        return Err(Failure::ShellFailed);
    }
    String::from_utf8(out).map_err(|_| Failure::InvalidOutput)
}
pub async fn user_shell_environment(
    options: &UserShellEnvironmentOptions,
) -> Result<UserShellEnvironment> {
    if cfg!(windows) {
        return Err(Failure::UnsupportedPlatform);
    }
    let cancel = options.signal.clone().unwrap_or_default();
    if cancel.is_cancelled() {
        return Err(Failure::Cancelled);
    }
    let inherited = variables();
    let shell = options
        .shell
        .clone()
        .or_else(|| inherited.get("SHELL").map(PathBuf::from))
        .filter(|path| !path.to_string_lossy().trim().is_empty())
        .ok_or(Failure::ShellNotSet)?;
    let timeout = options.timeout.unwrap_or(Duration::from_secs(10));
    if !(1..=i32::MAX as u128).contains(&timeout.as_millis()) {
        return Err(Failure::InvalidOptions);
    }
    let marker = uuid::Uuid::new_v4().simple().to_string();
    let args = shell_command(&shell, options.command.as_deref(), &options.args, &marker)?;
    let launch = Launch::new(shell).args(args);
    let output = tokio::select! {
        biased;
        _=cancel.cancelled()=>return Err(Failure::Cancelled),
        result=tokio::time::timeout(timeout,capture(&launch))=>result.map_err(|_|Failure::TimedOut)??
    };
    let captured = parse(&output, &marker, options.command.is_some())?;
    let changed_variables = CRITICAL
        .iter()
        .filter(|&&k| inherited.get(k) != captured.get(k))
        .map(|&v| v.to_owned())
        .collect();
    let mut env: Environment = inherited
        .keys()
        .filter(|k| !captured.contains_key(*k))
        .map(|k| (k.clone(), None))
        .collect();
    env.extend(captured.into_iter().map(|(k, v)| (k, Some(v))));
    Ok(UserShellEnvironment {
        env,
        changed_variables,
    })
}
