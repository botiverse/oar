use crate::*;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use tokio::sync::mpsc;

pub fn tool_output_part(block: &Value) -> ToolOutputPart {
    if block["type"] == "text"
        && let Some(s) = block["text"].as_str()
    {
        return ToolOutputPart::Text { text: s.into() };
    }
    if block["type"] == "image" {
        let source = &block["source"];
        let image = |data: &Value, media_type: &Value| {
            Some(ToolOutputPart::Image {
                media_type: media_type.as_str()?.into(),
                data: data.as_str()?.into(),
            })
        };
        if source["type"] == "base64"
            && let Some(part) = image(&source["data"], &source["media_type"])
        {
            return part;
        }
        if let Some(part) = image(&block["data"], &block["mimeType"]) {
            return part;
        }
    }
    ToolOutputPart::Other {
        value: block.clone(),
    }
}
pub fn tool_content(value: &Value) -> Option<Vec<ToolOutputPart>> {
    match value {
        Value::Null => None,
        Value::String(s) => Some(vec![ToolOutputPart::Text { text: s.clone() }]),
        Value::Array(a) if a.is_empty() => None,
        Value::Array(a) => Some(a.iter().map(tool_output_part).collect()),
        v => Some(vec![ToolOutputPart::Other { value: v.clone() }]),
    }
}
pub fn tool_result_text(parts: &[ToolOutputPart]) -> Option<String> {
    let texts: Vec<_> = parts
        .iter()
        .filter_map(|p| {
            if let ToolOutputPart::Text { text } = p {
                Some(text.as_str())
            } else {
                None
            }
        })
        .collect();
    (!texts.is_empty()).then(|| texts.join("\n"))
}
fn upgrade(mut event: EventBody) -> EventBody {
    if let EventBody::ToolCallEnded {
        content, output, ..
    } = &mut event
        && content.is_none()
        && let Some(s) = output.take()
    {
        *content = match serde_json::from_str::<Value>(&s) {
            Ok(Value::String(text)) => Some(vec![ToolOutputPart::Text { text }]),
            Ok(Value::Array(blocks))
                if !blocks.is_empty() && blocks.iter().all(|v| v["type"].is_string()) =>
            {
                tool_content(&Value::Array(blocks))
            }
            _ => Some(vec![ToolOutputPart::Text { text: s }]),
        };
    }
    event
}
/// Records contain the request, while responses only carry its ID.
#[derive(Default, Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct EventsReader {
    actions: HashMap<String, (ControlAction, Option<String>)>,
}
impl EventsReader {
    pub fn remember(&mut self, r: &RawEvent) {
        if let Record::Request {
            id,
            direction: RequestDirection::ToRuntime,
            body,
        } = &r.record
            && let Some(a) = body.action()
        {
            let withdrawal = if let RequestBody::Withdraw { input_id } = body {
                Some(input_id.clone())
            } else {
                None
            };
            self.actions.insert(id.clone(), (a, withdrawal));
        }
    }
    pub fn read(&mut self, r: &RawEvent) -> Vec<Event> {
        self.remember(r);
        let result = self.project(r);
        if let Record::Response { request_id, .. } = &r.record {
            self.actions.remove(request_id);
        }
        result
    }
    pub fn project(&self, r: &RawEvent) -> Vec<Event> {
        use EventBody as E;
        let event = match &r.record {
            Record::Frame { body } => {
                return body
                    .events
                    .iter()
                    .cloned()
                    .map(|b| Event {
                        envelope: r.envelope.clone(),
                        body: upgrade(b),
                        elided: body.elided,
                    })
                    .collect();
            }
            Record::Request {
                id,
                direction: RequestDirection::ToApp,
                body,
            } => Some(E::AppRequest {
                request_id: id.clone(),
                ty: match body {
                    RequestBody::Native { ty, .. } => ty.clone(),
                    _ => body
                        .action()
                        .map_or_else(|| "open".into(), |a| a.to_string()),
                },
            }),
            Record::Request {
                id,
                body: RequestBody::Prompt(input),
                ..
            } => Some(E::TurnStarted {
                request_id: id.clone(),
                input: input.input.clone(),
            }),
            Record::Request { .. } => None,
            Record::Response { request_id, body } => match body {
                ResponseBody::Released {
                    reason,
                    native_turn_may_continue,
                    work_started_after_cleanup_may_continue,
                } => Some(E::Released {
                    reason: *reason,
                    native_turn_may_continue: *native_turn_may_continue,
                    work_started_after_cleanup_may_continue:
                        *work_started_after_cleanup_may_continue,
                }),
                ResponseBody::Exited { code, reason } => Some(E::Exited {
                    code: *code,
                    reason: reason.clone(),
                }),
                ResponseBody::Answered { .. } => Some(E::AppAnswered {
                    request_id: request_id.clone(),
                }),
                ResponseBody::Rejected { code, reason, .. } => {
                    self.actions
                        .get(request_id)
                        .map(|(action, _)| E::ControlRejected {
                            request_id: request_id.clone(),
                            code: *code,
                            reason: reason.clone(),
                            action: *action,
                        })
                }
                ResponseBody::Accepted { .. } => self
                    .actions
                    .get(request_id)
                    .and_then(|(_, id)| id.as_ref())
                    .map(|id| E::InputWithdrawn {
                        request_id: request_id.clone(),
                        input_id: id.clone(),
                    }),
                _ => None,
            },
        };
        event
            .into_iter()
            .map(|body| Event {
                envelope: r.envelope.clone(),
                body,
                elided: false,
            })
            .collect()
    }
}
pub fn events_of(record: &RawEvent) -> Vec<Event> {
    EventsReader::default().read(record)
}
pub fn events_from<R: AsRef<RawEvent>>(records: &[R]) -> Vec<Event> {
    let mut reader = EventsReader::default();
    records
        .iter()
        .flat_map(|r| reader.read(r.as_ref()))
        .collect()
}
fn merge(held: &mut Event, next: &Event) -> bool {
    if held.agent_path != next.agent_path || held.session_id != next.session_id {
        return false;
    }
    match (&mut held.body, &next.body) {
        (
            EventBody::TextDelta {
                text,
                message_id,
                phase,
            },
            EventBody::TextDelta {
                text: s,
                message_id: m,
                phase: p,
            },
        ) if message_id == m && phase == p => text.push_str(s),
        (
            EventBody::Reasoning {
                content: ReasoningContent::Text { text },
                message_id,
            },
            EventBody::Reasoning {
                content: ReasoningContent::Text { text: s },
                message_id: m,
            },
        ) if message_id == m => text.push_str(s),
        _ => return false,
    }
    held.envelope = next.envelope.clone();
    held.elided = next.elided;
    true
}
fn readable(e: &Event) -> bool {
    matches!(
        e.body,
        EventBody::TextDelta { .. }
            | EventBody::Reasoning {
                content: ReasoningContent::Text { .. },
                ..
            }
    )
}
pub fn coalesce_text(events: impl IntoIterator<Item = Event>) -> Vec<Event> {
    let mut result = Vec::new();
    for e in events {
        if !result.last_mut().is_some_and(|h| merge(h, &e)) {
            result.push(e)
        }
    }
    result
}
/// Live cursor reader, optionally coalescing contiguous text with a quiet timeout.
pub struct EventStream {
    rx: mpsc::UnboundedReceiver<RecordRef>,
    reader: EventsReader,
    ready: VecDeque<Event>,
    after: i64,
    coalesce: Option<std::time::Duration>,
    held: Option<Event>,
    deadline: Option<tokio::time::Instant>,
}
impl EventStream {
    pub fn new(rx: mpsc::UnboundedReceiver<RecordRef>, after: i64) -> Self {
        Self {
            rx,
            after,
            reader: EventsReader::default(),
            ready: VecDeque::new(),
            coalesce: None,
            held: None,
            deadline: None,
        }
    }
    pub fn coalesce(mut self, max_hold: std::time::Duration) -> Self {
        self.coalesce = Some(max_hold);
        self
    }
    pub async fn recv(&mut self) -> Option<Event> {
        loop {
            if let Some(next) = self.ready.pop_front() {
                if let Some(delay) = self.coalesce
                    && readable(&next)
                {
                    if self.held.as_mut().is_some_and(|h| merge(h, &next)) {
                        self.deadline = Some(tokio::time::Instant::now() + delay);
                        continue;
                    }
                    self.deadline = Some(tokio::time::Instant::now() + delay);
                    if let Some(old) = self.held.replace(next) {
                        return Some(old);
                    }
                    continue;
                }
                if let Some(old) = self.held.take() {
                    self.ready.push_front(next);
                    self.deadline = None;
                    return Some(old);
                }
                return Some(next);
            }
            let item = if let Some(deadline) = self.deadline {
                match tokio::time::timeout_at(deadline, self.rx.recv()).await {
                    Ok(r) => r,
                    Err(_) => {
                        self.deadline = None;
                        return self.held.take();
                    }
                }
            } else {
                self.rx.recv().await
            };
            let Some(record) = item else {
                return self.held.take();
            };
            if record.seq > self.after {
                self.ready.extend(self.reader.read(&record))
            } else {
                match &record.record {
                    Record::Request { .. } => self.reader.remember(&record),
                    Record::Response { request_id, .. } => {
                        self.reader.actions.remove(request_id);
                    }
                    _ => {}
                }
            }
        }
    }
}
