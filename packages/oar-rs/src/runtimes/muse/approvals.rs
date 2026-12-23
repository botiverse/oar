//! MSP acknowledges presentation and accepts a decision in two separate RPCs.
use super::*;
use crate::AnswerApprovalRejectionCode as Code;
use indexmap::IndexMap;
use tokio::sync::oneshot;

pub(super) fn mode(o: &SessionOptions) -> Option<&'static str> {
    match o.approvals {
        Some(ApprovalPolicy::Host) => Some("promptUnmatched"),
        Some(ApprovalPolicy::Decline) => Some("denyUnmatched"),
        None if o.native_permissions.is_some() => None,
        None => Some("allowAll"),
    }
}

pub(super) async fn reapply(
    wire: &Wire,
    o: &SessionOptions,
    id: &str,
    opened: &Value,
) -> Result<()> {
    let reported_mode = opened["approvalMode"]["mode"].as_str();
    let reported_profile = opened["permissionState"]["profileId"].as_str();
    // Older peers omit these fields on start. An explicit contradiction,
    // however, means it is unsafe to expose the session to the caller.
    if o.resume.is_none() {
        if o.approvals.is_some() {
            if reported_mode.is_some() && reported_mode != mode(o) {
                return Err(Error::unsupported(
                    "approvals",
                    "Muse session/start returned a different approval mode",
                ));
            }
            if reported_profile.is_some_and(|p| p != ":ask-me") {
                return Err(Error::unsupported(
                    "approvals",
                    "Muse session/start returned a different permission profile",
                ));
            }
        }
        return Ok(());
    }
    // A fork takes no policy parameters. A resumed session can restore its
    // persisted mode in preference to the value passed to session/resume.
    if let Some(requested) = mode(o)
        && reported_mode != Some(requested)
    {
        let reply = wire
            .call(
                "session/setApprovalMode",
                json!({"sessionId":id,"commandId":command(),"mode":requested}),
            )
            .await?;
        if reply["status"] != "accepted" {
            if o.approvals.is_none() {
                return Err(Error::protocol(
                    "Muse session/setApprovalMode did not accept the default allowAll mode",
                ));
            }
            return Err(Error::unsupported(
                "approvals",
                "Muse refused the requested approval mode",
            ));
        }
    }
    if o.approvals.is_some()
        && (o.fork.is_some() || reported_profile.is_some())
        && reported_profile != Some(":ask-me")
    {
        let reply = wire
            .call(
                "session/setPermissionProfile",
                json!({"sessionId":id,"commandId":command(),"profileId":":ask-me"}),
            )
            .await?;
        if reply["status"] != "accepted" {
            return Err(Error::unsupported(
                "approvals",
                "Muse refused the human review profile",
            ));
        }
    }
    Ok(())
}

pub(super) fn child(p: &Value) -> Option<&str> {
    nonblank(&p["subagentOrigin"]["childSessionId"])
}

pub(super) fn owner<'a>(p: &'a Value, root: &'a str) -> &'a str {
    child(p)
        .filter(|s| *s != root)
        .or_else(|| nonblank(&p["sessionId"]))
        .unwrap_or(root)
}

pub(super) fn at(params: &Value) -> RecordAt {
    RecordAt {
        session_id: child(params).map(str::to_owned),
        ..Default::default()
    }
}

// An exact choice can be persistent. Shorthands must never silently install
// policy, even when the peer offers a single persistent option.
pub(super) fn select<'a>(p: &'a Value, decision: &ApprovalDecision) -> Option<&'a Value> {
    let choices = list(&p["availableChoices"]);
    let mut seen = HashSet::new();
    for id in choices.iter().filter_map(|v| nonblank(&v["choiceId"])) {
        if !seen.insert(id) {
            return None;
        }
    }
    let unique = |kind: &str| {
        let mut matches = choices.iter().filter(|v| {
            v["decision"] == kind
                && nonblank(&v["choiceId"]).is_some()
                && (v.get("scope").is_none() || v["scope"] == "once")
        });
        let first = matches.next()?;
        matches.next().is_none().then_some(first)
    };
    match decision {
        ApprovalDecision::AllowOnce => unique("approved"),
        ApprovalDecision::Cancel => unique("abort"),
        ApprovalDecision::Reject { .. } => unique("denied").or_else(|| unique("abort")),
        ApprovalDecision::Option { option_id } => choices
            .iter()
            .find(|v| nonblank(&v["choiceId"]) == Some(option_id.as_str())),
    }
}

pub(super) fn decision_params(root: &str, p: &Value, choice: &str) -> Option<Value> {
    let id = nonblank(&p["approvalId"])?;
    let req = &p["currentRequirementId"];
    if req["approvalId"] != id || safe_integer(&req["sourceIndex"])? < 0 {
        return None;
    }
    Some(
        json!({"sessionId":root,"commandId":command(),"approvalId":id,"requirementId":req,"choiceId":choice}),
    )
}

struct Held {
    params: Value,
    // A matching approval/resolved can arrive before the RPC acceptance.
    command: Option<String>,
}

#[derive(Default)]
pub(super) struct Approvals {
    pending: IndexMap<String, Held>,
    resolved: HashSet<String>,
}

impl Approvals {
    pub(super) fn hold(&mut self, id: &str, params: &Value) -> Option<Packet> {
        let previous = params["approvalId"].as_str().and_then(|approval_id| {
            let old_id = self
                .pending
                .iter()
                .find(|(_, h)| h.params["approvalId"] == approval_id)?
                .0
                .clone();
            self.withdraw(&old_id)
        });
        self.resolved.remove(id);
        self.pending.insert(
            id.to_owned(),
            Held {
                params: params.clone(),
                command: None,
            },
        );
        previous
    }

    fn withdraw(&mut self, id: &str) -> Option<Packet> {
        let h = self.pending.shift_remove(id)?;
        self.resolved.insert(id.into());
        let mut packet = Packet::new("oar/approval_withdrawn", h.params);
        packet.cancelled_request = Some(id.into());
        Some(packet)
    }

    pub(super) fn resolved(&mut self, p: &Value) -> Option<String> {
        let approval_id = p["approvalId"].as_str()?;
        let decided = p["decidedByCommandId"].as_str();
        let id = self
            .pending
            .iter()
            .find(|(_, h)| {
                h.params["approvalId"] == approval_id
                    && (decided.is_none() || decided != h.command.as_deref())
            })?
            .0
            .clone();
        self.pending.shift_remove(&id);
        self.resolved.insert(id.clone());
        Some(id)
    }

    fn retire(&mut self, scope: Option<&str>, root: &str) -> Vec<Packet> {
        let ids: Vec<_> = self
            .pending
            .iter()
            .filter(|(_, h)| scope.is_none_or(|id| id == owner(&h.params, root)))
            .map(|(id, _)| id.clone())
            .collect();
        ids.into_iter()
            .filter_map(|id| self.withdraw(&id))
            .collect()
    }

    fn begin(
        &mut self,
        id: &str,
        root: &str,
        decision: &ApprovalDecision,
    ) -> std::result::Result<Value, Code> {
        let Some(held) = self.pending.get_mut(id) else {
            return Err(if self.resolved.contains(id) {
                Code::AlreadyResolved
            } else {
                Code::UnknownRequest
            });
        };
        if held.command.is_some() {
            return Err(Code::Error);
        }
        let choice = select(&held.params, decision).ok_or(Code::Unsupported)?;
        let mut params = decision_params(root, &held.params, key(choice, "choiceId"))
            .ok_or(Code::Unsupported)?;
        if choice["acceptsFeedback"] == true
            && let ApprovalDecision::Reject {
                reason: Some(reason),
            } = decision
            && !reason.trim().is_empty()
        {
            params["feedback"] = json!(reason)
        }
        held.command = text(&params, "commandId");
        Ok(params)
    }

    fn refused(&mut self, id: &str, cmd: &str) {
        if let Some(held) = self.pending.get_mut(id)
            && held.command.as_deref() == Some(cmd)
        {
            held.command = None;
        }
    }

    fn accept(&mut self, id: &str, cmd: &str) -> Option<RecordAt> {
        if self.pending.get(id)?.command.as_deref() != Some(cmd) {
            return None;
        }
        let held = self.pending.shift_remove(id)?;
        self.resolved.insert(id.into());
        Some(at(&held.params))
    }
}

pub(super) fn retire(live: &Mutex<Live>, scope: Option<&str>) -> Vec<Packet> {
    let mut l = live.lock();
    l.fallbacks
        .retain(|_, f| scope.is_some_and(|id| id != f.owner));
    let Live {
        root, approvals, ..
    } = &mut *l;
    approvals.retire(scope, root)
}

pub(super) fn clear(wire: &Wire, live: &Mutex<Live>, scope: Option<&str>) {
    for p in retire(live, scope) {
        wire.frame(p);
    }
}

fn refused(id: &str, code: Code) -> AnswerApprovalOutcome {
    let reason = match code {
        Code::UnknownRequest => "no approval with this request id waits for an answer",
        Code::AlreadyResolved => "the approval was already answered or withdrawn",
        Code::Unsupported => "the requested approval option is unavailable or ambiguous",
        Code::Error => "an approval answer is already in flight",
        Code::Disposed => "session disposed",
        Code::RuntimeExited => "runtime exited",
    };
    AnswerApprovalOutcome::rejected(id, code, reason)
}

pub(super) async fn answer(
    driver: &Driver,
    id: &str,
    decision: ApprovalDecision,
) -> AnswerApprovalOutcome {
    let params = match driver
        .live
        .lock()
        .approvals
        .begin(id, driver.k.id(), &decision)
    {
        Err(code) => return refused(id, code),
        Ok(params) => params,
    };
    // Dropping the public future must not abandon an in-flight decision. The
    // reader records acceptance before any coalesced resolution or turn end.
    let wire = driver.wire.clone();
    let k = driver.k.clone();
    let live = driver.live.clone();
    let request_id = id.to_owned();
    tokio::spawn(async move {
        let (tx, rx) = oneshot::channel();
        let held = live.clone();
        let kernel = k.clone();
        let request = request_id.clone();
        let command_id = key(&params, "commandId").to_owned();
        let sent = params.clone();
        let reply = wire
            .observed("approval/decide", params, move |reply| {
                if !reply.as_ref().is_ok_and(|r| r["status"] == "accepted") {
                    // The very next frame can resolve this same command. It
                    // must now withdraw the request, even before we wake up.
                    held.lock()
                        .approvals
                        .refused(&request, key(&sent, "commandId"));
                    return;
                }
                let at = held
                    .lock()
                    .approvals
                    .accept(&request, key(&sent, "commandId"));
                if let Some(at) = at {
                    let native = json!({"method":"approval/decide","params":sent});
                    if let Ok(record) = kernel.answer_at(&request, native, at) {
                        let _ = tx.send(record);
                    }
                }
            })
            .await;
        if let Ok(response) = rx.await {
            return AnswerApprovalOutcome::Answered {
                request_id,
                seq: response.seq,
                response,
            };
        }
        if let Some(ResponseBody::Rejected { code, .. }) = k.unreachable() {
            return refused(
                &request_id,
                if code == RejectionCode::RuntimeExited {
                    Code::RuntimeExited
                } else {
                    Code::Disposed
                },
            );
        }
        if reply.as_ref().is_err_and(|e| e.exited) {
            return refused(&request_id, Code::RuntimeExited);
        }
        let mut state = live.lock();
        if !state.approvals.pending.contains_key(&request_id) {
            return refused(&request_id, Code::AlreadyResolved);
        }
        // Timeouts and write failures need the same cleanup, without
        // disturbing a new attempt that may already have claimed this id.
        state.approvals.refused(&request_id, &command_id);
        let reason = reply.err().map_or_else(
            || "Muse refused the approval decision".into(),
            |e| e.message,
        );
        AnswerApprovalOutcome::rejected(&request_id, Code::Error, k.redactor().text(&reason))
    })
    .await
    .unwrap_or_else(|_| {
        AnswerApprovalOutcome::rejected(id, Code::Error, "Muse approval task stopped")
    })
}
