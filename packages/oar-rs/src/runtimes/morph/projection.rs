use super::*;
use regex::Regex;
use std::sync::LazyLock;

#[derive(Default)]
pub struct MorphProjection {
    model: Option<String>,
    tasks: HashMap<String, Task>,
}
#[derive(Default)]
struct Task {
    seq: i64,
    text: String,
    message: usize,
    thought: String,
    open: Vec<(String, String)>,
}
fn shell_code(tool: &str, output: &str) -> Option<i32> {
    static COMMAND: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^exit_code: (-?\d+)\nstdout_truncated: (?:true|false)\nstderr_truncated: (?:true|false)\nstdout:\n").unwrap()
    });
    if !matches!(tool, "bash" | "powershell") {
        return None;
    }
    let header = COMMAND.captures(output)?;
    if !output[header.get(0)?.end()..].contains("\n\nstderr:\n") {
        return None;
    }
    header.get(1)?.as_str().parse().ok()
}
fn retry(s: &str) -> Option<E> {
    static COUNT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\((\d+)/(\d+)\)").unwrap());
    static DELAY: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"in (\d+(?:\.\d+)?)(ms|s)\b").unwrap());
    let count = COUNT.captures(s)?;
    let delay_ms = DELAY.captures(s).and_then(|c| {
        c[1].parse::<f64>()
            .ok()
            .map(|n| (n * if &c[2] == "s" { 1000. } else { 1. }).round())
    });
    Some(E::Retry {
        attempt: count[1].parse().ok()?,
        max_attempts: count[2].parse().ok(),
        delay_ms,
        reason: Some(s.into()),
    })
}
impl Task {
    fn trace(&mut self, id: &str, v: &Value) -> Option<E> {
        let tool = first_string(v, &["tool_name"]).unwrap_or_else(|| "tool".into());
        let activity = first_string(v, &["activity_id"]);
        let output = first_string(v, &["text"]);
        let last = || {
            self.open
                .iter()
                .rev()
                .find(|(_, t)| *t == tool)
                .map(|(id, _)| id.clone())
        };
        Some(match key(v, "kind") {
            "tool_start" => {
                let call = activity.unwrap_or_else(|| format!("{id}:{}", self.seq));
                self.open.push((call.clone(), tool.clone()));
                let args = &v["args"];
                let input = args.as_object().filter(|m| !m.is_empty()).map(|m| {
                    if m.len() == 1
                        && let Some(cmd) = first_string(args, &["cmd", "command"])
                    {
                        return cmd;
                    }
                    args.to_string()
                });
                E::tool_start(call, tool, input)
            }
            "tool_output" => E::ToolCallProgress {
                call_id: last()?,
                output,
                output_delta: None,
            },
            "tool_done" => {
                let call_id = activity
                    .or_else(last)
                    .unwrap_or_else(|| format!("{id}:{}", self.seq));
                self.open.retain(|(id, _)| *id != call_id);
                let exit_code = shell_code(&tool, key(v, "text")).map(Some);
                let result = if matches!(key(v, "status"), "failed" | "error")
                    || !key(v, "error").is_empty()
                {
                    Some(ToolResult::Failed)
                } else {
                    (v["status"] == "done").then_some(ToolResult::Ok)
                };
                E::ToolCallEnded {
                    call_id,
                    result,
                    content: output.map(|text| vec![ToolOutputPart::Text { text }]),
                    exit_code,
                    output: None,
                    file_changes: None,
                }
            }
            "llm_retry" => retry(output.as_deref()?)?,
            "context_compaction_start" => E::CompactionStarted {
                compaction_id: None,
                trigger: first_string(v, &["reason"]),
            },
            "context_compaction_done" => compact_end(CompactionResult::Completed, None),
            "context_compaction_failed" => E::CompactionEnded {
                compaction_id: None,
                trigger: None,
                outcome: CompactionResult::Failed,
                request_id: None,
                reason: first_string(v, &["error", "reason"]),
            },
            "steer_applied" => E::UserMessage {
                input: output?,
                input_id: None,
                native_message_id: None,
                turn_id: None,
                evidence: InputEvidence::Conversation,
            },
            _ => return None,
        })
    }
    fn read(&mut self, id: &str, thought: &str, answer: Option<String>, events: &mut Vec<E>) {
        if !thought.is_empty() && self.thought != thought {
            let part = thought.strip_prefix(&self.thought).unwrap_or(thought);
            events.push(reasoning(Some(part.into()), None));
            self.thought = thought.into()
        }
        if let Some(text) = answer
            && text != self.text
            && !text.is_empty()
        {
            let delta = if let Some(rest) = text.strip_prefix(&self.text) {
                rest
            } else {
                self.message += 1;
                &text
            };
            events.push(E::TextDelta {
                text: delta.into(),
                message_id: Some(format!("{id}:{}", self.message)),
                phase: None,
            });
            self.text = text
        }
    }
}
pub(super) fn terminal(status: &str) -> bool {
    matches!(status, "done" | "failed" | "canceled")
}
impl MorphProjection {
    fn model(&mut self, v: &Value, ev: &mut Vec<E>) {
        if let Some(model) = first_string(v, &["model"])
            && Some(&model) != self.model.as_ref()
        {
            self.model = Some(model.clone());
            ev.push(E::Model { model })
        }
    }
    pub fn stream(&mut self, v: &Value) -> Vec<E> {
        self.fold(v, false)
    }
    pub fn task(&mut self, v: &Value) -> Vec<E> {
        self.fold(v, true)
    }
    fn fold(&mut self, v: &Value, complete: bool) -> Vec<E> {
        let mut ev = vec![];
        let id = key(v, if complete { "id" } else { "task_id" });
        let status = key(v, "status");
        if id.is_empty() || complete && !terminal(status) {
            return ev;
        }
        let mut task = self.tasks.remove(id).unwrap_or_default();
        let data = if complete {
            self.model(v, &mut ev);
            &v["result"]
        } else {
            v
        };
        for entry in list(&data["trace"]["entries"]) {
            let Some(seq) = entry["seq"].as_i64() else {
                continue;
            };
            let event = &entry["event"];
            if seq > task.seq && event.is_object() {
                task.seq = seq;
                self.model(event, &mut ev);
                ev.extend(task.trace(id, event));
            }
        }
        let answer = if complete {
            (status == "done")
                .then(|| detail(&data["final"]["output"]))
                .flatten()
        } else if v["preview"] != true
            && !matches!(status, "failed" | "canceled")
            && key(v, "error").is_empty()
        {
            text(v, "text")
        } else {
            None
        };
        task.read(id, key(data, "reasoning"), answer, &mut ev);
        if complete {
            let outcome = match status {
                "done" => TurnOutcome::completed(),
                "canceled" => TurnOutcome::Aborted,
                _ => failure(
                    first_string(v, &["error"]).unwrap_or_else(|| "morph task failed".into()),
                ),
            };
            ev.push(E::TurnEnded {
                outcome,
                input_id: None,
                input_ids: None,
                fork_anchor: None,
            })
        } else {
            self.tasks.insert(id.into(), task);
        }
        ev
    }
}
pub fn morph_context(v: &Value) -> Vec<E> {
    let c = &v["context"];
    if c["available"] != true {
        return vec![];
    }
    let context = ContextUsage {
        tokens: c["used_input_tokens"].as_i64(),
        context_window: c["context_window_tokens"].as_i64(),
        percent: c["usage_ratio"].as_f64().map(|f| f * 100.),
    };
    vec![E::Usage {
        usage: UsageReport {
            context: Some(context),
            ..Default::default()
        },
    }]
}
