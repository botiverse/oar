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
            if let Some(id) = text(c, "choiceId").filter(|s| !s.trim().is_empty())
                && choices.iter().filter(|c| c["choiceId"] == id).count() == 1
            {
                return Some(id);
            }
        }
    }
    None
}
pub(super) fn fallback(w: &Arc<Wire>, live: &Arc<Mutex<Live>>, key: String, cmd: String) {
    let w = Arc::downgrade(w);
    let l = live.clone();
    l.lock().approvals.insert(key.clone(), cmd.clone());
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(10)).await;
        if l.lock().approvals.get(&key) == Some(&cmd)
            && let Some(w) = w.upgrade()
        {
            w.stop()
        }
    });
}
fn approval(w: &Arc<Wire>, p: &Value, live: &Arc<Mutex<Live>>, inherit: bool) -> Value {
    let id = key(p, "approvalId").to_owned();
    let req = &p["currentRequirementId"];
    let command_id = command();
    let session = key(p, "sessionId").to_owned();
    let mut params = json!({"sessionId":session,"commandId":command_id});
    let method = if let Some(choice) = approval_choice(p, inherit)
        && !id.trim().is_empty()
        && req["approvalId"] == id
        && req["sourceIndex"]
            .as_u64()
            .is_some_and(|n| n <= 9_007_199_254_740_991)
    {
        params["approvalId"] = json!(id);
        params["requirementId"] = req.clone();
        params["choiceId"] = choice.into();
        "approval/decide"
    } else {
        set(&mut params, "turnId", text(p, "turnId"));
        "turn/interrupt"
    };
    fallback(w, live, id.clone(), command_id.clone());
    let cmd = json!({"method":method,"params":params});
    let w = w.clone();
    let l = live.clone();
    tokio::spawn(async move {
        let result = w.call(method, params).await;
        if l.lock().approvals.get(&id) != Some(&command_id) || method != "approval/decide" {
            return;
        }
        if let Ok(reply) = result
            && reply["status"] == "accepted"
        {
            if reply["terminal"] == true {
                l.lock().approvals.remove(&id);
            }
        } else {
            let mut cancel = json!({"sessionId":session,"commandId":command()});
            if let Some(turn) = l.lock().turn.as_ref() {
                cancel["turnId"] = json!(turn)
            }
            let _ = w.call("turn/interrupt", cancel).await;
        }
    });
    cmd
}
pub(super) fn options(live: Arc<Mutex<Live>>, o: &SessionOptions) -> WireOptions {
    let mut opts = WireOptions::new(Codec::Rpc);
    opts.ack_as_notification =
        Some(|method| matches!(method, "approval/request" | "userInput/request"));
    let host = o.user_questions.is_some();
    let inherit = o.native_permissions.is_some();
    opts.filter = Some(Arc::new(move |w, p| {
        if !matches!(
            p.method.as_str(),
            "userInput/request" | "userInput/requested" | "approval/request"
        ) {
            return Some(p);
        }
        let id = new_id();
        let data = &p.native;
        if p.method == "approval/request" {
            w.app_request(&id, &p.method, data.clone());
            w.app_answer(id, approval(w, data, &live, inherit));
            return None;
        }
        let uid = text(data, "userInputId")?;
        if !live.lock().seen.insert(uid.clone()) {
            return None;
        }
        let question = user_question_of(&p.method, data).filter(|_| host);
        if let Some(q) = &question {
            live.lock()
                .pending
                .insert(id.clone(), (uid.clone(), q.clone()));
        }
        w.app_request(&id, &p.method, data.clone());
        if question.is_none() {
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
pub(super) async fn answer(driver: &Driver, id: &str, answer: UserQuestionAnswer) -> Result<Value> {
    let (uid, prompt) = driver
        .live
        .lock()
        .pending
        .remove(id)
        .ok_or_else(|| Error::invalid("unknown or cancelled Muse question"))?;
    let mut data = json!({"sessionId":driver.k.id(),"commandId":command(),"userInputId":uid});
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
    if let Err(e) = driver.wire.begin_call(method, data).await {
        driver.live.lock().pending.insert(id.into(), (uid, prompt));
        return Err(e);
    }
    Ok(recorded)
}
