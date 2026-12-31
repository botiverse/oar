//! Account operations. Status, usage, login and logout are independent calls.
//! Discovery never opens a browser or attempts a login.
use crate::{
    installation::{env_value, home},
    process::Launch,
    runtimes::{
        discovery::trimmed,
        first_string, key, list, text,
        wire::{Codec, Wire, WireOptions},
    },
    *,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use serde_with::skip_serializing_none;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
mod status;
pub use status::*;
mod interaction;
pub use interaction::*;
pub type AuthStatusOptions = QueryOptions;
pub type LogoutOptions = QueryOptions;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Credential {
    Account,
    ApiKey,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Metering {
    Plan,
    Usage,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginAccount {
    pub credential: Option<Credential>,
    pub metering: Option<Metering>,
    pub email: Option<String>,
    pub account_id: Option<String>,
    pub plan: Option<String>,
    pub method: Option<String>,
    pub expires_at: Option<UtcInstant>,
    pub training_opt_in: Option<bool>,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastAccount {
    pub email: Option<String>,
    pub display_name: Option<String>,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum AuthStatus {
    LoggedIn {
        account: Option<LoginAccount>,
        source: String,
    },
    LoggedOut {
        source: String,
        detail: Option<String>,
        last_account: Option<LastAccount>,
    },
    Unknown {
        code: Option<String>,
        installed_version: Option<String>,
        required_version: Option<String>,
        detail: Option<String>,
        source: Option<String>,
        configured: Option<Vec<String>>,
    },
}
impl AuthStatus {
    pub fn logged_in(&self) -> bool {
        matches!(self, Self::LoggedIn { .. })
    }
    pub fn logged_out(&self) -> bool {
        matches!(self, Self::LoggedOut { .. })
    }
    pub fn account(&self) -> Option<&LoginAccount> {
        if let Self::LoggedIn { account, .. } = self {
            account.as_ref()
        } else {
            None
        }
    }
    pub fn detail(&self) -> Option<&str> {
        match self {
            Self::LoggedOut { detail, .. } | Self::Unknown { detail, .. } => detail.as_deref(),
            _ => None,
        }
    }
    pub fn unknown(source: &str, why: impl Into<String>) -> Self {
        Self::Unknown {
            source: (!source.is_empty()).then(|| source.into()),
            detail: Some(why.into()),
            code: None,
            installed_version: None,
            required_version: None,
            configured: None,
        }
    }
    fn with_sources(mut self, sources: Vec<String>) -> Self {
        if let Self::Unknown { configured, .. } = &mut self
            && !sources.is_empty()
        {
            *configured = Some(sources)
        }
        self
    }
}
fn active(source: &str, account: LoginAccount) -> AuthStatus {
    AuthStatus::LoggedIn {
        account: (account != LoginAccount::default()).then_some(account),
        source: source.into(),
    }
}
fn inactive(source: &str) -> AuthStatus {
    AuthStatus::LoggedOut {
        source: source.into(),
        detail: None,
        last_account: None,
    }
}
fn configured(q: &QueryOptions, k: &str) -> bool {
    env_value(&q.env, k).is_some_and(|v| !v.is_empty())
}
fn dir(q: &QueryOptions, k: &str, default: &str) -> Result<PathBuf> {
    env_value(&q.env, k)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .map_or_else(|| home(&q.env).map(|h| h.join(default)), Ok)
}
async fn file(path: impl AsRef<Path>) -> Result<Option<String>> {
    use tokio::io::AsyncReadExt;
    let path = path.as_ref();
    let meta = match tokio::fs::metadata(path).await {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    const MAX: u64 = 4 * 1024 * 1024;
    if !meta.is_file() || meta.len() > MAX {
        return Err(Error::protocol("invalid account configuration file"));
    }
    let mut options = tokio::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(nix::libc::O_NONBLOCK);
    let file = options.open(path).await?;
    if !file.metadata().await?.is_file() {
        return Err(Error::protocol("not a regular account configuration file"));
    }
    let mut body = String::new();
    file.take(MAX + 1).read_to_string(&mut body).await?;
    if body.len() as u64 > MAX {
        return Err(Error::protocol("oversized account configuration file"));
    }
    Ok(Some(body))
}
async fn read_json(path: impl AsRef<Path>) -> Result<Option<Value>> {
    file(path)
        .await?
        .map(|s| {
            serde_json::from_str(s.trim_start_matches('\u{feff}'))
                .map_err(|_| Error::protocol("invalid JSON configuration"))
        })
        .transpose()
}
fn json_body(s: &str) -> Value {
    serde_json::from_str(s.trim()).unwrap_or_default()
}
fn query_launch(ins: &Installation, o: &QueryOptions) -> Result<Launch> {
    Ok(Launch::new(ins.command()?).env(&o.env).cwd(&o.cwd))
}
async fn custom<T: serde::de::DeserializeOwned>(
    backend: &dyn RuntimeBackend,
    method: &str,
    q: &QueryOptions,
    params: Value,
) -> Result<T> {
    let (tx, _) = mpsc::unbounded_channel();
    Ok(serde_json::from_value(
        backend.operation(method, q, params, tx).await?,
    )?)
}

mod login;
mod logout;
pub use login::{claude_sign_in_url, project_codex_account};
fn account_target(
    id: &str,
    ins: &Installation,
    login: bool,
) -> Option<(LoginUnsupportedReason, String)> {
    if ins.command().is_err() {
        return Some((
            LoginUnsupportedReason::UnsupportedInstallation,
            "This operation requires a machine-installed executable".into(),
        ));
    }
    let floor = match (id, login) {
        ("claude", true) => "2.1.126",
        ("claude", false) => "2.1.41",
        ("codex", true) => "0.118.0",
        ("codex", false) => "0.15.0",
        ("devin", _) => "3000.12.57",
        ("kimi", _) => "2.3.3",
        _ => return None,
    };
    if ins.version().and_then(extract_semver).is_some() && !version_at_least(ins.version(), floor) {
        Some((
            LoginUnsupportedReason::VersionUnsupported,
            format!("{id} {floor} or later is required"),
        ))
    } else {
        None
    }
}
const DEVIN_OVERRIDE: &str = "WINDSURF_API_KEY overrides the stored Devin account. Unset it before changing the stored account.";

fn antigravity_env(launch: &mut Launch) {
    const KEY: &str = "AGY_CLI_DISABLE_AUTO_UPDATE";
    if !launch.env.contains_key(KEY) && std::env::var_os(KEY).is_none() {
        launch.env.insert(KEY.into(), Some("true".into()));
    }
}
pub mod usage;
pub use usage::*;
pub mod providers;
pub use providers::*;
