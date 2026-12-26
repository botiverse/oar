//! Shared Claude, Qoder and Qwen stream-json folding.
use super::*;
use crate::EventBody as E;
use content::Partials;
use usage::Usage;

#[derive(Default)]
pub(super) struct Active {
    pub fallback: abort::AbortFallback,
    pub abort: bool,
    pub can_cancel: bool,
    pub compact: Option<String>,
    current: Option<String>,
    unstarted: HashSet<String>,
    unacknowledged: HashSet<String>,
    inputs: HashSet<String>,
    native: bool,
    unclaimed: bool,
    queued: Option<String>,
    prompted: bool,
    startup: bool,
}
impl Active {
    pub fn prompt(&mut self, id: &str, lifecycle: bool) {
        self.abort = false;
        self.prompted = true;
        self.unclaimed = false;
        self.current = Some(id.into());
        self.queued = None;
        if lifecycle {
            self.inputs.insert(id.into());
            self.unstarted.insert(id.into());
            self.unacknowledged.insert(id.into());
        }
    }
    pub fn cancel_queued(&self) -> bool {
        self.can_cancel && !self.unstarted.is_empty()
    }
    fn forget(&mut self, id: &str) {
        self.inputs.remove(id);
        self.unstarted.remove(id);
        self.unacknowledged.remove(id);
        if self.current.as_deref() == Some(id) {
            self.current = None;
            self.prompted = self.native;
            self.unclaimed = false
        }
        if self.queued.as_deref() == Some(id) {
            self.queued = None
        }
    }
    fn lifecycle(&mut self, id: &str, stage: &str, runtime: &str, ev: &mut Vec<E>) {
        if !self.inputs.contains(id) {
            return;
        }
        let input_id = Some(id.into());
        match stage {
            "queued" => {
                self.unacknowledged.remove(id);
                ev.push(E::InputQueued {
                    input_id: id.into(),
                });
                if self.current.as_deref() == Some(id) {
                    if self.unclaimed {
                        ev.push(E::TurnActive { input_id: None })
                    }
                    self.prompted = self.native;
                    self.unclaimed = false;
                    self.queued = input_id
                }
            }
            "started" => {
                self.unstarted.remove(id);
                self.unacknowledged.remove(id);
                self.native = true;
                self.prompted = true;
                self.unclaimed = false;
                if self.queued == input_id {
                    self.queued = None
                }
                ev.push(E::TurnActive { input_id })
            }
            "cancelled" => {
                if self.unstarted.contains(id) {
                    ev.push(E::InputDropped {
                        input_id,
                        request_id: None,
                        reason: InputDrop::TurnInterrupted,
                        failure: None,
                        message: None,
                    })
                }
                self.forget(id)
            }
            "completed" | "replay" => {
                let duplicate = self.unacknowledged.contains(id);
                if duplicate {
                    let message = if runtime == "claude" {
                        "claude ignored the input: its inputId was already used in this session"
                    } else {
                        "Qoder refused the input"
                    };
                    ev.push(E::InputDropped {
                        input_id,
                        request_id: None,
                        reason: InputDrop::RuntimeRefused,
                        failure: Some(FailureClass::InvalidRequest),
                        message: Some(message.into()),
                    })
                }
                if duplicate || stage == "completed" {
                    self.forget(id)
                }
            }
            _ => {}
        }
    }
    fn initialized(&mut self, runtime: &str, ev: &mut Vec<E>) {
        if runtime == "qoder" {
            if !self.startup {
                self.startup = true;
                return;
            }
            if self.current.is_some() {
                return;
            }
        }
        if runtime == "qwen" {
            ev.push(E::TurnActive {
                input_id: self.current.clone(),
            })
        } else if !self.prompted {
            ev.push(E::TurnActive { input_id: None })
        } else if !self.native
            && self
                .current
                .as_ref()
                .is_some_and(|id| self.unstarted.contains(id))
        {
            self.unclaimed = true
        }
        self.prompted = true;
        self.native = true;
    }
    fn ended(&mut self) {
        self.fallback.clear();
        self.prompted = false;
        self.native = false;
        self.unclaimed = false;
        if self.queued.is_none() {
            self.current = None
        }
        self.abort = false
    }
}
fn tier(v: &Value, ev: &mut Vec<E>) {
    let tier = match key(v, "fast_mode_state") {
        "on" => "fast",
        "off" | "cooldown" => "default",
        _ => return,
    };
    ev.push(E::ServiceTier {
        service_tier: tier.into(),
    })
}
fn reset(info: &Value) -> Option<String> {
    if info["status"] != "rejected"
        || matches!(key(info, "overageStatus"), "allowed" | "allowed_warning")
    {
        return None;
    }
    let millis = (info["resetsAt"].as_f64()? * 1000.) as i64;
    Some(
        chrono::DateTime::from_timestamp_millis(millis)?
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    )
}
fn outcome(runtime: &str, v: &Value, a: &Value, abort: bool, limit: Option<String>) -> TurnOutcome {
    use FailureClass::*;
    let subtype = key(v, "subtype");
    if runtime != "qoder" && abort
        || runtime == "qoder"
            && matches!(
                key(v, "terminal_reason"),
                "aborted_streaming" | "aborted_tools"
            )
    {
        return TurnOutcome::Aborted;
    }
    let diagnostic = if synthetic(a) {
        list(&a["message"]["content"])
            .iter()
            .filter(|b| b["type"] == "text")
            .filter_map(|b| b["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        String::new()
    };
    if runtime == "claude"
        && (v["stop_reason"] == "refusal" || a["message"]["stop_reason"] == "refusal")
    {
        return TurnOutcome::failed(
            ModelRefused,
            if diagnostic.is_empty() {
                first_string(v, &["result"]).unwrap_or_else(|| "refusal".into())
            } else {
                diagnostic
            },
        );
    }
    if v["is_error"] != true
        && !(synthetic(a) && (a["is_api_error_message"] == true || a["error"].is_string()))
    {
        return TurnOutcome::Completed {
            structured_output: v
                .get(if runtime == "qwen" {
                    "structured_result"
                } else {
                    "structured_output"
                })
                .cloned(),
        };
    }
    let errors = list(&v["errors"])
        .iter()
        .filter_map(Value::as_str)
        .filter(|s| runtime != "claude" || !s.is_empty())
        .collect::<Vec<_>>()
        .join(if runtime == "claude" { "; " } else { "\n" });
    if runtime != "claude" {
        let reason = if runtime == "qwen" {
            text(&v["error"], "message").unwrap_or_else(|| format!("Qwen result: {subtype}"))
        } else if list(&v["errors"]).iter().any(Value::is_string) {
            errors
        } else {
            text(v, "result").unwrap_or_else(|| format!("Qoder result: {subtype}"))
        };
        let failure = if runtime == "qoder" && (v["error_code"] == 118 || v["error_code"] == "118")
        {
            Billing
        } else if subtype == "error_max_turns" {
            LimitReached
        } else {
            Unknown
        };
        return TurnOutcome::failed(failure, reason);
    }
    let reason = if !diagnostic.is_empty() {
        diagnostic
    } else if errors.is_empty() && !key(v, "result").is_empty() {
        key(v, "result").into()
    } else if subtype != "success" && !subtype.is_empty() {
        if errors.is_empty() {
            subtype.into()
        } else {
            format!("{subtype}: {errors}")
        }
    } else if !errors.is_empty() {
        errors
    } else {
        "error".into()
    };
    let status = v["api_error_status"]
        .as_u64()
        .or_else(|| a["api_error_status"].as_u64())
        .and_then(|n| u16::try_from(n).ok());
    let mut credential = None;
    let mut resets_at = None;
    let mut rate_limit_type = None;
    let failure = match (subtype, key(a, "error")) {
        _ if v["terminal_reason"] == "prompt_too_long" => InputTooLarge,
        ("error_max_turns" | "error_max_budget_usd", _) => LimitReached,
        ("error_max_structured_output_retries", _) => OutputSchema,
        (_, "authentication_failed") => {
            credential = match status {
                None => Some(CredentialProblem::Missing),
                Some(401) => Some(CredentialProblem::Rejected),
                _ => None,
            };
            Auth
        }
        _ if a["api_error"] == "usage_limit_reached" => {
            let info = &a["api_error_params"]["rate_limit_info"];
            resets_at = reset(info);
            rate_limit_type = text(info, "rateLimitType");
            Quota
        }
        (_, "rate_limit") if limit.is_some() => {
            resets_at = limit;
            Quota
        }
        (_, "verification_required") => Auth,
        (_, "overloaded") => Overloaded,
        (_, "model_not_found") => ModelUnavailable,
        (_, "rate_limit") => RateLimited,
        (_, "billing_error") => Billing,
        (_, "invalid_request") => {
            if classify_failure(&reason) == InputTooLarge {
                InputTooLarge
            } else {
                InvalidRequest
            }
        }
        _ => match status {
            Some(400) => match classify_failure(&reason) {
                InputTooLarge => InputTooLarge,
                Quota => Quota,
                _ => InvalidRequest,
            },
            Some(401 | 403) => Auth,
            Some(402) => Billing,
            Some(404) => ModelUnavailable,
            Some(429) => RateLimited,
            Some(503 | 529) => Overloaded,
            Some(500..=599) => Provider,
            _ => Unknown,
        },
    };
    TurnOutcome::Failed {
        failure,
        reason,
        status,
        credential,
        resets_at,
        rate_limit_type,
    }
}
fn synthetic(v: &Value) -> bool {
    v["is_api_error_message"] == true || v["message"]["model"] == "<synthetic>"
}

pub struct StreamProjection {
    runtime: String,
    pub(super) active: Arc<Mutex<Active>>,
    partials: HashMap<Vec<String>, Partials>,
    agents: HashMap<String, Vec<String>>,
    child_models: HashMap<Vec<String>, String>,
    compacting: HashSet<Vec<String>>,
    descriptions: HashMap<(Vec<String>, String), String>,
    usage: Usage,
    failures: HashMap<Vec<String>, Value>,
    anchor: Option<String>,
    limit: Option<String>,
}
impl StreamProjection {
    pub fn new(runtime: impl Into<String>, resumed: bool) -> Self {
        let runtime = runtime.into();
        let mut usage = Usage::default();
        usage.unknown = resumed && runtime != "qoder";
        Self {
            runtime,
            usage,
            active: Default::default(),
            partials: Default::default(),
            agents: Default::default(),
            child_models: Default::default(),
            compacting: Default::default(),
            descriptions: Default::default(),
            failures: Default::default(),
            anchor: None,
            limit: None,
        }
    }
    pub fn prompted(&mut self, id: &str) {
        self.active.lock().prompt(id, self.runtime != "qwen")
    }
    pub fn interrupted(&mut self) {
        self.active.lock().abort = true
    }
    /// Suppress totals while replaying a trace from a runtime that did not
    /// expose token measurements. Its zero counters do not prove zero usage.
    pub fn hide_token_usage(&mut self) {
        self.usage.unknown = true
    }
    pub fn set_baseline(&mut self, value: &Value) {
        self.usage.baseline(value)
    }
    fn child_model(&mut self, path: &[String], v: &Value, ev: &mut Vec<E>) {
        if let Some(model) = first_string(v, &["model"])
            && self.child_models.get(path) != Some(&model)
        {
            self.child_models.insert(path.to_vec(), model.clone());
            ev.push(E::Model { model })
        }
    }
    fn task(&mut self, v: &Value, path: &[String]) -> Option<E> {
        let qwen = self.runtime == "qwen";
        let claude = self.runtime == "claude";
        let sub = key(v, "subtype");
        let m = if qwen { &v["data"] } else { v };
        let task_id = first_string(m, &["task_id"])?;
        let ident = (path.to_vec(), task_id.clone());
        match sub {
            "task_started" => {
                let native_type = if qwen {
                    text(m, "subagent_type")
                } else if claude {
                    first_string(m, &["task_type"])
                } else {
                    text(m, "task_type")
                };
                let task_type = match native_type.as_deref() {
                    Some(_) if qwen => TaskType::Agent,
                    Some("local_agent") => TaskType::Agent,
                    Some("remote_agent" | "in_process_teammate") if claude => TaskType::Agent,
                    Some("local_bash") if claude => TaskType::Shell,
                    Some("mcp_task") if claude => TaskType::Tool,
                    Some("local_workflow") if claude => TaskType::Workflow,
                    _ => TaskType::Other,
                };
                let description = if claude {
                    first_string(m, &["description"])
                } else {
                    text(m, "description")
                };
                if let Some(s) = &description {
                    self.descriptions.insert(ident, s.clone());
                }
                Some(E::TaskStarted {
                    task_id,
                    task_type,
                    native_type,
                    description,
                    tool_call_id: if claude {
                        first_string(m, &["tool_use_id"])
                    } else {
                        text(m, "tool_use_id")
                    },
                    child_session_id: None,
                    model: None,
                    background: if claude {
                        m["is_backgrounded"].as_bool()
                    } else {
                        None
                    },
                    ambient: if claude { m["ambient"].as_bool() } else { None },
                })
            }
            "task_updated" | "task_progress" if !qwen => {
                let patch = if sub == "task_progress" {
                    m
                } else {
                    &m["patch"]
                };
                let description = text(patch, "description")
                    .filter(|s| !claude || sub == "task_progress" || !s.is_empty());
                if sub == "task_progress"
                    && (description.is_none()
                        || self.descriptions.get(&ident) == description.as_ref())
                {
                    return None;
                }
                if let Some(s) = &description {
                    self.descriptions.insert(ident, s.clone());
                }
                let status = if sub == "task_progress" {
                    None
                } else if patch["status"] == "killed" {
                    Some(TaskStatus::Stopped)
                } else {
                    serde_json::from_value(patch["status"].clone()).ok()
                };
                Some(E::TaskUpdated {
                    task_id,
                    status,
                    description,
                    background: if sub == "task_updated" && claude {
                        patch["is_backgrounded"].as_bool()
                    } else {
                        None
                    },
                    error: if sub == "task_progress" {
                        None
                    } else {
                        text(patch, "error").filter(|s| !claude || !s.is_empty())
                    },
                })
            }
            "task_notification" => {
                let status = match key(m, "status") {
                    "completed" => TaskEndStatus::Completed,
                    "failed" => TaskEndStatus::Failed,
                    "stopped" => TaskEndStatus::Stopped,
                    "killed" if !qwen => TaskEndStatus::Stopped,
                    _ => return None,
                };
                if qwen {
                    return Some(task_end(task_id, status));
                }
                Some(E::TaskEnded {
                    task_id,
                    status,
                    output: None,
                    summary: text(m, "summary").filter(|s| !claude || !s.is_empty()),
                    output_file: first_string(m, &["output_file"]),
                })
            }
            _ => None,
        }
    }
}
impl Projector for StreamProjection {
    fn on_exit(&mut self, _: &SessionKernel) {
        self.active.lock().fallback.clear()
    }
    fn project(&mut self, p: &mut Packet) -> Vec<E> {
        let v = &p.native;
        let mut ev = vec![];
        let ty = key(v, "type");
        let sub = key(v, "subtype");
        if !ty.is_empty() {
            p.method = if sub.is_empty() {
                ty.into()
            } else {
                format!("{ty}/{sub}")
            }
        }
        let path = &mut p.at.agent_path;
        if let Some(parent) = first_string(v, &["parent_tool_use_id"]) {
            *path = self.agents.get(&parent).cloned().unwrap_or_default();
            path.push(parent)
        }
        let root = path.is_empty();
        let claude = self.runtime == "claude";
        let body = &v["message"];
        match ty {
            "command_lifecycle" if root => {
                let mut state = self.active.lock();
                let id = key(v, "command_uuid");
                let stage = key(v, "state");
                if state.compact.as_deref() == Some(id)
                    && matches!(stage, "completed" | "cancelled")
                {
                    p.response_to = state.compact.take();
                    state.ended();
                    if stage == "cancelled" {
                        ev.push(compact_end(
                            CompactionResult::Aborted,
                            p.response_to.clone(),
                        ))
                    }
                } else {
                    state.lifecycle(id, stage, &self.runtime, &mut ev)
                }
            }
            "assistant" | "stream_event" => {
                if ty == "assistant" && claude {
                    if synthetic(v) || v["error"].is_string() || body["stop_reason"] == "refusal" {
                        self.failures.insert(path.clone(), v.clone());
                    } else {
                        self.failures.remove(path);
                    }
                    if root {
                        self.usage.assistant(body);
                        if list(&body["content"])
                            .iter()
                            .any(|b| b["type"] == "tool_use")
                        {
                            self.anchor = None
                        } else if let Some(id) = first_string(v, &["uuid"]) {
                            self.anchor = Some(id)
                        }
                    }
                    if synthetic(v) {
                        return ev;
                    }
                    if !root {
                        self.child_model(path, body, &mut ev)
                    }
                }
                let partial = self.partials.entry(path.clone()).or_default();
                if ty == "stream_event" {
                    ev.extend(partial.delta(&v["event"], self.runtime == "qoder"))
                } else {
                    partial.assistant(body, &self.runtime, &mut ev)
                }
                if !root {
                    for b in list(&body["content"])
                        .iter()
                        .chain(std::iter::once(&v["event"]["content_block"]))
                    {
                        if b["type"] == "tool_use"
                            && let Some(id) = text(b, "id")
                        {
                            self.agents.insert(id, path.clone());
                        }
                    }
                }
            }
            "user" => {
                for b in list(&body["content"]) {
                    if b["type"] == "tool_result"
                        && let Some(id) = text(b, "tool_use_id")
                    {
                        ev.push(E::tool_end(
                            id,
                            tool_content(&b["content"]),
                            Some(if b["is_error"] == true {
                                ToolResult::Failed
                            } else {
                                ToolResult::Ok
                            }),
                        ));
                        if root {
                            self.anchor = None
                        }
                    }
                }
                if v["isReplay"] == true
                    && let Some(id) = text(v, "uuid")
                {
                    if body["content"].is_array() {
                        ev.push(E::UserMessage {
                            input: read_text(&body["content"]),
                            input_id: Some(id.clone()),
                            native_message_id: Some(id.clone()),
                            turn_id: None,
                            evidence: InputEvidence::Acknowledged,
                        })
                    }
                    if root {
                        self.active
                            .lock()
                            .lifecycle(&id, "replay", &self.runtime, &mut ev)
                    }
                }
            }
            "system" => {
                match sub {
                    "init" => {
                        if root {
                            let mut state = self.active.lock();
                            state.can_cancel = list(&v["capabilities"])
                                .iter()
                                .any(|s| s == "interrupt_cancel_queued_v1");
                            state.initialized(&self.runtime, &mut ev);
                        }
                        if !root && claude {
                            self.child_model(path, v, &mut ev)
                        } else if let Some(model) = text(v, "model") {
                            ev.push(E::Model { model })
                        }
                    }
                    "compact_boundary" => {
                        self.compacting.remove(path);
                        if root {
                            self.usage.compacted()
                        }
                        ev.push(E::CompactionEnded {
                            compaction_id: None,
                            request_id: if root {
                                self.active.lock().compact.clone()
                            } else {
                                None
                            },
                            trigger: text(&v["compact_metadata"], "trigger"),
                            reason: None,
                            outcome: CompactionResult::Completed,
                        })
                    }
                    "status" if self.runtime != "qwen" => {
                        if v["compact_result"] == "failed" {
                            ev.push(E::CompactionEnded {
                                compaction_id: None,
                                request_id: self.active.lock().compact.clone(),
                                trigger: None,
                                reason: text(v, "compact_error"),
                                outcome: CompactionResult::Failed,
                            });
                            self.compacting.remove(path);
                        } else if v["status"] == "compacting"
                            && self.compacting.insert(path.clone())
                        {
                            ev.push(E::CompactionStarted {
                                compaction_id: None,
                                trigger: None,
                            })
                        } else if v["status"].is_null() {
                            self.compacting.remove(path);
                        }
                    }
                    _ => ev.extend(self.task(v, path)),
                }
                if claude {
                    tier(v, &mut ev)
                }
            }
            "result" => {
                let mut active = self.active.lock();
                if claude {
                    tier(v, &mut ev)
                }
                ev.extend(self.usage.report(v, path, &self.runtime));
                let a = self.failures.remove(path).unwrap_or_default();
                let result = outcome(
                    &self.runtime,
                    v,
                    &a,
                    active.abort && root,
                    self.limit.clone(),
                );
                let fork_anchor = if root && claude && !matches!(result, TurnOutcome::Aborted) {
                    self.anchor.take()
                } else {
                    None
                };
                if root {
                    active.ended();
                    self.anchor = None;
                    if claude {
                        active.compact = None
                    }
                }
                self.compacting.remove(path);
                if self.runtime == "qwen" {
                    self.partials.remove(path);
                }
                ev.push(E::TurnEnded {
                    outcome: result,
                    input_id: text(v, "user_message_uuid"),
                    input_ids: serde_json::from_value(v["user_message_uuids"].clone()).ok(),
                    fork_anchor,
                })
            }
            "rate_limit_event" if claude => self.limit = reset(&v["rate_limit_info"]),
            "control_cancel_request" => {
                if let Some(request_id) = text(v, "request_id") {
                    ev.push(E::AppRequestCancelled { request_id })
                }
            }
            _ => {}
        }
        ev
    }
}
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ProjectionCommand {
    Frame {
        body: FrameBody,
        agent_path: Vec<String>,
    },
    Respond {
        request_id: String,
        body: ResponseBody,
    },
    ToApp {
        id: String,
        #[serde(rename = "type")]
        ty: String,
        native: Value,
        #[serde(default)]
        agent_path: Vec<String>,
    },
}
impl StreamProjection {
    /// Fold one native stdout message for offline replay. Use prompted before
    /// each host prompt to distinguish it from an autonomous turn.
    pub fn fold(&mut self, native: Value) -> Vec<ProjectionCommand> {
        let ty = key(&native, "type");
        if ty == "control_response"
            && let Some(request_id) = text(&native["response"], "request_id")
        {
            let response = &native["response"];
            let body = if response["subtype"] == "error" || response["error"].is_string() {
                ResponseBody::Rejected {
                    code: RejectionCode::RuntimeRefused,
                    reason: text(response, "error")
                        .unwrap_or_else(|| "control request failed".into()),
                    native: Some(native),
                    failure: None,
                }
            } else {
                ResponseBody::Accepted {
                    native: Some(native),
                    queued: None,
                }
            };
            return vec![ProjectionCommand::Respond { request_id, body }];
        }
        let app_request = ty == "control_request";
        let mut p = Packet::new(ty.to_string(), native);
        let events = self.project(&mut p);
        let question = app_request.then(|| ProjectionCommand::ToApp {
            id: text(&p.native, "request_id").unwrap_or_else(new_id),
            ty: text(&p.native["request"], "subtype").unwrap_or_else(|| p.method.clone()),
            native: p.native.clone(),
            agent_path: p.at.agent_path.clone(),
        });
        let mut result = vec![ProjectionCommand::Frame {
            body: FrameBody::new(p.method, p.native, events),
            agent_path: p.at.agent_path,
        }];
        result.extend(question);
        result
    }
}
