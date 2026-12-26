//! Conditions that must hold before a native session can take its first prompt.
use super::*;
use crate::installation::{env_value, home};
use std::{
    collections::HashMap,
    path::{Component, Path, PathBuf},
    sync::{LazyLock, Weak},
    time::Instant,
};
use tokio::sync::{Mutex as AsyncMutex, Notify, OwnedMutexGuard};

type Gates = HashMap<PathBuf, Weak<AsyncMutex<()>>>;

/// Canonicalize existing ancestors, even on the first launch before OpenCode
/// creates its data directory. Match Node's path.resolve for relative XDG paths.
fn directory(o: &SessionOptions) -> Result<PathBuf> {
    let base = env_value(&o.env, "XDG_DATA_HOME")
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .map_or_else(|| home(&o.env).map(|h| h.join(".local/share")), Ok)?;
    let absolute = std::path::absolute(o.cwd.join(base).join("opencode"))?;
    let mut normalized = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => (),
            Component::ParentDir => {
                normalized.pop();
            }
            c => normalized.push(c),
        }
    }
    fn closest(p: &Path) -> std::io::Result<PathBuf> {
        let mut parent = p;
        loop {
            match parent.canonicalize() {
                Ok(prefix) => return Ok(prefix.join(p.strip_prefix(parent).expect("ancestor"))),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound && parent.parent().is_some() => {
                    parent = parent.parent().unwrap()
                }
                Err(e) => return Err(e),
            }
        }
    }
    let key = closest(&normalized)?;
    #[cfg(windows)]
    let key = PathBuf::from(key.to_string_lossy().to_lowercase());
    Ok(key)
}

/// A Tokio mutex gives each data directory its own FIFO. Cancelling a waiter
/// drops its queue position and every early exit releases the owned guard.
pub(super) async fn acquire(o: &SessionOptions) -> Result<OwnedMutexGuard<()>> {
    tokio::time::timeout(Duration::from_secs(60), acquire_for_query(o))
        .await
        .map_err(|_| Error::timeout("OpenCode startup queue"))?
}

// Session listing has one caller-supplied deadline including this queue.
pub(in crate::runtimes) async fn acquire_for_query(
    o: &SessionOptions,
) -> Result<OwnedMutexGuard<()>> {
    static GATES: LazyLock<Mutex<Gates>> = LazyLock::new(Default::default);
    let key = directory(o)?;
    let gate = {
        let mut gates = GATES.lock();
        gates.retain(|_, v| v.strong_count() > 0);
        if let Some(gate) = gates.get(&key).and_then(Weak::upgrade) {
            gate
        } else {
            let gate = Arc::new(AsyncMutex::new(()));
            gates.insert(key, Arc::downgrade(&gate));
            gate
        }
    };
    Ok(gate.lock_owned().await)
}

#[derive(Default)]
struct SessionMcp {
    ready: HashSet<String>,
    initialized: bool,
    failure: Option<String>,
}
/// Grok can publish readiness before sending the session/new response. Keep
/// those notifications by session, ignoring remote MCP servers the host did
/// not create. The guard is unregistered when opening finishes.
pub(super) struct GrokStartup {
    served: HashSet<String>,
    sessions: Mutex<HashMap<String, SessionMcp>>,
    changed: Notify,
    redactor: Redactor,
}
impl GrokStartup {
    pub fn new(
        runtime: &str,
        options: &SessionOptions,
        redactor: &Redactor,
        wire: &mut WireOptions,
    ) -> Option<Arc<Self>> {
        if runtime != "grok" {
            return None;
        }
        let served: HashSet<String> = options
            .mcp_servers
            .iter()
            .filter_map(|m| match m {
                McpServer::Http {
                    name,
                    origin: Some(source),
                    ..
                } if source == "serveMcpTools" => Some(name.clone()),
                _ => None,
            })
            .collect();
        if served.is_empty() {
            return None;
        }
        let startup = Arc::new(Self {
            served,
            sessions: Default::default(),
            changed: Notify::new(),
            redactor: redactor.clone(),
        });
        let weak = Arc::downgrade(&startup);
        wire.notice = Some(Arc::new(move |method, params| {
            if let Some(startup) = weak.upgrade() {
                startup.observe(method, params)
            }
        }));
        Some(startup)
    }
    fn observe(&self, method: &str, p: &Value) {
        let Some(id) = p["sessionId"].as_str() else {
            return;
        };
        match method {
            "_x.ai/mcp_initialized" => {
                self.sessions
                    .lock()
                    .entry(id.into())
                    .or_default()
                    .initialized = true
            }
            "_x.ai/mcp/server_status" => {
                let (Some(name), Some(status)) = (p["name"].as_str(), p["status"].as_str()) else {
                    return;
                };
                if !self.served.contains(name) || status == "initializing" {
                    return;
                }
                let mut sessions = self.sessions.lock();
                let session = sessions.entry(id.into()).or_default();
                if status == "ready" {
                    session.ready.insert(name.into());
                } else {
                    let reason = p["reason"].as_str().unwrap_or(status);
                    session.failure = Some(
                        self.redactor
                            .text(&format!("Grok served MCP server {}: {reason}", json!(name))),
                    );
                }
            }
            _ => return,
        }
        self.changed.notify_one()
    }
    pub async fn wait(
        &self,
        id: &str,
        wire: &Wire,
        started: Instant,
        limit: Duration,
    ) -> Result<()> {
        let ready = async {
            loop {
                if let Some(session) = self.sessions.lock().get(id) {
                    if let Some(err) = &session.failure {
                        return Err(Error::protocol(err.clone()));
                    }
                    if session.initialized && session.ready == self.served {
                        return Ok(());
                    }
                }
                self.changed.notified().await;
            }
        };
        tokio::select! {
            biased;
            result=ready=>result,
            _=wire.exited()=>Err(Error::Unavailable("Grok exited while preparing MCP servers".into())),
            _=tokio::time::sleep(limit.saturating_sub(started.elapsed()))=>Err(Error::timeout("_x.ai/mcp_initialized"))
        }
    }
}
