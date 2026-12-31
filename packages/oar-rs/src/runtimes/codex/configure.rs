//! A settings RPC confirms admission. Only the root notification confirms
//! the selection and publishes the model and effort used by the next turn.
use super::*;
use tokio::{
    sync::mpsc,
    time::{Instant, timeout_at},
};

pub(super) const SINCE: &str = "0.133.0";
const REPORT_MS: u64 = 10_000;
const UPDATE: &str = "thread/settings/update";

// Register before writing. The app-server can push before the RPC reply.
// Keep only the first root report or terminal record, even on a busy wire.
pub(super) struct SettingsReport {
    _subscription: Subscription,
    rx: mpsc::Receiver<RecordRef>,
    deadline: Instant,
}
impl SettingsReport {
    pub(super) fn watch(kernel: &SessionKernel) -> Result<Self> {
        let root = kernel.id().to_owned();
        let (tx, rx) = mpsc::channel(1);
        let subscription = kernel.subscribe(None, move |r| {
            if !r.is_root(&root) {
                return;
            }
            match &r.record {
                Record::Frame { body }
                    if body.ty == "thread/settings/updated"
                        && body.native["threadId"].as_str().is_none_or(|id| id == root) => {}
                Record::Request {
                    body: RequestBody::Dispose,
                    ..
                }
                | Record::Response {
                    body: ResponseBody::Exited { .. } | ResponseBody::Released { .. },
                    ..
                } => {}
                _ => return,
            }
            let _ = tx.try_send(r);
        })?;
        Ok(Self {
            _subscription: subscription,
            rx,
            deadline: Instant::now() + Duration::from_millis(REPORT_MS),
        })
    }
    pub(super) async fn wait(mut self) -> Option<Value> {
        let r = timeout_at(self.deadline, self.rx.recv()).await.ok()??;
        match &r.record {
            Record::Frame { body } => Some(body.native["threadSettings"].clone()),
            _ => None,
        }
    }
}

fn fields(change: &SessionConfiguration) -> impl Iterator<Item = (&'static str, &str)> {
    [
        ("model", change.model.as_deref()),
        ("effort", change.effort.as_ref().and_then(Option::as_deref)),
    ]
    .into_iter()
    .filter_map(|(field, value)| Some((field, value?)))
}

pub(super) fn validate(change: &SessionConfiguration) -> Option<String> {
    if change.model.is_none() && change.effort.is_none() {
        return Some("configure needs model or effort".into());
    }
    for (key, value) in fields(change) {
        if value.trim().is_empty() {
            return Some(format!("configure {key} must be a non-empty string"));
        }
        if value.contains('\0') {
            return Some(format!("configure {key} must not contain NUL characters"));
        }
    }
    if change.effort == Some(None) {
        return Some("Codex thread/settings/update treats effort null as omitted and cannot clear a thread's explicit effort override".into());
    }
    None
}

fn mismatch(change: &SessionConfiguration, settings: &Value) -> Option<String> {
    for (field, expected) in fields(change) {
        let value = &settings[field];
        if value != expected {
            let actual = match value {
                Value::Null => "absent".to_owned(),
                Value::String(v) if !v.is_empty() => v.clone(),
                _ => value.to_string(),
            };
            return Some(format!(
                "codex thread/settings/updated reports {field} {actual} although {expected} was configured"
            ));
        }
    }
    None
}

fn already_confirmed(kernel: &SessionKernel, change: &SessionConfiguration) -> bool {
    let records = kernel.records();
    let root = Some(kernel.id());
    change
        .model
        .as_ref()
        .is_none_or(|m| model_of(&records, root).value.as_ref() == Some(m))
        && change
            .effort
            .as_ref()
            .is_none_or(|e| e.is_some() && effort_of(&records, root).value == *e)
}

impl Driver {
    pub(super) async fn configure(&self, change: &SessionConfiguration) -> Result<ResponseBody> {
        {
            let live = self.live.lock();
            if live.paused
                || live.turns.contains_key(&self.id)
                || live.compact.is_some()
                || !live.queued.is_empty()
                || live.goal.as_ref().is_some_and(|g| g.status == "active")
            {
                return Ok(ResponseBody::rejected(
                    RejectionCode::Busy,
                    "Codex configure requires an idle session without a turn, queued input, goal, compaction or another configure in progress",
                ));
            }
        }
        let kernel = &self.native.kernel;
        let unchanged = already_confirmed(kernel, change);
        let report = SettingsReport::watch(kernel)?;
        if let Some(blocked) = kernel.unreachable() {
            return Ok(blocked);
        }
        let mut params = json!(change);
        params["threadId"] = json!(self.id);
        let result = self.wire.call(UPDATE, params).await;
        if let Some(blocked) = kernel.unreachable() {
            return Ok(blocked);
        }
        let native = match result {
            Ok(reply) => reply,
            Err(e) => return Ok(diagnostic::control_error(UPDATE, e)),
        };
        // A no-op still needs a successful RPC. A conflicting report takes
        // precedence over previously confirmed values.
        if !unchanged || !report.rx.is_empty() {
            let Some(settings) = report.wait().await else {
                return Ok(kernel.unreachable().unwrap_or_else(|| ResponseBody::rejected(
                    RejectionCode::Error,
                    format!("codex reported no thread/settings/updated within {REPORT_MS} ms, so configure cannot be confirmed"),
                )));
            };
            if let Some(reason) = mismatch(change, &settings) {
                return Ok(ResponseBody::rejected(
                    RejectionCode::RuntimeRefused,
                    reason,
                ));
            }
        }
        Ok(ResponseBody::Accepted {
            native: Some(native),
            queued: None,
        })
    }
}
