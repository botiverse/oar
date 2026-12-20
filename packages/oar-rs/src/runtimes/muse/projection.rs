use super::*;
#[derive(Default)]
struct Item {
    kind: String,
    phase: Option<String>,
    call_id: Option<String>,
    streamed: bool,
}
pub struct MuseProjection {
    root: String,
    live: Arc<Mutex<Live>>,
    items: HashMap<(String, String), Item>,
    children: HashSet<String>,
    tokens: TokenTotals,
}
pub fn muse_failure(reason: &str, e: &Value) -> TurnOutcome {
    use FailureClass::*;
    let message = first_string(e, &["message"]).unwrap_or_else(|| reason.into());
    if e["quota"].is_object() {
        let quota = &e["quota"];
        return TurnOutcome::Failed {
            failure: Quota,
            reason: message,
            credential: None,
            status: None,
            rate_limit_type: first_string(quota, &["limitKind"]),
            resets_at: quota["resetsAtMs"]
                .as_i64()
                .and_then(chrono::DateTime::from_timestamp_millis)
                .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
        };
    }
    TurnOutcome::failed(
        match key(e, "kind") {
            "authRequired" => Auth,
            "contextOverflow" => InputTooLarge,
            "stepLimit" => LimitReached,
            "configError" | "reasoningReplayRefused" => InvalidRequest,
            "modelError" if e["requestDenied"] == true => ModelRefused,
            "modelError" => match classify_failure(&message) {
                RateLimited => RateLimited,
                Overloaded => Overloaded,
                _ => Provider,
            },
            _ => Unknown,
        },
        message,
    )
}
impl MuseProjection {
    pub fn new(root: impl Into<String>) -> Self {
        Self::with_live(root.into(), Default::default())
    }
    pub(super) fn with_live(root: String, live: Arc<Mutex<Live>>) -> Self {
        Self {
            root,
            live,
            items: Default::default(),
            children: Default::default(),
            tokens: Default::default(),
        }
    }
    pub fn bind_input(&mut self, command: &str, input: &str) {
        self.live
            .lock()
            .commands
            .insert(command.into(), input.into());
    }
    pub fn fold(&mut self, method: &str, native: Value) -> (FrameBody, RecordAt) {
        let mut p = Packet::new(method, native);
        let events = self.project(&mut p);
        (FrameBody::new(method, p.native, events), p.at)
    }
    fn item(&mut self, session: &str, method: &str, b: &Value, events: &mut Vec<E>) {
        let Some(id) = first_string(b, &["itemId"]) else {
            return;
        };
        let identity = (session.to_string(), id.clone());
        let start = method == "item/started";
        let end = method == "item/completed";
        let kind = key(b, "kind");
        if start {
            self.items.insert(
                identity.clone(),
                Item {
                    kind: kind.into(),
                    call_id: first_string(b, &["callId"]),
                    phase: first_string(b, &["messagePhase"]),
                    streamed: false,
                },
            );
        }
        let prior = if end {
            self.items.remove(&identity)
        } else {
            None
        };
        let streamed = prior.as_ref().is_some_and(|m| m.streamed);
        match kind {
            "userMessage" if end => {
                let input_id = if session == self.root {
                    self.live.lock().input(b)
                } else {
                    None
                };
                events.push(E::UserMessage {
                    input: key(b, "text").into(),
                    input_id,
                    native_message_id: Some(id),
                    turn_id: first_string(b, &["turnId"]),
                    evidence: InputEvidence::TurnItem,
                })
            }
            "agentMessage" if end && !streamed => {
                if let Some(text) = first_string(b, &["text"]) {
                    events.push(E::TextDelta {
                        text,
                        message_id: Some(id),
                        phase: first_string(b, &["messagePhase"]),
                    })
                }
            }
            "reasoning" if end && !streamed => {
                let value = first_string(b, &["text"]).unwrap_or_else(|| {
                    list(&b["summary"])
                        .iter()
                        .filter_map(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                        .join("\n")
                });
                events.push(reasoning(Some(value), Some(id)))
            }
            "toolCall" => {
                let call = prior
                    .and_then(|v| v.call_id)
                    .or_else(|| first_string(b, &["callId"]))
                    .unwrap_or(id);
                if start {
                    events.push(E::tool_start(
                        call,
                        first_string(b, &["tool"]).unwrap_or_else(|| "tool".into()),
                        first_string(b, &["args"]),
                    ))
                } else if end {
                    let result = match key(b, "status") {
                        "completed" => Some(ToolResult::Ok),
                        "failed" | "cancelled" | "rejected" | "timedOut" => {
                            Some(ToolResult::Failed)
                        }
                        _ => None,
                    };
                    events.push(E::tool_end(
                        call,
                        first_string(b, &["visibleOutput"])
                            .map(|text| vec![ToolOutputPart::Text { text }]),
                        result,
                    ))
                }
            }
            "compaction" => {
                let trigger = first_string(b, &["trigger"]);
                let own = {
                    let l = self.live.lock();
                    session == self.root
                        && l.compact.is_some()
                        && trigger.as_deref() != Some("auto")
                        && b["commandId"]
                            .as_str()
                            .is_none_or(|cmd| l.compact.as_ref().is_some_and(|(id, _)| id == cmd))
                };
                let trigger = if !own && self.live.lock().compact.is_some() {
                    Some("auto".into())
                } else {
                    trigger
                };
                if start {
                    events.push(E::CompactionStarted {
                        compaction_id: Some(id),
                        trigger,
                    })
                } else if end {
                    let outcome = if b["outcome"] == "cancelled" || b["status"] == "cancelled" {
                        CompactionResult::Aborted
                    } else if b["outcome"] == "compacted"
                        || (b.get("outcome").is_none() && b["status"] == "completed")
                    {
                        CompactionResult::Completed
                    } else {
                        CompactionResult::Failed
                    };
                    let request_id = if own {
                        self.live.lock().compact.take().map(|(_, id)| id)
                    } else {
                        None
                    };
                    events.push(E::CompactionEnded {
                        compaction_id: Some(id),
                        trigger,
                        request_id,
                        outcome,
                        reason: first_string(b, &["reason"]),
                    })
                }
            }
            "subagent" => {
                let task_id = first_string(b, &["subagentId", "childSessionId"]).unwrap_or(id);
                if let Some(child) = first_string(b, &["childSessionId"])
                    && child != session
                    && self.children.insert(child.clone())
                {
                    events.push(E::link(session, child))
                }
                if start {
                    events.push(E::TaskStarted {
                        task_id,
                        task_type: TaskType::Agent,
                        native_type: None,
                        description: first_string(b, &["role", "agentPath"]),
                        tool_call_id: None,
                        child_session_id: None,
                        model: None,
                        background: None,
                        ambient: None,
                    })
                } else if end {
                    events.push(task_end(
                        task_id,
                        task_status(key(b, "status")).unwrap_or(TaskEndStatus::Failed),
                    ))
                }
            }
            _ => {}
        }
    }
}
impl Projector for MuseProjection {
    fn project(&mut self, p: &mut Packet) -> Vec<E> {
        let v = &p.native;
        let mut events = vec![];
        let session = approvals::owner(v, &self.root).to_owned();
        let root = self.root == session;
        if !root {
            p.at.session_id = Some(session.clone())
        }
        p.at.span_id =
            first_string(v, &["turnId"]).or_else(|| first_string(&v["item"], &["turnId"]));
        match p.method.as_str() {
            "session/start" | "session/fork" | "session/resume" => {
                let s = &v["session"];
                if let Some(model) = first_string(s, &["modelId"]) {
                    events.push(E::Model { model })
                }
                if let Some(id) = first_string(s, &["activeTurnId"]) {
                    self.live.lock().turn = Some(id);
                    events.push(E::TurnActive { input_id: None })
                }
            }
            "turn/started" => {
                let mut l = self.live.lock();
                let input_id = if root { l.input(v) } else { None };
                if root && let Some(id) = text(v, "turnId") {
                    l.turn = Some(id.clone());
                    l.queued
                        .retain(|k, t| *t != id && Some(k) != input_id.as_ref());
                    if let Some(input) = &input_id {
                        l.turns.insert(id, input.clone());
                    }
                }
                events.push(E::TurnActive { input_id })
            }
            "turn/unqueued" if root => {
                let mut l = self.live.lock();
                if let Some(cmd) = text(v, "commandId") {
                    l.commands.remove(&cmd);
                }
                if let Some(id) = text(v, "turnId") {
                    l.turns.remove(&id);
                    l.queued.retain(|_, t| *t != id);
                }
            }
            "turn/completed" => {
                let mut l = self.live.lock();
                let turn_id = text(v, "turnId");
                let outcome = match key(v, "terminal") {
                    "completed" => TurnOutcome::completed(),
                    "cancelled" => TurnOutcome::Aborted,
                    _ => muse_failure(
                        &first_string(v, &["reason", "terminal"])
                            .unwrap_or_else(|| "failed".into()),
                        &v["error"],
                    ),
                };
                let fork_anchor = if root && outcome.is_completed() {
                    turn_id.clone()
                } else {
                    None
                };
                let input_id = if root {
                    l.epoch += 1;
                    l.turn = None;
                    turn_id.and_then(|t| l.turns.remove(&t))
                } else {
                    None
                };
                events.push(E::TurnEnded {
                    outcome,
                    input_id,
                    input_ids: None,
                    fork_anchor,
                })
            }
            "turn/retryScheduled" | "turn/modelRetryScheduled" => {
                if let Some(attempt) = v["attempt"].as_u64() {
                    events.push(E::Retry {
                        attempt,
                        max_attempts: v["maxAttempts"].as_u64(),
                        delay_ms: v["retryDelayMs"].as_f64().or_else(|| v["delayMs"].as_f64()),
                        reason: first_string(v, &["reason"]),
                    });
                }
            }
            "session/contextUsage" => {
                if let Some(tokens) = v["usedTokens"].as_i64() {
                    let window = v["windowTokens"].as_i64();
                    events.push(E::Usage {
                        usage: UsageReport {
                            context: Some(ContextUsage {
                                tokens: Some(tokens),
                                context_window: window,
                                percent: window
                                    .filter(|n| *n > 0)
                                    .map(|n| (tokens as f64 * 1000. / n as f64).round() / 10.),
                            }),
                            ..Default::default()
                        },
                    })
                }
            }
            "session/tokenUsage" if root => {
                let u = &v["usage"];
                if let (Some(input), Some(output)) =
                    (v["promptTokens"].as_i64(), u["outputTokens"].as_i64())
                {
                    self.tokens = self.tokens
                        + TokenTotals {
                            input,
                            output,
                            reasoning: u["reasoningTokens"].as_i64().filter(|n| *n > 0),
                            cache_read: number(u, &["cacheReadTokens", "cachedTokens"]),
                            cache_write: u["cacheWriteTokens"].as_i64(),
                        };
                    events.push(E::Usage {
                        usage: UsageReport {
                            tokens: Some(self.tokens),
                            ..Default::default()
                        },
                    })
                }
            }
            "session/modelChanged" | "session/reasoningEffortChanged" => selection(v, &mut events),
            "item/started" | "item/updated" | "item/completed" => {
                self.item(&session, &p.method, &v["item"], &mut events)
            }
            "item/delta" => {
                if let (Some(id), Some(delta)) = (text(v, "itemId"), first_string(v, &["delta"]))
                    && let Some(item) = self.items.get_mut(&(session, id.clone()))
                {
                    let field = v["field"].as_str().unwrap_or("text");
                    match item.kind.as_str() {
                        "agentMessage" if field == "text" => {
                            item.streamed = true;
                            events.push(E::TextDelta {
                                text: delta,
                                message_id: Some(id),
                                phase: item.phase.clone(),
                            })
                        }
                        "reasoning" if field == "text" || field.starts_with("summary.") => {
                            item.streamed = true;
                            events.push(reasoning(Some(delta), Some(id)))
                        }
                        "toolCall" if field == "output" => events.push(E::ToolCallProgress {
                            call_id: item.call_id.clone().unwrap_or(id),
                            output: None,
                            output_delta: Some(delta),
                        }),
                        _ => {}
                    }
                }
            }
            "turn/start" => {
                if let Some(input_id) = self.live.lock().commands.get(key(v, "commandId")).cloned()
                {
                    events.push(E::InputQueued { input_id })
                }
            }
            "userInput/settled" if root => {
                let mut l = self.live.lock();
                if let Some(id) = l
                    .pending
                    .iter()
                    .find_map(|(rid, (uid, _))| (uid == key(v, "userInputId")).then(|| rid.clone()))
                {
                    l.pending.remove(&id);
                    events.push(E::AppRequestCancelled { request_id: id })
                }
            }
            "oar/approval_withdrawn" => {
                p.at.span_id = None;
                if let Some(request_id) = p.cancelled_request.take() {
                    events.push(E::AppRequestCancelled { request_id })
                }
            }
            _ => {}
        }
        if let Some(child) = approvals::child(v)
            && child != self.root
            && self.children.insert(child.into())
        {
            events.push(E::link(&self.root, child));
        }
        events
    }
    fn on_exit(&mut self, k: &SessionKernel) {
        for mut packet in approvals::retire(&self.live, None) {
            let events = self.project(&mut packet);
            k.frame_at(
                FrameBody::new(packet.method, packet.native, events),
                packet.at,
            );
        }
    }
}
