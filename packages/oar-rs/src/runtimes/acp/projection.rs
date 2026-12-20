use super::*;
use crate::EventBody as E;
use std::collections::{BTreeMap, HashMap, HashSet};

fn content_text(v: &Value) -> Option<String> {
    if let Some(s) = text(v, "text") {
        return Some(s);
    }
    if v["type"] == "content" {
        return content_text(&v["content"]);
    }
    if let Some(a) = v.as_array() {
        let parts: Vec<_> = a.iter().filter_map(content_text).collect();
        return (!parts.is_empty()).then(|| parts.join("\n"));
    }
    None
}
fn acp_content(value: &Value) -> Option<Vec<ToolOutputPart>> {
    let Some(blocks) = value.as_array() else {
        return tool_content(value);
    };
    (!blocks.is_empty()).then(|| {
        blocks
            .iter()
            .map(|b| {
                tool_output_part(if b["type"] == "content" {
                    &b["content"]
                } else {
                    b
                })
            })
            .collect()
    })
}
fn truncate(mut s: String) -> String {
    // Match JS string length (UTF-16), keeping the result valid UTF-8.
    let mut units = 0;
    if let Some((i, _)) = s.char_indices().find(|(_, ch)| {
        units += ch.len_utf16();
        units > 10_000
    }) {
        s.truncate(i);
        s.push('…')
    }
    s
}
pub fn acp_model(v: &Value) -> Option<String> {
    list(&v["configOptions"])
        .iter()
        .find(|o| o["id"] == "model")
        .and_then(|o| text(o, "currentValue"))
        .or_else(|| text(&v["models"], "currentModelId"))
        .or_else(|| text(&v["_meta"], "model"))
}
pub fn thought_option(v: &Value) -> Option<&Value> {
    list(&v["configOptions"])
        .iter()
        .find(|o| o["category"] == "thought_level")
}
fn reports(v: &Value, ev: &mut Vec<E>) {
    if let Some(model) = acp_model(v) {
        ev.push(E::Model { model })
    }
    if list(&v["configOptions"]).iter().any(Value::is_object) {
        ev.push(E::Effort {
            effort: thought_option(v).and_then(|o| first_string(o, &["currentValue"])),
        })
    }
}
#[derive(Default)]
struct Tool {
    ended: bool,
    input: Option<String>,
}
#[derive(Default)]
pub struct AcpTools {
    tools: HashMap<String, Tool>,
}
impl AcpTools {
    pub fn update(&mut self, u: &Value, grok: bool) -> Vec<E> {
        let mut ev = vec![];
        match key(u, "sessionUpdate") {
            "agent_message_chunk" => {
                if let Some(s) = content_text(&u["content"]).filter(|s| !s.is_empty()) {
                    ev.push(E::text(s))
                }
            }
            "agent_thought_chunk" => ev.push(reasoning(content_text(&u["content"]), None)),
            "usage_update" => {
                let used = u["used"].as_i64();
                let size = u["size"].as_i64();
                if used.is_some() || size.is_some() {
                    ev.push(E::Usage {
                        usage: UsageReport {
                            context: Some(context(used, size)),
                            ..Default::default()
                        },
                    })
                }
            }
            "tool_call" | "tool_call_update" => {
                if let Some(id) = text(u, "toolCallId") {
                    let opening = !self.tools.contains_key(&id);
                    let tool = self.tools.entry(id.clone()).or_default();
                    let input = detail(&u["rawInput"]);
                    if opening {
                        let label = text(u, "name")
                            .or_else(|| text(u, "toolName"))
                            .or_else(|| {
                                if u["sessionUpdate"] == "tool_call" {
                                    text(u, "title")
                                } else {
                                    None
                                }
                            })
                            .or_else(|| text(u, "kind"))
                            .unwrap_or_else(|| "tool".into());
                        tool.input = input.clone();
                        ev.push(E::tool_start(id.clone(), label, input))
                    } else if !tool.ended
                        && let Some(input) = input
                        && tool.input.as_ref() != Some(&input)
                    {
                        tool.input = Some(input.clone());
                        ev.push(E::ToolCallInput {
                            call_id: id.clone(),
                            input,
                        })
                    }
                    if !tool.ended {
                        let raw = &u["rawOutput"];
                        let status = key(u, "status");
                        if matches!(status, "completed" | "failed" | "cancelled") {
                            tool.ended = true;
                            let grok_output = || {
                                if !grok || raw["type"] != "MCP" {
                                    return None;
                                }
                                let output = &raw["output"];
                                if output.get("OkayOutput").is_some()
                                    == output.get("Error").is_some()
                                {
                                    return None;
                                }
                                let field = match status {
                                    "completed" => "OkayOutput",
                                    "failed" => "Error",
                                    _ => return None,
                                };
                                first_string(output, &[field])
                                    .map(|text| vec![ToolOutputPart::Text { text }])
                            };
                            let mut content = acp_content(&u["content"])
                                .or_else(grok_output)
                                .or_else(|| tool_content(raw));
                            for part in content.iter_mut().flatten() {
                                if let ToolOutputPart::Text { text } = part {
                                    *text = truncate(std::mem::take(text))
                                }
                            }
                            let result = match status {
                                "completed" => Some(ToolResult::Ok),
                                "failed" => Some(ToolResult::Failed),
                                _ => None,
                            };
                            let exit_code = raw
                                .get("exit_code")
                                .or_else(|| raw.get("exitCode"))
                                .map(|v| v.as_i64().and_then(|x| x.try_into().ok()));
                            ev.push(E::ToolCallEnded {
                                call_id: id,
                                content,
                                result,
                                exit_code,
                                file_changes: None,
                                output: None,
                            })
                        } else if !opening && u.get("rawOutput").is_some() {
                            ev.push(E::ToolCallProgress {
                                call_id: id,
                                output: content_text(raw).or_else(|| detail(raw)).map(truncate),
                                output_delta: None,
                            })
                        }
                    }
                }
            }
            _ => {}
        }
        reports(u, &mut ev);
        ev
    }
}
/// Read the billing ledger of a single prompt. The session projector also
/// checks the reporting agent's version before accepting OpenCode ledgers.
pub fn acp_prompt_tokens(runtime: &str, response: &Value) -> Option<TokenTotals> {
    if runtime == "grok" {
        return grok_tokens(&response["_meta"]["usage"], true);
    }
    let v = &response["usage"];
    let input = v["inputTokens"].as_i64()?;
    let output = v["outputTokens"].as_i64()?;
    if input < 0 || output < 0 {
        return None;
    }
    let subset = |field: &str, total| v[field].as_i64().filter(|n| (0..=total).contains(n));
    Some(match runtime {
        "opencode" => {
            let part = |name: &str| match v.get(name) {
                None => Some(None),
                Some(value) => value.as_i64().filter(|n| *n >= 0).map(Some),
            };
            let cache_read = part("cachedReadTokens")?;
            let cache_write = part("cachedWriteTokens")?;
            let reasoning = part("thoughtTokens")?;
            let input = input
                .checked_add(cache_read.unwrap_or_default())?
                .checked_add(cache_write.unwrap_or_default())?;
            let output = output.checked_add(reasoning.unwrap_or_default())?;
            if input.checked_add(output)? != v["totalTokens"].as_i64()? {
                return None;
            }
            TokenTotals {
                input,
                output,
                cache_read,
                cache_write,
                reasoning,
            }
        }
        "fx" => TokenTotals {
            input,
            output,
            cache_read: subset("cacheReadTokens", input),
            cache_write: subset("cacheWriteTokens", input),
            reasoning: subset("reasoningTokens", output),
        },
        "antigravity" | "bub" | "vibe" | "minimax-code" => {
            let whole = v["totalTokens"].as_i64()?.checked_sub(output)?;
            if whole < input {
                return None;
            }
            TokenTotals {
                input: whole,
                output,
                cache_read: subset("cachedReadTokens", whole),
                cache_write: v["cachedWriteTokens"].as_i64().filter(|v| *v == 0),
                reasoning: subset("thoughtTokens", output),
            }
        }
        _ => return None,
    })
}
fn grok_tokens(v: &Value, prompt: bool) -> Option<TokenTotals> {
    let field = |camel: &str, snake: &str| {
        v[camel]
            .as_i64()
            .or_else(|| if prompt { v[snake].as_i64() } else { None })
    };
    Some(TokenTotals {
        input: field("inputTokens", "input_tokens")?,
        output: field("outputTokens", "output_tokens")?,
        cache_read: v["cachedReadTokens"].as_i64(),
        cache_write: v["cacheCreationTokens"].as_i64(),
        reasoning: v["reasoningTokens"].as_i64(),
    })
}
fn retry_event(v: &Value, now: i64) -> Option<E> {
    let attempt = v["attempt"]
        .as_u64()
        .filter(|n| (1..=9_007_199_254_740_991).contains(n))?;
    let delay_ms = v["nextRetryAt"]
        .as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.timestamp_millis().saturating_sub(now).max(0) as f64);
    // Only the documented error category belongs in a public event. Native
    // error text and arbitrary 'reason' fields can contain private data.
    let reason = text(&v["error"], "type").filter(|s| {
        s.split('.').all(|w| {
            w.starts_with(|c: char| c.is_ascii_lowercase())
                && w.chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        })
    });
    Some(E::Retry {
        attempt,
        max_attempts: None,
        delay_ms,
        reason,
    })
}
fn opencode_ledger_supported(agent_info: &Value) -> bool {
    static VERSION: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^(?:opencode\s+)?v?(2\.[0-9]+\.[0-9]+\S*)$").unwrap()
    });
    VERSION
        .captures(key(agent_info, "version").trim())
        .is_some_and(|c| version_at_least(Some(&c[1]), "2.0.22"))
}
// Unified Grok queues remote-turn-<turn> but completes a shell wake as
// task-completed-<task>#<turn>. The opaque task id may itself contain '#'.
fn grok_turn_matches(running: &str, ended: &str) -> bool {
    if running == ended {
        return true;
    }
    let Some((task, turn)) = ended
        .strip_prefix("task-completed-")
        .and_then(|id| id.rsplit_once('#'))
    else {
        return false;
    };
    !task.is_empty() && !turn.is_empty() && running.strip_prefix("remote-turn-") == Some(turn)
}
#[derive(Default)]
pub(super) struct Active {
    pub pending: HashMap<String, (i64, Option<String>, bool)>,
    pub aborting: bool,
    pub compact: Option<String>,
    outcomes: BTreeMap<i64, TurnOutcome>,
    pub sent: HashMap<String, Option<String>>,
    queued: HashSet<String>,
    seen: HashSet<String>,
    last_ended: Option<String>,
    running: Option<String>,
    pub(super) spontaneous: Option<String>,
    deferred: bool,
    pub epoch: u64,
    pub usage_seen: bool,
    evidence: failure::TurnEvidence,
}
impl Active {
    pub fn live(&self) -> bool {
        !self.pending.is_empty() || self.compact.is_some() || self.spontaneous.is_some()
    }
    pub fn steerable(&self, seq: i64) -> bool {
        !self.aborting
            && self.compact.is_none()
            && (self.spontaneous.is_some()
                || self
                    .pending
                    .values()
                    .any(|(start, _, steer)| !steer && *start < seq))
    }
    fn adopt(&mut self) {
        self.aborting = false;
        self.epoch += 1;
    }
    pub fn start(&mut self, id: String, seq: i64, input_id: Option<String>, steer: bool) {
        if !steer {
            self.aborting = false;
            self.outcomes.clear();
            self.evidence = Default::default();
            self.epoch += 1
        }
        self.usage_seen = false;
        self.pending.insert(id, (seq, input_id, steer));
    }
    fn native(&mut self, method: &str, v: &Value, ev: &mut Vec<E>) {
        let u = &v["update"];
        if method == "_x.ai/queue/changed" {
            for item in list(&v["entries"]) {
                let id = key(item, "id");
                if let Some(Some(input_id)) = self.sent.get(id)
                    && self.queued.insert(id.into())
                {
                    ev.push(E::InputQueued {
                        input_id: input_id.clone(),
                    })
                }
            }
            let running = first_string(v, &["runningPromptId"]);
            if running == self.running {
                return;
            }
            self.running = running.clone();
            if let Some(id) = running {
                if let Some(input_id) = self.sent.get(&id) {
                    ev.push(E::TurnActive {
                        input_id: input_id.clone(),
                    })
                } else if self.spontaneous.as_ref() != Some(&id) {
                    self.spontaneous = Some(id);
                    self.last_ended = None;
                    self.deferred = !self.pending.is_empty();
                    if !self.deferred {
                        self.adopt();
                        ev.push(E::TurnActive { input_id: None })
                    }
                }
            }
        } else if method == "_x.ai/session_notification"
            && u["sessionUpdate"] == "turn_completed"
            && let Some(id) = first_string(u, &["prompt_id"])
        {
            if self.sent.contains_key(&id) {
                return;
            }
            if let Some(event) = first_string(&v["_meta"], &["eventId"]) {
                if !self.seen.insert(event) {
                    return;
                }
            } else if self.last_ended.as_ref() == Some(&id) {
                return;
            }
            let finished = self
                .spontaneous
                .as_deref()
                .is_some_and(|running| grok_turn_matches(running, &id));
            self.last_ended = Some(id);
            if finished {
                self.spontaneous = None;
                if self.deferred {
                    self.deferred = false;
                    return;
                }
            }
            if !self.pending.is_empty() {
                return;
            }
            let outcome = match key(u, "stop_reason") {
                "cancelled" => TurnOutcome::Aborted,
                "error" => failure(
                    first_string(u, &["agent_result"])
                        .unwrap_or_else(|| "Grok reported an error".into()),
                ),
                _ => TurnOutcome::completed(),
            };
            ev.push(E::end(outcome))
        }
    }
}
pub struct AcpProjection {
    root: String,
    runtime: String,
    pub(super) active: Arc<Mutex<Active>>,
    pub(super) files: Arc<Mutex<Vec<tempfile::NamedTempFile>>>,
    tools: HashMap<String, AcpTools>,
    linked: HashSet<(String, String)>,
    children: HashSet<String>,
    billed: TokenTotals,
    wake_ledgers: HashSet<String>,
    opencode_ledger: bool,
    opencode_v2: bool,
    background_updates: bool,
    claims: HashSet<(String, String)>,
    spawns: HashSet<(String, String)>,
    opened: bool,
}
impl AcpProjection {
    pub fn new(runtime: impl Into<String>, root: impl Into<String>) -> Self {
        let runtime = runtime.into();
        let opencode = runtime == "opencode";
        Self {
            root: root.into(),
            runtime,
            opencode_v2: opencode,
            background_updates: opencode,
            active: Default::default(),
            files: Default::default(),
            tools: Default::default(),
            linked: Default::default(),
            children: Default::default(),
            billed: Default::default(),
            claims: Default::default(),
            spawns: Default::default(),
            wake_ledgers: Default::default(),
            opencode_ledger: false,
            opened: false,
        }
    }
    /// Restrict projection to the OpenCode release used to capture a trace.
    /// Without version information, a standalone projector accepts v2 extensions.
    pub fn with_opencode_version(mut self, version: &str) -> Self {
        let line = opencode::Release::parse(version);
        self.opencode_v2 =
            self.runtime == "opencode" && line.as_ref().is_some_and(|r| r.major == 2);
        self.background_updates = self.opencode_v2 && line.is_some_and(|r| r.supports("2.3.0"));
        self
    }
    pub(super) fn is_opencode_v2(&self) -> bool {
        self.opencode_v2
    }
    fn link(&mut self, parent: &str, child: &str, ev: &mut Vec<E>) {
        if !child.is_empty()
            && !parent.is_empty()
            && parent != child
            && self.linked.insert((parent.into(), child.into()))
        {
            ev.push(E::link(parent, child))
        }
    }
    fn child_fact(&mut self, parent: &str, child: &str, claim: bool, ev: &mut Vec<E>) {
        if parent.is_empty() || child.is_empty() || parent == child {
            return;
        }
        let pair = (parent.to_owned(), child.to_owned());
        let (facts, other) = if claim {
            (&mut self.claims, &self.spawns)
        } else {
            (&mut self.spawns, &self.claims)
        };
        if facts.insert(pair.clone()) && other.contains(&pair) {
            self.link(parent, child, ev)
        }
    }
    fn wake_usage(&mut self, method: &str, v: &Value, ev: &mut Vec<E>) {
        let u = &v["update"];
        if method != "_x.ai/session_notification"
            || u["sessionUpdate"] != "turn_completed"
            || v["sessionId"] != self.root
        {
            return;
        }
        let Some(id) = first_string(u, &["prompt_id"]) else {
            return;
        };
        if self.active.lock().sent.contains_key(&id) {
            return;
        }
        let Some(event) = first_string(&v["_meta"], &["eventId"]) else {
            return;
        };
        let Some(tokens) = grok_tokens(&u["usage"], false) else {
            return;
        };
        // Historical deliveries reserve their event id, but never add new usage.
        if !self.wake_ledgers.insert(event) || !self.opened || v["_meta"]["isReplay"] == true {
            return;
        }
        self.billed = self.billed + tokens;
        ev.push(E::Usage {
            usage: UsageReport {
                tokens: Some(self.billed),
                ..Default::default()
            },
        });
    }
    fn finish(&mut self, p: &mut Packet, ev: &mut Vec<E>) {
        let id = p.response_to.take().unwrap_or_default();
        let v = &p.native;
        let mut state = self.active.lock();
        if p.error {
            p.method.push_str("/error")
        }
        let (seq, input_id, steer) = state.pending.remove(&id).unwrap_or_default();
        let supersedes = matches!(self.runtime.as_str(), "antigravity" | "devin");
        let dropped = p.error
            && steer
            && (!supersedes
                || v["code"] == -32602
                || state.pending.values().any(|(n, _, _)| *n < seq));
        if dropped {
            ev.push(E::InputDropped {
                reason: InputDrop::RuntimeRefused,
                input_id,
                request_id: None,
                failure: None,
                message: None,
            })
        }
        let mut usage = UsageReport::default();
        if !p.error {
            if self.runtime == "grok" {
                let meta = &v["_meta"];
                let input = number(meta, &["totalTokens", "contextTokens"]);
                let window = number(
                    meta,
                    &["contextWindow", "context_window", "maxContextTokens"],
                );
                if input.is_some() || window.is_some() {
                    usage.context = Some(context(input, window))
                }
            }
            if (self.runtime != "opencode" || self.opencode_ledger)
                && let Some(t) = acp_prompt_tokens(&self.runtime, v)
            {
                self.billed = self.billed + t;
                usage.tokens = Some(self.billed)
            }
            if usage != UsageReport::default() {
                ev.push(E::Usage { usage })
            }
        }
        if state.compact.as_ref() == Some(&id) {
            p.response_to = state.compact.take();
            return;
        }
        if !dropped {
            let value = state.evidence.outcome(&self.runtime, p, state.aborting);
            state.outcomes.insert(seq, value);
        }
        state.evidence = Default::default();
        if if supersedes {
            state.pending.is_empty()
        } else {
            !steer
        } {
            if let Some((_, outcome)) = state.outcomes.pop_last() {
                ev.push(E::end(outcome))
            }
            state.outcomes.clear();
            if state.deferred && state.spontaneous.is_some() {
                state.deferred = false;
                state.adopt();
                ev.push(E::TurnActive { input_id: None })
            }
        }
    }
}
fn grok_tasks(method: &str, u: &Value, ev: &mut Vec<E>) {
    let kind = key(u, "sessionUpdate");
    if !matches!(
        (method, kind),
        ("_x.ai/task_backgrounded", "task_backgrounded")
            | ("_x.ai/task_completed", "task_completed")
            | (
                "_x.ai/session_notification",
                "subagent_spawned" | "subagent_finished"
            )
    ) {
        return;
    }
    match kind {
        "subagent_spawned" | "task_backgrounded" => {
            let shell = u["sessionUpdate"] == "task_backgrounded";
            let Some(task_id) = first_string(u, &[if shell { "task_id" } else { "subagent_id" }])
            else {
                return;
            };
            let native_type = if shell {
                Some(
                    if u["monitor_description"].is_string() {
                        "monitor"
                    } else {
                        "bash"
                    }
                    .into(),
                )
            } else {
                text(u, "subagent_type")
            };
            ev.push(E::TaskStarted {
                task_id,
                task_type: if shell {
                    TaskType::Shell
                } else {
                    TaskType::Agent
                },
                native_type,
                description: if shell {
                    first_string(u, &["description", "monitor_description"])
                } else {
                    text(u, "description")
                },
                tool_call_id: if shell {
                    first_string(u, &["tool_call_id"])
                } else {
                    None
                },
                child_session_id: if shell {
                    None
                } else {
                    text(u, "child_session_id")
                },
                model: if shell {
                    None
                } else {
                    first_string(u, &["model"])
                },
                background: shell.then_some(true),
                ambient: None,
            })
        }
        "subagent_finished" if matches!(key(u, "status"), "completed" | "failed" | "stopped") => {
            if let (Some(task_id), Some(status)) = (
                first_string(u, &["subagent_id"]),
                task_status(key(u, "status")),
            ) {
                ev.push(E::TaskEnded {
                    task_id,
                    status,
                    output: text(u, "output"),
                    summary: None,
                    output_file: None,
                })
            }
        }
        "task_completed" => {
            let snap = &u["task_snapshot"];
            if let Some(task_id) = first_string(snap, &["task_id"]) {
                let status = if snap["explicitly_killed"] == true {
                    TaskEndStatus::Stopped
                } else if snap["exit_code"] == 0 {
                    TaskEndStatus::Completed
                } else {
                    TaskEndStatus::Failed
                };
                ev.push(E::TaskEnded {
                    task_id,
                    status,
                    output: None,
                    summary: None,
                    output_file: first_string(snap, &["output_file"]),
                })
            }
        }
        _ => {}
    }
}
impl Projector for AcpProjection {
    fn on_exit(&mut self, _: &SessionKernel) {
        self.files.lock().clear();
    }
    fn on_request(&mut self, at: &RecordAt) {
        if self.runtime == "antigravity" && at.session_id.as_ref().is_none_or(|id| id == &self.root)
        {
            self.active.lock().evidence.blocked = true;
        }
    }
    fn project(&mut self, p: &mut Packet) -> Vec<E> {
        let mut ev = vec![];
        if matches!(p.method.as_str(), "_x.ai/interject" | "_session/steering") {
            if p.error {
                p.method.push_str("/error");
            }
            return ev;
        }
        if p.method == "session/prompt" {
            self.finish(p, &mut ev);
            return ev;
        }
        let v = &p.native;
        if p.method == "_x.ai/compact_conversation" {
            if p.error {
                p.method.push_str("/error")
            }
            let outcome = match key(&v["data"], "kind") {
                "compact_cancelled" if p.error => Some(CompactionResult::Aborted),
                "compact_failed" if p.error => Some(CompactionResult::Failed),
                _ if !p.error && v.is_object() => Some(CompactionResult::Completed),
                _ => None,
            };
            if let Some(outcome) = outcome {
                ev.push(compact_end(outcome, p.response_to.clone()))
            }
            self.active.lock().compact = None;
            return ev;
        }
        if matches!(
            p.method.as_str(),
            "initialize"
                | "authenticate"
                | "session/new"
                | "session/load"
                | "session/resume"
                | "session/fork"
                | "session/set_model"
                | "session/set_config_option"
                | "session/set_mode"
        ) {
            if matches!(
                p.method.as_str(),
                "session/new" | "session/load" | "session/resume" | "session/fork"
            ) {
                self.opened = !p.error
            } else if p.method == "initialize" && self.opencode_v2 {
                self.opencode_ledger = opencode_ledger_supported(&v["agentInfo"]);
            }
            reports(v, &mut ev);
            return ev;
        }
        let mut source = first_string(v, &["sessionId"]).unwrap_or_else(|| self.root.clone());
        let u = &v["update"];
        let opencode = self.opencode_v2;
        let grok = self.runtime == "grok";
        let extension = p.method == "opencode/session/child_update";
        if extension && !self.background_updates {
            return ev;
        }
        let standard = p.method == "session/update";
        let mut attributed = None;
        if extension {
            let child = key(v, "childSessionId");
            let parent = key(v, "parentSessionId");
            if child.is_empty() || parent.is_empty() || child == parent {
                return ev;
            }
            self.children.insert(child.into());
            attributed = Some((parent, child));
            source = if v["type"] == "update" && u.is_object() {
                child
            } else {
                parent
            }
            .into();
            if v["type"] == "status" {
                let task_id = child.to_owned();
                match key(v, "status") {
                    "created" => ev.push(E::TaskStarted {
                        task_id,
                        task_type: TaskType::Agent,
                        native_type: None,
                        description: text(v, "title"),
                        tool_call_id: None,
                        child_session_id: Some(child.into()),
                        model: None,
                        background: Some(true),
                        ambient: None,
                    }),
                    "running" => ev.push(E::TaskUpdated {
                        task_id,
                        status: Some(TaskStatus::Running),
                        background: None,
                        description: None,
                        error: None,
                    }),
                    s => {
                        if matches!(s, "completed" | "failed" | "interrupted")
                            && let Some(status) = task_status(s)
                        {
                            ev.push(task_end(task_id, status))
                        }
                    }
                }
            }
        }
        if standard || extension && v["type"] == "update" && u.is_object() {
            if standard {
                if let Some(kind) = text(u, "sessionUpdate") {
                    p.method = kind
                }
                if opencode
                    && u.is_object()
                    && let Some(child) = u["_meta"]
                        .get("opencode/child-session")
                        .filter(|val| val.is_object())
                        .or_else(|| v["_meta"].get("opencode/child-session"))
                {
                    let (a, b) = (key(child, "parentID"), key(child, "id"));
                    if !a.is_empty() && !b.is_empty() && a != b {
                        attributed = Some((a, b));
                        source = b.into()
                    }
                }
                if attributed.is_some() && self.children.contains(&source) {
                    p.at.session_id = Some(source);
                    return ev;
                }
            }
            ev.extend(
                self.tools
                    .entry(source.clone())
                    .or_default()
                    .update(u, grok),
            );
            if source == self.root && ev.iter().any(|e| matches!(e, E::Usage { .. })) {
                self.active.lock().usage_seen = true
            }
            if opencode {
                let marker = &u["_meta"]["opencode/compaction"];
                let compaction_id = text(marker, "messageId");
                let trigger = text(marker, "reason");
                match key(marker, "status") {
                    "started" => ev.push(E::CompactionStarted {
                        compaction_id,
                        trigger,
                    }),
                    "completed" | "failed" => {
                        let outcome = if marker["status"] == "completed" {
                            CompactionResult::Completed
                        } else if matches!(
                            key(&marker["error"], "type"),
                            "aborted" | "compaction.interrupted"
                        ) {
                            CompactionResult::Aborted
                        } else {
                            CompactionResult::Failed
                        };
                        ev.push(E::CompactionEnded {
                            compaction_id,
                            trigger,
                            outcome,
                            reason: None,
                            request_id: None,
                        })
                    }
                    _ => {}
                }
                if u["sessionUpdate"] == "session_info_update"
                    && let Some(event) = retry_event(
                        &u["_meta"]["opencode/retry"],
                        p.at.received_at.unwrap_or_else(now_ms),
                    )
                {
                    ev.push(event)
                }
            }
        } else if !extension {
            let envelope = first_string(v, &["sessionId"]);
            let names = |v: &Value| {
                (
                    first_string(v, &["parentSessionId", "parent_session_id"]),
                    first_string(v, &["childSessionId", "child_session_id"]),
                )
            };
            let (flat_parent, flat_child) = names(v);
            let (nested_parent, nested_child) = names(u);
            let pair = flat_parent
                .zip(flat_child.or_else(|| envelope.clone()))
                .filter(|(a, b)| a != b)
                .or_else(|| nested_parent.or(envelope).zip(nested_child));
            if let Some((parent, child)) = pair {
                self.link(&parent, &child, &mut ev);
            }
            if grok {
                self.wake_usage(&p.method, v, &mut ev);
            }
            if grok && v["_meta"]["isReplay"] != true {
                grok_tasks(&p.method, u, &mut ev);
                if self.opened && v["sessionId"] == self.root {
                    self.active.lock().native(&p.method, v, &mut ev)
                }
            }
            if self.runtime == "devin" && p.method == "_cognition.ai/compaction" {
                match key(v, "status") {
                    "started" => ev.push(E::CompactionStarted {
                        compaction_id: None,
                        trigger: None,
                    }),
                    "completed" => ev.push(compact_end(CompactionResult::Completed, None)),
                    "failed" => ev.push(compact_end(CompactionResult::Failed, None)),
                    _ => {}
                }
            }
        }
        if let Some((a, b)) = attributed {
            if extension {
                self.child_fact(a, b, true, &mut ev)
            } else {
                self.link(a, b, &mut ev)
            }
        }
        if self.background_updates
            && (standard || extension && v["type"] == "update")
            && matches!(key(u, "sessionUpdate"), "tool_call" | "tool_call_update")
        {
            self.child_fact(
                &source,
                key(&u["rawOutput"]["metadata"], "sessionID"),
                false,
                &mut ev,
            );
        }
        if source == self.root {
            self.active.lock().evidence.observe(&self.runtime, p, &ev);
        } else {
            p.at.session_id = Some(source)
        }
        ev
    }
}

#[cfg(test)]
mod grok_turns {
    use super::*;

    #[test]
    fn task_completion_needs_both_ids_and_the_exact_remote_turn() {
        for (running, ended) in [
            ("remote-turn-123", "task-completed-call#0123"),
            ("remote-turn-123", "task-completed-call#123#other"),
            ("remote-turn-123", "task-completed-#123"),
            ("remote-turn-123", "task-completed-call"),
            ("remote-turn-123", "other#123"),
            ("remote-turn-", "task-completed-call#"),
            ("subagent-completed-123", "task-completed-call#123"),
        ] {
            assert!(!grok_turn_matches(running, ended), "{running} / {ended}");
        }
    }

    #[test]
    fn an_empty_queue_does_not_end_a_wake_and_a_repeated_completion_only_counts_once() {
        let mut state = Active::default();
        let mut events = vec![];
        let queue = "_x.ai/queue/changed";
        state.native(
            queue,
            &json!({"runningPromptId":"remote-turn-123"}),
            &mut events,
        );
        state.native(queue, &json!({"runningPromptId":null}), &mut events);
        assert!(state.live());
        let done = json!({"update":{"sessionUpdate":"turn_completed",
            "prompt_id":"task-completed-job#sub#123","stop_reason":"cancelled"}});
        for _ in 0..2 {
            state.native("_x.ai/session_notification", &done, &mut events);
        }
        assert!(!state.live());
        assert_eq!(
            events,
            [
                E::TurnActive { input_id: None },
                E::end(TurnOutcome::Aborted)
            ]
        );
    }

    #[test]
    fn a_wake_completed_during_a_prompt_does_not_outlive_it() {
        let mut state = Active::default();
        state.start("prompt".into(), 1, None, false);
        let mut events = vec![];
        state.native(
            "_x.ai/queue/changed",
            &json!({"runningPromptId":"remote-turn-123"}),
            &mut events,
        );
        state.native(
            "_x.ai/session_notification",
            &json!({"update":{
                "sessionUpdate":"turn_completed","prompt_id":"task-completed-call#123"
            }}),
            &mut events,
        );
        assert!(events.is_empty());
        assert!(state.pending.contains_key("prompt"));
        assert!(!state.deferred && state.spontaneous.is_none());
    }
}
