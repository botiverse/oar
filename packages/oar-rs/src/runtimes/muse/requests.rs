use super::*;

pub fn approval_choice(v: &Value, inherit: bool) -> Option<String> {
    let choices = list(&v["availableChoices"]);
    let preferred = if inherit {
        &["denied", "abort"][..]
    } else {
        &["approved", "approvedForSession", "denied", "abort"]
    };
    for decision in preferred {
        for c in choices.iter().filter(|v| v["decision"] == *decision) {
            if inherit && c.get("scope").is_some() && c["scope"] != "once" {
                continue;
            }
            if let Some(id) = text(c, "choiceId").filter(|s| !s.trim().is_empty())
                && choices.iter().filter(|c| c["choiceId"] == id).count() == 1
            {
                return Some(id);
            }
        }
    }
    None
}
pub(super) struct Fallback {
    command: String,
    pub(super) owner: String,
}
pub(super) fn fallback(
    w: &Arc<Wire>,
    live: &Arc<Mutex<Live>>,
    key: String,
    cmd: String,
    owner: String,
) {
    let w = Arc::downgrade(w);
    let l = live.clone();
    l.lock().fallbacks.insert(
        key.clone(),
        Fallback {
            command: cmd.clone(),
            owner,
        },
    );
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(10)).await;
        if l.lock()
            .fallbacks
            .get(&key)
            .is_some_and(|f| f.command == cmd)
            && let Some(w) = w.upgrade()
        {
            w.stop()
        }
    });
}

fn automatic(
    w: &Arc<Wire>,
    p: &Value,
    live: &Arc<Mutex<Live>>,
    inherit: bool,
    decline: bool,
) -> Value {
    let session = {
        let state = live.lock();
        if state.root.is_empty() {
            key(p, "sessionId").to_owned()
        } else {
            state.root.clone()
        }
    };
    let owner = approvals::owner(p, &session).to_owned();
    let turn = text(p, "turnId");
    let choice = if decline {
        approvals::select(p, &ApprovalDecision::Reject { reason: None })
            .and_then(|c| text(c, "choiceId"))
    } else {
        approval_choice(p, inherit)
    };
    let (method, params) =
        if let Some(params) = choice.and_then(|c| approvals::decision_params(&session, p, &c)) {
            ("approval/decide", params)
        } else {
            let mut params = json!({"sessionId":session,"commandId":command()});
            set(&mut params, "turnId", turn.as_ref());
            ("turn/interrupt", params)
        };
    let command_id = key(&params, "commandId").to_owned();
    let id = nonblank(&p["approvalId"]).unwrap_or(&command_id).to_owned();
    fallback(w, live, id.clone(), command_id.clone(), owner);
    let cmd = json!({"method":method,"params":params});
    let w = w.clone();
    let l = live.clone();
    tokio::spawn(async move {
        let result = w.call(method, params).await;
        if method != "approval/decide" {
            return;
        }
        {
            let mut state = l.lock();
            if !state
                .fallbacks
                .get(&id)
                .is_some_and(|f| f.command == command_id)
            {
                return;
            }
            if let Ok(reply) = result
                && reply["status"] == "accepted"
            {
                if reply["terminal"] == true {
                    state.fallbacks.remove(&id);
                }
                return;
            }
            // The turn may now need an interrupt. Keep its fallback armed
            // until the matching turn ends or a new stage supersedes it.
        }
        let mut cancel = json!({"sessionId":session,"commandId":command()});
        set(&mut cancel, "turnId", turn);
        let _ = w.call("turn/interrupt", cancel).await;
    });
    cmd
}
pub(super) fn options(live: Arc<Mutex<Live>>, o: &SessionOptions) -> WireOptions {
    let mut opts = WireOptions::new(Codec::Rpc);
    opts.sync_exit = true;
    opts.ack_as_notification =
        Some(|method| matches!(method, "approval/request" | "userInput/request"));
    let host = o.user_questions.is_some();
    let inherit = o.native_permissions.is_some();
    let policy = o.approvals;
    opts.filter = Some(Arc::new(move |w, mut p| {
        match p.method.as_str() {
            "approval/resolved" => {
                let mut state = live.lock();
                if let Some(id) = nonblank(&p.native["approvalId"]) {
                    state.fallbacks.remove(id);
                }
                p.cancelled_request = state.approvals.resolved(&p.native);
                return Some(p);
            }
            "turn/completed" => {
                let target = approvals::owner(&p.native, &live.lock().root).to_owned();
                approvals::clear(w, &live, Some(&target));
                return Some(p);
            }
            "userInput/request" | "userInput/requested" | MUSE_APPROVAL => {}
            _ => return Some(p),
        }
        let id = new_id();
        let data = &p.native;
        if p.method == MUSE_APPROVAL {
            let at = approvals::at(data);
            if policy == Some(ApprovalPolicy::Host) {
                let replaced = live.lock().approvals.hold(&id, data);
                if let Some(packet) = replaced {
                    w.frame(packet);
                }
            }
            w.app_request_at(&id, &p.method, data.clone(), at.clone());
            if policy != Some(ApprovalPolicy::Host) {
                let cmd = automatic(
                    w,
                    data,
                    &live,
                    inherit,
                    policy == Some(ApprovalPolicy::Decline),
                );
                w.app_answer_at(id, cmd, at);
            }
            return None;
        }
        let uid = text(data, "userInputId")?;
        if !live.lock().seen.insert(uid.clone()) {
            return None;
        }
        if let Some(prompt) = user_question_of(&p.method, data).filter(|_| host) {
            let question = questions::Question::new(uid.into(), prompt, data);
            w.app_question(
                id,
                p.method.clone(),
                data.clone(),
                RecordAt::default(),
                question,
            );
        } else {
            w.app_request(&id, &p.method, data.clone());
            let params =
                json!({"sessionId":data["sessionId"],"userInputId":uid,"commandId":command()});
            let w = w.clone();
            w.app_answer(&id, json!({"cancelled":true}));
            tokio::spawn(async move {
                let _ = w.call("userInput/cancel", params).await;
            });
        }
        (p.method == "userInput/requested").then_some(p)
    }));
    opts
}
pub(in crate::runtimes) async fn send_answer(
    wire: &Wire,
    session: &str,
    uid: &Value,
    prompt: &UserQuestionPrompt,
    answer: UserQuestionAnswer,
) -> Result<Value> {
    let mut data = json!({"sessionId":session,"commandId":command(),"userInputId":uid});
    let (method, recorded) = match answer {
        UserQuestionAnswer::Declined { .. } => ("userInput/cancel", json!({"cancelled":true})),
        UserQuestionAnswer::Answered { answers } => {
            let mut values = vec![];
            for q in &prompt.questions {
                let mut r = json!({"questionId":q.id});
                let given = answers.get(&q.id);
                let selected = given
                    .and_then(|a| a.selected.as_ref())
                    .filter(|s| !s.is_empty());
                let note = given
                    .and_then(|a| a.text.as_deref())
                    .filter(|s| !s.is_empty());
                if let Some(choices) = selected {
                    if q.multi_select {
                        r["selectedLabels"] = json!(choices)
                    } else {
                        r["selectedLabel"] = json!(choices[0])
                    }
                    set(&mut r, "note", note);
                } else {
                    r["freeText"] = note.unwrap_or_default().into()
                }
                values.push(r)
            }
            data["answers"] = json!(values);
            ("userInput/answer", json!({"answers":values}))
        }
    };
    wire.begin_call(method, data).await?;
    Ok(recorded)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn muse_wire_orders_stdout_closure_before_exit() {
        let opts = options(
            Arc::new(Mutex::new(Live::default())),
            &SessionOptions::default(),
        );
        assert!(opts.sync_exit);
    }
}
