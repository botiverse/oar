//! Runtime-independent management of child sessions. Each child has its own
//! native session, ordered voyage, and queue of completed turn reports.
use crate::*;
use indexmap::IndexMap;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;
use std::{
    collections::{HashMap, VecDeque},
    panic::AssertUnwindSafe,
    path::PathBuf,
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, oneshot, watch};
use tokio_util::sync::CancellationToken;
mod child;
mod crew;
mod report;
pub use child::Subagent;
pub use crew::{AgentSubscription, Subagents, create_subagents};
pub use report::*;

pub const SUBAGENT_DEPTH_ENV: &str = "OAR_SUBAGENT_DEPTH";
#[derive(Clone)]
pub struct SubagentsOptions {
    pub runtimes: RuntimeRegistry,
    pub max_running: usize,
    pub max_depth: usize,
    pub cwd: PathBuf,
    pub log_dir: Option<PathBuf>,
    pub env: Environment,
}
impl Default for SubagentsOptions {
    fn default() -> Self {
        Self {
            runtimes: default_runtimes().clone(),
            max_running: 4,
            max_depth: 1,
            cwd: SessionOptions::default().cwd,
            log_dir: None,
            env: Environment::default(),
        }
    }
}
#[skip_serializing_none]
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnOptions {
    pub runtime: String,
    pub task: String,
    pub name: Option<String>,
    pub cwd: Option<PathBuf>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub service_tier: Option<String>,
    pub resume: Option<String>,
    #[serde(default, skip_serializing_if = "Environment::is_empty")]
    pub env: Environment,
}
impl SpawnOptions {
    pub fn new(runtime: impl Into<String>, task: impl Into<String>) -> Self {
        Self {
            runtime: runtime.into(),
            task: task.into(),
            ..Default::default()
        }
    }
    pub fn named(mut self, name: impl Into<String>) -> Self {
        self.name = Some(name.into());
        self
    }
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SpawnRefusalCode {
    UnknownRuntime,
    NotInstalled,
    DepthLimit,
    RunningLimit,
    OpenFailed,
    Rejected,
    Closed,
}
#[derive(Clone, Debug)]
pub enum SpawnResult {
    Spawned {
        agent: Subagent,
    },
    Refused {
        code: SpawnRefusalCode,
        reason: String,
    },
}
impl SpawnResult {
    fn refused(code: SpawnRefusalCode, reason: impl Into<String>) -> Self {
        Self::Refused {
            code,
            reason: reason.into(),
        }
    }
    pub fn agent(self) -> Result<Subagent> {
        match self {
            Self::Spawned { agent } => Ok(agent),
            Self::Refused { reason, .. } => Err(Error::Unavailable(reason)),
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SubagentState {
    Running,
    Idle,
    Closed,
}
#[skip_serializing_none]
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubagentReport {
    pub id: String,
    pub name: Option<String>,
    pub runtime: String,
    pub session_id: String,
    pub turn: u64,
    pub outcome: TurnOutcome,
    pub text: String,
    pub log: Option<PathBuf>,
    pub ended_at: i64,
}
#[skip_serializing_none]
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubagentInfo {
    pub id: String,
    pub name: Option<String>,
    pub runtime: String,
    pub session_id: String,
    pub state: SubagentState,
    pub turns: u64,
    pub log: Option<PathBuf>,
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SendMode {
    #[default]
    Followup,
    Steer,
    Queue,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SendResult {
    Accepted { landed: Landed },
    Rejected { code: String, reason: String },
}
impl SendResult {
    fn rejected(code: &str, reason: impl Into<String>) -> Self {
        Self::Rejected {
            code: code.into(),
            reason: reason.into(),
        }
    }
    fn control(result: ControlOutcome, landed: Landed) -> Self {
        if result.accepted() {
            Self::Accepted { landed }
        } else {
            Self::rejected(
                result.code.map_or("unknown", RejectionCode::as_str),
                result.reason.unwrap_or_default(),
            )
        }
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubagentTaskEvent {
    pub at: i64,
    #[serde(flatten)]
    pub event: EventBody,
}
#[derive(Debug, Clone, Default)]
pub struct WaitOptions {
    pub ids: Option<Vec<String>>,
    pub timeout: Option<Duration>,
    pub signal: Option<CancellationToken>,
}
mod mcp;
pub use mcp::{serve_subagent_mcp, subagent_tools};
