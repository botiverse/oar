use super::*;
use std::collections::{HashMap, HashSet};
pub(super) fn opened(session: &Session, resumed: bool) -> String {
    let mut parts = vec![format!(
        "{} {}",
        if resumed { "resumed" } else { "session" },
        session.id()
    )];
    for (name, item) in [
        ("model", session.model().value),
        ("tier", session.service_tier().value),
        ("effort", session.effort().value),
    ] {
        if let Some(value) = item {
            parts.push(format!("{name} {value}"))
        }
    }
    format!("[{}]", parts.join(" · "))
}
fn note(item: Option<String>) -> String {
    item.map(|v| format!(" {v}")).unwrap_or_default()
}
fn running(action: &ToolAction) -> String {
    format!(
        "[{}]{}",
        tool_action_label(action.kind, ToolState::Running),
        note(action.detail.clone())
    )
}
struct Call {
    tool: String,
    action: ToolAction,
    time: i64,
}
#[derive(Default)]
pub(super) struct Progress {
    calls: HashMap<(String, String), Call>,
    ambient: HashSet<(String, String)>,
}
impl Progress {
    pub(super) fn write(&mut self, id: &str, event: Event) -> Result<()> {
        use EventBody::*;
        let path = event.agent_path.join("/");
        let prefix = if path.is_empty() {
            String::new()
        } else {
            format!("[{path}] ")
        };
        let at = event.received_at;
        let text = match event.body {
            TextDelta { text, .. } if !text.is_empty() => text,
            Reasoning {
                content: ReasoningContent::Text { text },
                ..
            } if !text.is_empty() => format!("[thinking] {text}"),
            ToolCallStarted {
                call_id,
                tool,
                input,
                ..
            } => {
                let action = classify_tool(id, &tool, input.as_deref());
                let progress = running(&action);
                self.calls.insert(
                    (path, call_id),
                    Call {
                        tool,
                        action,
                        time: at,
                    },
                );
                progress
            }
            ToolCallInput { call_id, input } => {
                let Some(call) = self.calls.get_mut(&(path, call_id)) else {
                    return Ok(());
                };
                let action = classify_tool(id, &call.tool, Some(&input));
                if action.detail.is_none() || action.detail == call.action.detail {
                    return Ok(());
                }
                call.action.detail = action.detail.clone();
                running(&action)
            }
            ToolCallEnded { call_id, .. } => {
                if let Some(call) = self.calls.remove(&(path, call_id)) {
                    let elapsed = at.saturating_sub(call.time) as f64 / 1000.;
                    format!(
                        "[{}] ({elapsed:.1}s)",
                        tool_action_label(call.action.kind, ToolState::Done)
                    )
                } else {
                    format!(
                        "[{}]",
                        tool_action_label(ToolActionKind::Other, ToolState::Done)
                    )
                }
            }
            TurnEnded { outcome, .. } => match outcome {
                TurnOutcome::Completed { .. } => "[turn completed]".into(),
                TurnOutcome::Aborted => "[turn aborted]".into(),
                TurnOutcome::Failed {
                    failure, reason, ..
                } => format!("[turn failed: {failure}] {reason}"),
            },
            CompactionStarted { trigger, .. } => format!(
                "[compacting{}]",
                trigger.map(|t| format!(": {t}")).unwrap_or_default()
            ),
            CompactionEnded {
                outcome: CompactionResult::Completed,
                ..
            } => "[compacted]".into(),
            CompactionEnded {
                outcome, reason, ..
            } => format!("[compaction {outcome}]{}", note(reason)),
            Retry {
                attempt,
                max_attempts,
                reason,
                ..
            } => format!(
                "[retry {attempt}{}]{}",
                max_attempts.map(|n| format!("/{n}")).unwrap_or_default(),
                note(reason)
            ),
            AppRequest { ty, .. } => format!("[waiting for app: {ty}]"),
            AppRequestCancelled { .. } => "[runtime withdrew its request]".into(),
            ControlRejected { action, reason, .. } => format!("[{action} rejected] {reason}"),
            Released { .. } => "[session released; native work may continue]".into(),
            Exited { code, .. } => format!(
                "[runtime exited{}]",
                code.map(|n| format!(": {n}")).unwrap_or_default()
            ),
            TaskStarted {
                task_id,
                task_type,
                description,
                ambient,
                ..
            } => {
                if ambient == Some(true) {
                    self.ambient.insert((path, task_id));
                    return Ok(());
                }
                format!("[task {task_type} started]{}", note(description))
            }
            TaskEnded {
                task_id,
                status,
                summary,
                ..
            } => {
                if self.ambient.remove(&(path, task_id)) {
                    return Ok(());
                }
                format!("[task {status}]{}", note(summary))
            }
            _ => return Ok(()),
        };
        line(&format!("{prefix}{text}"))
    }
}
