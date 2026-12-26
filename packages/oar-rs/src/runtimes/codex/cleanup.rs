//! Optional per-turn cleanup, independent of whole-session process teardown.
use super::*;
use crate::process::snapshot::{self, Table, failed};
use indexmap::IndexSet;
use std::collections::HashMap;
use tokio::task::JoinHandle;

type Reading = std::result::Result<Arc<Table>, String>;
type Baseline = Arc<Mutex<Option<Reading>>>;
struct Attempt {
    before: Reading,
    snapshot: Reading,
    requests: IndexSet<String>,
}
#[derive(Default)]
struct State {
    baselines: HashMap<String, Baseline>,
    attempts: HashMap<String, Attempt>,
    pending: Vec<JoinHandle<()>>,
}
pub(super) struct Tracker {
    root: u32,
    state: Mutex<State>,
    gate: tokio::sync::Mutex<()>,
}
impl Tracker {
    pub fn new(root: u32) -> Arc<Self> {
        Arc::new(Self {
            root,
            state: Mutex::default(),
            gate: Default::default(),
        })
    }
    pub fn start(&self) -> Baseline {
        let slot = Arc::new(Mutex::new(None));
        let store = slot.clone();
        tokio::spawn(async move {
            let reading = snapshot::read().await.map(Arc::new);
            *store.lock() = Some(reading);
        });
        slot
    }
    pub fn prompted(&self, turn: String, baseline: Baseline) {
        self.state.lock().baselines.insert(turn, baseline);
    }
    pub async fn prepare(
        &self,
        live: &Mutex<projection::Live>,
        id: &str,
        turn: &str,
        request: &str,
    ) -> bool {
        // Share one snapshot between overlapping interrupts for the same turn.
        let _gate = self.gate.lock().await;
        if let Some(attempt) = self.state.lock().attempts.get_mut(turn) {
            attempt.requests.insert(request.into());
            return true;
        }
        let snapshot = snapshot::read().await.map(Arc::new);
        let live = live.lock();
        if live.turns.get(id).map(String::as_str) != Some(turn)
            && live.compact_turn.as_deref() != Some(turn)
        {
            return false;
        }
        let mut state = self.state.lock();
        let before = match state.baselines.get(turn) {
            Some(slot) => slot
                .lock()
                .clone()
                .unwrap_or_else(|| Err("the baseline process table read had not finished".into())),
            None => Err("no baseline: OAR did not start this turn with a prompt".into()),
        };
        state.attempts.insert(
            turn.into(),
            Attempt {
                before,
                snapshot,
                requests: IndexSet::from([request.into()]),
            },
        );
        true
    }
    pub fn refused(&self, turn: &str, req: &str) {
        let mut state = self.state.lock();
        if let Some(attempt) = state.attempts.get_mut(turn) {
            attempt.requests.shift_remove(req);
            if attempt.requests.is_empty() {
                state.attempts.remove(turn);
            }
        }
    }
    pub fn completed(&self, kernel: &SessionKernel, turn: &Value) {
        let id = turn["id"].as_str();
        let closing = {
            let mut state = self.state.lock();
            state.pending.retain(|task| !task.is_finished());
            if let Some(id) = id {
                state.baselines.remove(id);
                state.attempts.remove(id).into_iter().collect::<Vec<_>>()
            } else {
                state.baselines.clear();
                state.attempts.drain().map(|(_, v)| v).collect()
            }
        };
        for attempt in closing {
            let Some(request) = attempt.requests.into_iter().next() else {
                continue;
            };
            let status = key(turn, "status");
            let result = match (attempt.before, attempt.snapshot) {
                _ if id.is_none() || status != "interrupted" => failed(format!(
                    "the turn ended with status {status}, not by this interrupt"
                )),
                (Err(e), _) => failed(e),
                (_, Err(e)) => failed(format!("pre-interrupt process table read failed: {e}")),
                (Ok(before), Ok(snapshot)) => {
                    let root = self.root;
                    let k = kernel.clone();
                    let task = tokio::spawn(async move {
                        let result = snapshot::end_turn(root, &before, &snapshot).await;
                        k.respond(request, ResponseBody::Cleanup { result });
                    });
                    self.state.lock().pending.push(task);
                    continue;
                }
            };
            kernel.respond(request, ResponseBody::Cleanup { result });
        }
    }
    pub fn exited(&self, kernel: &SessionKernel) {
        let attempts = std::mem::take(&mut self.state.lock().attempts);
        for attempt in attempts.into_values() {
            if let Some(request) = attempt.requests.into_iter().next() {
                kernel.respond(
                    request,
                    ResponseBody::Cleanup {
                        result: failed("the app-server exited before the aborted turn ended"),
                    },
                );
            }
        }
    }
    pub async fn settled(&self) {
        let tasks = std::mem::take(&mut self.state.lock().pending);
        for task in tasks {
            let _ = task.await;
        }
    }
}
