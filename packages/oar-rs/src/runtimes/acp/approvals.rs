//! ACP reverse requests. The wire reader serializes request, answer and
//! withdrawal with the session log, including packets buffered during open.
use super::*;
use indexmap::IndexMap;
use tokio::sync::oneshot;

fn exact<'a>(options: &'a [Value], id: &str) -> Option<&'a str> {
    let mut matches = options.iter().filter(|o| o["optionId"] == id);
    let value = matches.next()?["optionId"].as_str()?;
    (!value.trim().is_empty() && matches.next().is_none()).then_some(value)
}

fn unique<'a>(options: &'a [Value], kind: &str) -> Option<&'a str> {
    let mut ids = options
        .iter()
        .filter(|o| o["kind"] == kind)
        .filter_map(|o| o["optionId"].as_str())
        .filter(|id| !id.trim().is_empty());
    let id = ids.next()?;
    if ids.next().is_some() {
        return None;
    }
    // The ID must also be unique across kinds. A duplicate could mean a grant.
    exact(options, id)
}

fn selected(id: &str) -> Value {
    json!({"outcome":{"outcome":"selected","optionId":id}})
}
fn cancelled() -> Value {
    json!({"outcome":{"outcome":"cancelled"}})
}

pub(super) fn automatic(request: &Value, decline: bool) -> Value {
    let options = list(&request["options"]);
    let first = |kind: &str| {
        options
            .iter()
            .find(|o| o["kind"] == kind)
            .and_then(|o| o["optionId"].as_str())
    };
    let id = if decline {
        unique(options, "reject_once")
    } else {
        first("allow_always").or_else(|| first("allow_once"))
    };
    id.map(selected).unwrap_or_else(cancelled)
}

fn response(request: &Value, decision: ApprovalDecision) -> Option<Value> {
    let options = list(&request["options"]);
    match decision {
        ApprovalDecision::Cancel => Some(cancelled()),
        ApprovalDecision::AllowOnce => unique(options, "allow_once").map(selected),
        ApprovalDecision::Reject { .. } => unique(options, "reject_once").map(selected),
        ApprovalDecision::Option { option_id } => exact(options, &option_id).map(selected),
    }
}

struct Pending {
    native: Value,
    reply: oneshot::Sender<Value>,
}

impl Pending {
    fn at(&self) -> RecordAt {
        RecordAt {
            session_id: text(&self.native, "sessionId"),
            ..Default::default()
        }
    }

    fn cancel(self, request_id: String) -> (FrameBody, RecordAt) {
        let at = self.at();
        let _ = self.reply.send(cancelled());
        let frame = FrameBody::new(
            "$/cancel_request",
            self.native,
            vec![EventBody::AppRequestCancelled { request_id }],
        );
        (frame, at)
    }
}

#[derive(Default)]
pub(crate) struct Approvals {
    pending: IndexMap<String, Pending>,
    resolved: HashSet<String>,
}

impl Approvals {
    pub(crate) fn hold(&mut self, id: &str, native: &Value, reply: oneshot::Sender<Value>) -> bool {
        if self.pending.contains_key(id) {
            // Two concurrent requests with the same ID cannot be answered safely.
            return false;
        }
        self.resolved.remove(id);
        self.pending.insert(
            id.to_owned(),
            Pending {
                native: native.clone(),
                reply,
            },
        );
        true
    }

    pub(crate) fn withdraw(&mut self, id: &str) -> Option<(FrameBody, RecordAt)> {
        let (id, request) = self.pending.shift_remove_entry(id)?;
        self.resolved.insert(id.clone());
        Some(request.cancel(id))
    }

    pub(crate) fn clear(&mut self, kernel: &SessionKernel) {
        for (id, request) in self.pending.drain(..) {
            self.resolved.insert(id.clone());
            let (frame, at) = request.cancel(id);
            kernel.frame_at(frame, at);
        }
    }

    pub(crate) fn answer(
        &mut self,
        kernel: &SessionKernel,
        id: &str,
        decision: ApprovalDecision,
    ) -> AnswerApprovalOutcome {
        use AnswerApprovalRejectionCode as Code;
        let reject = |code, reason| AnswerApprovalOutcome::rejected(id, code, reason);
        let Some(request) = self.pending.get(id) else {
            return if self.resolved.contains(id) {
                reject(
                    Code::AlreadyResolved,
                    "the approval was already answered or withdrawn",
                )
            } else {
                reject(
                    Code::UnknownRequest,
                    "no approval with this request id waits for an answer",
                )
            };
        };
        let Some(native) = response(&request.native, decision) else {
            return reject(
                Code::Unsupported,
                "the requested approval option is unavailable or ambiguous",
            );
        };
        let request = self
            .pending
            .shift_remove(id)
            .expect("checked pending approval");
        self.resolved.insert(id.into());
        let at = request.at();
        if request.reply.send(native.clone()).is_err() {
            return reject(Code::RuntimeExited, "runtime disconnected");
        }
        // The sink lock keeps follow-up packets behind the recorded response.
        let response = kernel.respond_at(id, ResponseBody::Answered { native }, at);
        AnswerApprovalOutcome::Answered {
            request_id: id.into(),
            seq: response.seq,
            response,
        }
    }
}
