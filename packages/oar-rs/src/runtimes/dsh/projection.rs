use super::*;
use std::collections::{HashMap, HashSet};

pub fn dsh_failure_class(e: &Value) -> FailureClass {
    use FailureClass::*;
    match key(e, "code") {
        "AUTH" | "INVALID_CREDENTIAL" => Auth,
        "ACCOUNT_QUOTA" | "QUOTA" => Quota,
        "RATE_LIMIT" => RateLimited,
        "CONTEXT_WINDOW_EXCEEDED" => InputTooLarge,
        "UNKNOWN_MODEL" | "NO_ADAPTER" => ModelUnavailable,
        "UNSUPPORTED_REASONING_EFFORT" | "INVALID_REQUEST" => InvalidRequest,
        "SERVER" => Provider,
        _ => e["status"]
            .as_u64()
            .and_then(|s| s.try_into().ok())
            .map_or(Unknown, failure_from_status),
    }
}
pub fn dsh_outcome(reason: &Value) -> TurnOutcome {
    match key(reason, "kind") {
        "completed" => TurnOutcome::completed(),
        "aborted" => TurnOutcome::Aborted,
        "error" => {
            let e = &reason["error"];
            let mut o = TurnOutcome::failed(
                dsh_failure_class(e),
                text(e, "message").unwrap_or_else(|| "DSH reported a failed turn".into()),
            );
            if let TurnOutcome::Failed { status, .. } = &mut o {
                *status = e["status"].as_u64().and_then(|n| n.try_into().ok())
            }
            o
        }
        "max-tokens" => TurnOutcome::failed(
            FailureClass::LimitReached,
            "DSH ended the turn at its output-token limit",
        ),
        "blocked" => TurnOutcome::failed(FailureClass::Unknown, "DSH reported the turn blocked"),
        "interrupted" => TurnOutcome::failed(
            FailureClass::RuntimeExited,
            "DSH closed a turn its earlier process never finished",
        ),
        _ => TurnOutcome::failed(
            FailureClass::Unknown,
            format!("DSH ended the turn with {}", reason["kind"]),
        ),
    }
}
pub fn dsh_goal(v: &Value, times: &Value) -> Option<GoalSnapshot> {
    Some(GoalSnapshot {
        objective: text(v, "objective")?,
        status: text(v, "phase")?,
        token_budget: None,
        tokens_used: None,
        time_used_seconds: None,
        created_at: times["createdAt"].as_f64().map(|t| t / 1000.),
        updated_at: times["updatedAt"].as_f64().map(|t| t / 1000.),
    })
}
fn goal(v: &Value, times: &Value) -> Option<E> {
    if v.is_null() {
        return Some(E::GoalChanged { goal: None });
    }
    Some(E::GoalChanged {
        goal: Some(dsh_goal(v, times)?),
    })
}
#[derive(Default)]
struct Fold {
    next_turn: Vec<Option<String>>,
    next_step: Vec<Option<String>>,
    tokens: TokenTotals,
    window: Option<i64>,
    model: Option<String>,
    effort: Option<Option<String>>,
}
impl Fold {
    fn route(&mut self, v: &Value, initial: bool, events: &mut Vec<E>) {
        let (p, m, e) = if initial {
            ("agentProvider", "agentModel", "agentReasoningEffort")
        } else {
            ("provider", "model", "reasoningEffort")
        };
        if (!initial || self.model.is_none())
            && let (Some(provider), Some(model)) = (first_string(v, &[p]), first_string(v, &[m]))
        {
            let model = format!("{provider}/{model}");
            if self.model.as_ref() != Some(&model) {
                self.model = Some(model.clone());
                events.push(E::Model { model })
            }
        }
        if (!initial || self.effort.is_none())
            && let Some(value) = v.get(e)
            && (value.as_str().is_some_and(|s| !s.is_empty()) || (!initial && value.is_null()))
        {
            let effort = text(v, e);
            if self.effort.as_ref() != Some(&effort) {
                self.effort = Some(effort.clone());
                events.push(E::Effort { effort })
            }
        }
    }
    fn usage(&mut self, u: &Value, committed: bool) -> Option<E> {
        let cache_read = u["cacheReadTokens"].as_i64();
        let cache_write = u["cacheWriteTokens"].as_i64();
        let t = TokenTotals {
            input: u["inputTokens"]
                .as_i64()?
                .saturating_add(cache_read.unwrap_or_default())
                .saturating_add(cache_write.unwrap_or_default()),
            output: u["outputTokens"].as_i64()?,
            cache_read,
            cache_write,
            reasoning: u["reasoningTokens"].as_i64(),
        };
        if !committed && t.input == 0 && t.output == 0 {
            return None;
        }
        self.tokens = self.tokens + t;
        let c = u["totalTokens"]
            .as_i64()
            .filter(|_| committed)
            .map(|n| context(Some(n), self.window));
        Some(E::Usage {
            usage: UsageReport {
                tokens: Some(self.tokens),
                context: c,
                ..Default::default()
            },
        })
    }
    fn splice(&mut self, v: &Value, cause: &str, events: &mut Vec<E>) {
        let turn = v["target"] != "next-step";
        let items = if turn {
            &mut self.next_turn
        } else {
            &mut self.next_step
        };
        let start = (v["start"].as_u64().unwrap_or_default() as usize).min(items.len());
        let end = start
            .saturating_add(v["removedCount"].as_u64().unwrap_or_default() as usize)
            .min(items.len());
        let added: Vec<_> = list(&v["inserted"]).iter().map(|m| text(m, "id")).collect();
        let behind = turn && !items.is_empty() && cause == "prompt";
        let removed: Vec<_> = items.splice(start..end, added.clone()).flatten().collect();
        if v["outcome"] == "canceled" {
            if cause != "withdraw" {
                events.extend(removed.into_iter().map(|id| E::InputDropped {
                    input_id: Some(id),
                    request_id: None,
                    reason: InputDrop::TurnInterrupted,
                    failure: None,
                    message: None,
                }))
            }
        } else if turn {
            events.extend(
                removed
                    .into_iter()
                    .map(|id| E::TurnActive { input_id: Some(id) }),
            );
            if behind {
                events.extend(
                    added
                        .into_iter()
                        .flatten()
                        .map(|input_id| E::InputQueued { input_id }),
                )
            }
        }
    }
}
#[derive(Default)]
pub(super) struct Live {
    pub compact: Option<String>,
    pub started: bool,
    pub turn: u64,
    pub queued: usize,
    pub active: bool,
    pub file: Option<String>,
}
pub struct DshProjection {
    root: String,
    sessions: HashMap<String, Fold>,
    links: HashSet<(String, String)>,
    pub(super) live: Arc<Mutex<Live>>,
}
impl DshProjection {
    pub fn new(id: impl Into<String>) -> Self {
        Self {
            root: id.into(),
            sessions: Default::default(),
            links: Default::default(),
            live: Default::default(),
        }
    }
    pub fn fold(&mut self, message: Value) -> (FrameBody, RecordAt) {
        let mut p = Packet::new(key(&message, "type").to_owned(), message);
        let events = self.project(&mut p);
        (FrameBody::new(p.method, p.native, events), p.at)
    }
    fn session_event(&mut self, id: &str, event: &Value, cause: &str, events: &mut Vec<E>) {
        let d = &event["data"];
        let s = self.sessions.entry(id.into()).or_default();
        let ty = key(event, "type");
        let root = id == self.root;
        match ty {
            "goal/change" if d["version"] == 1 => {
                if d["operation"] == "clear" && d["cleared"]["id"].is_string() {
                    events.push(E::GoalChanged { goal: None })
                } else if let Some(g) = d.get("goal") {
                    events.extend(goal(g, d))
                }
            }
            "job/registered" | "job/settled" if d["owner"] == id && d["jobId"].is_string() => {
                let task_id = key(d, "jobId").into();
                if ty == "job/registered" {
                    events.push(E::TaskStarted {
                        task_id,
                        task_type: if matches!(key(d, "kind"), "bash" | "pwsh") {
                            TaskType::Shell
                        } else {
                            TaskType::Other
                        },
                        native_type: text(d, "kind"),
                        description: text(d, "label"),
                        tool_call_id: text(&d["toolCall"], "callId"),
                        child_session_id: None,
                        model: None,
                        background: None,
                        ambient: None,
                    })
                } else if let Some(status) = task_status(key(d, "status")) {
                    events.push(E::TaskEnded {
                        task_id,
                        status,
                        output: None,
                        output_file: None,
                        summary: text(d, "detail"),
                    })
                }
            }
            "agent/inbox/spliced" => {
                s.splice(d, cause, events);
                if root {
                    self.live.lock().queued = s.next_turn.len()
                }
            }
            "turn/start" => {
                if root {
                    self.live.lock().active = true
                }
                if s.next_turn.is_empty() {
                    events.push(E::TurnActive { input_id: None })
                }
            }
            "turn/end" => {
                if root {
                    let mut l = self.live.lock();
                    l.turn += 1;
                    l.active = false
                }
                events.push(E::end(dsh_outcome(&d["reason"])))
            }
            "user/message" if d["source"]["kind"] == "user" => events.push(E::UserMessage {
                input: read_text(&d["content"]),
                input_id: text(d, "id"),
                native_message_id: text(d, "id"),
                turn_id: None,
                evidence: InputEvidence::TurnItem,
            }),
            "tool/call" => {
                if let (Some(id), Some(name)) = (text(d, "callId"), text(d, "name")) {
                    events.push(E::tool_start(id, name, text(d, "arguments")))
                }
            }
            "tool/result" => {
                let m = &d["message"];
                if let Some(id) = text(m, "toolCallId") {
                    events.push(E::tool_end(
                        id,
                        tool_content(&m["content"]),
                        m["isError"].as_bool().map(|b| {
                            if b {
                                ToolResult::Failed
                            } else {
                                ToolResult::Ok
                            }
                        }),
                    ))
                }
            }
            "assistant/message" => events.extend(s.usage(&d["usage"], true)),
            "assistant/attempt" => {
                if let Some(chunk) = list(&d["stream"])
                    .iter()
                    .rev()
                    .find(|c| c["chunk"]["type"] == "usage")
                {
                    events.extend(s.usage(&chunk["chunk"]["usage"], false))
                }
            }
            "request/context" => s.window = d["contextWindow"].as_i64(),
            "request/header" => s.route(&d["header"]["config"], false, events),
            "subagent/descriptor" => s.route(d, true, events),
            "subagent/catalog" => {
                if let Some(child) = text(d, "childId")
                    && child != id
                    && self.links.insert((id.into(), child.clone()))
                {
                    events.push(E::link(id, child))
                }
            }
            "compaction/start" => {
                if root && let Some(command) = text(d, "sourceCommandId") {
                    let mut l = self.live.lock();
                    if l.compact.as_ref() == Some(&command) {
                        l.started = true
                    }
                }
                events.push(E::CompactionStarted {
                    compaction_id: text(d, "compactionId"),
                    trigger: None,
                })
            }
            "compaction/end" => events.push(E::CompactionEnded {
                compaction_id: text(d, "compactionId"),
                trigger: None,
                outcome: if d["error"].is_string() {
                    CompactionResult::Failed
                } else {
                    CompactionResult::Completed
                },
                reason: text(d, "error"),
                request_id: None,
            }),
            _ => {}
        }
    }
}
impl Projector for DshProjection {
    fn project(&mut self, p: &mut Packet) -> Vec<E> {
        let mut events = vec![];
        if p.method == "opened" {
            Fold::default().route(&p.native["model"], false, &mut events)
        }
        if p.method == "compact" {
            let mut l = self.live.lock();
            l.compact = None;
            l.started = false;
            p.method = if p.error {
                "dsh/compact/error"
            } else {
                "dsh/compact"
            }
            .into();
            return events;
        }
        if p.method != "native" {
            if p.method == "unparsed" {
                p.method = "stdout".into();
                p.native = json!({"type":"stdout","line":p.native})
            }
            p.method = format!("dsh/{}", p.method);
            return events;
        }
        let mut msg = p.native.take();
        let channel = key(&msg, "channel").to_owned();
        p.method = channel.clone();
        let id = text(&msg, "sessionId").unwrap_or_else(|| self.root.clone());
        if id != self.root {
            p.at.session_id = Some(id.clone())
        }
        p.native = match channel.as_str() {
            "session/event" => {
                let event = msg["event"].take();
                p.method = format!("session/event:{}", key(&event, "type"));
                self.session_event(&id, &event, key(&msg, "cause"), &mut events);
                event
            }
            "agent/assistant-stream" => {
                let f = msg["frame"].take();
                let c = &f["chunk"];
                let message_id = text(&f, "attemptId");
                match key(c, "type") {
                    "text-delta" => {
                        if let Some(text) = text(c, "text") {
                            events.push(E::TextDelta {
                                text,
                                message_id,
                                phase: None,
                            })
                        }
                    }
                    "reasoning-delta" => {
                        if let Some(value) = text(c, "text") {
                            events.push(reasoning(Some(value), message_id))
                        }
                    }
                    "tool-call-delta" => {
                        if let (Some(call_id), Some(delta)) =
                            (text(c, "id"), text(c, "argumentsDelta"))
                        {
                            events.push(E::ToolCallInputDelta { call_id, delta })
                        }
                    }
                    _ => {}
                }
                f
            }
            "subagent/start" | "subagent/end" => {
                let info = msg["info"].take();
                if let Some(task_id) = text(&info, "runId") {
                    if channel == "subagent/start" {
                        events.push(E::TaskStarted {
                            task_id,
                            task_type: TaskType::Agent,
                            native_type: text(&info, "provider"),
                            description: None,
                            tool_call_id: None,
                            child_session_id: text(&info, "id"),
                            model: None,
                            background: None,
                            ambient: None,
                        })
                    } else {
                        events.push(task_end(
                            task_id,
                            task_status(key(&info, "stopReason")).unwrap_or(TaskEndStatus::Failed),
                        ))
                    }
                }
                info
            }
            _ => {
                if channel == "session/requestContext" {
                    self.sessions.entry(id).or_default().window = msg["contextWindow"].as_i64()
                }
                if channel == "goal/read"
                    && let Some(g) = msg.get("goal")
                {
                    events.extend(goal(g, g))
                }
                if let Some(map) = msg.as_object_mut() {
                    for k in ["type", "channel", "cause", "sessionId"] {
                        map.shift_remove(k);
                    }
                }
                msg
            }
        };
        events
    }
}
