//! Native stream-json adapters. Partial message state is isolated by agent path.
use super::{
    wire::{Codec, Wire, WireOptions},
    *,
};
use crate::process::Launch;
use parking_lot::Mutex;
use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
mod content;
mod launch;
mod projection;
mod readback;
mod usage;
pub(crate) use launch::claude_env;
pub use launch::mcp_config;
use projection::Active;
pub use projection::{ProjectionCommand, StreamProjection};
pub use readback::context_breakdown;
fn payload(answer: &Value) -> &Value {
    &answer["response"]["response"]
}
fn claude_callbacks(o: &SessionOptions) -> bool {
    o.user_questions.is_some() || o.approvals.is_some()
}
fn options(runtime: &str, o: &SessionOptions, daemon: Option<String>) -> WireOptions {
    let mut opts = WireOptions::new(Codec::Stream);
    opts.stream_session = daemon;
    let claude = runtime == "claude";
    let deny_claude_tool = claude && claude_callbacks(o);
    let qwen = runtime == "qwen";
    let explicit_approvals = o.approvals.is_some();
    opts.host_approvals = (claude || qwen) && o.approvals == Some(ApprovalPolicy::Host);
    opts.sync_exit = true;
    opts.reply = Arc::new(move |ty, p| {
        let response = match ty {
            "elicitation" if claude => json!({"action":"decline"}),
            "can_use_tool" if deny_claude_tool => {
                json!({"behavior":"deny","message":"OAR answers questions only; this session has no one to approve a tool."})
            }
            "can_use_tool" if claude => return None,
            // Host decisions are held by the wire. Never auto-allow a
            // malformed callback that could not be presented to the host.
            "can_use_tool" if qwen && explicit_approvals => {
                json!({"behavior":"deny","message":"OAR has no host approval for this Qwen session."})
            }
            "can_use_tool" if qwen => host_requests::stream_allow(&p["input"]),
            "can_use_tool" => {
                let mut result = json!({"behavior":"allow"});
                set(&mut result, "updatedInput", p.get("input"));
                result
            }
            _ => return None,
        };
        Some(json!({"subtype":"success","response":response}))
    });
    opts.host_questions = o.user_questions.is_some();
    opts
}
fn qoder_auth(o: &SessionOptions, redactor: &Redactor) -> Result<Value> {
    let read = |k: &str| {
        let value = installation::env_value(&o.env, k)
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();
        redactor.add(&value);
        value
    };
    let access = read("QODER_PERSONAL_ACCESS_TOKEN");
    let service = read("QODER_SERVICE_ACCOUNT_KEY");
    let job = read("QODER_JOB_TOKEN");
    if !service.is_empty() && (!access.is_empty() || !job.is_empty()) {
        return Err(Error::invalid("conflicting Qoder credentials"));
    }
    if !access.is_empty() {
        return Ok(json!({"type":"accessToken","accessToken":access}));
    }
    if !service.is_empty() {
        return Ok(json!({"type":"serviceAccount","serviceAccountKey":service}));
    }
    if !job.is_empty() {
        return Err(Error::unsupported(
            "env",
            "job-token authentication requires a Qoder host callback",
        ));
    }
    Ok(json!({"type":"qodercli"}))
}
async fn qoder_daemon(
    w: &Wire,
    id: &str,
    args: &[String],
    o: &SessionOptions,
    k: &SessionKernel,
) -> Result<()> {
    let init=w.call("daemon.initialize",json!({"daemon_protocol_version":2,"sdk_version":"oar","capabilities":["multi_session_v2","daemon_queries_v1"],"auth":qoder_auth(o,k.redactor())?})).await?;
    let data = payload(&init);
    if data["daemon_protocol_version"] != 2
        || !["multi_session_v2", "daemon_queries_v1"]
            .iter()
            .all(|n| list(&data["capabilities"]).iter().any(|c| c == n))
    {
        return Err(Error::protocol("Qoder did not confirm daemon protocol v2"));
    }
    let opened = w
        .call(
            "daemon.open_session",
            json!({"worker_args":args,"cwd":std::path::absolute(&o.cwd)?}),
        )
        .await?;
    if opened["session_id"] != id {
        return Err(Error::protocol(
            "Qoder daemon did not confirm session identity",
        ));
    }
    Ok(())
}
pub(crate) fn qoder_model_name(m: &Value, all: &[Value], provider: bool) -> Option<String> {
    if !provider {
        return first_string(&m["serverModel"], &["display_name"]);
    }
    let name = first_string(m, &["displayName"])?;
    if m["modelId"] != m["value"]
        || all.iter().filter(|e| e["displayName"] == name).count() != 1
        || all.iter().filter(|e| e["value"] == m["value"]).count() != 1
    {
        return None;
    }
    Some(name)
}
async fn qoder_model(w: &Wire, k: &SessionKernel, model: &str, provider: bool) -> Result<()> {
    let current = model_of(&k.records(), Some(k.id())).value;
    if current.as_deref() == Some(model) && !provider {
        return Ok(());
    }
    let mut selectors = None;
    for strategy in ["cache", "live"] {
        let answer = w
            .call("get_models", json!({"fetchStrategy":strategy}))
            .await
            .map_err(|e| {
                if e.exited {
                    e.into()
                } else {
                    Error::unconfirmed_model(model, current.clone(), selectors.take())
                }
            })?;
        let all = list(&payload(&answer)["models"]);
        selectors = Some(all.iter().filter_map(|m| text(m, "value")).collect());
        if let Some(resolved) = all
            .iter()
            .find(|v| v["value"] == model)
            .and_then(|m| qoder_model_name(m, all, provider))
        {
            if Some(resolved) == current {
                return Ok(());
            }
            break;
        }
    }
    Err(Error::unconfirmed_model(model, current, selectors))
}
fn allowed_effort(o: &SessionOptions, applied: Option<&str>) -> bool {
    let Some(request) = &o.effort else {
        return true;
    };
    if applied == Some(request.as_str()) {
        return true;
    }
    let rank = |s: &str| {
        ["low", "medium", "high", "xhigh", "max"]
            .iter()
            .position(|v| *v == s)
    };
    let Some((desired, got)) = rank(request).zip(applied.and_then(rank)) else {
        return false;
    };
    match o.effort_fallback {
        Some(EffortFallback::Lower) => got < desired,
        Some(EffortFallback::Any) => true,
        None => false,
    }
}
fn settings(k: &SessionKernel, mut answer: Value, o: &SessionOptions) -> Result<()> {
    let response = payload(&answer);
    let effort = first_string(&response["applied"], &["effort"]);
    if !allowed_effort(o, effort.as_deref()) {
        return Err(Error::unsupported(
            "effort",
            "runtime did not confirm requested effort",
        ));
    }
    if let Some(value) = effort {
        let mut safe = json!({});
        for name in response.as_object().into_iter().flat_map(|obj| obj.keys()) {
            safe[name] = if name == "applied" {
                json!({"effort":value})
            } else {
                json!("[redacted]")
            };
        }
        answer["response"]["response"] = safe;
        k.frame(FrameBody::new(
            "control_response",
            answer,
            vec![EventBody::Effort {
                effort: Some(value),
            }],
        ));
    }
    Ok(())
}
async fn qwen_context(w: &Wire, k: &SessionKernel) {
    let id = format!("qwen-context-{}", new_id());
    let req = json!({"type":"control_request","request_id":id,"request":{"subtype":"get_context_usage","show_details":false}});
    k.request_at(
        &id,
        RequestDirection::ToRuntime,
        RequestBody::Native {
            ty: "get_context_usage".into(),
            native: req,
        },
        Default::default(),
    );
    match w
        .request_with_id(
            "get_context_usage",
            json!({"show_details":false}),
            false,
            None,
            Duration::from_secs(1),
            Some(&id),
        )
        .await
    {
        Ok(answer) => {
            let data = payload(&answer);
            let mut ev = vec![];
            let window = data["contextWindowSize"].as_i64().filter(|n| *n > 0);
            let tokens = data["totalTokens"]
                .as_i64()
                .filter(|n| *n >= 0 && data["isEstimated"] == false);
            if data["subtype"] == "get_context_usage" && (window.is_some() || tokens.is_some()) {
                let percent = tokens.zip(window).map(|(t, w)| t as f64 * 100. / w as f64);
                ev.push(EventBody::Usage {
                    usage: UsageReport {
                        context: Some(ContextUsage {
                            tokens,
                            context_window: window,
                            percent,
                        }),
                        ..Default::default()
                    },
                })
            }
            let mut frame = FrameBody::new("control_response", answer, ev);
            frame.response_to = Some(id.clone());
            k.frame(frame);
            k.respond(id, ResponseBody::accepted());
        }
        Err(e) => {
            k.respond(id, e.refusal());
        }
    }
}
pub(super) struct Opened {
    pub wire: Arc<Wire>,
    pub id: String,
    pub kernel: SessionKernel,
    active: Arc<Mutex<Active>>,
    prepared: Mutex<launch::Prepared>,
    provider: Option<String>,
}
pub(super) async fn connect(
    runtime: &str,
    ins: &Installation,
    o: &SessionOptions,
    placement: PlacementRequest,
    force_initialize: bool,
) -> Result<Opened> {
    let id = if o.fork.is_none() {
        o.resume.clone().unwrap_or_else(new_id)
    } else {
        new_id()
    };
    let prepared = launch::prepare(runtime, &id, o, ins)?;
    prepared
        .launch
        .redactor
        .remember_runtime(runtime, &prepared.launch.env);
    let mut opts = options(runtime, o, prepared.daemon.as_ref().map(|_| id.clone()));
    let mut projection = StreamProjection::new(runtime, o.resume.is_some());
    let active = projection.active.clone();
    let kernel = SessionKernel::build(
        id.clone(),
        prepared.launch.redactor.clone(),
        o.retained_bytes,
    );
    kernel.opened(placement, SessionPlacement::Isolated)?;
    let context = Arc::new(AtomicBool::new(false));
    if runtime == "qwen" {
        let enabled = context.clone();
        let k = kernel.clone();
        let a = active.clone();
        opts.before = Some(Arc::new(move |w, p| {
            if p.method != "result"
                || p.native["parent_tool_use_id"].is_string()
                || !enabled.load(Ordering::Acquire)
                || a.lock().abort
            {
                return None;
            }
            let wire = w.clone();
            let k = k.clone();
            Some(Box::pin(async move { qwen_context(&wire, &k).await }))
        }));
    }
    let wire = Wire::open(prepared.launch.clone(), opts)?;
    wire.clone()
        .startup(async move {
            let mut init = Value::Null;
            match runtime {
                "qwen" => {
                    wire.bind(kernel.clone(), projection);
                    let mut params = json!({"mcpServers":mcp_config(&o.mcp_servers,true)});
                    set(&mut params, "effort", o.effort.as_ref());
                    let reply = wire.call("initialize", params).await?;
                    let data = payload(&reply);
                    if data["session_id"] != id {
                        return Err(Error::protocol("Qwen initialized a different session"));
                    }
                    context.store(
                        data["capabilities"]["can_get_context_usage"] == true,
                        Ordering::Release,
                    );
                    let status = &data["effort_status"];
                    let effort = text(status, "effort").filter(|_| {
                        status["applied"] == true && status.get("override") == Some(&Value::Null)
                    });
                    if o.effort.is_some() && o.effort != effort {
                        return Err(Error::unsupported("effort", "Qwen did not confirm effort"));
                    }
                    init = data.clone();
                    kernel.frame(FrameBody::new(
                        "control_response",
                        reply,
                        effort
                            .map(|e| EventBody::Effort { effort: Some(e) })
                            .into_iter()
                            .collect(),
                    ));
                }
                "qoder" => {
                    wire.bind(kernel.clone(), projection);
                    if let Some(args) = &prepared.daemon {
                        qoder_daemon(&wire, &id, args, o, &kernel).await?
                    }
                    init = payload(&wire.call("initialize", json!({})).await?).clone();
                    if let Some(model) = &o.model {
                        qoder_model(
                            &wire,
                            &kernel,
                            model,
                            version_at_least(ins.version(), "1.1.82"),
                        )
                        .await?
                    }
                    let reply = wire.call("get_settings", json!({})).await?;
                    settings(&kernel, reply, o)?;
                }
                _ => {
                    if o.resume.is_some() {
                        match wire.call("initialize", json!({})).await {
                            Ok(reply) => init = payload(&reply).clone(),
                            Err(e) => {
                                wire.bind(kernel.clone(), projection);
                                let missing = kernel.records().iter().any(|record| {
                                    let Record::Frame {body} = &record.record else { return false; };
                                    body.ty == "result/error_during_execution"
                                        && list(&body.native["errors"]).iter().filter_map(Value::as_str).any(|error| {
                                            error.starts_with("No conversation found with session ID")
                                                || error.contains("is not a UUID and does not match any session title")
                                        })
                                });
                                if missing {
                                    return Err(Error::SessionNotFound(
                                        o.resume.clone().unwrap_or_default(),
                                    ));
                                }
                                return Err(e.into());
                            }
                        }
                    }
                    let mut answer = None;
                    if o.effort.is_some() || o.model_requests.is_some() {
                        let got = wire.call("get_settings", json!({})).await?;
                        if let Some(dir) = &prepared.requests {
                            let expected = format!("file:{}", dir.path().display());
                            let data = payload(&got);
                            if data["effective"]["env"]["OTEL_LOG_RAW_API_BODIES"] != expected {
                                return Err(Error::unsupported(
                                    "modelRequests",
                                    "Claude did not confirm model request capture",
                                ));
                            }
                        }
                        answer = Some(got)
                    }
                    if o.resume.is_none()
                        && (force_initialize
                            || o.service_tier.is_some()
                            || o.model_requests.is_some()
                            || !o.mcp_servers.is_empty())
                    {
                        init = payload(&wire.call("initialize", json!({})).await?).clone()
                    }
                    if let Some(tier) = &o.service_tier {
                        let fast = key(&init, "fast_mode_state");
                        if !(tier == "fast"
                            && (fast == "on"
                                || o.service_tier_fallback.is_some() && matches!(fast, "off" | "cooldown"))
                            || tier == "default" && fast == "off")
                        {
                            return Err(Error::unsupported(
                                "serviceTier",
                                "Claude did not confirm the selected service tier",
                            ));
                        }
                    }
                    if o.resume.is_some() {
                        let status = wire.call("get_status", json!({})).await?;
                        if !list(&payload(&status)["sections"])
                            .iter()
                            .flat_map(|s| list(&s["rows"]))
                            .any(|row| row["label"] == "Session ID" && row["value"] == id)
                        {
                            return Err(Error::protocol(
                                "Claude did not confirm the resumed session ID",
                            ));
                        }
                        if let Ok(usage) = wire.call("get_usage", json!({"skip_behaviors":true})).await {
                            projection.set_baseline(&payload(&usage)["session"]["model_usage"])
                        }
                    }
                    wire.bind(kernel.clone(), projection);
                    if let Some(got) = answer {
                        settings(&kernel, got, o)?
                    }
                }
            }
            let provider = text(&init["account"], "apiProvider");
            Ok(Opened {
                wire,
                id,
                kernel,
                active,
                prepared: Mutex::new(prepared),
                provider,
            })
        })
        .await
}
pub async fn open(
    runtime: &str,
    ins: &Installation,
    o: SessionOptions,
    placement: PlacementRequest,
) -> Result<Session> {
    if !matches!(runtime, "claude" | "qwen" | "qoder") {
        return Err(Error::UnknownRuntime(runtime.into()));
    }
    catalog().runtimes[runtime]
        .capabilities_for(ins.version())
        .validate(&o)?;
    if placement == PlacementRequest::Shared {
        return Err(Error::unsupported(
            "placement",
            "stream-json sessions require isolated processes",
        ));
    }
    let s = connect(runtime, ins, &o, placement, false).await?;
    let caps = SessionCapabilities {
        attribution: AttributionTier::Attributed,
        images: runtime == "claude",
        native_memory: s.prepared.lock().memory,
        ..Default::default()
    };
    let k = s.kernel.clone();
    let drv = Driver {
        runtime: runtime.into(),
        session: s,
        questions: o.user_questions.is_some(),
        capture: o.model_requests.is_some(),
    };
    Ok(Session::from_adapter(k, caps, Arc::new(drv)))
}
struct Driver {
    runtime: String,
    session: Opened,
    questions: bool,
    capture: bool,
}
impl Driver {
    fn message(&self, input: &str, id: &str, images: &[LoadedImage]) -> Value {
        let mut content:Vec<_>=images.iter().map(|v|json!({"type":"image","source":{"type":"base64","data":v.data,"media_type":v.media_type}})).collect();
        if !input.is_empty() || self.runtime != "claude" {
            content.push(json!({"type":"text","text":input}))
        }
        let mut value =
            json!({"type":"user","uuid":id,"message":{"role":"user","content":content}});
        if self.runtime != "claude" {
            value["session_id"] = json!(self.session.id)
        }
        if self.runtime == "qwen" {
            value["parent_tool_use_id"] = Value::Null
        }
        if self.runtime == "qoder" {
            value["priority"] = "next".into()
        }
        value
    }
}
#[async_trait::async_trait]
impl SessionAdapter for Driver {
    fn features(&self) -> SessionFeatures {
        let controls = self.runtime != "qwen";
        SessionFeatures {
            steer: controls,
            stop_task: controls,
            resources: true,
            user_questions: self.questions,
            approvals: self.session.wire.host_approvals(),
            last_model_request: self.capture,
            context_breakdown: self.runtime == "claude",
            compact: controls,
            compaction_by_response: self.runtime == "qoder",
            ..Default::default()
        }
    }
    fn compaction_observer(&self, id: &str) -> Option<CompactionObserver> {
        if self.runtime != "qoder" {
            return None;
        }
        let id = id.to_owned();
        let mut started = false;
        let mut boundary = None;
        let mut result = None;
        Some(Box::new(move |frame| {
            use CompactionSettlement::*;
            let Record::Frame { body } = &frame.record else {
                return None;
            };
            let v = &body.native;
            let command = v["type"] == "command_lifecycle" && v["command_uuid"] == id;
            if command && v["state"] == "started" {
                started = true
            }
            if started && v["type"] == "result" {
                result = (v["is_error"] == true).then(|| frame.clone())
            }
            if started&&body.events.iter().any(|e|matches!(e,EventBody::CompactionEnded{trigger:Some(t),outcome:CompactionResult::Completed,..} if t=="manual")){
                boundary=Some(frame.clone())
            }
            if !command || !(v["state"] == "completed" || v["state"] == "cancelled") {
                return None;
            }
            // Even a concurrent cancellation cannot undo a real manual boundary.
            if let Some(boundary) = boundary.take() {
                return Some(CompletedAt(boundary));
            }
            if v["state"] == "cancelled" {
                return Some(Aborted);
            }
            if let Some(result) = result.take() {
                return Some(FailedAt(
                    result,
                    "native_failed".into(),
                    "Qoder reported a compact command failure".into(),
                ));
            }
            Some(Failed(
                "not_compacted".into(),
                "Qoder completed the command without its native manual compact_boundary".into(),
            ))
        }))
    }
    async fn dispatch(
        &self,
        req: &RawEvent,
        body: &RequestBody,
        images: &[LoadedImage],
    ) -> Result<ResponseBody> {
        let Opened { active, wire, .. } = &self.session;
        let (method, params) = match body {
            RequestBody::Prompt(i) | RequestBody::Steer(i) => {
                let id = i
                    .input_id
                    .clone()
                    .or_else(|| i.carries.first().cloned())
                    .unwrap_or_else(new_id);
                if matches!(body, RequestBody::Prompt(_)) {
                    active.lock().prompt(&id, self.runtime != "qwen")
                }
                wire.send(&self.message(&i.input, &id, images)).await?;
                return Ok(ResponseBody::accepted());
            }
            RequestBody::StopTask { task_id } => ("stop_task", json!({"task_id":task_id})),
            RequestBody::Abort => {
                let mut a = active.lock();
                a.abort = true;
                let mut params = json!({});
                if a.cancel_queued() {
                    params["cancel_queued"] = true.into()
                }
                ("interrupt", params)
            }
            RequestBody::Compact { .. } => {
                if self.runtime == "claude" {
                    let catalog = wire.call("initialize", json!({})).await?;
                    let commands = list(&payload(&catalog)["commands"]);
                    if !commands
                        .iter()
                        .any(|c| c["name"] == "compact" && c["builtin"] == true)
                        || commands
                            .iter()
                            .any(|c| c["name"] == "compact" && c["builtin"] != true)
                    {
                        return Err(Error::unsupported(
                            "compact",
                            "unverified or overridden compact command",
                        ));
                    }
                }
                let id = req.request_id().unwrap_or_default();
                active.lock().compact = Some(id.into());
                wire.send(&self.message("/compact", id, &[])).await?;
                return Ok(ResponseBody::accepted());
            }
            _ => return Err(Error::unsupported("control", "unknown stream control")),
        };
        let id = req.request_id().unwrap_or_default();
        let fallback = (method == "interrupt").then(|| active.lock().fallback.arm(wire, id));
        Ok(match wire.call(method, params).await {
            Ok(value) => ResponseBody::Accepted {
                native: Some(value),
                queued: None,
            },
            Err(e) => {
                if fallback.is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Acquire)) {
                    return Ok(ResponseBody::accepted());
                }
                if method == "interrupt" {
                    let mut a = active.lock();
                    a.fallback.refused(id);
                    a.abort = false
                }
                e.refusal()
            }
        })
    }
    async fn query(&self, q: SessionQuery) -> Result<Option<Value>> {
        let s = &self.session;
        match q {
            SessionQuery::Resources => s.wire.resources().await,
            SessionQuery::LastModelRequest => {
                let dir = s
                    .prepared
                    .lock()
                    .requests
                    .as_ref()
                    .map(|d| d.path().to_path_buf());
                if let Some(dir) = dir {
                    readback::last_request(&dir, &s.kernel, s.provider.as_deref()).await
                } else {
                    Ok(None)
                }
            }
            SessionQuery::ContextBreakdown => {
                let answer = s
                    .wire
                    .request(
                        "get_context_usage",
                        json!({"detail":"full"}),
                        false,
                        None,
                        Duration::from_secs(10),
                    )
                    .await?;
                Ok(Some(context_breakdown(payload(&answer))?))
            }
            _ => Ok(None),
        }
    }
    async fn answer_question(
        &self,
        kernel: &SessionKernel,
        id: &str,
        answer: UserQuestionAnswer,
    ) -> AnswerQuestionOutcome {
        self.session.wire.answer_question(kernel, id, answer).await
    }
    async fn answer_approval(&self, id: &str, decision: ApprovalDecision) -> AnswerApprovalOutcome {
        self.session.wire.answer_approval(id, decision).await
    }
    async fn close(&self) -> Result<Option<ResponseBody>> {
        let s = &self.session;
        s.wire.clear_approvals();
        let result = s.wire.close_session(s.kernel.status().value.busy()).await;
        let mut prepared = s.prepared.lock();
        prepared.files.clear();
        prepared.requests.take();
        result
    }
}

pub(super) async fn read_models(
    runtime: &str,
    ins: &Installation,
    o: &SessionOptions,
) -> Result<Value> {
    let id = new_id();
    let prepared = launch::prepare(runtime, &id, o, ins)?;
    let mut opts = WireOptions::new(Codec::Stream);
    opts.stream_session = prepared.daemon.as_ref().map(|_| id.clone());
    let auth = Arc::new(tokio::sync::Notify::new());
    let denied = auth.clone();
    opts.notice = Some(Arc::new(move |ty, msg| {
        if ty == "result"
            && msg["subtype"] == "error_during_execution"
            && msg["is_error"] == true
            && msg["num_turns"] == 0
            && msg["parent_tool_use_id"].is_null()
            && key(&msg["error"], "message").starts_with("No auth type is selected.")
        {
            denied.notify_one()
        }
    }));
    let w = Wire::open(prepared.launch, opts)?;
    if let Some(args) = &prepared.daemon {
        qoder_daemon(&w, &id, args, o, &w.kernel(&id, o)).await?
    }
    let result = tokio::select! {
        biased;
        _=auth.notified()=>Err(Error::runtime_failure(FailureClass::Auth,"Configure a Qwen authentication type before listing models.")),
        reply=async{
            w.call("initialize",json!({})).await?;
            let v=if runtime=="qoder"{w.call("get_models",json!({"fetchStrategy":"live"})).await?}else{w.call("get_available_models",json!({})).await?};
            Ok::<_,Error>(payload(&v).clone())
        }=>reply
    };
    w.close().await?;
    result
}
mod side;
pub use side::*;
