use super::*;
impl ViewNotice {
    pub fn from_event(e: &E) -> Option<Self> {
        Some(match e {
            E::CompactionStarted { trigger, .. } => Self::CompactionStarted {
                trigger: trigger.clone(),
            },
            E::CompactionEnded {
                outcome,
                trigger,
                reason,
                ..
            } => Self::CompactionEnded {
                outcome: *outcome,
                trigger: trigger.clone(),
                reason: reason.clone(),
            },
            E::Retry {
                attempt,
                max_attempts,
                delay_ms,
                reason,
            } => Self::Retry {
                attempt: *attempt,
                max_attempts: *max_attempts,
                delay_ms: *delay_ms,
                reason: reason.clone(),
            },
            E::ControlRejected { action, reason, .. } => Self::ControlRejected {
                action: *action,
                reason: reason.clone(),
            },
            E::TurnEnded { outcome, .. } => Self::ChildTurnEnded {
                outcome: outcome.clone(),
            },
            E::Released { reason, .. } => Self::Released { reason: *reason },
            E::Exited { code, .. } => Self::Exited { code: *code },
            _ => return None,
        })
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NoticeTone {
    Quiet,
    Warning,
    Danger,
}
pub fn notice_tone(n: &ViewNotice) -> NoticeTone {
    use NoticeTone::*;
    use ViewNotice::*;
    match n {
        CompactionStarted { .. }
        | CompactionEnded {
            outcome: CompactionResult::Completed,
            ..
        }
        | ChildTurnEnded {
            outcome: TurnOutcome::Completed { .. },
        }
        | Exited { code: Some(0) } => Quiet,
        CompactionEnded {
            outcome: CompactionResult::Failed,
            ..
        }
        | ChildTurnEnded {
            outcome: TurnOutcome::Failed { .. },
        }
        | Exited { code: Some(_) } => Danger,
        _ => Warning,
    }
}
fn detail(text: String, reason: &Option<String>) -> String {
    if let Some(s) = reason
        && !s.is_empty()
    {
        format!("{text}: {s}")
    } else {
        text
    }
}
pub fn action_label(action: ControlAction) -> &'static str {
    use ControlAction::*;
    match action {
        Prompt => "Prompt",
        Steer => "Steer",
        Queue => "Queue",
        Withdraw => "Withdraw",
        Abort => "Abort",
        StopTask => "Stop task",
        Compact => "Compact",
        Configure => "Configure",
        Dispose => "Dispose",
        GoalSet => "Set goal",
        GoalRead => "Read goal",
        GoalClear => "Clear goal",
    }
}
pub fn notice_text(n: &ViewNotice) -> String {
    use ViewNotice::*;
    match n {
        CompactionStarted { trigger } => detail("Compacting context".into(), trigger),
        CompactionEnded {
            outcome,
            trigger,
            reason,
        } => {
            let suffix = trigger
                .as_ref()
                .filter(|s| !s.is_empty())
                .map(|s| format!(" ({s})"))
                .unwrap_or_default();
            detail(format!("Context compaction {outcome}{suffix}"), reason)
        }
        Retry {
            attempt,
            max_attempts,
            delay_ms,
            reason,
        } => {
            let max = max_attempts.map(|m| format!(" of {m}")).unwrap_or_default();
            let delay = delay_ms
                .map(|m| format!(", in {}s", m / 1000.))
                .unwrap_or_default();
            detail(format!("Retrying (attempt {attempt}{max}{delay})"), reason)
        }
        ControlRejected { action, reason } => detail(
            format!("{} rejected", action_label(*action)),
            &Some(reason.clone()),
        ),
        ChildTurnEnded { outcome } => match outcome {
            TurnOutcome::Completed { .. } => "Subagent turn completed".into(),
            TurnOutcome::Aborted => "Subagent turn aborted".into(),
            TurnOutcome::Failed { reason, .. } => {
                detail("Subagent turn failed".into(), &Some(reason.clone()))
            }
        },
        Released { .. } => "Session released; native work may still be running.".into(),
        Exited { code } => code.map_or_else(
            || "Runtime exited".into(),
            |c| format!("Runtime exited (code {c})"),
        ),
    }
}
