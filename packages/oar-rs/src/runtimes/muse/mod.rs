//! Muse Code's MSP protocol.
use super::{
    wire::{Codec, Wire, WireOptions},
    *,
};
use crate::{EventBody as E, process::Launch};
use parking_lot::Mutex;
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};
mod approvals;
mod projection;
mod requests;
pub use projection::*;
pub use requests::approval_choice;
pub(super) use requests::send_answer;
fn command() -> String {
    uuid::Uuid::now_v7().to_string()
}
#[derive(Default)]
struct Live {
    epoch: u64,
    turn: Option<String>,
    compact: Option<(String, String)>,
    commands: HashMap<String, String>,
    turns: HashMap<String, String>,
    queued: HashMap<String, String>,
    root: String,
    approvals: approvals::Approvals,
    fallbacks: HashMap<String, requests::Fallback>,
    seen: HashSet<String>,
}
impl Live {
    fn input(&self, v: &Value) -> Option<String> {
        self.commands
            .get(key(v, "commandId"))
            .or_else(|| self.turns.get(key(v, "turnId")))
            .cloned()
    }
}
pub fn session_open(o: &SessionOptions) -> Result<(&'static str, Value)> {
    let mut params = json!({"commandId":command()});
    let append = o
        .append_system_prompt
        .as_ref()
        .filter(|s| !s.trim().is_empty());
    if let Some(resume) = &o.resume {
        params["sessionId"] = json!(resume);
        params["excludeItems"] = true.into();
        if let Some(fork) = &o.fork {
            for (k, given) in [
                ("appendSystemPrompt", append.is_some()),
                ("mcpServers", !o.mcp_servers.is_empty()),
                (
                    "additionalDirectories",
                    !o.additional_directories.is_empty(),
                ),
            ] {
                if given {
                    return Err(Error::unsupported(
                        k,
                        "Muse inherits this setting when forking",
                    ));
                }
            }
            if let Some(through) = &fork.through {
                params["cutPoint"] = json!({"lastTurnId":through})
            }
            return Ok(("session/fork", params));
        }
    }
    let root = std::path::absolute(&o.cwd)?;
    if !o.additional_directories.is_empty() {
        let mut roots = vec![root.clone()];
        for dir in &o.additional_directories {
            let path = root.join(dir);
            if !roots.contains(&path) {
                roots.push(path)
            }
        }
        params["workspaceRoots"] = json!(roots);
    }
    if o.resume.is_none() || !o.additional_directories.is_empty() {
        params["workspaceRoot"] = json!(root)
    }
    set(&mut params, "approvalMode", approvals::mode(o));
    if o.approvals.is_some() {
        params["permissionProfile"] = ":ask-me".into();
    }
    set(&mut params, "modelId", o.model.as_ref());
    if let Some(append) = append {
        params["config"]["developerPrompt"] = json!(append)
    }
    for s in &o.mcp_servers {
        let mut server = json!(s);
        server.as_object_mut().unwrap().shift_remove("name");
        match s {
            McpServer::Stdio { .. } => server["transport"] = "stdio".into(),
            McpServer::Http { origin, .. } => {
                for k in ["type", "origin"] {
                    server.as_object_mut().unwrap().shift_remove(k);
                }
                server["transport"] = "streamableHttp".into();
                if origin.as_deref() == Some("serveMcpTools") {
                    server["mode"] = "required".into()
                }
            }
        }
        params["config"]["mcpServers"][s.name()] = server
    }
    Ok((
        if o.resume.is_some() {
            "session/resume"
        } else {
            "session/start"
        },
        params,
    ))
}
pub(crate) async fn initialize(w: &Wire, client: &str, capabilities: Value) -> Result<Value> {
    let v = w
        .call(
            "initialize",
            json!({"clientInfo":{"name":client,"version":"0.0.0"},"capabilities":capabilities}),
        )
        .await?;
    w.notify("initialized", json!({})).await?;
    Ok(v)
}
pub async fn open(
    ins: &Installation,
    o: SessionOptions,
    placement: PlacementRequest,
) -> Result<Session> {
    if placement == PlacementRequest::Shared {
        return Err(Error::unsupported(
            "placement",
            "Muse uses isolated MSP sessions",
        ));
    }
    catalog().runtimes["muse"]
        .capabilities_for(ins.version())
        .validate(&o)?;
    if o.approvals.is_some() {
        managed_args(&o.launch_args, &["--disable-sandbox", "--trust-workspace"])?;
    }
    let (method, params) = session_open(&o)?;
    let live = Arc::new(Mutex::new(Live::default()));
    let opts = requests::options(live.clone(), &o);
    let mut launch = Launch::new(ins.command()?).args(["serve"]).with_options(&o);
    launch.redactor.remember_runtime("muse", &o.env);
    if o.native_permissions.is_none() && o.approvals.is_none() {
        launch = launch.args(["--disable-sandbox", "--trust-workspace"])
    }
    if o.user_questions.is_none() {
        launch = launch.args(["--disable-request-user-input"])
    }
    let wire = Wire::open(launch.args(o.launch_args.clone()), opts)?;
    wire.clone()
        .startup(async move {
            initialize(&wire,"oar",json!({"experimentalApi":true,"requestedCapabilities":["sessionMcp","sessionRename"],"userInputDialogs":o.user_questions.is_some()})).await?;
            let started = wire.step(method, params).await.map_err(|e| {
                if let Some(id) = &o.resume
                    && (matches!(e.native["code"].as_i64(), Some(-32020 | -32011))
                        || matches!(
                            key(&e.native["data"], "kind"),
                            "sessionNotFound" | "notFound"
                        ))
                {
                    Error::SessionNotFound(id.clone())
                } else {
                    e.into()
                }
            })?;
            let s = &started["session"];
            let id = first_string(s, &["sessionId"])
                .ok_or_else(|| Error::protocol("MSP returned no sessionId"))?;
            live.lock().root=id.clone();
            let k = wire.kernel(&id, &o);
            k.opened(placement, SessionPlacement::Isolated)?;
            wire.bind(
                k.clone(),
                MuseProjection::with_live(id.clone(), live.clone()),
            );
            approvals::reapply(&wire,&o,&id,s).await?;
            if let Some(model) = &o.model
                && s["modelId"] != *model
                && (o.fork.is_none()
                    || !wire
                        .call(
                            "session/setModel",
                            json!({"commandId":command(),"sessionId":id,"model":{"modelId":model}}),
                        )
                        .await
                        .is_ok_and(|v| v["status"] == "accepted"))
            {
                return Err(Error::unconfirmed_model(model, text(s, "modelId"), None));
            }
            if let Some(effort) = &o.effort {
                wire.call(
                    "session/setReasoningEffort",
                    json!({"commandId":command(),"sessionId":id,"reasoningEffort":effort}),
                )
                .await
                .map_err(|e| Error::unsupported("effort", e.message))?;
            }
            if let Some(name) = &o.name
                && o.resume.as_ref() != Some(&id)
            {
                let _ = wire
                    .call(
                        "session/rename",
                        json!({"sessionId":id,"name":name,"commandId":command()}),
                    )
                    .await;
            }
            let file = first_string(s, &["path"]).map(PathBuf::from);
            let driver = Driver {
                wire,
                live,
                k: k.clone(),
                questions: o.user_questions.is_some(),
                host_approvals:o.approvals==Some(ApprovalPolicy::Host),
                file,
                effort: o.effort,
            };
            Ok(Session::from_adapter(
                k,
                SessionCapabilities {
                    queue: QueueCapability { durable: true },
                    attribution: AttributionTier::Nested,
                    images: true,
                    native_memory: None,
                },
                Arc::new(driver),
            ))
        })
        .await
}
struct Driver {
    wire: Arc<Wire>,
    k: SessionKernel,
    live: Arc<Mutex<Live>>,
    questions: bool,
    host_approvals: bool,
    file: Option<PathBuf>,
    effort: Option<String>,
}
#[async_trait::async_trait]
impl SessionAdapter for Driver {
    fn features(&self) -> SessionFeatures {
        SessionFeatures {
            native_queue: true,
            native_withdraw: true,
            steer: true,
            stop_task: true,
            resources: true,
            native_session_file: self.file.is_some(),
            user_questions: self.questions,
            approvals: self.host_approvals,
            compact: true,
            ..Default::default()
        }
    }
    async fn dispatch(
        &self,
        r: &RawEvent,
        b: &RequestBody,
        images: &[LoadedImage],
    ) -> Result<ResponseBody> {
        let cmd = command();
        let mut params = json!({"commandId":cmd,"sessionId":self.k.id()});
        let (method, epoch) = {
            let mut l = self.live.lock();
            let method = match b {
                RequestBody::Prompt(i) | RequestBody::Queue(i) | RequestBody::Steer(i) => {
                    if l.compact.is_some()
                        || matches!(b, RequestBody::Prompt(_)) && l.turn.is_some()
                    {
                        return Ok(ResponseBody::rejected(RejectionCode::Busy, "busy"));
                    }
                    let mut parts = vec![];
                    if !i.input.is_empty() {
                        parts.push(json!({"type":"text","text":i.input}))
                    }
                    parts.extend(images.iter().map(
                        |v| json!({"type":"image","mediaType":v.media_type,"base64Data":v.data}),
                    ));
                    params["input"] = json!(parts);
                    set(&mut params, "reasoningEffort", self.effort.as_ref());
                    if let Some(id) = &i.input_id {
                        l.commands.insert(cmd.clone(), id.clone());
                    }
                    if matches!(b, RequestBody::Steer(_)) {
                        let Some(turn) = &l.turn else {
                            return Ok(ResponseBody::rejected(
                                RejectionCode::NoActiveTurn,
                                "no running turn",
                            ));
                        };
                        params["expectedTurnId"] = json!(turn);
                        "turn/steer"
                    } else {
                        if matches!(b, RequestBody::Queue(_)) {
                            params["ifBusy"] = "queue".into()
                        }
                        "turn/start"
                    }
                }
                RequestBody::Withdraw { input_id } => {
                    let Some(turn) = l.queued.get(input_id) else {
                        return Ok(ResponseBody::rejected(
                            RejectionCode::NotQueued,
                            "input not queued",
                        ));
                    };
                    params["turnId"] = json!(turn);
                    "turn/unqueue"
                }
                RequestBody::Abort => {
                    if l.turn.is_none() {
                        return Ok(ResponseBody::rejected(
                            RejectionCode::NoActiveTurn,
                            "no running turn",
                        ));
                    }
                    "turn/interrupt"
                }
                RequestBody::StopTask { task_id } => {
                    params["subagentId"] = json!(task_id);
                    "subagent/stop"
                }
                RequestBody::Compact { .. } => {
                    l.compact = Some((cmd.clone(), r.request_id().unwrap_or_default().into()));
                    "session/compact"
                }
                _ => return Err(Error::unsupported("control", "unknown MSP control")),
            };
            (method, l.epoch)
        };
        if method == "turn/interrupt" {
            requests::fallback(
                &self.wire,
                &self.live,
                cmd.clone(),
                cmd.clone(),
                self.k.id().to_owned(),
            )
        }
        let reply = match self.wire.call(method, params).await {
            Ok(reply) => reply,
            Err(e) => {
                let mut l = self.live.lock();
                l.commands.remove(&cmd);
                l.fallbacks.remove(&cmd);
                if method == "session/compact" {
                    l.compact = None
                }
                return Ok(self.k.unreachable().unwrap_or_else(|| e.refusal()));
            }
        };
        if method == "session/compact" && reply["status"] == "noop" {
            self.live.lock().compact = None;
            return Ok(ResponseBody::Rejected {
                code: RejectionCode::RuntimeRefused,
                reason: text(&reply, "reason").unwrap_or_else(|| "no compactable history".into()),
                native: Some(reply),
                failure: None,
            });
        }
        if let RequestBody::Withdraw { input_id } = b {
            self.live.lock().queued.remove(input_id);
        }
        if method == "turn/start" {
            let Some(turn) = text(&reply, "turnId") else {
                return Ok(ResponseBody::rejected(
                    RejectionCode::RuntimeRefused,
                    "MSP returned no turnId",
                ));
            };
            let queued = reply["disposition"] == "queued";
            if queued && matches!(b, RequestBody::Prompt(_)) {
                return Ok(ResponseBody::rejected(
                    RejectionCode::Busy,
                    "MSP queued the prompt",
                ));
            }
            {
                let mut l = self.live.lock();
                if l.epoch == epoch {
                    if let Some(input) = l.commands.get(&cmd).cloned() {
                        l.turns.insert(turn.clone(), input.clone());
                        if queued {
                            l.queued.insert(input, turn.clone());
                        }
                    }
                    if !queued {
                        l.turn = Some(turn)
                    }
                }
            }
            if queued {
                self.wire.frame(Packet::new("turn/start", reply.clone()))
            }
        }
        Ok(ResponseBody::Accepted {
            native: Some(reply),
            queued: None,
        })
    }
    async fn answer_approval(&self, id: &str, decision: ApprovalDecision) -> AnswerApprovalOutcome {
        approvals::answer(self, id, decision).await
    }
    async fn answer_question(
        &self,
        kernel: &SessionKernel,
        id: &str,
        answer: UserQuestionAnswer,
    ) -> AnswerQuestionOutcome {
        self.wire.answer_question(kernel, id, answer).await
    }
    async fn query(&self, q: SessionQuery) -> Result<Option<Value>> {
        if q == SessionQuery::Resources {
            return self.wire.resources().await;
        }
        Ok(self
            .file
            .as_ref()
            .filter(|f| f.is_file())
            .map(|f| json!(self.k.redactor().text(&f.to_string_lossy()))))
    }
    async fn close(&self) -> Result<Option<ResponseBody>> {
        approvals::clear(&self.wire, &self.live, None);
        if !self.k.native_busy() {
            let _ = self
                .wire
                .request(
                    "session/leave",
                    json!({"commandId":command(),"sessionId":self.k.id()}),
                    false,
                    None,
                    Duration::from_secs(3),
                )
                .await;
        } else {
            self.wire.stop()
        }
        self.wire.close().await
    }
}
