use super::*;
fn all_text(content: &Value) -> String {
    list(content)
        .iter()
        .filter_map(|v| v["text"].as_str())
        .collect()
}
pub fn history_frame(entry: Value) -> Option<FrameBody> {
    let n = entry["id"].as_i64()?;
    let kind = first_string(&entry, &["kind"])?;
    let payload = &entry["payload"];
    let ty = key(payload, "type");
    let message_id =
        Some(first_string(payload, &["id"]).unwrap_or_else(|| format!("cybion-record-{n}")));
    let mut events = vec![];
    let mut name = format!("history/{kind}");
    match kind.as_str() {
        "input" => {
            let content = &payload["content"];
            let input = content
                .as_str()
                .map_or_else(|| all_text(content), str::to_owned);
            events.push(E::UserMessage {
                input,
                native_message_id: message_id,
                evidence: InputEvidence::Conversation,
                input_id: None,
                turn_id: None,
            })
        }
        "response_output" => {
            if !ty.is_empty() {
                name.push('/');
                name.push_str(ty)
            }
            match ty {
                "message" => {
                    let text: String = list(&payload["content"])
                        .iter()
                        .filter(|v| v["type"] == "output_text")
                        .filter_map(|v| v["text"].as_str())
                        .collect();
                    if !text.is_empty() {
                        events.push(E::TextDelta {
                            text,
                            message_id,
                            phase: None,
                        })
                    }
                }
                "reasoning" => {
                    let mut summary = all_text(&payload["summary"]);
                    if summary.is_empty() {
                        summary = all_text(&payload["content"])
                    }
                    events.push(reasoning(Some(summary), message_id));
                }
                "function_call" | "custom_tool_call" => {
                    if let (Some(call), Some(tool)) = (
                        first_string(payload, &["call_id"]),
                        first_string(payload, &["name"]),
                    ) {
                        events.push(E::tool_start(
                            call,
                            tool,
                            detail(&payload["arguments"]).or_else(|| detail(&payload["input"])),
                        ))
                    }
                }
                _ => {}
            }
        }
        "tool_output" => {
            if let Some(call_id) = first_string(payload, &["call_id"]) {
                let content = payload.get("output").map(|v| {
                    vec![match v {
                        Value::String(text) => ToolOutputPart::Text { text: text.clone() },
                        _ => ToolOutputPart::Other { value: v.clone() },
                    }]
                });
                events.push(E::ToolCallEnded {
                    call_id,
                    result: None,
                    content,
                    exit_code: None,
                    output: None,
                    file_changes: None,
                })
            }
        }
        _ => {}
    }
    Some(FrameBody::new(name, entry, events))
}
pub(super) fn totals(v: &Value) -> TokenTotals {
    let u = &v["usage"];
    TokenTotals {
        input: u["input_tokens"].as_i64().unwrap_or(0),
        output: u["output_tokens"].as_i64().unwrap_or(0),
        cache_read: Some(u["cached_tokens"].as_i64().unwrap_or(0)),
        ..Default::default()
    }
}
pub(super) struct Usage {
    pub opened: TokenTotals,
    pub reported: Option<TokenTotals>,
    pub context: Option<i64>,
    pub model: Option<String>,
}
impl Usage {
    pub fn update(&mut self, v: &Value) -> Vec<E> {
        let mut ev = vec![];
        let mut delta = totals(v) - self.opened;
        delta.input = delta.input.max(0);
        delta.output = delta.output.max(0);
        delta.cache_read = delta.cache_read.filter(|n| *n > 0);
        if self.reported != Some(delta) {
            self.reported = Some(delta);
            ev.push(E::Usage {
                usage: UsageReport {
                    tokens: Some(delta),
                    ..Default::default()
                },
            })
        }
        if let Some(tokens) = v["context_tokens"].as_i64()
            && self.context != Some(tokens)
        {
            self.context = Some(tokens);
            ev.push(E::Usage {
                usage: UsageReport {
                    context: Some(context(Some(tokens), None)),
                    ..Default::default()
                },
            });
        }
        if let Some(model) = first_string(v, &["model"])
            && self.model.as_ref() != Some(&model)
        {
            self.model = Some(model.clone());
            ev.push(E::Model { model })
        }
        ev
    }
}
pub(super) fn outcome(v: &Value) -> TurnOutcome {
    if v["display_status"] == "stopped" {
        TurnOutcome::Aborted
    } else if v["status"] == "failed" {
        TurnOutcome::failed(
            FailureClass::Unknown,
            "the Cybion Thread failed; its own history holds the reason",
        )
    } else if v["display_status"] == "blocked" {
        TurnOutcome::failed(
            FailureClass::Unknown,
            "the Cybion Thread is blocked on its owner",
        )
    } else {
        TurnOutcome::completed()
    }
}
