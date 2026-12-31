//! Codex app-server events. Key messages by thread, turn and item to
//! suppress completed text only when that exact message already streamed.
use super::*;
use crate::EventBody as E;
use std::collections::{HashMap, HashSet};
#[derive(Default)]
struct MessageState {
    phase: Option<String>,
    streamed: bool,
    completed: bool,
}
#[derive(Default)]
pub(super) struct Live {
    pub(super) turns: HashMap<String, String>,
    pub(super) paused: bool,
    pub(super) goal: Option<GoalSnapshot>,
    pub(super) compact: Option<String>,
    pub(super) compact_turn: Option<String>,
    pub(super) children: tasks::Children,
    pub(super) queued: HashSet<String>,
    pub(super) accepted: HashMap<String, indexmap::IndexSet<String>>,
    pub(super) echoed: HashMap<String, HashSet<String>>,
}
pub struct CodexProjection {
    pub(super) tracker: Option<Arc<cleanup::Tracker>>,
    pub(super) abort: abort::AbortFallback,
    root: String,
    live: Arc<Mutex<Live>>,
    messages: HashMap<(String, String, String), MessageState>,
    retries: HashMap<String, u64>,
    errors: HashMap<String, String>,
    resumed: bool,
    baseline: Option<TokenTotals>,
    compacting: HashSet<String>,
    linked: HashSet<(String, String)>,
    quota: diagnostic::QuotaWindow,
}
impl CodexProjection {
    pub fn new(root: impl Into<String>, resumed: bool) -> Self {
        Self {
            tracker: None,
            abort: Default::default(),
            root: root.into(),
            live: Default::default(),
            messages: Default::default(),
            retries: Default::default(),
            errors: Default::default(),
            resumed,
            baseline: (!resumed).then(TokenTotals::default),
            compacting: Default::default(),
            linked: Default::default(),
            quota: Default::default(),
        }
    }
    pub(super) fn live(&self) -> Arc<Mutex<Live>> {
        self.live.clone()
    }
    fn usage(&mut self, p: &Value, root: bool) -> Option<E> {
        let report = &p["tokenUsage"];
        let t = &report["total"];
        if !t.is_object() {
            return None;
        }
        let reported = t["inputTokens"]
            .as_i64()
            .zip(t["outputTokens"].as_i64())
            .map(|(input, output)| TokenTotals {
                input,
                output,
                reasoning: t["reasoningOutputTokens"].as_i64(),
                cache_read: t["cachedInputTokens"].as_i64(),
                cache_write: t["cacheWriteInputTokens"].as_i64(),
            });
        if root && self.resumed && self.baseline.is_none() {
            self.baseline = reported
        }
        let tokens = if root {
            reported.zip(self.baseline).map(|(t, b)| t - b)
        } else {
            reported
        };
        let context = if report["last"].is_object() {
            context(
                report["last"]["totalTokens"].as_i64(),
                report["modelContextWindow"].as_i64(),
            )
        } else {
            context(t["inputTokens"].as_i64(), None)
        };
        Some(E::Usage {
            usage: UsageReport {
                tokens,
                context: Some(context),
                ..Default::default()
            },
        })
    }
    fn message(&mut self, thread: &str, method: &str, p: &Value) -> Option<E> {
        let item = &p["item"];
        let delta = method == "item/agentMessage/delta";
        let id = if delta {
            text(p, "itemId")
        } else {
            text(item, "id")
        };
        let mut temp = MessageState::default();
        let m = if let Some(id) = &id {
            self.messages
                .entry((thread.into(), key(p, "turnId").into(), id.clone()))
                .or_default()
        } else {
            &mut temp
        };
        let phase = if delta {
            m.phase.clone()
        } else {
            text(item, "phase")
        };
        let content = if delta {
            text(p, "delta")
        } else if method == "item/completed" {
            let all = text(item, "text")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| read_text(&item["content"]));
            if !all.is_empty() && !m.streamed && !m.completed {
                Some(all)
            } else if m.streamed && !m.completed && phase.is_some() && m.phase != phase {
                Some(String::new())
            } else {
                None
            }
        } else {
            None
        };
        m.phase = phase.clone();
        m.streamed |= delta && content.as_ref().is_some_and(|t| !t.is_empty());
        m.completed |= method == "item/completed";
        content.map(|text| E::TextDelta {
            text,
            phase,
            message_id: id,
        })
    }
    fn item(&mut self, thread: &str, method: &str, p: &Value, events: &mut Vec<E>) {
        let start = method == "item/started";
        let item = &p["item"];
        let ty = key(item, "type");
        let id = text(item, "id").unwrap_or_else(|| "unknown".into());
        match ty {
            "userMessage" if start && item["content"].is_array() => {
                let input_id = text(item, "clientId");
                let turn_id = text(p, "turnId");
                if thread == self.root
                    && let Some(input) = &input_id
                {
                    let mut live = self.live.lock();
                    live.queued.remove(input);
                    if let Some(turn) = &turn_id {
                        if let Some(steers) = live.accepted.get_mut(turn) {
                            steers.shift_remove(input);
                        }
                        live.echoed
                            .entry(turn.clone())
                            .or_default()
                            .insert(input.clone());
                    }
                }
                events.push(E::UserMessage {
                    input: read_text(&item["content"]),
                    input_id,
                    native_message_id: text(item, "id"),
                    turn_id,
                    evidence: InputEvidence::TurnItem,
                });
            }
            "agentMessage" => events.extend(self.message(thread, method, p)),
            "contextCompaction" => {
                let request_id = None;
                if start
                    && thread == self.root
                    && item["id"].is_string()
                    && p["threadId"] == self.root
                {
                    let mut live = self.live.lock();
                    if live.compact.is_some() && live.compact_turn.is_none() {
                        live.compact_turn = text(p, "turnId")
                    }
                }
                if start {
                    self.compacting.insert(thread.into());
                    events.push(E::CompactionStarted {
                        compaction_id: None,
                        trigger: None,
                    })
                } else {
                    self.compacting.remove(thread);
                    events.push(E::CompactionEnded {
                        compaction_id: None,
                        trigger: None,
                        request_id,
                        outcome: CompactionResult::Completed,
                        reason: None,
                    })
                }
            }
            "commandExecution"
            | "fileChange"
            | "mcpToolCall"
            | "webSearch"
            | "sleep"
            | "collabAgentToolCall" => events.push(if start {
                tool_start(item, &id, ty)
            } else {
                tool_end(item, &id, ty)
            }),
            _ => {}
        }
        if matches!(
            ty,
            "collabAgentToolCall" | "collabToolCall" | "subAgentActivity"
        ) {
            let parent = item["senderThreadId"].as_str().unwrap_or(thread);
            if ty == "subAgentActivity"
                && !self
                    .live
                    .lock()
                    .children
                    .activity(&self.root, thread, item, !start, events)
            {
                return;
            }
            for child in list(&item["receiverThreadIds"])
                .iter()
                .filter_map(Value::as_str)
                .chain(item["agentThreadId"].as_str())
            {
                if !child.is_empty()
                    && child != parent
                    && self.linked.insert((parent.into(), child.into()))
                {
                    events.push(E::link(parent, child))
                }
            }
        }
    }
}
impl Projector for CodexProjection {
    fn on_exit(&mut self, kernel: &SessionKernel) {
        self.abort.clear();
        if let Some(tracker) = &self.tracker {
            tracker.exited(kernel)
        }
    }
    fn after(&mut self, kernel: &SessionKernel, p: &Packet) {
        if p.method == "turn/completed" && p.at.session_id.is_none() {
            self.abort.clear();
            if let Some(tracker) = &self.tracker {
                tracker.completed(kernel, &p.native["turn"])
            }
        }
    }
    fn project(&mut self, packet: &mut Packet) -> Vec<E> {
        let p = &packet.native;
        let method = packet.method.as_str();
        let thread = (if method == "thread/started" {
            p["thread"]["id"].as_str()
        } else {
            None
        })
        .or_else(|| p["threadId"].as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&self.root)
        .to_owned();
        let root = thread == self.root;
        if !root {
            packet.at.session_id = Some(thread.clone())
        }
        let turn = text(p, "turnId").or_else(|| text(&p["turn"], "id"));
        packet.at.span_id = turn.clone();
        let mut events = vec![];
        if packet.error {
            return events;
        }
        match method {
            "thread/start" | "thread/resume" | "thread/fork" => {
                selected(p, false, true, &mut events)
            }
            "thread/started" if !root => selected(&p["thread"], false, false, &mut events),
            "thread/settings/updated" => selected(&p["threadSettings"], true, true, &mut events),
            "thread/goal/get"
            | "thread/goal/set"
            | "thread/goal/updated"
            | "thread/goal/cleared"
            | "thread/goal/clear" => {
                let goal = project_goal(method, p);
                if let Some(goal) = goal {
                    if root {
                        self.live.lock().goal = goal.clone()
                    }
                    events.push(E::GoalChanged { goal })
                }
            }
            "turn/started" => {
                if root {
                    self.resumed = false;
                    self.live.lock().paused = false
                }
                if let Some(id) = turn {
                    self.live.lock().turns.insert(thread.clone(), id);
                }
                self.errors.remove(&thread);
                self.retries.remove(&thread);
                events.push(E::TurnActive { input_id: None });
                if !root {
                    self.live.lock().children.reopen(&thread, &mut events)
                }
            }
            "item/started" | "item/completed" => self.item(&thread, method, p, &mut events),
            "item/agentMessage/delta" => events.extend(self.message(&thread, method, p)),
            "item/commandExecution/outputDelta" => {
                if let Some(call_id) = text(p, "itemId") {
                    events.push(E::ToolCallProgress {
                        call_id,
                        output: None,
                        output_delta: text(p, "delta"),
                    })
                }
            }
            "rawResponseItem/completed" if p["item"]["type"] == "reasoning" => {
                let i = &p["item"];
                let s = list(&i["summary"])
                    .iter()
                    .chain(list(&i["content"]))
                    .filter_map(|p| p["text"].as_str().filter(|s| !s.is_empty()))
                    .collect::<Vec<_>>()
                    .join("\n");
                let content = if !s.is_empty() {
                    ReasoningContent::Text { text: s }
                } else if i["encrypted_content"].is_string() {
                    ReasoningContent::Redacted
                } else {
                    ReasoningContent::Empty
                };
                events.push(E::Reasoning {
                    content,
                    message_id: None,
                })
            }
            "error" => {
                let reason = [
                    key(&p["error"], "message"),
                    key(&p["error"], "additionalDetails"),
                ]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(": ");
                if p["willRetry"] == true {
                    let count = self.retries.entry(thread.clone()).or_default();
                    *count += 1;
                    events.push(E::Retry {
                        attempt: *count,
                        max_attempts: None,
                        delay_ms: None,
                        reason: (!reason.is_empty()).then(|| reason.clone()),
                    });
                }
                if !reason.is_empty() {
                    self.errors.insert(thread.clone(), reason);
                }
            }
            "mcpServer/startupStatus/updated"
                if !key(p, "threadId").is_empty() && !key(p, "name").is_empty() =>
            {
                let status = match key(p, "status") {
                    "starting" => Some(McpStartupStatus::Pending),
                    "ready" => Some(McpStartupStatus::Ready),
                    "failed" => Some(McpStartupStatus::Failed),
                    "cancelled" => Some(McpStartupStatus::Cancelled),
                    _ => None,
                };
                if let Some(status) = status {
                    events.push(E::McpServerStartup {
                        server: key(p, "name").into(),
                        status,
                    })
                }
            }
            "thread/tokenUsage/updated" => events.extend(self.usage(p, root)),
            "thread/compacted" if self.compacting.remove(&thread) => {
                events.push(E::CompactionEnded {
                    compaction_id: None,
                    trigger: None,
                    request_id: None,
                    outcome: CompactionResult::Completed,
                    reason: None,
                })
            }
            "turn/completed" => {
                self.messages.retain(|(owner, t, _), _| {
                    owner != &thread || (!t.is_empty() && Some(t) != turn.as_ref())
                });
                let status = p["turn"]["status"].as_str().unwrap_or("unknown");
                let detail = self.errors.remove(&thread);
                self.retries.remove(&thread);
                let outcome = match status {
                    "completed" => TurnOutcome::completed(),
                    "interrupted" => TurnOutcome::Aborted,
                    _ => {
                        let reason = detail
                            .map(|d| format!("{status}: {d}"))
                            .unwrap_or_else(|| status.into());
                        self.quota.failure(root, &p["turn"], reason)
                    }
                };
                let mut live = self.live.lock();
                if turn.is_none() || live.turns.get(&thread) == turn.as_ref() {
                    live.turns.remove(&thread);
                }
                if root {
                    live.paused = matches!(outcome, TurnOutcome::Aborted);
                    if let Some(id) = turn.as_ref() {
                        live.echoed.remove(id);
                        if let Some(steers) = live.accepted.remove(id)
                            && live.paused
                        {
                            for input in steers {
                                events.push(E::InputDropped {
                                    reason: InputDrop::TurnInterrupted,
                                    input_id: Some(input),
                                    request_id: None,
                                    failure: None,
                                    message: None,
                                });
                            }
                        }
                        if live.compact_turn.as_ref() == Some(id) {
                            live.compact = None;
                            live.compact_turn = None;
                        }
                    }
                }
                events.push(E::TurnEnded {
                    outcome,
                    input_id: None,
                    input_ids: None,
                    fork_anchor: root.then_some(turn).flatten().filter(|s| !s.is_empty()),
                })
            }
            _ => {}
        }
        self.quota.observe(&self.root, method, p);
        events
    }
}
pub(super) fn service_tier(v: &Value) -> Option<String> {
    match v.get("serviceTier")? {
        Value::Null => Some("default".into()),
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        _ => None,
    }
}
fn selected(v: &Value, settings: bool, include_tier: bool, events: &mut Vec<E>) {
    let tier = service_tier(v)
        .filter(|_| include_tier)
        .map(|service_tier| E::ServiceTier { service_tier });
    if settings {
        events.extend(tier.clone())
    }
    if let Some(model) = text(v, "model").filter(|s| !s.is_empty()) {
        events.push(E::Model { model })
    }
    let effort = if settings {
        v.get("effort")
    } else {
        v.get("reasoningEffort")
            .filter(|s| !s.is_null())
            .or_else(|| v.get("effort"))
    };
    if let Some(x) = effort
        && (settings && x.is_null() || x.as_str().is_some_and(|s| !s.is_empty()))
    {
        events.push(E::Effort {
            effort: x.as_str().map(str::to_owned),
        })
    }
    if !settings {
        events.extend(tier)
    }
}
pub(super) fn project_goal(method: &str, p: &Value) -> Option<Option<GoalSnapshot>> {
    if method == "thread/goal/cleared" {
        return Some(None);
    }
    if method == "thread/goal/clear" {
        return p["cleared"].is_boolean().then_some(None);
    }
    let g = p.get("goal")?;
    if g.is_null() {
        return (method != "thread/goal/set").then_some(None);
    }
    Some(Some(GoalSnapshot {
        objective: text(g, "objective")?,
        status: text(g, "status")?,
        token_budget: g
            .get("tokenBudget")
            .filter(|v| v.is_null() || v.is_i64())
            .map(Value::as_i64),
        tokens_used: g["tokensUsed"].as_i64(),
        time_used_seconds: g["timeUsedSeconds"].as_f64(),
        created_at: g["createdAt"].as_f64(),
        updated_at: g["updatedAt"].as_f64(),
    }))
}
fn tool_start(i: &Value, id: &str, ty: &str) -> E {
    let input = match ty {
        "commandExecution" => text(i, "command"),
        "fileChange" => i["changes"].is_array().then(|| i["changes"].to_string()),
        "mcpToolCall" => i.get("arguments").map(Value::to_string),
        "webSearch" => text(i, "query"),
        "sleep" => i["durationMs"]
            .is_number()
            .then(|| json!({"durationMs":i["durationMs"]}).to_string()),
        "collabAgentToolCall" => {
            let mut v = json!({});
            set(&mut v, "tool", i.get("tool"));
            set(&mut v, "prompt", i.get("prompt"));
            (v != json!({})).then(|| v.to_string())
        }
        _ => None,
    };
    E::ToolCallStarted {
        call_id: id.into(),
        tool: ty.into(),
        input,
        server: if ty == "mcpToolCall" {
            text(i, "server")
        } else {
            None
        },
        tool_name: if ty == "mcpToolCall" {
            text(i, "tool")
        } else {
            None
        },
    }
}
fn tool_end(i: &Value, id: &str, ty: &str) -> E {
    let status = key(i, "status");
    let result = match status {
        "completed" => Some(ToolResult::Ok),
        "failed" => Some(ToolResult::Failed),
        _ => None,
    };
    let content = match ty {
        "commandExecution" => tool_content(if key(i, "aggregatedOutput").is_empty() {
            &i["status"]
        } else {
            &i["aggregatedOutput"]
        }),
        "fileChange" => tool_content(&i["status"]),
        "mcpToolCall" => {
            if let Some(s) = text(&i["error"], "message") {
                tool_content(&json!(format!("error: {s}")))
            } else {
                tool_content(&i["result"]["content"]).or_else(|| tool_content(&i["result"]))
            }
        }
        "webSearch" if i["results"].is_array() => Some(vec![ToolOutputPart::Other {
            value: i["results"].clone(),
        }]),
        _ => None,
    };
    let changes =
        (ty == "fileChange" && status == "completed" && i["changes"].is_array()).then(|| {
            list(&i["changes"])
                .iter()
                .filter_map(|c| {
                    let path = text(c, "path").filter(|s| !s.is_empty())?;
                    let kind = match key(&c["kind"], "type") {
                        "add" => ChangeKind::Added,
                        "update" => ChangeKind::Modified,
                        "delete" => ChangeKind::Deleted,
                        _ => ChangeKind::Unknown,
                    };
                    let move_to = if kind == ChangeKind::Modified {
                        text(&c["kind"], "move_path").filter(|s| !s.is_empty())
                    } else {
                        None
                    };
                    Some(FileChange {
                        path,
                        kind,
                        move_to,
                    })
                })
                .collect()
        });
    let exit_code = if ty == "commandExecution" {
        i.get("exitCode")
            .map(|e| e.as_i64().and_then(|n| i32::try_from(n).ok()))
    } else {
        None
    };
    E::ToolCallEnded {
        call_id: id.into(),
        content,
        result,
        exit_code,
        file_changes: changes,
        output: None,
    }
}
