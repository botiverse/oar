//! Conversation identity survives resume when supplied by the host. Request
//! IDs and sequence cursors are scoped to a single open stream.
use crate::*;
use indexmap::{IndexMap, IndexSet};
use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;
use std::{collections::HashMap, sync::Arc};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttemptState {
    Pending,
    Accepted,
    Rejected,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryState {
    Pending,
    Accepted,
    Rejected,
    Withdrawn,
    Dropped,
    Untracked,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DropReason {
    TurnInterrupted,
    RuntimeExited,
    RuntimeRefused,
    NeverSent,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InputTurnState {
    Queued,
    Active,
}

#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputAttempt {
    pub request: RecordRef,
    pub stream_id: String,
    pub response: Option<RecordRef>,
    pub state: AttemptState,
    pub reason: Option<String>,
    pub disposition: Option<InputDisposition>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputDisposition {
    pub kind: String,
    pub request_id: String,
    pub seq: i64,
    pub stream_id: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputTurn {
    pub state: InputTurnState,
    pub seq: i64,
    pub stream_id: String,
}
#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationInput {
    pub id: String,
    #[serde(flatten)]
    pub content: Input,
    pub state: DeliveryState,
    pub reason: Option<DropReason>,
    pub attempts: Vec<InputAttempt>,
    pub turn: Option<InputTurn>,
    pub disposition: Option<InputDisposition>,
    pub observations: Vec<Event>,
}
impl ConversationInput {
    fn new(id: String, content: Input) -> Self {
        Self {
            id,
            content,
            state: DeliveryState::Untracked,
            reason: None,
            attempts: vec![],
            turn: None,
            disposition: None,
            observations: vec![],
        }
    }
    fn reduce(&mut self, drop: Option<(usize, DropReason)>) {
        if drop.is_some() {
            self.turn = None;
        }
        let withdrawn = self
            .attempts
            .iter()
            .rposition(|a| {
                matches!(a.request.request(), Some(RequestBody::Withdraw { .. }))
                    && a.state == AttemptState::Accepted
            })
            .map_or(0, |i| i + 1);
        let cut = withdrawn.max(drop.map_or(0, |d| d.0));
        self.reason = None;
        let mut last = None;
        for a in self
            .attempts
            .iter()
            .skip(cut)
            .filter(|a| !matches!(a.request.request(), Some(RequestBody::Withdraw { .. })))
        {
            if a.state == AttemptState::Accepted {
                self.state = DeliveryState::Accepted;
                return;
            }
            last = Some(&a.state);
        }
        self.state = match last {
            Some(AttemptState::Rejected) => DeliveryState::Rejected,
            Some(_) => DeliveryState::Pending,
            None => {
                if let Some((n, reason)) = drop
                    && withdrawn <= n
                {
                    self.reason = Some(reason);
                    self.turn = None;
                    DeliveryState::Dropped
                } else if withdrawn > 0 {
                    DeliveryState::Withdrawn
                } else {
                    DeliveryState::Pending
                }
            }
        };
    }
    pub fn is_held(&self) -> bool {
        self.state != DeliveryState::Dropped && self.held_attempt().is_some()
    }
    fn held_attempt(&self) -> Option<usize> {
        if self.disposition.is_some() {
            return None;
        }
        let index = self.attempts.iter().rposition(is_adapter_held)?;
        // Dispatch is an observed attempt, even when its reply was negative.
        // Only a queue entry with no such attempt can be "never_sent".
        let sent = self.attempts.iter().skip(index + 1).any(|a| {
            matches!(a.request.request(), Some(RequestBody::Prompt(_)))
                || (a.state == AttemptState::Accepted
                    && matches!(a.request.request(), Some(RequestBody::Withdraw { .. })))
        });
        (!sent).then_some(index)
    }
    fn carryable(&self) -> bool {
        let latest = self.attempts.last();
        let owner = self
            .attempts
            .iter()
            .rev()
            .find(|a| a.state == AttemptState::Accepted);
        matches!(
            self.state,
            DeliveryState::Pending | DeliveryState::Accepted | DeliveryState::Rejected
        ) && owner.is_some_and(is_adapter_held)
            || self.state == DeliveryState::Withdrawn
                && latest.is_some_and(|a| {
                    a.state == AttemptState::Accepted
                        && matches!(a.request.request(), Some(RequestBody::Withdraw { .. }))
                })
    }
    pub(crate) fn awaits_echo(&self, observed: bool) -> bool {
        if self.disposition.is_some()
            || matches!(
                self.state,
                DeliveryState::Rejected | DeliveryState::Withdrawn | DeliveryState::Dropped
            )
        {
            return false;
        }
        if let Some(turn) = &self.turn {
            return turn.state == InputTurnState::Queued;
        }
        observed
            && self.observations.is_empty()
            && !self.attempts.iter().any(|a| {
                a.state != AttemptState::Rejected
                    && matches!(a.request.request(), Some(RequestBody::Prompt(_)))
            })
    }
}
fn is_adapter_held(a: &InputAttempt) -> bool {
    a.state == AttemptState::Accepted
        && matches!(a.request.request(), Some(RequestBody::Queue(_)))
        && matches!(
            a.response.as_ref().and_then(|r| r.response()),
            Some(ResponseBody::Accepted {
                queued: Some(_),
                ..
            })
        )
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ConversationUpdate {
    Input { input: Arc<ConversationInput> },
    Event { event: Box<Event> },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ConversationState {
    pub inputs: IndexMap<String, ConversationInput>,
    pub cursors: HashMap<String, i64>,
    pub updates: Vec<ConversationUpdate>,
    // The drop boundary outlives the current delivery state. A new attempt
    // cannot revive the old one when its answer arrives after a checkpoint.
    #[serde(default)]
    drops: HashMap<String, (usize, DropReason)>,
    requests: HashMap<String, Vec<String>>,
    actions: HashMap<String, EventsReader>,
    dispose: IndexSet<String>,
}
pub fn input_identity(session: &str, path: &[String], id: &str, stream: Option<&str>) -> String {
    let base = serde_json::to_string(&(session, path, id)).expect("string identity");
    if let Some(stream) = stream {
        serde_json::to_string(&(stream, base)).expect("stream identity")
    } else {
        base
    }
}
impl ConversationState {
    pub fn get(&self, session: &str, path: &[String], id: &str) -> Option<&ConversationInput> {
        self.inputs.get(&input_identity(session, path, id, None))
    }
    pub(crate) fn unsent_request<'a>(&self, input: &'a ConversationInput) -> Option<&'a str> {
        let &(attempts, DropReason::NeverSent) = self.drops.get(&input.id)? else {
            return None;
        };
        input
            .attempts
            .get(attempts.checked_sub(1)?)?
            .request
            .request_id()
    }
    pub(crate) fn carry(
        &self,
        session: &str,
        path: &[String],
        id: &str,
        stream: &str,
    ) -> Option<&ConversationInput> {
        self.get(session, path, id).or_else(|| {
            self.inputs
                .get(&input_identity(session, path, id, Some(stream)))
        })
    }
    pub fn invalid_carry<'a>(
        &self,
        session: &str,
        path: &[String],
        input: &'a Input,
        stream: &str,
    ) -> Option<&'a str> {
        input
            .carries
            .iter()
            .find(|id| {
                input.input_id.as_ref() == Some(*id)
                    || !self
                        .carry(session, path, id, stream)
                        .is_some_and(ConversationInput::carryable)
            })
            .map(String::as_str)
    }
    fn publish(&mut self, key: &str) {
        if let Some(input) = self.inputs.get(key) {
            self.updates.push(ConversationUpdate::Input {
                input: Arc::new(input.clone()),
            })
        }
    }
    fn related(&self, operation: &str) -> Vec<String> {
        self.requests.get(operation).cloned().unwrap_or_default()
    }
    fn publish_drop(&mut self, key: &str, attempts: usize, reason: DropReason) {
        if self.drops.get(key).is_some_and(|d| d.0 > attempts) {
            return;
        }
        if let Some(input) = self.inputs.get_mut(key) {
            self.drops.insert(key.into(), (attempts, reason));
            input.reduce(Some((attempts, reason)));
            self.publish(key);
        }
    }
    pub fn observe(&mut self, r: &RawEvent, stream: &str) {
        self.updates.clear();
        if r.seq <= self.cursors.get(stream).copied().unwrap_or(-1) {
            return;
        }
        self.cursors.insert(stream.into(), r.seq);
        let key = |id: &str| input_identity(&r.session_id, &r.agent_path, id, None);
        let op = |id: &str| input_identity(&r.session_id, &r.agent_path, id, Some(stream));
        let events = self.actions.entry(op("")).or_default().read(r);
        let mut handled = false;
        match &r.record {
            Record::Request {
                id,
                direction: RequestDirection::ToRuntime,
                body,
            } => {
                if matches!(body, RequestBody::Dispose) {
                    self.dispose.insert(op(id));
                }
                let mut targets = vec![];
                if let Some(i) = body.input() {
                    let identity = i.input_id.as_deref().map(key).unwrap_or_else(|| op(id));
                    if self
                        .invalid_carry(&r.session_id, &r.agent_path, i, stream)
                        .is_none()
                    {
                        for carried in &i.carries {
                            if let Some(v) =
                                self.carry(&r.session_id, &r.agent_path, carried, stream)
                                && v.id != identity
                                && !targets.contains(&v.id)
                            {
                                targets.push(v.id.clone())
                            }
                        }
                    }
                    let input = self
                        .inputs
                        .entry(identity.clone())
                        .or_insert_with(|| ConversationInput::new(identity.clone(), i.clone()));
                    input.content = i.clone();
                    input.content.admission = None;
                    targets.push(identity);
                } else if let RequestBody::Withdraw { input_id } = body
                    && let Some(target) = self.inputs.get(&key(input_id))
                    && !target.attempts.is_empty()
                {
                    targets.push(target.id.clone())
                }
                if !targets.is_empty() {
                    let request = Arc::new(r.clone());
                    for target in &targets {
                        if let Some(value) = self.inputs.get_mut(target) {
                            if body.input().is_some() {
                                value.turn = None;
                                value.disposition = None
                            }
                            value.attempts.push(InputAttempt {
                                request: request.clone(),
                                stream_id: stream.into(),
                                response: None,
                                state: AttemptState::Pending,
                                reason: None,
                                disposition: None,
                            });
                            value.reduce(self.drops.get(target).copied());
                        }
                        self.publish(target)
                    }
                    // The dispatch is published after its carried attempts. Its
                    // reply targets the aggregate first, followed by its inputs.
                    targets.rotate_right(1);
                    self.requests.insert(op(id), targets);
                    handled = true;
                }
            }
            Record::Response { request_id, body } => {
                if matches!(
                    body,
                    ResponseBody::Accepted { .. } | ResponseBody::Rejected { .. }
                ) {
                    for target in self.related(&op(request_id)) {
                        if let Some(input) = self.inputs.get_mut(&target)
                            && let Some(a) = input.attempts.iter_mut().find(|a| {
                                a.stream_id == stream && a.request.request_id() == Some(request_id)
                            })
                        {
                            a.response = Some(Arc::new(r.clone()));
                            a.state = if let ResponseBody::Rejected { reason, .. } = body {
                                a.reason = Some(reason.clone());
                                AttemptState::Rejected
                            } else {
                                AttemptState::Accepted
                            };
                            input.reduce(self.drops.get(&target).copied());
                            self.publish(&target);
                            handled = true
                        }
                    }
                }
                if matches!(
                    body,
                    ResponseBody::Exited { .. } | ResponseBody::Released { .. }
                ) || (matches!(body, ResponseBody::Accepted { .. })
                    && self.dispose.shift_remove(&op(request_id)))
                {
                    let in_scope = |a: &InputAttempt| {
                        a.stream_id == stream
                            && a.request.session_id == r.session_id
                            && a.request.agent_path.starts_with(&r.agent_path)
                    };
                    let held = self
                        .inputs
                        .iter()
                        .filter_map(|(id, input)| {
                            let index = input.held_attempt()?;
                            (in_scope(&input.attempts[index])
                                && self.drops.get(id).is_none_or(|d| d.0 <= index))
                            .then(|| (id.clone(), index + 1))
                        })
                        .collect::<Vec<_>>();
                    for (id, n) in held {
                        self.publish_drop(&id, n, DropReason::NeverSent);
                    }
                    if matches!(body, ResponseBody::Exited { .. }) {
                        let observed = self.inputs.values().any(|i| !i.observations.is_empty());
                        let waiting = self
                            .inputs
                            .iter()
                            .filter(|(_, i)| {
                                i.attempts.last().is_some_and(in_scope) && i.awaits_echo(observed)
                            })
                            .map(|(id, i)| (id.clone(), i.attempts.len()))
                            .collect::<Vec<_>>();
                        for (id, n) in waiting {
                            self.publish_drop(&id, n, DropReason::RuntimeExited);
                        }
                    }
                }
            }
            _ => {}
        }
        if !handled {
            for event in events {
                self.observe_event(event, stream);
            }
        }
        // Run this pass once. A propagated update is not another dispatch.
        let count = self.updates.len();
        for i in 0..count {
            if let ConversationUpdate::Input { input } = &self.updates[i]
                && !input.content.carries.is_empty()
            {
                self.propagate(input.clone());
            }
        }
    }
    fn observe_event(&mut self, event: Event, stream: &str) {
        let key = |id: &str| input_identity(&event.session_id, &event.agent_path, id, None);
        let target = |id: &str| {
            let op = input_identity(&event.session_id, &event.agent_path, id, Some(stream));
            self.requests.get(&op).and_then(|v| v.first()).cloned()
        };
        match &event.body {
            EventBody::InputQueued { input_id }
            | EventBody::TurnActive {
                input_id: Some(input_id),
            } => {
                let queued = matches!(event.body, EventBody::InputQueued { .. });
                let id = key(input_id);
                if let Some(input) = self.inputs.get_mut(&id)
                    && (queued
                        || input.turn.as_ref().is_some_and(|t| {
                            t.stream_id == stream && t.state == InputTurnState::Queued
                        }))
                {
                    input.turn = Some(InputTurn {
                        state: if queued {
                            InputTurnState::Queued
                        } else {
                            InputTurnState::Active
                        },
                        seq: event.seq,
                        stream_id: stream.into(),
                    });
                    self.publish(&id);
                }
            }
            EventBody::InputDropped {
                request_id,
                input_id,
                reason,
                ..
            } => {
                let id = match request_id {
                    Some(req) => target(req),
                    None => input_id.as_deref().map(key),
                };
                if let Some(id) = id
                    && let Some(input) = self.inputs.get(&id)
                {
                    let n = match request_id {
                        Some(req) => input
                            .attempts
                            .iter()
                            .position(|a| {
                                a.stream_id == stream && a.request.request_id() == Some(req)
                            })
                            .map(|n| n + 1),
                        None => Some(input.attempts.len()),
                    };
                    if let Some(n) = n {
                        self.publish_drop(
                            &id,
                            n,
                            match reason {
                                InputDrop::RuntimeRefused => DropReason::RuntimeRefused,
                                InputDrop::TurnInterrupted => DropReason::TurnInterrupted,
                            },
                        );
                        return;
                    }
                }
            }
            EventBody::InputHandled { request_id, .. } => {
                if let Some(id) = target(request_id)
                    && let Some(input) = self.inputs.get_mut(&id)
                    && let Some(n) = input.attempts.iter().position(|a| {
                        a.stream_id == stream && a.request.request_id() == Some(request_id)
                    })
                {
                    let disposition = InputDisposition {
                        kind: "handled".into(),
                        request_id: request_id.clone(),
                        seq: event.seq,
                        stream_id: stream.into(),
                    };
                    input.attempts[n].disposition = Some(disposition.clone());
                    if n + 1 == input.attempts.len() {
                        input.disposition = Some(disposition);
                        input.turn = None;
                    }
                    self.publish(&id);
                }
            }
            EventBody::UserMessage {
                input_id: Some(id),
                input,
                native_message_id,
                evidence,
                ..
            } => {
                let k = key(id);
                let item = self
                    .inputs
                    .entry(k.clone())
                    .or_insert_with(|| ConversationInput::new(k.clone(), Input::new(input).id(id)));
                if native_message_id.is_some() && item.observations.iter().any(|e| {
                    matches!(&e.body,EventBody::UserMessage{native_message_id:m,evidence:t,..} if m==native_message_id && evidence==t)
                }) {
                    return;
                }
                if self.drops.get(&k) == Some(&(item.attempts.len(), DropReason::RuntimeExited)) {
                    self.drops.remove(&k);
                    item.reduce(None);
                }
                item.observations.push(event);
                self.publish(&k);
                return;
            }
            _ => {}
        }
        self.updates.push(ConversationUpdate::Event {
            event: Box::new(event),
        });
    }
    fn propagate(&mut self, aggregate: Arc<ConversationInput>) {
        let Some(latest) = aggregate.attempts.last() else {
            return;
        };
        let r = &latest.request;
        for input_id in aggregate.content.carries.iter().collect::<IndexSet<_>>() {
            let Some(input) = self.carry(&r.session_id, &r.agent_path, input_id, &latest.stream_id)
            else {
                continue;
            };
            // A later delivery of the same logical input takes ownership.
            if input.id == aggregate.id
                || !input.attempts.last().is_some_and(|a| {
                    a.request.request_id() == r.request_id() && a.stream_id == latest.stream_id
                })
            {
                continue;
            }
            let key = input.id.clone();
            if let Some(reason) = aggregate.reason
                && aggregate.state == DeliveryState::Dropped
            {
                self.publish_drop(&key, input.attempts.len(), reason);
                continue;
            }
            let input = self.inputs.get_mut(&key).expect("carried input");
            if aggregate.state == DeliveryState::Accepted
                && !aggregate.observations.is_empty()
                && input.reason == Some(DropReason::RuntimeExited)
            {
                self.drops.remove(&key);
                input.reduce(None);
            } else if let Some(disposition) = &aggregate.disposition {
                input.turn = None;
                input.disposition = Some(disposition.clone());
                if let Some(attempt) = input.attempts.last_mut() {
                    attempt.disposition = Some(disposition.clone());
                }
            } else if let Some(turn) = &aggregate.turn {
                input.turn = Some(turn.clone());
            } else {
                continue;
            }
            self.publish(&key);
        }
    }
}
pub fn conversation_of<R: AsRef<RawEvent>>(records: &[R]) -> ConversationState {
    let mut conversation = ConversationState::default();
    for r in records {
        conversation.observe(r.as_ref(), "")
    }
    conversation
}
pub fn initial_conversation() -> ConversationState {
    ConversationState::default()
}
pub fn reduce_conversation(state: &mut ConversationState, r: &RawEvent, stream: &str) {
    state.observe(r, stream)
}
