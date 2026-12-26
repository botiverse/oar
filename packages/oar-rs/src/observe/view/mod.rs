//! A replayable session view. A root turn is distinct from activity in a
//! partial recording. Tool results can arrive after the turn which ran them.
use crate::*;
use EventBody as E;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_with::skip_serializing_none;
use std::sync::Arc;
mod content;
mod inputs;
mod notices;
pub use notices::*;

#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "cause",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ViewNotice {
    CompactionStarted {
        trigger: Option<String>,
    },
    CompactionEnded {
        outcome: CompactionResult,
        trigger: Option<String>,
        reason: Option<String>,
    },
    Retry {
        attempt: u64,
        max_attempts: Option<u64>,
        #[serde(serialize_with = "crate::contracts::optional_number")]
        delay_ms: Option<f64>,
        reason: Option<String>,
    },
    ControlRejected {
        action: ControlAction,
        reason: String,
    },
    ChildTurnEnded {
        outcome: TurnOutcome,
    },
    Released {
        reason: ReleaseReason,
    },
    Exited {
        #[serialize_always]
        code: Option<i32>,
    },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ViewToolResult {
    Running,
    Ok,
    Failed,
    Ended,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolPart {
    pub call_id: String,
    pub tool: String,
    pub input: Option<String>,
    pub input_partial: Option<bool>,
    pub output: Option<String>,
    pub content: Option<Vec<ToolOutputPart>>,
    pub elided: Option<bool>,
    pub result: ViewToolResult,
    #[serde(default, with = "serde_with::rust::double_option")]
    pub exit_code: Option<Option<i32>>,
    pub file_changes: Option<Vec<FileChange>>,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ViewPart {
    Text {
        text: String,
        message_id: Option<String>,
        phase: Option<String>,
    },
    Reasoning {
        content: ReasoningContent,
        message_id: Option<String>,
    },
    Tool(ToolPart),
    Notice {
        notice: ViewNotice,
    },
    AppRequest {
        request_id: String,
        #[serde(rename = "type")]
        ty: String,
        answered: bool,
        cancelled: Option<bool>,
        body: Option<Value>,
    },
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewSection {
    pub session_id: String,
    pub agent_path: Vec<String>,
    pub parts: Vec<ViewPart>,
}
impl ViewSection {
    fn same_lane(&self, e: &Event) -> bool {
        self.session_id == e.session_id && self.agent_path == e.agent_path
    }
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewTurn {
    pub id: String,
    pub opened_by: Option<String>,
    pub sections: Vec<ViewSection>,
    pub outcome: Option<TurnOutcome>,
    pub fork_anchor: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ViewActivity {
    pub id: String,
    pub sections: Vec<ViewSection>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ViewMessage {
    Input {
        id: String,
        input: Arc<ConversationInput>,
    },
    Turn(ViewTurn),
    Activity(ViewActivity),
    Notice {
        id: String,
        notice: ViewNotice,
    },
}
impl ViewMessage {
    pub fn id(&self) -> &str {
        match self {
            Self::Input { id, .. } | Self::Notice { id, .. } => id,
            Self::Activity(a) => &a.id,
            Self::Turn(t) => &t.id,
        }
    }
    pub fn sections(&self) -> &[ViewSection] {
        match self {
            Self::Activity(a) => &a.sections,
            Self::Turn(t) => &t.sections,
            _ => &[],
        }
    }
    fn sections_mut(&mut self) -> Option<&mut Vec<ViewSection>> {
        match self {
            Self::Activity(a) => Some(&mut a.sections),
            Self::Turn(t) => Some(&mut t.sections),
            _ => None,
        }
    }
    fn boundary(&self) -> bool {
        matches!(
            self,
            Self::Notice {
                notice: ViewNotice::Exited { .. } | ViewNotice::Released { .. },
                ..
            }
        )
    }
}
#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingRequest {
    pub request_id: String,
    #[serde(rename = "type")]
    pub ty: String,
    pub session_id: String,
    pub agent_path: Vec<String>,
    pub seq: i64,
    pub body: Option<Value>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ViewExit {
    pub code: Option<i32>,
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ViewTokens {
    pub agents: IndexMap<String, AgentTotal>,
    pub total: Option<TokenTotals>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionView {
    pub messages: Vec<ViewMessage>,
    pub pending_inputs: Vec<Arc<ConversationInput>>,
    pub open_turn: isize,
    pub status: AgentStatus,
    pub status_state: StatusState,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub service_tier: Option<String>,
    pub context: Option<ContextUsage>,
    pub usage: SessionUsage,
    pub pending_requests: Vec<PendingRequest>,
    pub exited: Option<ViewExit>,
    pub conversation: ConversationState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub root_provided: bool,
    pub session_graph: SessionGraph,
    pub usage_by_session: IndexMap<String, ViewTokens>,
    pub usage_by_agent: IndexMap<String, AgentTotal>,
    pub usage_total: Option<TokenTotals>,
}
impl Default for SessionView {
    fn default() -> Self {
        initial_session_view(None)
    }
}
pub fn initial_session_view(root: Option<&str>) -> SessionView {
    SessionView {
        messages: vec![],
        pending_inputs: vec![],
        open_turn: -1,
        status: Default::default(),
        status_state: Default::default(),
        model: None,
        effort: None,
        service_tier: None,
        context: None,
        usage: Default::default(),
        pending_requests: vec![],
        exited: None,
        conversation: Default::default(),
        root_session_id: root.map(str::to_owned),
        root_provided: root.is_some(),
        session_graph: Default::default(),
        usage_by_session: Default::default(),
        usage_by_agent: Default::default(),
        usage_total: None,
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Evidence {
    Open,
    Prompt,
    None,
}
fn evidence(r: &RawEvent) -> Evidence {
    if !r.agent_path.is_empty() {
        return Evidence::None;
    }
    match r.record {
        Record::Response {
            body: ResponseBody::Opened { .. },
            ..
        }
        | Record::Request {
            direction: RequestDirection::ToRuntime,
            body: RequestBody::Open { .. },
            ..
        } => Evidence::Open,
        Record::Request {
            direction: RequestDirection::ToRuntime,
            body: RequestBody::Prompt(_),
            ..
        } => Evidence::Prompt,
        _ => Evidence::None,
    }
}
fn lineage(graph: &SessionGraph, member: &str) -> String {
    let mut id = member;
    for _ in 0..graph.edges.len() {
        let mut parents = graph.edges.iter().filter(|e| e.child == id);
        let Some(edge) = parents.next() else { break };
        if parents.next().is_some() {
            break;
        }
        id = &edge.parent
    }
    id.into()
}
fn recorded_root<R: AsRef<RawEvent>>(records: &[R]) -> Option<String> {
    let find = |kind| {
        records
            .iter()
            .map(AsRef::as_ref)
            .find(|r| evidence(r) == kind)
            .map(|r| r.session_id.clone())
    };
    find(Evidence::Open).or_else(|| {
        let first = find(Evidence::Prompt)
            .or_else(|| records.first().map(|r| r.as_ref().session_id.clone()))?;
        Some(lineage(&graph_of(records), &first))
    })
}
impl SessionView {
    fn prepare(&mut self, id: &str, kind: Evidence, new_edges: bool) {
        if self.root_provided {
            return;
        }
        let mut root = if kind != Evidence::None {
            id.to_owned()
        } else {
            self.root_session_id
                .clone()
                .unwrap_or_else(|| id.to_owned())
        };
        if kind != Evidence::Open && (new_edges || kind == Evidence::Prompt) {
            root = lineage(&self.session_graph, &root)
        }
        if self.root_session_id.as_ref().is_some_and(|v| v != &root) {
            self.model = None;
            self.effort = None;
            self.context = None;
            self.service_tier = None;
            self.exited = None;
            self.open_turn = -1;
            self.status_state = StatusState::default();
            self.status = AgentStatus::default()
        }
        self.root_session_id = Some(root)
    }
    fn root(&self, e: &Event) -> bool {
        e.agent_path.is_empty()
            && self
                .root_session_id
                .as_ref()
                .is_none_or(|id| id == &e.session_id)
    }
    fn begin(&mut self, id: String, opened_by: Option<String>) {
        self.open_turn = self.messages.len() as isize;
        self.messages.push(ViewMessage::Turn(ViewTurn {
            id,
            opened_by,
            sections: vec![],
            outcome: None,
            fork_anchor: None,
        }))
    }
    fn stamp(&mut self, id: String, outcome: TurnOutcome, fork_anchor: Option<String>) {
        if self.open_turn < 0 {
            self.begin(id, None)
        }
        if let Some(ViewMessage::Turn(t)) = self.messages.get_mut(self.open_turn as usize) {
            t.outcome = Some(outcome);
            if fork_anchor.is_some() {
                t.fork_anchor = fork_anchor
            }
        }
    }
    fn update_usage(&mut self) {
        let root = self.root_session_id.as_deref().unwrap_or_default();
        let usage = |id: &str| {
            self.usage_by_session
                .get(id)
                .map(|t| session_usage_from(t.agents.values().cloned().collect(), t.total))
                .unwrap_or_default()
        };
        let mut own = usage(root);
        if let Some(total) = own.total {
            for child in self.session_graph.derived_from(root) {
                if let Some(tokens) = usage(&child).total {
                    own.with_children = Some(own.with_children.unwrap_or(total) + tokens)
                }
            }
        }
        self.usage = own;
        let src = self.usage_by_session.get(root);
        self.usage_total = src.and_then(|s| s.total);
        self.usage_by_agent = src.map(|s| s.agents.clone()).unwrap_or_default();
    }
    pub fn observe(&mut self, r: &RawEvent, stream: &str) {
        if r.seq <= self.conversation.cursors.get(stream).copied().unwrap_or(-1) {
            self.conversation.updates.clear();
            return;
        }
        let edges = self.session_graph.edges.len();
        let prior_root = self.root_session_id.clone();
        self.session_graph.observe(r);
        self.prepare(
            &r.session_id,
            evidence(r),
            edges != self.session_graph.edges.len(),
        );
        self.status_state
            .observe(r, self.root_session_id.as_deref());
        let status = self.status_state.value();
        if matches!(
            r.response(),
            Some(ResponseBody::Exited { .. } | ResponseBody::Released { .. })
        ) && self.status.is_running()
            && !status.is_running()
            && let Some(outcome) = &status.last_turn_outcome
        {
            self.stamp(
                format!("turn:{stream}:{}:{}", r.session_id, r.seq),
                outcome.clone(),
                None,
            );
        }
        let mut conversation = std::mem::take(&mut self.conversation);
        conversation.observe(r, stream);
        for update in &conversation.updates {
            match update {
                ConversationUpdate::Input { input } => self.input_update(input, &conversation),
                ConversationUpdate::Event { event } => {
                    let opened_by = self.defer_inputs(event, &conversation);
                    self.event(event, stream, opened_by);
                }
            }
        }
        self.conversation = conversation;
        self.record_facts(r, stream);
        self.status = status;
        if self.status.released == Some(true) {
            self.pending_requests.clear()
        }
        if prior_root != self.root_session_id
            || edges != self.session_graph.edges.len()
            || r.events().iter().any(|e| matches!(e, E::Usage { .. }))
        {
            self.update_usage()
        }
    }
}
pub fn reduce_session_view(view: &mut SessionView, r: &RawEvent, stream: &str) {
    view.observe(r, stream)
}
pub fn reduce_session_view_event(view: &mut SessionView, e: &Event, stream: &str) {
    let kind = if e.agent_path.is_empty() && matches!(e.body, E::TurnStarted { .. }) {
        Evidence::Prompt
    } else {
        Evidence::None
    };
    let edges = view.session_graph.edges.len();
    view.session_graph.observe(&RawEvent {
        envelope: e.envelope.clone(),
        record: Record::Frame {
            body: FrameBody::new("", Value::Null, vec![e.body.clone()]),
        },
    });
    view.prepare(&e.session_id, kind, edges != view.session_graph.edges.len());
    view.event(e, stream, None);
    view.update_usage();
}
pub fn reduce_session_view_input(view: &mut SessionView, input: ConversationInput) {
    view.upsert(Arc::new(input), false)
}
pub fn view_of<R: AsRef<RawEvent>>(records: &[R], stream: &str, root: Option<&str>) -> SessionView {
    let inferred = if root.is_none() {
        recorded_root(records)
    } else {
        None
    };
    let mut view = initial_session_view(root.or(inferred.as_deref()));
    for r in records {
        view.observe(r.as_ref(), stream)
    }
    view.root_provided = root.is_some();
    view
}
impl Session {
    pub fn view(&self) -> SessionView {
        view_of(&self.records(), self.id(), Some(self.id()))
    }
}
pub use content::{ToolGroup, ToolGroupSegment, group_tool_activity};
