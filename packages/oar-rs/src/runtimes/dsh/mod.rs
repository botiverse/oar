//! DeepSeek Harness. The vendor's Cordis plugin runs inside DSH. The
//! protocol, launch profile, lifecycle and observations are managed here.
#[cfg(feature = "dsh-sqlite")]
use super::wire::{Codec, WireOptions};
use super::{
    wire::{NativeError, Wire},
    *,
};
use crate::{EventBody as E, process::Launch};
use parking_lot::Mutex;
use std::{sync::Arc, time::Duration};
mod launch;
mod projection;
use launch::Connected;
pub use launch::dsh_home;
pub(crate) use launch::{bridge_path, connect, version};
pub use projection::*;
fn agent_options(o: &SessionOptions) -> Result<Value> {
    let mut v = json!({});
    if let Some(m) = &o.model {
        let (p, id) = m
            .split_once('/')
            .filter(|(p, m)| !p.is_empty() && !m.is_empty())
            .ok_or_else(|| Error::unsupported("model", "DSH requires provider/model"))?;
        v["provider"] = p.into();
        v["model"] = id.into();
    }
    set(&mut v, "reasoningEffort", o.effort.as_ref());
    set(&mut v, "maxTokens", o.max_tokens);
    Ok(v)
}
fn mcp(o: &SessionOptions) -> Result<Vec<Value>> {
    o.mcp_servers.iter().map(|s|{
        let name=s.name();
        if !(1..=32).contains(&name.len())||!name.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'-'||b==b'_'){return Err(Error::unsupported("mcpServers","DSH names must match [A-Za-z0-9_-]{1,32}"))}
        Ok(match s{
            McpServer::Http{url,headers,..}=>json!({"serverName":name,"failOnStartupError":true,"transport":"streamable-http","url":url,"headers":headers}),
            McpServer::Stdio{command,args,env,..}=>json!({"serverName":name,"failOnStartupError":true,"transport":"stdio","command":command,"args":args,"env":env,"cwd":o.cwd})
        })
    }).collect()
}
fn startup_error(e: NativeError, id: &str, resume: bool) -> Error {
    if e.native["name"] == "SessionPersistenceNotFoundError" {
        return Error::SessionNotFound(id.into());
    }
    match key(&e.native, "code") {
        "native_method_unavailable" | "option_not_applied" | "prompt_not_applied" => {
            let name = match key(&e.native, "capability") {
                "confirming a model" => "model",
                "confirming a reasoning effort" => "effort",
                "session MCP" => "mcpServers",
                "name"
                | "disallowedTools"
                | "additionalDirectories"
                | "sessionLogUpload"
                | "maxTokens"
                | "systemPrompt"
                | "appendSystemPrompt"
                | "goals" => key(&e.native, "capability"),
                _ if resume => "resume",
                _ => {
                    return Error::runtime_failure(FailureClass::InvalidRequest, e.message);
                }
            };
            Error::unsupported(name, e.message)
        }
        "UNSUPPORTED_REASONING_EFFORT" => Error::unsupported("effort", e.message),
        "UNKNOWN_MODEL" | "NO_ADAPTER" => {
            Error::runtime_failure(FailureClass::ModelUnavailable, e.message)
        }
        _ => e.into(),
    }
}
pub async fn open(
    ins: &Installation,
    o: SessionOptions,
    placement: PlacementRequest,
) -> Result<Session> {
    if placement == PlacementRequest::Shared {
        return Err(Error::unsupported(
            "placement",
            "DSH uses an isolated process",
        ));
    }
    catalog().runtimes["dsh"].check_approvals(&o)?;
    bridge_path(&o.env)?;
    let version = version(ins, &o).await?;
    if !version_at_least(Some(&version), "0.2.1-rc.5") {
        return Err(Error::policy(
            RuntimeFailureCode::RuntimeOutdated,
            format!("DSH {version} does not meet the required version 0.2.1-rc.5"),
        ));
    }
    catalog().runtimes["dsh"]
        .capabilities_for(Some(&version))
        .validate(&o)?;
    let mcp = mcp(&o)?;
    let agent = agent_options(&o)?;
    let id = o.resume.clone().unwrap_or_else(new_id);
    let mut fields = json!({"sessionId":id,"agentOptions":agent});
    if !o.additional_directories.is_empty() {
        if !cfg!(any(target_os = "linux", target_os = "macos"))
            || !version_at_least(Some(&version), "0.2.2-rc.3")
        {
            return Err(Error::unsupported(
                "additionalDirectories",
                "DSH writable roots unavailable",
            ));
        }
        let paths = o
            .additional_directories
            .iter()
            .map(|p| o.cwd.join(p).canonicalize())
            .collect::<std::io::Result<Vec<_>>>()?;
        if paths.iter().any(|p| !p.is_dir()) {
            return Err(Error::unsupported(
                "additionalDirectories",
                "expected directory paths",
            ));
        }
        fields["additionalDirectories"] = json!(paths)
    }
    if !o.disallowed_tools.is_empty() {
        fields["disallowedTools"] = json!(o.disallowed_tools)
    }
    set(&mut fields, "systemPrompt", o.system_prompt.as_ref());
    set(
        &mut fields,
        "appendSystemPrompt",
        o.append_system_prompt.as_ref(),
    );
    let conn = connect(ins, &o, false).await?;
    conn.wire
        .clone()
        .startup(async move {
            let w = &conn.wire;
            let k = w.kernel(&id, &o);
            k.opened(placement, SessionPlacement::Isolated)?;
            let projection = DshProjection::new(&id);
            let live = projection.live.clone();
            w.bind(k.clone(), projection);
            let startup = |e| startup_error(e, &id, o.resume.is_some());
            if !mcp.is_empty() {
                w.call("mountMcp", json!({"servers":mcp}))
                    .await
                    .map_err(startup)?;
            }
            if o.goals == Some(true) {
                w.call("goalConfirm", json!({})).await.map_err(startup)?;
            }
            let method = if o.resume.is_some() {
                let peek = w
                    .call("peek", json!({"sessionId":id}))
                    .await
                    .map_err(startup)?;
                let saved = peek["header"]["cwd"]
                    .as_str()
                    .ok_or_else(|| Error::ResumeCwd {
                        session_id: id.clone(),
                        requested_cwd: o.cwd.display().to_string(),
                        reason: ResumeCwdReason::CwdUnreported,
                        saved_cwd: None,
                    })?;
                verify_cwd(&id, &o.cwd, saved)?;
                if peek["route"].is_object() {
                    fields["route"] = peek["route"].clone()
                }
                "resume"
            } else {
                fields["cwd"] = json!(o.cwd);
                "open"
            };
            let opened = w
                .request(method, fields, false, None, Duration::from_secs(60))
                .await
                .map_err(startup)?;
            if opened["sessionId"] != id {
                return Err(Error::protocol("DSH opened a different session"));
            }
            if opened["model"].is_object() {
                if let Some(model) = &o.model
                    && (opened["model"]["provider"] != agent["provider"]
                        || opened["model"]["model"] != agent["model"])
                {
                    return Err(Error::unconfirmed_model(
                        model,
                        text(&opened["model"], "provider")
                            .zip(text(&opened["model"], "model"))
                            .map(|(p, m)| format!("{p}/{m}")),
                        None,
                    ));
                }
                if o.effort.is_some()
                    && opened["model"]["reasoningEffort"] != agent["reasoningEffort"]
                {
                    return Err(Error::unsupported("effort", "DSH did not apply the effort"));
                }
            }
            if let Some(name) = &o.name {
                w.call(
                    "name",
                    json!({"sessionId":id,"name":name,"resuming":o.resume.is_some()}),
                )
                .await
                .map_err(startup)?;
            }
            w.frame(Packet::new("opened", opened.clone()));
            let capabilities = SessionCapabilities {
                images: !list(&opened["imageTypes"]).is_empty(),
                attribution: AttributionTier::Nested,
                ..Default::default()
            };
            let features = SessionFeatures {
                native_queue: true,
                native_withdraw: opened["inboxMethods"]["remove"] == true,
                steer: opened["methods"]["steer"] == true,
                stop_task: ["get", "kill", "wait"]
                    .iter()
                    .all(|m| opened["jobMethods"][m] == true),
                resources: true,
                native_session_file: version_at_least(Some(&version), "0.2.2-alpha.2")
                    && opened["sessionFileStat"] == true,
                compact: opened["compact"] == true,
                compaction_by_response: true,
                goals: o.goals == Some(true),
                ..Default::default()
            };
            live.lock().file = first_string(&opened, &["sessionFile"]);
            let driver = Driver {
                conn,
                live,
                k: k.clone(),
                features,
            };
            Ok(Session::from_adapter(k, capabilities, Arc::new(driver)))
        })
        .await
}
struct Driver {
    conn: Connected,
    k: SessionKernel,
    live: Arc<Mutex<Live>>,
    features: SessionFeatures,
}
fn can_stop(k: &SessionKernel, id: &str) -> bool {
    let records = k.records();
    let mut call = None;
    for r in records.iter().rev().filter(|r| r.is_root(k.id())) {
        for ev in r.events() {
            match ev {
                E::TaskStarted {
                    task_id,
                    task_type: TaskType::Shell,
                    tool_call_id: Some(c),
                    native_type: Some(t),
                    ..
                } if task_id == id => call = Some((c, t)),
                E::ToolCallStarted {
                    call_id,
                    tool,
                    input: Some(v),
                    ..
                } if call == Some((call_id, tool)) => {
                    return serde_json::from_str::<Value>(v)
                        .is_ok_and(|p| p["run_in_background"] == true);
                }
                _ => {}
            }
        }
    }
    false
}
#[async_trait::async_trait]
impl SessionAdapter for Driver {
    fn features(&self) -> SessionFeatures {
        self.features
    }
    async fn dispatch(
        &self,
        r: &RawEvent,
        b: &RequestBody,
        images: &[LoadedImage],
    ) -> Result<ResponseBody> {
        let w = &self.conn.wire;
        let id = self.k.id();
        let mut params = json!({"sessionId":id});
        let busy = || ResponseBody::rejected(RejectionCode::Busy, "busy");
        let compact = self.live.lock().compact.is_some();
        if compact
            && matches!(
                b,
                RequestBody::Prompt(_) | RequestBody::Steer(_) | RequestBody::Queue(_)
            )
        {
            return Ok(busy());
        }
        let method = match b {
            RequestBody::Prompt(i) | RequestBody::Steer(i) | RequestBody::Queue(i) => {
                params["text"] = json!(i.input);
                set(&mut params, "inputId", i.input_id.as_ref());
                if !images.is_empty() {
                    params["images"] = Value::Array(
                        images
                            .iter()
                            .map(|v| json!({"data":v.data,"mediaType":v.media_type}))
                            .collect(),
                    )
                }
                if matches!(b, RequestBody::Queue(_)) {
                    "queue"
                } else if matches!(b, RequestBody::Steer(_)) {
                    "steer"
                } else {
                    "prompt"
                }
            }
            RequestBody::Withdraw { input_id } => {
                params["messageId"] = json!(input_id);
                "withdraw"
            }
            RequestBody::GoalRead => "goalRead",
            RequestBody::GoalClear => "goalClear",
            RequestBody::GoalSet { options } => {
                if options.token_budget.is_some()
                    || options
                        .status
                        .as_deref()
                        .is_some_and(|s| !matches!(s, "active" | "paused" | "complete"))
                {
                    return Err(Error::unsupported(
                        "goals",
                        "DSH supports active, paused or complete and no token budget",
                    ));
                }
                params["options"] = json!(options);
                "goalSet"
            }
            RequestBody::StopTask { task_id } => {
                if !can_stop(&self.k, task_id) {
                    return Err(Error::unsupported(
                        "stopTask",
                        "expected an owned background shell job",
                    ));
                }
                params["taskId"] = json!(task_id);
                "stopTask"
            }
            RequestBody::Compact { .. } => {
                let rid = r.request_id().unwrap_or_default();
                {
                    let mut l = self.live.lock();
                    if l.active || l.queued > 0 || l.compact.is_some() {
                        return Ok(busy());
                    }
                    l.compact = Some(rid.into());
                    l.started = false;
                }
                params["commandId"] = rid.into();
                if let Err(err) = w.start("compact", params, rid).await {
                    self.live.lock().compact = None;
                    return Err(err);
                }
                return Ok(ResponseBody::accepted());
            }
            RequestBody::Abort if compact => {
                if self.live.lock().started {
                    "cancelCompaction"
                } else {
                    return Ok(busy());
                }
            }
            RequestBody::Abort => "cancel",
            _ => return Err(Error::unsupported("control", "unknown DSH control")),
        };
        let turn = self.live.lock().turn;
        Ok(match w.call(method, params).await {
            Ok(data) => {
                if method == "withdraw" && data["removed"] == false {
                    return Ok(ResponseBody::rejected(
                        RejectionCode::NotQueued,
                        "no matching input",
                    ));
                }
                if method.starts_with("goal")
                    && !(data.get("goal") == Some(&Value::Null) && method != "goalSet")
                    && dsh_goal(&data["goal"], &data["goal"]).is_none()
                {
                    return Ok(ResponseBody::rejected(
                        RejectionCode::RuntimeRefused,
                        "invalid goal observation",
                    ));
                }
                if method == "cancel" {
                    let w = Arc::downgrade(w);
                    let l = self.live.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_secs(10)).await;
                        if l.lock().turn == turn
                            && let Some(w) = w.upgrade()
                        {
                            w.stop()
                        }
                    });
                }
                ResponseBody::Accepted {
                    native: Some(data),
                    queued: None,
                }
            }
            Err(e) => match key(&e.native, "code") {
                "busy" => busy(),
                "no_active_turn" => {
                    ResponseBody::rejected(RejectionCode::NoActiveTurn, "no active turn")
                }
                "native_method_unavailable" | "unsupported_task" | "image_unsupported" => {
                    ResponseBody::Rejected {
                        code: RejectionCode::Unsupported,
                        reason: e.message,
                        native: Some(e.native),
                        failure: None,
                    }
                }
                _ => self.k.unreachable().unwrap_or_else(|| e.refusal()),
            },
        })
    }
    fn compaction_settlement(&self, frame: &RawEvent) -> Option<CompactionSettlement> {
        use CompactionSettlement::*;
        let Record::Frame { body } = &frame.record else {
            return None;
        };
        let v = &body.native;
        if body.ty == "dsh/compact/error" {
            return Some(if v["code"] == "cancelled" || v["name"] == "AbortError" {
                Aborted
            } else if v["code"] == "busy" {
                Rejected(RejectionCode::Busy, "busy".into())
            } else {
                Failed(
                    "native_failed".into(),
                    text(v, "message").unwrap_or_else(|| "DSH compaction failed".into()),
                )
            });
        }
        if v.get("result") == Some(&Value::Null) {
            return Some(Failed(
                "not_compacted".into(),
                "no compactable history".into(),
            ));
        }
        let command = body.response_to.as_ref()?;
        let result = &v["result"];
        let mut started = false;
        if result["sourceCommandId"] == *command && result["compactionId"].is_string() {
            for r in self.k.records() {
                if !r.is_root(self.k.id()) {
                    continue;
                }
                if let Record::Frame { body: b } = &r.record
                    && b.native["data"]["sourceCommandId"] == *command
                    && b.native["data"]["compactionId"] == result["compactionId"]
                {
                    if b.ty == "session/event:compaction/start" {
                        started = true
                    }
                    if started
                        && b.ty == "session/event:compaction/end"
                        && b.native["data"].get("error").is_none()
                    {
                        return Some(Completed);
                    }
                }
            }
        }
        Some(Unconfirmed(
            "observation_failed".into(),
            "DSH did not confirm matching compaction boundaries".into(),
        ))
    }
    async fn query(&self, q: SessionQuery) -> Result<Option<Value>> {
        if q == SessionQuery::Resources {
            return self.conn.wire.resources().await;
        }
        if q == SessionQuery::NativeSessionFile {
            if self.k.unreachable().is_none() {
                let info = self
                    .conn
                    .wire
                    .call("sessionFile", json!({"sessionId":self.k.id(),"flush":true}))
                    .await?;
                if let Some(file) = first_string(&info, &["path"]) {
                    self.live.lock().file = Some(file)
                }
            }
            return Ok(self
                .live
                .lock()
                .file
                .as_ref()
                .filter(|f| std::path::Path::new(f).is_file())
                .map(|f| json!(self.k.redactor().text(f))));
        }
        Ok(None)
    }
    async fn close(&self) -> Result<Option<ResponseBody>> {
        match self
            .conn
            .wire
            .request("dispose", json!({}), false, None, Duration::from_secs(8))
            .await
        {
            Ok(v) => {
                if let Some(file) = text(&v["sessionFiles"], self.k.id()) {
                    self.live.lock().file = Some(file)
                }
            }
            Err(e) => self
                .conn
                .wire
                .frame(Packet::new("dispose-failed", e.native)),
        }
        self.conn.close().await
    }
}
