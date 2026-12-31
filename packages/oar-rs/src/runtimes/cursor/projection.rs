use super::*;

#[derive(Default)]
pub struct CursorProjection {
    usage: HashMap<Vec<String>, TokenTotals>,
}
pub fn cursor_tool_content(tool: &str, result: &Value) -> Option<Vec<ToolOutputPart>> {
    if result["status"] == "error" {
        if let Some(text) = first_string(&result["error"], &["message"]) {
            return Some(vec![ToolOutputPart::Text { text }]);
        }
        return tool_content(&result["error"]);
    }
    if !result.is_object() {
        return None;
    }
    let v = &result["value"];
    let names: &[&str] = match tool {
        "shell" => &["stdout", "stderr"],
        "read" => &["content"],
        "edit" | "write" => &["diffString"],
        _ => &[],
    };
    let mut parts: Vec<_> = names
        .iter()
        .filter_map(|name| first_string(v, &[name]).map(|text| ToolOutputPart::Text { text }))
        .collect();
    if tool == "shell" && parts.is_empty() {
        parts.push(ToolOutputPart::Text {
            text: String::new(),
        })
    }
    if parts.is_empty() {
        tool_content(v)
    } else {
        Some(parts)
    }
}
impl CursorProjection {
    pub fn delta(&mut self, native: Value) -> (RecordAt, FrameBody) {
        let mut event = &native;
        let mut path = vec![];
        while event["type"] == "tool-call-delta"
            && event["taskUpdate"].is_object()
            && let Some(id) = text(event, "callId")
        {
            path.push(id);
            event = &event["taskUpdate"];
        }
        let mut ev = vec![];
        let call = &event["toolCall"];
        let tool = first_string(call, &["type"]).unwrap_or_else(|| "unknown".into());
        let u = &event["usage"];
        match key(event, "type") {
            "text-delta" => {
                if let Some(text) = first_string(event, &["text"]) {
                    ev.push(E::TextDelta {
                        text,
                        message_id: None,
                        phase: None,
                    })
                }
            }
            "thinking-delta" => {
                if let Some(text) = first_string(event, &["text"]) {
                    ev.push(reasoning(Some(text), None))
                }
            }
            "tool-call-started" => {
                if let Some(id) = first_string(event, &["callId"]) {
                    ev.push(E::tool_start(
                        id,
                        tool,
                        call.get("args").map(Value::to_string),
                    ))
                }
            }
            "tool-call-completed" => {
                if let Some(call_id) = first_string(event, &["callId"]) {
                    let result = &call["result"];
                    let content = cursor_tool_content(&tool, result);
                    let exit_code = if tool == "shell" && result["status"] == "success" {
                        let v = &result["value"];
                        if !key(v, "signal").is_empty() {
                            Some(None)
                        } else {
                            v["exitCode"]
                                .as_i64()
                                .and_then(|i| i.try_into().ok())
                                .map(Some)
                        }
                    } else {
                        None
                    };
                    let result = match key(result, "status") {
                        "success" => Some(ToolResult::Ok),
                        "error" => Some(ToolResult::Failed),
                        _ => None,
                    };
                    ev.push(E::ToolCallEnded {
                        call_id,
                        result,
                        content,
                        exit_code,
                        output: None,
                        file_changes: None,
                    })
                }
            }
            "user-message-appended" => {
                if let Some(input) = text(&event["userMessage"], "text") {
                    ev.push(E::UserMessage {
                        input,
                        input_id: None,
                        native_message_id: None,
                        turn_id: None,
                        evidence: InputEvidence::Conversation,
                    })
                }
            }
            "model-call-completed" => {
                if let Some(tokens) = u["inputTokens"].as_i64().filter(|n| *n >= 0) {
                    ev.push(E::Usage {
                        usage: UsageReport {
                            context: Some(context(Some(tokens), None)),
                            ..Default::default()
                        },
                    })
                }
            }
            "turn-ended" if u.is_object() => {
                let total = self.usage.entry(path.clone()).or_default();
                *total = *total
                    + TokenTotals {
                        input: u["inputTokens"].as_i64().unwrap_or(0),
                        output: u["outputTokens"].as_i64().unwrap_or(0),
                        reasoning: u["reasoningTokens"].as_i64(),
                        cache_read: u["cacheReadTokens"].as_i64(),
                        cache_write: u["cacheWriteTokens"].as_i64(),
                    };
                ev.push(E::Usage {
                    usage: UsageReport {
                        tokens: Some(*total),
                        ..Default::default()
                    },
                })
            }
            _ => {}
        }
        let at = RecordAt {
            agent_path: path,
            ..Default::default()
        };
        (
            at,
            FrameBody::new(
                first_string(&native, &["type"]).unwrap_or_else(|| "unknown".into()),
                native,
                ev,
            ),
        )
    }
}
pub fn cursor_stream_frame(v: Value, owner: &str) -> (RecordAt, FrameBody) {
    let ty = v["type"].as_str().unwrap_or("unknown");
    let mut ev = vec![];
    if ty == "summary" && v["agent_id"] == owner {
        match key(&v, "status") {
            "running" => ev.push(E::CompactionStarted {
                compaction_id: None,
                trigger: None,
            }),
            "completed" => {
                ev.push(compact_end(CompactionResult::Completed, None));
                ev.push(E::Usage {
                    usage: UsageReport {
                        context: Some(ContextUsage::default()),
                        ..Default::default()
                    },
                })
            }
            "error" => ev.push(compact_end(CompactionResult::Failed, None)),
            _ => {}
        }
    }
    let at = RecordAt {
        span_id: text(&v, "run_id"),
        ..Default::default()
    };
    (at, FrameBody::new(format!("cursor/stream/{ty}"), v, ev))
}
pub fn selection_events(v: &Value) -> Vec<E> {
    let mut ev = vec![];
    if let Some(model) = text(v, "id") {
        ev.push(E::Model { model });
        if let Some(level) = model::effort(v, "params").and_then(|p| text(p, "value")) {
            ev.push(E::Effort {
                effort: Some(level),
            })
        }
    }
    ev
}
pub fn cursor_result(v: Value) -> FrameBody {
    let mut events = selection_events(&v["model"]);
    let outcome = match key(&v, "status") {
        "finished" => TurnOutcome::completed(),
        "cancelled" => TurnOutcome::Aborted,
        _ => failure(
            first_string(&v["error"], &["message"])
                .unwrap_or_else(|| format!("cursor run ended with status {}", key(&v, "status"))),
        ),
    };
    events.push(E::TurnEnded {
        outcome,
        input_id: None,
        input_ids: None,
        fork_anchor: None,
    });
    FrameBody::new("cursor/run_result", v, events)
}
