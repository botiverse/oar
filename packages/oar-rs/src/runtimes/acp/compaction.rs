use super::*;
use CompactionSettlement::*;

pub(super) fn grok(frame: &RawEvent) -> Option<CompactionSettlement> {
    let Record::Frame { body } = &frame.record else {
        return None;
    };
    let result = body.events.iter().find_map(|e| match e {
        EventBody::CompactionEnded { outcome, .. } => Some(*outcome),
        _ => None,
    });
    Some(match result {
        Some(CompactionResult::Completed) => Completed,
        Some(CompactionResult::Failed) => Failed(
            "native_failed".into(),
            "Grok reported native compaction failure".into(),
        ),
        Some(CompactionResult::Aborted) => Aborted,
        None if body.ty == "_x.ai/compact_conversation/error" => Rejected(
            RejectionCode::RuntimeRefused,
            text(&body.native, "message").unwrap_or_else(|| "Grok refused the compact RPC".into()),
        ),
        None => Unconfirmed(
            "observation_failed".into(),
            "Grok answered without native compaction completion evidence".into(),
        ),
    })
}

/// Only a matching start and end, followed by the prompt reply, settle
/// OpenCode's manual /compact. A child, an automatic compaction, or a late
/// marker from a previous request must not release queued input.
pub(super) fn opencode(request: &str) -> CompactionObserver {
    let request = request.to_owned();
    let mut id = None;
    let mut settlement = None;
    Box::new(move |frame| {
        let Record::Frame { body } = &frame.record else {
            return None;
        };
        if body.response_to.as_ref() == Some(&request) {
            return Some(if body.ty == "session/prompt/error" {
                Failed(
                    "native_failed".into(),
                    "OpenCode returned a native compact prompt error".into(),
                )
            } else {
                settlement.take().unwrap_or_else(|| {
                    Unconfirmed(
                        "observation_failed".into(),
                        "OpenCode answered without a matching native compaction end".into(),
                    )
                })
            });
        }
        if settlement.is_some() {
            return None;
        }
        let marker = &body.native["update"]["_meta"]["opencode/compaction"];
        if marker["reason"] != "manual" {
            return None;
        }
        let message = marker["messageId"].as_str()?;
        if id.is_none() && marker["status"] == "started" {
            id = Some(message.to_owned());
        }
        if id.as_deref() != Some(message) {
            return None;
        }
        settlement = body.events.iter().find_map(|e| match e {
            EventBody::CompactionEnded { outcome, .. } => Some(match outcome {
                CompactionResult::Completed => CompletedAt(frame.clone()),
                CompactionResult::Aborted => AbortedAt(frame.clone()),
                CompactionResult::Failed => FailedAt(
                    frame.clone(),
                    "native_failed".into(),
                    "OpenCode reported that native compaction failed".into(),
                ),
            }),
            _ => None,
        });
        None
    })
}
