use super::*;
use indexmap::IndexMap;
use std::collections::HashSet;

pub fn factory_tokens(v: &Value) -> Option<TokenTotals> {
    let cache_read = v["cacheReadTokens"].as_i64();
    let cache_write = v["cacheCreationTokens"].as_i64();
    Some(TokenTotals {
        input: v["inputTokens"]
            .as_i64()?
            .saturating_add(cache_read.unwrap_or_default())
            .saturating_add(cache_write.unwrap_or_default()),
        output: v["outputTokens"].as_i64()?,
        cache_read,
        cache_write,
        reasoning: None,
    })
}
pub fn factory_outcome(cause: &str, message: Option<String>) -> TurnOutcome {
    use FailureClass::*;
    let message = message.unwrap_or_else(|| format!("Factory droid turn ended: {cause}"));
    let kind = match cause {
        "completed" | "spec_handoff" => return TurnOutcome::completed(),
        "cancelled" => return TurnOutcome::Aborted,
        "model_usage_exhausted" => Quota,
        "model_rate_limited" => RateLimited,
        "model_authentication_failed" => Auth,
        "model_request_rejected" | "prompt_rejected" => InvalidRequest,
        "model_provider_unreachable" | "model_provider_unavailable" => Provider,
        "structured_output_missing"
        | "structured_output_invalid"
        | "structured_output_schema_invalid" => OutputSchema,
        "process_exit" => RuntimeExited,
        _ => classify_failure(&message),
    };
    TurnOutcome::failed(kind, message)
}
#[derive(Default)]
pub(super) struct Live {
    pub active: Option<String>,
    pub spontaneous: bool,
    pub sent: IndexMap<String, String>,
    pub compact: bool,
    pub aborts: HashSet<String>,
    pub session_id: String,
}
impl Live {
    pub fn rollback(&mut self, id: &str) {
        if let Some(input) = self.sent.shift_remove(id)
            && self.active.as_ref() == Some(&input)
        {
            self.active = None;
            self.spontaneous = false;
            self.aborts.clear()
        }
    }
    pub fn busy(&self) -> bool {
        self.active.is_some() || self.spontaneous
    }
}
#[derive(Default)]
pub struct FactoryProjection {
    calls: HashSet<String>,
    own: TokenTotals,
    children: Option<TokenTotals>,
    error: Option<String>,
    pub(super) live: Arc<Mutex<Live>>,
}
fn tool(block: &Value, calls: &mut HashSet<String>, events: &mut Vec<E>, update: bool) {
    let Some(id) = text(block, "id") else { return };
    let input = detail(&block["input"]).unwrap_or_else(|| "{}".into());
    if calls.insert(id.clone()) {
        events.push(E::tool_start(
            id,
            text(block, "name").unwrap_or_else(|| "unknown".into()),
            Some(input),
        ))
    } else if update {
        events.push(E::ToolCallInput { call_id: id, input })
    }
}
impl FactoryProjection {
    pub fn sent(&mut self, request_id: &str, input_id: &str, prompt: bool) {
        let mut l = self.live.lock();
        l.sent.insert(request_id.into(), input_id.into());
        if prompt {
            l.active = Some(input_id.into())
        }
    }
    pub fn fold(&mut self, native: Value) -> FrameBody {
        let method = text(&native, "method").unwrap_or_else(|| "notification".into());
        let mut p = Packet::new(method, native);
        let events = self.project(&mut p);
        FrameBody::new(p.method, p.native, events)
    }
}
impl Projector for FactoryProjection {
    fn project(&mut self, p: &mut Packet) -> Vec<E> {
        let mut events = vec![];
        let mut live = self.live.lock();
        let result = &p.native["result"];
        match p.method.as_str() {
            "droid.initialize_session" | "droid.load_session" => {
                selection(&result["settings"], &mut events)
            }
            "droid.get_context_stats" if !p.error => {
                if let (Some(n), Some(w)) = (result["used"].as_i64(), result["limit"].as_i64()) {
                    let percent = (w > 0).then(|| (n as f64 * 1000. / w as f64).round() / 10.);
                    events.push(E::Usage {
                        usage: UsageReport {
                            context: Some(ContextUsage {
                                tokens: Some(n),
                                context_window: Some(w),
                                percent,
                            }),
                            ..Default::default()
                        },
                    })
                }
            }
            "droid.add_user_message" if p.error => {
                if let Some(id) = p.response_to.as_deref() {
                    live.rollback(id)
                }
            }
            "droid.compact_session" => {
                live.compact = false;
                if p.error {
                    p.method.push_str("/error")
                }
            }
            "unparsed" => p.method = "stdout".into(),
            "droid.session_notification" => {}
            _ => return events,
        }
        if p.method != "droid.session_notification" {
            return events;
        }
        let n = &p.native["params"]["notification"];
        let kind = key(n, "type");
        if !kind.is_empty() {
            p.method = kind.into()
        }
        match kind {
            "droid_working_state_changed"
                if !matches!(key(n, "newState"), "idle" | "compacting_conversation")
                    && !live.busy() =>
            {
                live.spontaneous = true;
                events.push(E::TurnActive { input_id: None })
            }
            "settings_updated" => selection(&n["settings"], &mut events),
            "assistant_text_delta" | "thinking_text_delta" => {
                if let Some(delta) = first_string(n, &["textDelta"]) {
                    let id = text(n, "messageId");
                    events.push(if kind == "assistant_text_delta" {
                        E::TextDelta {
                            text: delta,
                            message_id: id,
                            phase: None,
                        }
                    } else {
                        reasoning(Some(delta), id)
                    })
                }
            }
            "tool_call" => tool(&n["toolUse"], &mut self.calls, &mut events, true),
            "tool_result" => {
                if let Some(id) = text(n, "toolUseId") {
                    let content = if let Some(parts) = n["content"].as_array() {
                        Some(
                            parts
                                .iter()
                                .map(|b| {
                                    if b["type"] == "image"
                                        && let (Some(data), Some(media_type)) = (
                                            text(&b["source"], "data"),
                                            text(&b["source"], "media_type"),
                                        )
                                    {
                                        ToolOutputPart::Image { media_type, data }
                                    } else {
                                        tool_output_part(b)
                                    }
                                })
                                .collect(),
                        )
                    } else {
                        tool_content(&n["content"])
                    };
                    events.push(E::tool_end(
                        id,
                        content,
                        n["isError"].as_bool().map(|e| {
                            if e {
                                ToolResult::Failed
                            } else {
                                ToolResult::Ok
                            }
                        }),
                    ))
                }
            }
            "create_message" => {
                let m = &n["message"];
                if m["role"] == "assistant" {
                    for b in list(&m["content"])
                        .iter()
                        .filter(|b| b["type"] == "tool_use")
                    {
                        tool(b, &mut self.calls, &mut events, false)
                    }
                } else if m["role"] == "user"
                    && let Some(id) = text(n, "requestId")
                    && let Some(input_id) = live.sent.get(&id).cloned()
                    && m["id"] == input_id
                {
                    live.sent.shift_remove(&id);
                    events.push(E::UserMessage {
                        input: read_text(&m["content"]),
                        input_id: Some(input_id.clone()),
                        native_message_id: Some(input_id),
                        turn_id: live.active.clone(),
                        evidence: InputEvidence::TurnItem,
                    })
                }
            }
            "queued_messages_discarded" | "queued_message_handed_back" => {
                for id in list(&n["drainedRequestIds"])
                    .iter()
                    .chain(list(&n["messages"]).iter().map(|x| &x["requestId"]))
                    .chain([&n["requestId"]])
                    .filter_map(Value::as_str)
                {
                    if let Some(input) = live.sent.get(id).cloned() {
                        live.rollback(id);
                        events.push(E::InputDropped {
                            request_id: Some(id.into()),
                            input_id: Some(input),
                            reason: InputDrop::TurnInterrupted,
                            failure: None,
                            message: None,
                        })
                    }
                }
            }
            "error" => {
                if let Some(msg) = text(n, "message") {
                    self.error = Some(msg)
                }
            }
            "llm_retry" => {
                if let Some(attempt) = n["attempt"].as_u64() {
                    events.push(E::Retry {
                        attempt,
                        reason: text(n, "reason"),
                        delay_ms: None,
                        max_attempts: None,
                    });
                }
            }
            "session_compacted" => events.push(compact_end(CompactionResult::Completed, None)),
            "agent_turn_completed" => {
                if let Some(t) = factory_tokens(&n["childTokenUsage"])
                    && (t.input > 0 || t.output > 0)
                {
                    self.children = Some(self.children.unwrap_or_default() + t)
                }
                if let Some(t) = factory_tokens(&n["tokenUsage"]) {
                    self.own = self.own + t;
                    events.push(E::Usage {
                        usage: UsageReport {
                            tokens: Some(self.own),
                            total: self.children.map(|c| self.own + c),
                            ..Default::default()
                        },
                    })
                }
                let input_id = text(n, "turnId");
                // Droid may report a previously returned input as cancelled
                // long after the next turn has started. Keep the raw frame
                // and usage, without ending or disarming that newer turn.
                if n["reason"] == "cancelled"
                    && input_id.is_some()
                    && live.active.is_some()
                    && live.active != input_id
                {
                    return events;
                }
                let outcome =
                    factory_outcome(n["reason"].as_str().unwrap_or("error"), self.error.take());
                live.sent.retain(|_, id| Some(&*id) != input_id.as_ref());
                if input_id.is_none() || live.active.is_none() || live.active == input_id {
                    live.active = None;
                    live.spontaneous = false;
                    live.aborts.clear()
                }
                events.push(E::TurnEnded {
                    input_id,
                    outcome,
                    input_ids: None,
                    fork_anchor: None,
                });
                if !live.busy()
                    && let Some(input) = live.sent.values().next().cloned()
                {
                    live.active = Some(input.clone());
                    live.spontaneous = true;
                    events.push(E::TurnActive {
                        input_id: Some(input),
                    })
                }
            }
            _ => {}
        }
        events
    }
}
