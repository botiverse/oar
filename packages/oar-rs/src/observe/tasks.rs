//! Checkpointable task fold. Live reports remain authoritative after exit.
use crate::*;
use EventBody as E;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[serde_with::skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TaskView {
    pub task_id: String,
    pub session_id: String,
    pub agent_path: Vec<String>,
    pub task_type: TaskType,
    pub native_type: Option<String>,
    pub description: Option<String>,
    pub status: TaskStatus,
    pub background: Option<bool>,
    pub ambient: Option<bool>,
    pub tool_call_id: Option<String>,
    pub child_session_id: Option<String>,
    pub model: Option<String>,
    pub summary: Option<String>,
    pub output: Option<String>,
    pub output_file: Option<String>,
    pub error: Option<String>,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
}
pub type TaskMap = IndexMap<String, TaskView>;
impl TaskView {
    fn placeholder(id: &str, r: &RawEvent) -> Self {
        Self {
            task_id: id.to_owned(),
            session_id: r.session_id.clone(),
            agent_path: r.agent_path.clone(),
            task_type: TaskType::Other,
            status: TaskStatus::Running,
            native_type: None,
            description: None,
            background: None,
            ambient: None,
            tool_call_id: None,
            child_session_id: None,
            model: None,
            summary: None,
            output: None,
            output_file: None,
            error: None,
            started_at: None,
            ended_at: None,
        }
    }
    fn owner(&mut self, r: &RawEvent) {
        self.session_id.clone_from(&r.session_id);
        self.agent_path.clone_from(&r.agent_path)
    }
    fn reopen(&mut self) {
        self.ended_at = None;
        self.output = None;
        self.summary = None;
        self.output_file = None
    }
    pub fn running(&self) -> bool {
        matches!(
            self.status,
            TaskStatus::Pending | TaskStatus::Running | TaskStatus::Paused
        )
    }
}
fn id_of(event: &E) -> Option<&str> {
    match event {
        E::TaskStarted { task_id, .. }
        | E::TaskUpdated { task_id, .. }
        | E::TaskEnded { task_id, .. } => Some(task_id),
        _ => None,
    }
}
fn patch<T: Clone>(dst: &mut Option<T>, v: &Option<T>) {
    if v.is_some() {
        dst.clone_from(v)
    }
}
pub fn apply_task_event(tasks: &mut TaskMap, event: &E, r: &RawEvent) {
    let Some(id) = id_of(event) else { return };
    let t = tasks
        .entry(id.into())
        .or_insert_with(|| TaskView::placeholder(id, r));
    match event {
        E::TaskStarted {
            task_type,
            native_type,
            description,
            tool_call_id,
            child_session_id,
            model,
            background,
            ambient,
            ..
        } => {
            if t.started_at.is_some() {
                *t = TaskView::placeholder(id, r)
            }
            t.owner(r);
            t.started_at = Some(r.received_at);
            t.task_type = *task_type;
            patch(&mut t.native_type, native_type);
            patch(&mut t.description, description);
            patch(&mut t.tool_call_id, tool_call_id);
            patch(&mut t.child_session_id, child_session_id);
            patch(&mut t.model, model);
            patch(&mut t.background, background);
            patch(&mut t.ambient, ambient);
        }
        E::TaskUpdated {
            status,
            description,
            error,
            background,
            ..
        } => {
            if let Some(s) = status {
                t.status = *s;
                if t.running() {
                    t.reopen()
                }
            }
            patch(&mut t.description, description);
            patch(&mut t.error, error);
            patch(&mut t.background, background)
        }
        E::TaskEnded {
            status,
            output,
            summary,
            output_file,
            ..
        } => {
            if t.started_at.is_none() && t.session_id == id && r.session_id != id {
                t.owner(r)
            }
            t.ended_at = Some(r.received_at);
            t.status = match status {
                TaskEndStatus::Stopped => TaskStatus::Stopped,
                TaskEndStatus::Failed => TaskStatus::Failed,
                TaskEndStatus::Completed => TaskStatus::Completed,
            };
            patch(&mut t.output, output);
            patch(&mut t.summary, summary);
            patch(&mut t.output_file, output_file)
        }
        _ => {}
    }
}
pub fn reduce_tasks(tasks: &mut TaskMap, r: &RawEvent) {
    for e in r.events() {
        apply_task_event(tasks, e, r)
    }
}
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskState {
    pub tasks: TaskMap,
    pub root_session_id: Option<String>,
    pub status: StatusState,
    pub disposed: bool,
    pub exit_errors: HashSet<String>,
}
pub fn initial_task_state(root_id: Option<&str>) -> TaskState {
    TaskState {
        root_session_id: root_id.map(str::to_owned),
        ..Default::default()
    }
}
pub fn reduce_task_state(state: &mut TaskState, r: &RawEvent) {
    let root_id = state
        .root_session_id
        .get_or_insert_with(|| r.session_id.clone());
    let root = r.is_root(root_id);
    let running = state.status.value().is_running();
    state.status.observe(r, Some(root_id));
    if root
        && matches!(
            r.record,
            Record::Request {
                direction: RequestDirection::ToRuntime,
                body: RequestBody::Dispose,
                ..
            }
        )
    {
        state.disposed = true
    }
    if root && matches!(r.response(), Some(ResponseBody::Exited { .. })) {
        let status = state.status.value();
        let stopped = state.disposed
            || running
                && !status.is_running()
                && matches!(status.last_turn_outcome, Some(TurnOutcome::Aborted));
        for (id, t) in &mut state.tasks {
            if !t.running() {
                continue;
            }
            t.status = if stopped {
                TaskStatus::Stopped
            } else {
                TaskStatus::Failed
            };
            t.ended_at = Some(r.received_at);
            if !stopped && t.error.is_none() {
                t.error = Some("runtime exited".into());
                state.exit_errors.insert(id.clone());
            }
        }
    }
    for e in r.events() {
        let Some(id) = id_of(e) else { continue };
        if !matches!(
            e,
            E::TaskUpdated {
                status: None,
                error: None,
                ..
            }
        ) && state.exit_errors.remove(id)
            && let Some(t) = state.tasks.get_mut(id)
        {
            t.error = None
        }
        apply_task_event(&mut state.tasks, e, r)
    }
}
pub fn tasks_of<R: AsRef<RawEvent>>(
    records: &[R],
    root_id: Option<&str>,
) -> QueryResult<Vec<TaskView>> {
    let mut state = initial_task_state(root_id);
    for r in records {
        reduce_task_state(&mut state, r.as_ref())
    }
    QueryResult {
        seq: records.last().map_or(-1, |r| r.as_ref().seq),
        value: state.tasks.into_values().collect(),
    }
}
impl Session {
    pub fn tasks(&self) -> QueryResult<Vec<TaskView>> {
        tasks_of(&self.records(), Some(self.id()))
    }
    pub fn mcp_startup(&self) -> IndexMap<String, McpStartupStatus> {
        mcp_startup_of(&self.records(), self.id())
    }
}
