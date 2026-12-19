use super::*;
#[derive(Default)]
pub(super) struct Partials {
    id: Option<String>,
    blocks: indexmap::IndexMap<i64, Block>,
    stopped: Option<i64>,
}
enum Block {
    Text {
        thinking: bool,
        sent: String,
        finalized: bool,
    },
    Tool(String),
}
fn emit(thinking: bool, s: String, id: Option<String>) -> EventBody {
    if thinking {
        reasoning(Some(s), id)
    } else {
        EventBody::TextDelta {
            text: s,
            message_id: id,
            phase: None,
        }
    }
}
impl Partials {
    pub fn delta(&mut self, e: &Value, qoder: bool) -> Option<EventBody> {
        let ty = key(e, "type");
        if ty == "message_start" {
            *self = Self {
                id: text(&e["message"], "id"),
                ..Default::default()
            };
            return None;
        }
        if ty == "message_stop" {
            if !qoder {
                *self = Self::default()
            }
            return None;
        }
        self.stopped = None;
        let index = e["index"].as_i64()?;
        let start = ty == "content_block_start";
        let b = match ty {
            "content_block_start" => &e["content_block"],
            "content_block_delta" => &e["delta"],
            "content_block_stop" => {
                self.stopped = Some(index);
                return None;
            }
            _ => return None,
        };
        match key(b, "type") {
            "tool_use" => {
                let (id, name) = (text(b, "id")?, text(b, "name")?);
                let previous = self.blocks.insert(index, Block::Tool(id.clone()));
                if matches!(previous,Some(Block::Tool(old))if old==id) {
                    return None;
                }
                Some(EventBody::tool_start(id, name, None))
            }
            "input_json_delta" => match self.blocks.get(&index)? {
                Block::Tool(id) => Some(EventBody::ToolCallInputDelta {
                    call_id: id.clone(),
                    delta: text(b, "partial_json")?,
                }),
                _ => None,
            },
            "thinking" | "thinking_delta" | "text" | "text_delta" => {
                let thinking = key(b, "type").starts_with("thinking");
                let chunk = key(b, if thinking { "thinking" } else { "text" });
                if !start
                    && let Some(Block::Text {
                        thinking: t,
                        sent,
                        finalized,
                    }) = self.blocks.get_mut(&index)
                    && *t == thinking
                    && (!qoder || !*finalized)
                {
                    sent.push_str(chunk);
                    *finalized = false;
                } else {
                    self.blocks.insert(
                        index,
                        Block::Text {
                            thinking,
                            sent: chunk.into(),
                            finalized: false,
                        },
                    );
                }
                (!chunk.is_empty()).then(|| emit(thinking, chunk.into(), self.id.clone()))
            }
            _ => None,
        }
    }
    pub fn assistant(&mut self, body: &Value, runtime: &str, ev: &mut Vec<EventBody>) {
        let id = text(body, "id");
        let content = list(&body["content"]);
        let stopped = self.stopped.take();
        for b in content {
            let ty = key(b, "type");
            match ty {
                "text" | "thinking" => {
                    let thought = ty == "thinking";
                    if !thought && !b["text"].is_string() {
                        continue;
                    }
                    let mut suffix = key(b, ty);
                    // Qwen may give the snapshot of the just-closed block a new
                    // message id. Other dialects reconcile by message identity.
                    if runtime == "qwen"
                        && content.len() == 1
                        && let Some(Block::Text {thinking, sent, finalized}) =
                            stopped.and_then(|n| self.blocks.get_mut(&n))
                        && *thinking == thought
                        && !*finalized
                    {
                        *finalized = true;
                        if !sent.is_empty() {
                            continue;
                        }
                    } else if id.is_some()
                        && (self.id == id || runtime == "qoder" && self.id.is_none())
                        && let Some(Block::Text {sent, finalized, ..}) =
                            self.blocks.values_mut().find(|part| {
                                matches!(part, Block::Text {thinking, finalized: false, ..} if *thinking == thought)
                            })
                    {
                        *finalized = true;
                        if !sent.is_empty() && let Some(rest) = suffix.strip_prefix(sent.as_str()) {
                            suffix = rest;
                            if suffix.is_empty() {
                                continue;
                            }
                        }
                    }
                    ev.push(emit(thought, suffix.into(), id.clone()))
                }
                "redacted_thinking" => ev.push(reasoning(None, id.clone())),
                "tool_use" => {
                    let call_id = text(b, "id").unwrap_or_else(|| "unknown".into());
                    let input = b.get("input").map(Value::to_string);
                    if (self.id == id || self.id.is_none())
                        && self
                            .blocks
                            .values()
                            .any(|x| matches!(x,Block::Tool(s) if s==&call_id))
                    {
                        if let Some(input) = input {
                            ev.push(EventBody::ToolCallInput { call_id, input })
                        }
                    } else {
                        ev.push(EventBody::tool_start(
                            call_id,
                            text(b, "name").unwrap_or_else(|| "unknown".into()),
                            input,
                        ))
                    }
                }
                _ => {}
            }
        }
    }
}
