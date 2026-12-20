//! Reverse RPC approvals. Registration, replies and withdrawals share the wire
//! sink lock, so a decision can be recorded exactly once in native frame order.
use super::{acp, codex, wire::Codec, *};
use indexmap::IndexMap;
use std::collections::HashSet;
use tokio::sync::oneshot;

#[derive(Clone, Copy)]
pub(super) enum Route {
    Acp,
    StreamJson,
    Codex(CodexApproval),
}

impl Route {
    pub(super) fn parse(codec: Codec, method: &str) -> Option<Self> {
        match codec {
            Codec::Rpc if method == PERMISSION_METHOD => Some(Self::Acp),
            Codec::Stream if method == "can_use_tool" => Some(Self::StreamJson),
            Codec::Codex => CodexApproval::parse(method).map(Self::Codex),
            _ => None,
        }
    }

    pub(super) fn at(self, params: &Value) -> RecordAt {
        match self {
            Self::Acp => RecordAt {
                session_id: text(params, "sessionId"),
                ..Default::default()
            },
            Self::StreamJson => RecordAt::default(),
            Self::Codex(_) => RecordAt {
                session_id: nonblank(&params["threadId"]).map(str::to_owned),
                span_id: nonblank(&params["turnId"]).map(str::to_owned),
                ..Default::default()
            },
        }
    }
}

pub(super) fn stream_allow(input: &Value) -> Value {
    json!({"behavior":"allow","updatedInput":input.as_object().cloned().unwrap_or_default()})
}

/// The stdio callback accepts only one-time actions. Sending updatedPermissions
/// would alter future policy, so preserve only the agent's object input.
fn stream_reply(native: &Value, decision: ApprovalDecision) -> Option<Value> {
    let (allow, reason) = match decision {
        ApprovalDecision::AllowOnce => (true, None),
        ApprovalDecision::Reject { reason } => (false, reason),
        ApprovalDecision::Option { option_id } if option_id == "allow" => (true, None),
        ApprovalDecision::Option { option_id } if option_id == "deny" => (false, None),
        _ => return None,
    };
    let body = if allow {
        stream_allow(&native["request"]["input"])
    } else {
        let message = reason
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("The host rejected this permission request.");
        json!({"behavior":"deny","message":message})
    };
    Some(json!({"subtype":"success","response":body}))
}

struct Pending {
    route: Route,
    native: Value,
    reply: oneshot::Sender<Value>,
}

impl Pending {
    fn cancel_acp(self, id: String) -> (FrameBody, RecordAt) {
        let at = self.route.at(&self.native);
        let _ = self.reply.send(acp::approvals::cancelled());
        (
            FrameBody::new(
                "$/cancel_request",
                self.native,
                vec![EventBody::AppRequestCancelled { request_id: id }],
            ),
            at,
        )
    }
}

#[derive(Default)]
pub(super) struct Approvals {
    pending: IndexMap<String, Pending>,
    resolved: HashSet<String>,
}

impl Approvals {
    pub(super) fn hold(
        &mut self,
        id: &str,
        route: Route,
        native: &Value,
        reply: oneshot::Sender<Value>,
    ) -> bool {
        if self.pending.contains_key(id) {
            // Two concurrent requests with the same ID cannot be answered safely.
            return false;
        }
        self.resolved.remove(id);
        self.pending.insert(
            id.into(),
            Pending {
                route,
                native: native.clone(),
                reply,
            },
        );
        true
    }

    pub(super) fn withdraw_acp(&mut self, id: &str) -> Option<(FrameBody, RecordAt)> {
        let (id, request) = self.pending.shift_remove_entry(id)?;
        self.resolved.insert(id.clone());
        Some(request.cancel_acp(id))
    }

    pub(super) fn clear(&mut self, kernel: &SessionKernel) {
        for (id, request) in self.pending.drain(..) {
            // Codex closes outstanding calls itself on exit. Never synthesize
            // an approval reply or a cancellation after transport teardown.
            if matches!(request.route, Route::Acp) {
                self.resolved.insert(id.clone());
                let (frame, at) = request.cancel_acp(id);
                kernel.frame_at(frame, at);
            }
        }
    }

    pub(super) fn observe(
        &mut self,
        kernel: &SessionKernel,
        p: &Packet,
        events: &mut Vec<EventBody>,
    ) {
        let Some((_, request)) = self.pending.first() else {
            return;
        };
        if matches!(request.route, Route::StreamJson) {
            for event in events.iter() {
                if let EventBody::AppRequestCancelled { request_id } = event
                    && self.pending.shift_remove(request_id).is_some()
                {
                    self.resolved.insert(request_id.clone());
                }
            }
            if p.at.agent_path.is_empty()
                && events
                    .iter()
                    .any(|event| matches!(event, EventBody::TurnEnded { .. }))
            {
                for (id, _) in self.pending.drain(..) {
                    self.resolved.insert(id.clone());
                    events.push(EventBody::AppRequestCancelled { request_id: id });
                }
            }
            return;
        }
        // Every wire uses one protocol. ACP closes approvals on the root
        // turn boundary. Codex limits a closure to the matching thread/turn.
        if matches!(request.route, Route::Acp) {
            if p.at
                .session_id
                .as_deref()
                .is_none_or(|id| id == kernel.id())
                && events
                    .iter()
                    .any(|e| matches!(e, EventBody::TurnEnded { .. }))
            {
                self.clear(kernel);
            }
            return;
        }
        let data = &p.native;
        match p.method.as_str() {
            "serverRequest/resolved" => {
                if let Some(id @ (Value::String(_) | Value::Number(_))) = data.get("requestId") {
                    let id = identifier(id);
                    if self.pending.shift_remove(&id).is_some() {
                        self.resolved.insert(id.clone());
                        events.push(EventBody::AppRequestCancelled { request_id: id });
                    }
                }
            }
            "turn/completed" => {
                let Some(turn) =
                    nonblank(&data["turn"]["id"]).or_else(|| nonblank(&data["turnId"]))
                else {
                    return;
                };
                let owner = nonblank(&data["threadId"]).unwrap_or(kernel.id());
                self.pending.retain(|id, pending| {
                    if nonblank(&pending.native["threadId"]).unwrap_or(kernel.id()) != owner
                        || nonblank(&pending.native["turnId"]) != Some(turn)
                    {
                        return true;
                    }
                    self.resolved.insert(id.clone());
                    events.push(EventBody::AppRequestCancelled {
                        request_id: id.clone(),
                    });
                    false
                });
            }
            _ => {}
        }
    }

    pub(super) fn answer(
        &mut self,
        kernel: &SessionKernel,
        id: &str,
        decision: ApprovalDecision,
        agent_path: &[String],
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
        let result = match request.route {
            Route::Acp => acp::approvals::response(&request.native, decision),
            Route::StreamJson => stream_reply(&request.native, decision),
            Route::Codex(kind) => codex::approvals::response(kind, &request.native, decision),
        };
        let Some(result) = result else {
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
        let mut at = request.route.at(&request.native);
        at.span_id = None;
        at.agent_path = agent_path.to_vec();
        if request.reply.send(result.clone()).is_err() {
            return reject(Code::RuntimeExited, "runtime disconnected");
        }
        let native = match request.route {
            Route::Acp => result,
            Route::StreamJson => {
                let mut response = result;
                response["request_id"] = id.into();
                json!({"type":"control_response","response":response})
            }
            Route::Codex(_) => json!({"result":result}),
        };
        let response = kernel.respond_at(id, ResponseBody::Answered { native }, at);
        AnswerApprovalOutcome::Answered {
            request_id: id.into(),
            seq: response.seq,
            response,
        }
    }
}
