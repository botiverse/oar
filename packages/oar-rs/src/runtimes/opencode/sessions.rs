//! Native OpenCode session discovery on a short-lived ACP connection.
use super::*;
use crate::runtimes::wire::{Codec, Wire, WireOptions};
use serde::{Deserialize, Serialize};
use serde_json::Map;
use serde_with::skip_serializing_none;
use std::path::{Component, PathBuf};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Default)]
pub struct OpencodeSessionListOptions {
    /// When omitted, start in the current directory without sending a cwd filter.
    pub cwd: Option<PathBuf>,
    pub cursor: Option<String>,
    pub env: Environment,
    /// One deadline for startup, initialize and session/list. Defaults to 60 seconds.
    pub timeout: Option<Duration>,
    pub signal: Option<CancellationToken>,
}

#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpencodeNativeSession {
    pub session_id: String,
    pub cwd: String,
    #[serde(default, with = "serde_with::rust::double_option")]
    pub title: Option<Option<String>>,
    #[serde(default, with = "serde_with::rust::double_option")]
    pub updated_at: Option<Option<String>>,
    pub additional_directories: Option<Vec<String>>,
    /// Vendor extensions, including future ACP fields.
    #[serde(flatten)]
    pub native: Map<String, Value>,
}

#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpencodeSessionPage {
    pub sessions: Vec<OpencodeNativeSession>,
    /// None is absent, Some(None) is an explicit null.
    #[serde(default, with = "serde_with::rust::double_option")]
    pub next_cursor: Option<Option<String>>,
    #[serde(flatten)]
    pub native: Map<String, Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpencodeSessionListUnsupportedReason {
    UnsupportedInstallation,
    EndpointUnavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum OpencodeSessionListOutcome {
    Ok(OpencodeSessionPage),
    Unsupported {
        reason: OpencodeSessionListUnsupportedReason,
    },
}

fn project(mut value: Value) -> Result<OpencodeSessionPage> {
    let invalid = || Error::protocol("unexpected OpenCode session/list response");
    // Reserve the public discriminant even when an extension also uses 'kind'.
    value
        .as_object_mut()
        .ok_or_else(invalid)?
        .shift_remove("kind");
    let page: OpencodeSessionPage = serde_json::from_value(value).map_err(|_| invalid())?;
    if page
        .sessions
        .iter()
        .any(|s| s.session_id.is_empty() || s.cwd.is_empty())
    {
        return Err(invalid());
    }
    Ok(page)
}

/// List one native page without starting or resuming a conversation. Pass the
/// opaque cursor back unchanged. Missing or null cursors end pagination.
///
/// ```no_run
/// use oar::{Installation, Result, runtimes::opencode::*};
/// # async fn read(installation: &Installation) -> Result<()> {
/// let mut options = OpencodeSessionListOptions::default();
/// if let OpencodeSessionListOutcome::Ok(page) =
///     experimental_opencode_list_sessions(installation, &options).await? {
///     for session in page.sessions { println!("{}", session.session_id); }
///     options.cursor = page.next_cursor.flatten();
/// }
/// # Ok(())
/// # }
/// ```
pub async fn experimental_opencode_list_sessions(
    installation: &Installation,
    options: &OpencodeSessionListOptions,
) -> Result<OpencodeSessionListOutcome> {
    use OpencodeSessionListOutcome as Outcome;
    use OpencodeSessionListUnsupportedReason as Reason;
    let mut query = QueryOptions {
        env: options.env.clone(),
        timeout: options.timeout,
        signal: options.signal.clone(),
        ..Default::default()
    };
    if let Some(cwd) = &options.cwd {
        query.cwd = cwd.clone();
    }
    // Cancellation drops the query future before we can reap its child.
    // Keep the directory reserved through cleanup if initialization failed.
    let mut startup = None;
    let mut owned = None;
    let mut session = query.session();
    let redactor = Redactor::from_options(&session);
    redactor.remember_runtime("opencode", &session.env);
    let result = query
        .run("OpenCode session listing", 60, async {
            let Ok(command) = installation.command() else {
                return Ok(Outcome::Unsupported {
                    reason: Reason::UnsupportedInstallation,
                });
            };
            // Resolve '..' lexically, retaining symlink spellings used by the provider.
            let mut cwd = PathBuf::new();
            for component in std::path::absolute(&session.cwd)?.components() {
                match component {
                    Component::ParentDir => {
                        cwd.pop();
                    }
                    Component::CurDir => {}
                    other => cwd.push(other),
                }
            }
            session.cwd = cwd;
            startup = Some(acp::acquire_opencode_startup(&session).await?);
            let mut launch = Launch::new(command).with_options(&session).args(["acp"]);
            launch.redactor = redactor.clone();
            let wire = Wire::open(launch, WireOptions::new(Codec::Rpc))?;
            owned = Some(wire.clone());
            let budget = query.timeout.unwrap_or(Duration::from_secs(60));
            let init = wire
                .request("initialize", acp::base_initialize(), false, None, budget)
                .await?;
            if !init.is_object() {
                return Err(Error::protocol(
                    "OpenCode initialize returned no capabilities",
                ));
            }
            startup.take();
            let unavailable = Outcome::Unsupported {
                reason: Reason::EndpointUnavailable,
            };
            if !acp::has(&init["agentCapabilities"]["sessionCapabilities"]["list"]) {
                return Ok(unavailable);
            }
            let mut params = json!({});
            if options.cwd.is_some() {
                params["cwd"] = json!(session.cwd);
            }
            set(&mut params, "cursor", options.cursor.as_ref());
            let mut value = match wire
                .request("session/list", params, false, None, budget)
                .await
            {
                Ok(v) => v,
                Err(e) if !e.exited && e.native["code"] == -32601 => return Ok(unavailable),
                Err(e) => return Err(e.into()),
            };
            redactor.value(&mut value);
            project(value).map(Outcome::Ok)
        })
        .await;
    // A deadline cancels the read. Still join the child before releasing ownership.
    if let Some(wire) = owned {
        wire.stop();
        let cleanup = wire.close().await;
        if result.is_ok() {
            cleanup.map_err(|e| redactor.error(e))?;
        }
    }
    drop(startup);
    result.map_err(|e| redactor.error(e))
}
