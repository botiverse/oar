use super::*;
use crate::EventBody as E;
#[derive(Default)]
pub struct PiProjection {
    started: bool,
    thought: bool,
    failure: Option<TurnOutcome>,
    tokens: TokenTotals,
    pub(super) live: Arc<Mutex<Live>>,
}
#[derive(Default)]
pub(super) struct Live {
    pub active: bool,
    pub input: HashMap<String, Option<String>>,
    pub context: Option<ContextUsage>,
    pub native: bool,
    pub compact: Option<Manual>,
    pub abort: bool,
    pub fallback: abort::AbortFallback,
    pub next: Option<(String, Option<String>)>,
}
pub(super) struct Manual {
    pub request: String,
    pub admission: Option<tokio::sync::oneshot::Sender<ResponseBody>>,
}
pub fn pi_tokens(usage: &Value) -> TokenTotals {
    let cache_read = number(usage, &["cacheRead"]);
    let cache_write = number(usage, &["cacheWrite"]);
    let input = number(usage, &["input"])
        .unwrap_or(0)
        .saturating_add(cache_read.unwrap_or(0))
        .saturating_add(cache_write.unwrap_or(0));
    TokenTotals {
        input,
        output: number(usage, &["output"]).unwrap_or(0),
        reasoning: number(usage, &["reasoning"]),
        cache_read,
        cache_write,
    }
}
use failure::provider_failure;
impl PiProjection {
    pub fn prompted(&mut self) {
        self.started = true;
        self.thought = false;
        self.failure = None;
    }
    pub fn fold(&mut self, native: Value, context: Option<ContextUsage>) -> FrameBody {
        if context.is_some() {
            self.live.lock().context = context
        }
        let mut p = Packet::new(key(&native, "type").to_owned(), native);
        let events = self.project(&mut p);
        FrameBody::new(p.method, p.native, events)
    }
}
impl Projector for PiProjection {
    fn on_exit(&mut self, _: &SessionKernel) {
        let mut live = self.live.lock();
        live.fallback.clear();
        live.compact = None;
    }
    fn project(&mut self, p: &mut Packet) -> Vec<E> {
        let mut ev = vec![];
        let v = &p.native;
        let msg = &v["message"];
        let ty = key(v, "type");
        p.method = ty.into();
        if matches!(
            ty,
            "agent_start"
                | "agent_end"
                | "turn_start"
                | "turn_end"
                | "message_update"
                | "tool_execution_start"
                | "tool_execution_update"
                | "tool_execution_end"
                | "auto_retry_start"
                | "auto_retry_end"
        ) || matches!(ty, "message_start" | "message_end") && msg["role"] != "custom"
        {
            self.started = true
        }
        match ty {
            "response" => {
                let data = &v["data"];
                if v["command"] == "get_state" && v["success"] == true {
                    if let Some(model) = model_id(&data["model"]) {
                        ev.push(E::Model { model })
                    }
                    if let Some(level) = text(data, "thinkingLevel") {
                        ev.push(E::Effort {
                            effort: Some(level),
                        })
                    }
                }
                if v["command"] == "compact" && v["success"] == false {
                    let mut live = self.live.lock();
                    if live
                        .compact
                        .as_ref()
                        .is_some_and(|c| Some(&c.request) == p.response_to.as_ref())
                        && let Some(current) = live.compact.take()
                    {
                        let why =
                            text(v, "error").unwrap_or_else(|| "Pi refused compaction".into());
                        if let Some(tx) = current.admission {
                            let _ =
                                tx.send(ResponseBody::rejected(RejectionCode::RuntimeRefused, why));
                        } else {
                            p.method = "pi/compact_rejected".into();
                            ev.push(E::CompactionEnded {
                                compaction_id: None,
                                outcome: CompactionResult::Failed,
                                trigger: Some("manual".into()),
                                reason: Some(why),
                                request_id: None,
                            });
                            live.fallback.clear();
                        }
                    }
                }
                if let Some(request_id) = p.response_to.clone()
                    && matches!(key(v, "command"), "prompt" | "steer")
                {
                    let mut live = self.live.lock();
                    let command = live.input.remove(&request_id);
                    let prompt = v["command"] == "prompt";
                    match key(data, "disposition") {
                        "handled" => {
                            ev.push(E::InputHandled {
                                request_id,
                                input_id: command.flatten(),
                            });
                            if prompt {
                                live.active = live.native;
                                live.abort = false
                            }
                        }
                        "started" => {
                            if prompt && !live.native {
                                live.next = Some((request_id, command.clone().flatten()))
                            }
                            ev.push(E::TurnActive {
                                input_id: command.flatten(),
                            })
                        }
                        _ if v["success"] == false && prompt => {
                            live.active = live.native;
                            live.abort = false
                        }
                        _ => {}
                    }
                }
            }
            "agent_start" => {
                self.prompted();
                let mut live = self.live.lock();
                live.active = true;
                live.native = true;
                live.next = None;
                ev.push(E::TurnActive { input_id: None })
            }
            "message_start" if msg["role"] == "user" => ev.push(E::UserMessage {
                input: read_text(&msg["content"]),
                input_id: None,
                native_message_id: None,
                turn_id: None,
                evidence: InputEvidence::Conversation,
            }),
            "message_update" => {
                let inner = &v["assistantMessageEvent"];
                match key(inner, "type") {
                    "text_delta" => ev.push(E::text(key(inner, "delta"))),
                    "thinking_start" => self.thought = false,
                    "thinking_delta" if !key(inner, "delta").is_empty() => {
                        self.thought = true;
                        ev.push(reasoning(text(inner, "delta"), None))
                    }
                    "thinking_end" if !self.thought => {
                        ev.push(reasoning(Some(String::new()), None))
                    }
                    "error" => {
                        self.failure = Some(provider_failure(&inner["error"], key(inner, "reason")))
                    }
                    _ => {}
                }
            }
            "message_end" if msg["role"] == "assistant" && msg["usage"].is_object() => {
                self.tokens = self.tokens + pi_tokens(&msg["usage"]);
                let cache_write_by_ttl =
                    msg["usage"]["cacheWrite1h"]
                        .as_i64()
                        .map(|one_hour| CacheWriteByTtl {
                            one_hour: Some(one_hour),
                            five_minutes: None,
                        });
                ev.push(E::Usage {
                    usage: UsageReport {
                        tokens: Some(self.tokens),
                        cache_write_by_ttl,
                        ..Default::default()
                    },
                })
            }
            "turn_end" if msg["role"] == "assistant" && msg["stopReason"] == "error" => {
                self.failure = Some(provider_failure(msg, "provider error"))
            }
            "tool_execution_start" => ev.push(E::tool_start(
                key(v, "toolCallId"),
                key(v, "toolName"),
                v.get("args").map(Value::to_string),
            )),
            "tool_execution_update" => ev.push(E::ToolCallProgress {
                call_id: key(v, "toolCallId").into(),
                output: v.get("partialResult").map(Value::to_string),
                output_delta: None,
            }),
            "tool_execution_end" => {
                let raw = &v["result"];
                let content = if !list(&raw["content"]).is_empty() {
                    tool_content(&raw["content"])
                } else {
                    tool_content(raw)
                };
                let exit_code = raw["structuredContent"]["exit_code"]
                    .as_i64()
                    .and_then(|n| n.try_into().ok())
                    .map(Some);
                let result = v["isError"].as_bool().map(|e| {
                    if e {
                        ToolResult::Failed
                    } else {
                        ToolResult::Ok
                    }
                });
                ev.push(E::ToolCallEnded {
                    call_id: key(v, "toolCallId").into(),
                    content,
                    result,
                    exit_code,
                    file_changes: None,
                    output: None,
                })
            }
            "compaction_start" => {
                if v["reason"] == "manual"
                    && let Some(c) = &mut self.live.lock().compact
                    && let Some(tx) = c.admission.take()
                {
                    let _ = tx.send(ResponseBody::accepted());
                }
                ev.push(E::CompactionStarted {
                    compaction_id: None,
                    trigger: text(v, "reason"),
                })
            }
            "compaction_end" => {
                let reason = text(v, "errorMessage");
                let outcome = if v["aborted"] == true {
                    CompactionResult::Aborted
                } else if reason.is_some() {
                    CompactionResult::Failed
                } else {
                    CompactionResult::Completed
                };
                if v["reason"] == "manual" {
                    let mut live = self.live.lock();
                    if live.compact.as_ref().is_some_and(|c| c.admission.is_none()) {
                        live.compact = None
                    }
                    live.fallback.clear();
                    live.abort = false;
                }
                ev.push(E::CompactionEnded {
                    compaction_id: None,
                    outcome,
                    trigger: text(v, "reason"),
                    reason,
                    request_id: None,
                })
            }
            "auto_retry_start" | "summarization_retry_scheduled" => {
                if let Some(attempt) = v["attempt"].as_u64() {
                    ev.push(E::Retry {
                        attempt,
                        max_attempts: v["maxAttempts"].as_u64(),
                        delay_ms: v["delayMs"].as_f64(),
                        reason: text(v, "errorMessage"),
                    });
                }
            }
            "thinking_level_changed" => ev.push(E::Effort {
                effort: text(v, "level"),
            }),
            "agent_settled" => {
                let mut live = self.live.lock();
                live.fallback.clear();
                if !live.native
                    && let Some((request_id, input_id)) = live.next.take()
                {
                    ev.push(E::InputDropped {
                        reason: InputDrop::RuntimeRefused,
                        request_id: Some(request_id),
                        input_id,
                        failure: None,
                        message: Some("Pi settled before agent_start".into()),
                    });
                }
                if let Some(context) = live.context.take() {
                    ev.push(E::Usage {
                        usage: UsageReport {
                            context: Some(context),
                            ..Default::default()
                        },
                    })
                }
                if self.started {
                    let outcome = if v["aborted"] == true {
                        TurnOutcome::Aborted
                    } else {
                        self.failure.take().unwrap_or_else(TurnOutcome::completed)
                    };
                    ev.push(E::end(outcome));
                }
                live.active = false;
                live.native = false;
                live.abort = false;
                self.started = false;
                self.failure = None;
                self.thought = false;
            }
            _ => {}
        }
        ev
    }
}
