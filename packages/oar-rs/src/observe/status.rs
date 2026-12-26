//! Incremental state machine. A control is provisional until native evidence
//! settles it. Only root activity can take ownership of a turn.
use crate::*;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;
use std::collections::HashMap;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StatusKind {
    #[default]
    Idle,
    Running,
}

#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunningPhase {
    WaitingModel,
    Thinking,
    Responding,
    Compacting,
    #[serde(untagged)]
    Tool {
        tool: String,
        #[serde(rename = "callId")]
        call_id: String,
        writing: Option<bool>,
    },
}
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStop {
    pub pending_abort_ids: Vec<String>,
    pub aborted_on_exit: bool,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPrompt {
    pub since_seq: i64,
    pub input_id: String,
    pub request_id: Option<String>,
    pub stop: Option<TurnStop>,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveCompaction {
    pub request_id: String,
    pub started: Option<bool>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub since: i64,
    pub last_event_at: i64,
}
#[skip_serializing_none]
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    pub kind: StatusKind,
    pub last_turn_outcome: Option<TurnOutcome>,
    pub released: Option<bool>,
    pub activity: Option<Activity>,
    pub since_seq: Option<i64>,
    pub request_id: Option<String>,
    pub input_id: Option<String>,
    pub stop: Option<TurnStop>,
    pub compaction: Option<ActiveCompaction>,
    pub phase: Option<RunningPhase>,
    pub last_event_at: Option<i64>,
    pub pending_prompt: Option<PendingPrompt>,
}
impl AgentStatus {
    pub fn is_running(&self) -> bool {
        self.kind == StatusKind::Running
    }
    pub fn busy(&self) -> bool {
        self.is_running() || self.pending_prompt.is_some()
    }
    pub fn stalled(&self, now: i64, threshold: i64) -> Option<StallInfo> {
        let silent_for_ms = now.saturating_sub(self.last_event_at?);
        (silent_for_ms >= threshold).then_some(StallInfo {
            since_seq: self.since_seq?,
            silent_for_ms,
        })
    }
    fn running(seq: i64, at: i64, request_id: Option<String>, input_id: Option<String>) -> Self {
        Self {
            kind: StatusKind::Running,
            since_seq: Some(seq),
            phase: Some(RunningPhase::WaitingModel),
            last_event_at: Some(at),
            request_id,
            input_id,
            ..Self::default()
        }
    }
    fn resume_pending(p: PendingPrompt, at: i64, keep: bool) -> Self {
        Self {
            stop: p.stop.clone(),
            pending_prompt: keep.then(|| p.clone()),
            ..Self::running(p.since_seq, at, p.request_id, Some(p.input_id))
        }
    }
    fn content(&mut self, at: i64, phase: Option<RunningPhase>) {
        if self.is_running() {
            self.last_event_at = Some(at);
            if self.compaction.is_none() && phase.is_some() {
                self.phase = phase
            }
        } else {
            self.activity
                .get_or_insert(Activity {
                    since: at,
                    last_event_at: at,
                })
                .last_event_at = at;
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StallInfo {
    pub since_seq: i64,
    pub silent_for_ms: i64,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct CompactionState {
    previous: Option<TurnOutcome>,
    id: Option<String>,
    span: Option<String>,
    native_turn: bool,
    by_response: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Admission {
    request_id: String,
    input_id: Option<String>,
    idle: AgentStatus,
    seq: i64,
    native: bool,
    native_since: Option<i64>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Held {
    input_id: String,
    seq: i64,
    accepted: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Dispatch {
    carries: Vec<String>,
    seq: i64,
    ended: bool,
}
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct StatusState {
    core: AgentStatus,
    seq: Option<i64>,
    compaction: CompactionState,
    held: IndexMap<String, Held>,
    withdrawals: HashMap<String, String>,
    dispatches: HashMap<String, Dispatch>,
    admission: Option<Admission>,
    // An input can start a native turn of its own without a prompt request
    // (for example a steer that missed the preceding turn). Keep the identity
    // private, since the public status describes only the prompt reservation.
    #[serde(default)]
    native_owner: Option<(i64, String)>,
    #[serde(alias = "last_root_at")]
    last_at: i64,
    #[serde(default)]
    foreign: bool,
}
fn track_stop(stop: &mut Option<TurnStop>, record: &Record) {
    match record {
        Record::Request {
            direction: RequestDirection::ToRuntime,
            body: RequestBody::Dispose,
            ..
        } => stop.get_or_insert_default().aborted_on_exit = true,
        Record::Request {
            direction: RequestDirection::ToRuntime,
            id,
            body: RequestBody::Abort,
        } => stop
            .get_or_insert_default()
            .pending_abort_ids
            .push(id.clone()),
        Record::Response { request_id, body }
            if matches!(
                body,
                ResponseBody::Accepted { .. } | ResponseBody::Rejected { .. }
            ) =>
        {
            if let Some(s) = stop
                && s.pending_abort_ids.contains(request_id)
            {
                s.pending_abort_ids.retain(|id| id != request_id);
                s.aborted_on_exit |= matches!(body, ResponseBody::Accepted { .. });
                if s.pending_abort_ids.is_empty() && !s.aborted_on_exit {
                    *stop = None
                }
            }
        }
        _ => {}
    }
}
impl StatusState {
    pub fn value(&self) -> AgentStatus {
        if !self.core.is_running() && self.core.released != Some(true) {
            if let Some(a) = &self.admission
                && a.native
                && !self.foreign
            {
                return AgentStatus::running(
                    a.seq,
                    self.last_at,
                    Some(a.request_id.clone()),
                    a.input_id.clone(),
                );
            }
            if let Some(held) = self.held.values().find(|h| h.accepted) {
                return AgentStatus::running(held.seq, self.last_at, None, None);
            }
        }
        self.core.clone()
    }
    pub fn query(&self) -> QueryResult<AgentStatus> {
        QueryResult {
            value: self.value(),
            seq: self.seq.unwrap_or(-1),
        }
    }
    fn reset_compaction(&mut self) {
        self.core = AgentStatus {
            last_turn_outcome: self.compaction.previous.take(),
            ..AgentStatus::default()
        };
        self.compaction = CompactionState::default();
    }
    pub fn observe(&mut self, r: &RawEvent, session: Option<&str>) {
        self.seq = Some(r.seq);
        if self.core.released == Some(true) {
            return;
        }
        let at = r.received_at;
        // Child activity advances the clock. Only the root can assert the
        // pending native reservation over an otherwise idle status.
        self.last_at = at;
        self.foreign = !r.agent_path.is_empty() || session.is_some_and(|s| s != r.session_id);
        if self.foreign {
            if self.core.is_running() {
                self.core.last_event_at = Some(at)
            }
            return;
        }
        let active = self.core.is_running();
        if let Some(p) = &mut self.core.pending_prompt
            && (!active
                || self.core.input_id.as_ref() == Some(&p.input_id)
                || matches!(r.request(), Some(RequestBody::Dispose))
                || p.stop.as_ref().is_some_and(|s| {
                    s.pending_abort_ids
                        .iter()
                        .any(|id| Some(id.as_str()) == r.request_id())
                }))
        {
            track_stop(&mut p.stop, &r.record)
        }
        if active {
            track_stop(&mut self.core.stop, &r.record)
        }
        match &r.record {
            Record::Request {
                id,
                body,
                direction: RequestDirection::ToRuntime,
            } => match body {
                RequestBody::Queue(i) => {
                    self.held.insert(
                        id.clone(),
                        Held {
                            input_id: i.input_id.clone().unwrap_or_else(|| id.clone()),
                            seq: r.seq,
                            accepted: false,
                        },
                    );
                }
                RequestBody::Withdraw { input_id } => {
                    self.withdrawals.insert(id.clone(), input_id.clone());
                }
                RequestBody::Dispose => self.clear_queue(),
                RequestBody::Compact { settled_by } if !self.core.busy() => {
                    self.compaction = CompactionState {
                        previous: self.core.last_turn_outcome.clone(),
                        by_response: settled_by.is_some(),
                        ..Default::default()
                    };
                    self.core = AgentStatus {
                        phase: Some(RunningPhase::Compacting),
                        compaction: Some(ActiveCompaction {
                            request_id: id.clone(),
                            started: None,
                        }),
                        ..AgentStatus::running(r.seq, at, Some(id.clone()), None)
                    }
                }
                RequestBody::Prompt(i) => {
                    let dispatch = self.held.values().any(|h| i.carries.contains(&h.input_id));
                    if dispatch {
                        self.dispatches.insert(
                            id.clone(),
                            Dispatch {
                                carries: i.carries.clone(),
                                seq: r.seq,
                                ended: false,
                            },
                        );
                    }
                    let overtaking = !self.admission.as_ref().is_some_and(|a| a.native)
                        && self.held.values().any(|h| h.accepted)
                        && !self
                            .held
                            .values()
                            .any(|h| h.accepted && i.carries.contains(&h.input_id));
                    if !self.core.busy() {
                        self.admission = Some(Admission {
                            request_id: id.clone(),
                            input_id: i.input_id.clone(),
                            seq: r.seq,
                            idle: self.core.clone(),
                            native: i.admission.is_some(),
                            native_since: None,
                        });
                        if !overtaking {
                            let input_id = i
                                .input_id
                                .clone()
                                .or_else(|| (i.carries.len() == 1).then(|| i.carries[0].clone()));
                            self.core = AgentStatus::running(r.seq, at, Some(id.clone()), input_id);
                        }
                    }
                }
                _ => {}
            },
            Record::Request { .. } => {}
            Record::Response { request_id, body } => {
                let accepted = matches!(body, ResponseBody::Accepted { .. });
                if matches!(
                    body,
                    ResponseBody::Accepted {
                        queued: Some(_),
                        ..
                    }
                ) {
                    if let Some(h) = self.held.get_mut(request_id) {
                        h.accepted = true
                    }
                } else {
                    self.held.shift_remove(request_id);
                }
                if let Some(input) = self.withdrawals.remove(request_id)
                    && accepted
                {
                    self.held.retain(|_, h| h.input_id != input);
                    if self
                        .core
                        .pending_prompt
                        .as_ref()
                        .is_some_and(|p| p.input_id == input)
                    {
                        if self.core.input_id.as_ref() == Some(&input) {
                            self.core = Default::default()
                        } else {
                            self.core.pending_prompt = None
                        }
                    }
                }
                if let Some(d) = self.dispatches.remove(request_id)
                    && accepted
                {
                    self.held.retain(|_, h| !d.carries.contains(&h.input_id));
                    if !d.ended
                        && self.core.pending_prompt.is_none()
                        && self.core.compaction.is_none()
                    {
                        if !self.core.is_running() {
                            self.core = AgentStatus::running(d.seq, at, None, None)
                        }
                        self.core.request_id = Some(request_id.clone());
                        if d.carries.len() == 1 {
                            self.core.input_id = Some(d.carries[0].clone())
                        }
                        self.core.last_event_at = Some(at)
                    }
                }
                let matching = self.core.request_id.as_ref() == Some(request_id);
                let admitting = self
                    .admission
                    .as_ref()
                    .is_some_and(|a| a.request_id == *request_id);
                match body {
                    ResponseBody::Accepted { .. } => {
                        if admitting && self.admission.as_ref().is_some_and(|a| a.native) {
                            self.admission = None
                        }
                        if matching && self.core.compaction.is_some() && r.span_id.is_some() {
                            self.compaction.span = r.span_id.clone();
                            self.compaction.native_turn = true
                        }
                    }
                    ResponseBody::Rejected { .. } => {
                        if admitting && self.admission.as_ref().is_some_and(|a| a.native) {
                            self.release_admission(at)
                        } else if matching {
                            self.reset_compaction()
                        }
                        if admitting {
                            self.admission = None
                        }
                    }
                    ResponseBody::Exited { .. } | ResponseBody::Released { .. } => {
                        let released = matches!(body, ResponseBody::Released { .. });
                        let stopped = if active {
                            self.core.stop.as_ref()
                        } else {
                            self.core
                                .pending_prompt
                                .as_ref()
                                .and_then(|p| p.stop.as_ref())
                        }
                        .is_some_and(|s| s.aborted_on_exit);
                        let activity = if released && !self.core.busy() {
                            self.core.activity.take()
                        } else {
                            None
                        };
                        let last = if active || (released && self.core.pending_prompt.is_some()) {
                            Some(if stopped {
                                TurnOutcome::Aborted
                            } else if let ResponseBody::Exited { reason, .. } = body {
                                TurnOutcome::failed(
                                    FailureClass::RuntimeExited,
                                    reason.as_deref().unwrap_or("runtime exited"),
                                )
                            } else {
                                TurnOutcome::failed(
                                    FailureClass::Unknown,
                                    "session released; native work may continue",
                                )
                            })
                        } else {
                            self.core.last_turn_outcome.take()
                        };
                        self.clear_queue();
                        self.admission = None;
                        self.core = AgentStatus {
                            last_turn_outcome: last,
                            released: released.then_some(true),
                            activity,
                            ..Default::default()
                        };
                    }
                    _ => {}
                }
            }
            Record::Frame { body } => {
                if self.compaction.by_response
                    && self.core.compaction.is_some()
                    && self.core.request_id == body.response_to
                {
                    self.reset_compaction();
                    return;
                }
                if body.events.is_empty() && active {
                    self.core.last_event_at = Some(at)
                }
                if let Some(a) = &mut self.admission
                    && body.events.iter().any(|event| {
                        matches!(
                            event,
                            EventBody::TurnActive { .. }
                                | EventBody::TextDelta { .. }
                                | EventBody::Reasoning { .. }
                                | EventBody::ToolCallStarted { .. }
                                | EventBody::Retry { .. }
                        )
                    })
                {
                    if !self.core.is_running() {
                        a.native_since = Some(r.seq)
                    }
                    a.native_since.get_or_insert(r.seq);
                }
                for event in &body.events {
                    self.reduce_event(r, event);
                }
                // Some runtimes acknowledge an interrupt by returning the
                // exact input, with no turn end. This is stronger evidence
                // than speculative text received before input acceptance.
                if self.core.is_running()
                    && self.core.stop.is_some()
                    && body
                        .events
                        .iter()
                        .any(|event| self.interrupted_owner(event))
                {
                    self.core = AgentStatus {
                        pending_prompt: self.core.pending_prompt.take(),
                        ..Default::default()
                    };
                    self.native_owner = None;
                }
                // Settle the reservation after the entire frame. An independent
                // native turn or a different prompt may already own the slot.
                if let Some(a) = &self.admission {
                    if body.events.iter().any(|e| match e {
                        EventBody::InputHandled { request_id, .. }
                        | EventBody::InputDropped {
                            request_id: Some(request_id),
                            ..
                        } => *request_id == a.request_id,
                        _ => false,
                    }) {
                        self.release_admission(at);
                    } else if a.native
                        && body.response_to.as_ref() == Some(&a.request_id)
                        && body
                            .events
                            .iter()
                            .any(|e| matches!(e, EventBody::TurnActive { .. }))
                    {
                        self.admission = None;
                    }
                }
                if self.admission.is_none() && self.core.is_running()
                    && body.events.iter().any(|e| matches!(e, EventBody::InputDropped { request_id: Some(id), .. } if self.core.request_id.as_ref()==Some(id))) {
                    self.core = AgentStatus { pending_prompt:self.core.pending_prompt.take(), ..Default::default() }
                }
            }
        }
        if !self.core.is_running() && self.admission.as_ref().is_some_and(|a| !a.native) {
            self.admission = None
        }
    }
    fn interrupted_owner(&self, event: &EventBody) -> bool {
        let EventBody::InputDropped {
            request_id: Some(request),
            input_id: Some(input),
            reason: InputDrop::TurnInterrupted,
            ..
        } = event
        else {
            return false;
        };
        let s = &self.core;
        (s.request_id.as_ref() == Some(request) && s.input_id.as_ref() == Some(input))
            || (s.request_id.is_none()
                && self
                    .native_owner
                    .as_ref()
                    .is_some_and(|(seq, owner)| Some(*seq) == s.since_seq && owner == input))
    }
    fn clear_queue(&mut self) {
        self.held.clear();
        self.dispatches.clear();
        self.withdrawals.clear()
    }
    fn release_admission(&mut self, at: i64) {
        if let Some(a) = self.admission.take()
            && self.core.request_id.as_ref() == Some(&a.request_id)
        {
            if let Some(seq) = a.native_since {
                self.core.request_id = None;
                self.core.input_id = None;
                self.core.since_seq = Some(seq);
                self.core.last_event_at = Some(at)
            } else {
                self.core = a.idle
            }
        }
    }
    fn reduce_event(&mut self, r: &RawEvent, event: &EventBody) {
        use EventBody as E;
        use RunningPhase as P;
        let at = r.received_at;
        let s = &mut self.core;
        match event {
            E::TurnActive { input_id } => {
                if let Some(c) = &s.compaction {
                    if input_id.as_ref() == Some(&c.request_id) {
                        self.compaction.native_turn = true;
                        s.last_event_at = Some(at)
                    }
                } else if let Some(p) = &s.pending_prompt
                    && input_id.as_ref() == Some(&p.input_id)
                {
                    *s = AgentStatus::resume_pending(p.clone(), at, false)
                } else if !s.is_running()
                    || s.pending_prompt
                        .as_ref()
                        .is_some_and(|p| Some(&p.input_id) == s.input_id.as_ref())
                {
                    self.native_owner = input_id.clone().map(|id| (r.seq, id));
                    *s = AgentStatus {
                        pending_prompt: s.pending_prompt.take(),
                        ..AgentStatus::running(r.seq, at, None, None)
                    }
                } else {
                    s.last_event_at = Some(at)
                }
            }
            E::InputQueued { input_id } => {
                if s.compaction
                    .as_ref()
                    .is_none_or(|c| c.request_id != *input_id)
                {
                    let own = s.is_running() && s.input_id.as_ref() == Some(input_id);
                    s.pending_prompt = Some(PendingPrompt {
                        input_id: input_id.clone(),
                        since_seq: if own {
                            s.since_seq.unwrap_or(r.seq)
                        } else {
                            r.seq
                        },
                        request_id: if own { s.request_id.clone() } else { None },
                        stop: if own { s.stop.clone() } else { None },
                    })
                }
                if s.is_running() {
                    s.last_event_at = Some(at)
                }
            }
            E::InputHandled { request_id, .. } => self.disposition(Some(request_id), None),
            E::InputDropped {
                request_id,
                input_id,
                ..
            } => self.disposition(request_id.as_ref(), input_id.as_ref()),
            E::Reasoning { .. } => s.content(at, Some(P::Thinking)),
            E::TextDelta { .. } => s.content(at, Some(P::Responding)),
            E::ToolCallStarted { tool, call_id, .. } => s.content(
                at,
                Some(P::Tool {
                    tool: tool.clone(),
                    call_id: call_id.clone(),
                    writing: None,
                }),
            ),
            E::ToolCallEnded { .. } | E::Retry { .. } => s.content(at, Some(P::WaitingModel)),
            E::ToolCallInput { call_id, .. } | E::ToolCallInputDelta { call_id, .. } => {
                if let Some(P::Tool {
                    call_id: id,
                    writing,
                    ..
                }) = &mut s.phase
                    && id == call_id
                {
                    *writing = matches!(event, E::ToolCallInputDelta { .. }).then_some(true)
                }
                s.content(at, None)
            }
            E::ToolCallProgress { .. } => s.content(at, None),
            E::TaskStarted { .. } | E::TaskUpdated { .. } | E::TaskEnded { .. } => {
                if s.is_running() {
                    s.last_event_at = Some(at)
                }
            }
            E::CompactionStarted {
                compaction_id,
                trigger,
            } => {
                let c = &mut self.compaction;
                if s.compaction.is_some()
                    && ((c.id.is_some() && c.id != *compaction_id)
                        || (c.span.is_some() && c.span != r.span_id))
                {
                    return;
                }
                if let Some(active) = &mut s.compaction
                    && (trigger.as_deref() == Some("manual")
                        || (trigger.is_none() && (c.native_turn || r.span_id.is_some())))
                {
                    active.started = Some(true);
                    c.id = compaction_id.clone();
                    if let Some(span) = &r.span_id {
                        c.native_turn = true;
                        c.span = Some(span.clone())
                    }
                    s.last_event_at = Some(at)
                } else {
                    s.content(at, Some(P::Compacting))
                }
            }
            E::CompactionEnded {
                compaction_id,
                trigger,
                request_id,
                ..
            } => {
                let c = &self.compaction;
                if c.by_response {
                    return;
                }
                if let Some(a) = &s.compaction {
                    if trigger.as_deref().is_some_and(|t| t != "manual")
                        || (c.id.is_some() && c.id != *compaction_id)
                    {
                        return;
                    }
                    if let Some(id) = request_id {
                        if id == &a.request_id {
                            self.reset_compaction()
                        }
                        return;
                    }
                    if !c.native_turn {
                        if a.started == Some(true) {
                            self.reset_compaction()
                        }
                        return;
                    }
                }
                s.content(at, Some(P::WaitingModel))
            }
            E::TurnEnded {
                outcome, input_id, ..
            } => {
                for d in self.dispatches.values_mut() {
                    if input_id.as_ref().is_none_or(|id| d.carries.contains(id)) {
                        d.ended = true
                    }
                }
                if let Some(c) = &s.compaction
                    && (self.compaction.by_response
                        || !self.compaction.native_turn
                        || input_id.as_ref().is_some_and(|id| *id != c.request_id)
                        || (self.compaction.span.is_some() && self.compaction.span != r.span_id))
                {
                    return;
                }
                self.compaction = Default::default();
                self.native_owner = None;
                *s = if let Some(p) = s.pending_prompt.take() {
                    AgentStatus::resume_pending(p, at, true)
                } else {
                    AgentStatus {
                        last_turn_outcome: Some(outcome.clone()),
                        activity: s.activity.take(),
                        ..Default::default()
                    }
                }
            }
            _ => {}
        }
    }
    fn disposition(&mut self, req: Option<&String>, input: Option<&String>) {
        if let Some(req) = req {
            self.held.shift_remove(req);
            if let Some(d) = self.dispatches.remove(req) {
                self.held.retain(|_, h| !d.carries.contains(&h.input_id))
            }
            return;
        }
        if let Some(input) = input {
            self.held.retain(|_, h| h.input_id != *input);
            self.dispatches.retain(|_, d| !d.carries.contains(input));
        }
        if self.core.is_running() && self.core.compaction.as_ref().map(|c| &c.request_id) == input {
            self.reset_compaction()
        } else if self.core.is_running() && self.core.input_id.as_ref() == input {
            self.core = Default::default()
        } else if self.core.pending_prompt.as_ref().map(|p| &p.input_id) == input {
            self.core.pending_prompt = None
        }
    }
}
pub fn status_of<R: AsRef<RawEvent>>(
    records: &[R],
    session: Option<&str>,
) -> QueryResult<AgentStatus> {
    let mut state = StatusState::default();
    for r in records {
        state.observe(r.as_ref(), session)
    }
    state.query()
}
impl StatusState {
    // Include admissions still loading images or waiting for a native reply.
    pub(crate) fn has_queued_input(&self) -> bool {
        !self.held.is_empty()
    }
    pub(crate) fn native_busy(&self) -> bool {
        self.core.busy() || self.admission.as_ref().is_some_and(|a| a.native)
    }
}
