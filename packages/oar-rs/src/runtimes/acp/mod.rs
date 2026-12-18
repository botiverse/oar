//! Native ACP client for upstream and community adapters.
use super::{
    wire::{Codec, Wire, WireOptions},
    *,
};
use crate::process::Launch;
use parking_lot::Mutex;
use std::{collections::HashSet, sync::Arc, time::Duration};
mod compaction;
mod config;
mod failure;
use failure::open_error;
mod prepare;
mod projection;
mod prompt_config;
mod startup;
mod terminal;
mod turn_terminals;
pub use projection::*;
use terminal::Terminals;

pub const RUNTIMES: &[&str] = &[
    "antigravity",
    "codebuddy",
    "devin",
    "grok",
    "kimi",
    "opencode",
    "bub",
    "dim",
    "fx",
    "minimax-code",
    "oi",
    "vibe",
];

/// The native ACP client delivers only session updates and explicitly
/// registered vendor methods. Unknown extensions must not fabricate lineage.
fn notifications(runtime: &str, installation: &Installation) -> wire::Filter {
    static EXTENSIONS: std::sync::LazyLock<std::collections::HashMap<String, HashSet<String>>> =
        std::sync::LazyLock::new(|| {
            serde_json::from_str(include_str!("../../../assets/acp-notifications.json"))
                .expect("pinned ACP methods")
        });
    let allowed = if runtime == "opencode"
        && !installation
            .version()
            .and_then(opencode::Release::parse)
            .is_some_and(|r| r.supports("2.3.0"))
    {
        None
    } else {
        EXTENSIONS.get(runtime)
    };
    Arc::new(move |_, mut p| {
        if p.method == "session/update" {
            return (p.native["sessionId"].is_string() && p.native["update"].is_object())
                .then_some(p);
        }
        if !allowed.is_some_and(|names| names.contains(&p.method)) {
            return None;
        }
        if !p.native.is_object() {
            p.native = json!({})
        }
        Some(p)
    })
}
fn permission(p: &Value, inherit: bool) -> Value {
    let opts = list(&p["options"]);
    let find = |kind: &str| {
        opts.iter()
            .find(|o| o["kind"] == kind)
            .and_then(|o| text(o, "optionId"))
    };
    let selected = if inherit {
        find("reject_once").filter(|id| {
            !id.trim().is_empty() && opts.iter().filter(|o| o["optionId"] == *id).count() == 1
        })
    } else {
        find("allow_always").or_else(|| find("allow_once"))
    };
    if let Some(id) = selected {
        json!({"outcome":{"outcome":"selected","optionId":id}})
    } else {
        json!({"outcome":{"outcome":"cancelled"}})
    }
}
pub fn mcp_server(s: &McpServer) -> Value {
    let pairs: Vec<_> = s
        .credentials()
        .iter()
        .map(|(name, value)| json!({"name":name,"value":value}))
        .collect();
    match s {
        McpServer::Stdio {
            name,
            command,
            args,
            ..
        } => json!({"name":name,"command":command,"args":args,"env":pairs}),
        McpServer::Http { name, url, .. } => {
            json!({"type":"http","name":name,"url":url,"headers":pairs})
        }
    }
}
pub fn prompt_blocks(i: &Input, images: &[LoadedImage]) -> Result<Vec<Value>> {
    let mut blocks = Vec::with_capacity(images.len() + 1);
    for img in images {
        let uri = url::Url::from_file_path(std::path::absolute(&img.path)?)
            .map_err(|_| Error::invalid("expected image file path"))?;
        blocks.push(
            json!({"type":"image","mimeType":img.media_type,"data":img.data,"uri":uri.as_str()}),
        )
    }
    if !i.input.is_empty() {
        blocks.push(json!({"type":"text","text":i.input}))
    }
    Ok(blocks)
}
fn has(cap: &Value) -> bool {
    cap == true || cap.is_object()
}
async fn verify_cwd(
    runtime: &str,
    w: &Wire,
    o: &SessionOptions,
    init: &Value,
    id: &str,
) -> Result<()> {
    let fail = |reason: &str| Error::ResumeCwd {
        expected: o.cwd.display().to_string(),
        actual: reason.to_owned(),
    };
    if !has(&init["agentCapabilities"]["sessionCapabilities"]["list"]) {
        return Err(fail("listing_unavailable"));
    }
    let mut seen = HashSet::new();
    let mut params = json!({});
    loop {
        let page = w
            .request(
                "session/list",
                params,
                false,
                None,
                Duration::from_millis(o.resume_cwd_page_timeout_ms.unwrap_or(30_000)),
            )
            .await
            .map_err(|e| open_error(runtime, "session/list", e))?;
        let rows = page["sessions"]
            .as_array()
            .ok_or_else(|| fail("listing_unavailable"))?;
        if rows.iter().any(|row| key(row, "sessionId").is_empty()) {
            return Err(fail("listing_unavailable"));
        }
        if let Some(row) = rows.iter().find(|v| v["sessionId"] == id) {
            let mut saved = first_string(row, &["cwd"]).ok_or_else(|| fail("cwd_unreported"))?;
            if runtime == "antigravity"
                && saved.starts_with('/')
                && saved.contains('%')
                && !version_at_least(init["agentInfo"]["version"].as_str(), "1.5.32")
            {
                let mut decoded = vec![];
                for part in saved.split('/') {
                    let segment = percent_encoding::percent_decode_str(part)
                        .decode_utf8()
                        .map_err(|_| fail("listing_unavailable"))?;
                    if segment.contains(['/', '\0']) || cfg!(windows) && segment.contains('\\') {
                        return Err(fail("listing_unavailable"));
                    }
                    decoded.push(segment)
                }
                if init["agentInfo"]["version"].is_null() && saved != decoded.join("/") {
                    return Err(fail("listing_unavailable"));
                }
                saved = decoded.join("/");
            }
            let path = std::path::Path::new(&saved);
            if path == o.cwd
                || std::fs::canonicalize(path)
                    .ok()
                    .is_some_and(|p| std::fs::canonicalize(&o.cwd).as_ref().ok() == Some(&p))
            {
                return Ok(());
            }
            return Err(fail(&saved));
        }
        if page
            .get("nextCursor")
            .is_some_and(|c| !c.is_null() && !c.is_string())
        {
            return Err(fail("listing_unavailable"));
        }
        let Some(next) = first_string(&page, &["nextCursor"]) else {
            return Err(fail("not_listed"));
        };
        if !seen.insert(next.clone()) {
            return Err(fail("listing_unavailable"));
        }
        params = json!({"cursor":next})
    }
}
fn initialize(runtime: &str, o: &SessionOptions, v: &Installation) -> Value {
    let mut init = json!({"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":true},"clientInfo":{"name":"oar","version":"0.0.0"}});
    if runtime == "grok" {
        init["_meta"] = json!({"clientIdentifier":"oar","clientType":"generic","startupHints":{"nonInteractive":true,"skipGitStatus":true,"skipProjectLayout":true}});
        set(
            &mut init["_meta"],
            "systemPromptOverride",
            o.system_prompt.as_ref(),
        );
        set(&mut init["_meta"], "rules", o.append_system_prompt.as_ref())
    }
    if runtime == "opencode" && version_at_least(v.version(), "2.3.0") {
        init["clientCapabilities"]["_meta"] = json!({"opencode/child-session-updates":true})
    }
    init
}
fn auth_method(runtime: &str, init: &Value) -> Option<String> {
    let available =
        |id: &str| !id.is_empty() && list(&init["authMethods"]).iter().any(|v| v["id"] == id);
    match runtime {
        "grok" => first_string(&init["_meta"], &["defaultAuthMethodId"])
            .filter(|s| available(s))
            .or_else(|| available("cached_token").then(|| "cached_token".into())),
        "kimi" if available("login") => Some("login".into()),
        _ => None,
    }
}
async fn startup<T>(
    wire: Arc<Wire>,
    terminals: Arc<Terminals>,
    open: impl Future<Output = Result<T>>,
) -> Result<T> {
    struct OnCancel(Option<Arc<Terminals>>);
    impl Drop for OnCancel {
        fn drop(&mut self) {
            if let Some(host) = &self.0 {
                host.stop();
            }
        }
    }
    let mut guard = OnCancel(Some(terminals.clone()));
    let result = wire.startup(open).await;
    if result.is_err() {
        let _ = terminals.dispose().await;
    }
    guard.0 = None;
    result
}
pub(super) struct Connection {
    pub wire: Arc<Wire>,
    pub init: Value,
    terminals: Arc<Terminals>,
    pub files: Vec<tempfile::NamedTempFile>,
    agents: Vec<String>,
    readiness: Option<Arc<startup::GrokStartup>>,
}
pub(super) async fn connect(
    runtime: &str,
    ins: &Installation,
    o: &SessionOptions,
) -> Result<Connection> {
    let prepared = prepare::prepare(runtime, ins, o).await?;
    let terminals = Arc::new(Terminals::new(o, matches!(runtime, "devin" | "grok")));
    let mut options = WireOptions::new(Codec::Rpc);
    options.filter = Some(notifications(runtime, ins));
    let inherit = o.native_permissions.is_some();
    options.reply = Arc::new(move |method, p| {
        (method == "session/request_permission").then(|| json!({"result":permission(p,inherit)}))
    });
    let host = terminals.clone();
    options.asynchronous = Some(Arc::new(move |method, p| {
        let host = host.clone();
        Box::pin(async move {
            if !method.starts_with("terminal/") {
                return None;
            }
            Some(match host.handle(&method, &p).await {
                Ok(r) => json!({"result":r}),
                Err(e) => json!({"error":{"code":-32602,"message":e.to_string()}}),
            })
        })
    }));
    let readiness = startup::GrokStartup::new(runtime, o, &prepared.launch.redactor, &mut options);
    let gate = if runtime == "opencode" {
        Some(startup::acquire(o).await?)
    } else {
        None
    };
    let wire = Wire::open(prepared.launch, options)?;
    startup(wire.clone(), terminals.clone(), async move {
        let init = wire
            .step("initialize", initialize(runtime, o, ins))
            .await
            .map_err(|e| open_error(runtime, "initialize", e))?;
        drop(gate);
        if !init.is_object() {
            return Err(Error::protocol(
                "ACP initialization returned no capabilities",
            ));
        }
        if let Some(id) = auth_method(runtime, &init) {
            wire.step("authenticate", json!({"methodId":id}))
                .await
                .map_err(|e| open_error(runtime, "authenticate", e))?;
        }
        Ok(Connection {
            wire,
            init,
            terminals,
            files: prepared.files,
            agents: prepared.agents,
            readiness,
        })
    })
    .await
}
pub(super) async fn create(
    runtime: &str,
    c: &Connection,
    o: &SessionOptions,
) -> Result<(String, Value)> {
    let caps = &c.init["agentCapabilities"];
    let sessions = &caps["sessionCapabilities"];
    if o.mcp_servers.iter().any(|s| s.transport() == "http")
        && caps["mcpCapabilities"]["http"] != true
    {
        return Err(Error::unsupported(
            "mcpServers",
            "ACP agent does not advertise HTTP MCP support",
        ));
    }
    let mut params =
        json!({"cwd":o.cwd,"mcpServers":o.mcp_servers.iter().map(mcp_server).collect::<Vec<_>>()});
    if !o.additional_directories.is_empty() {
        if !has(&sessions["additionalDirectories"]) {
            return Err(Error::unsupported(
                "additionalDirectories",
                "ACP agent does not accept extra directories",
            ));
        }
        params["additionalDirectories"] = json!(
            o.additional_directories
                .iter()
                .map(|d| o.cwd.join(d))
                .collect::<Vec<_>>()
        )
    }
    match runtime {
        "grok" => params["_meta"] = json!({"yoloMode":true}),
        "antigravity" => {
            if let Some(append) = &o.append_system_prompt {
                if caps["_meta"]["antigravity"]["systemPrompt"]["append"] != true {
                    return Err(Error::unsupported(
                        "appendSystemPrompt",
                        "Antigravity does not advertise system prompt append",
                    ));
                }
                params["_meta"] = json!({"antigravity":{"systemPrompt":{"append":append}}})
            }
        }
        "fx" => {
            if let Some(append) = &o.append_system_prompt {
                params["_meta"] = json!({"fx":{"systemPrompt":[{"type":"text","text":append}]}})
            }
        }
        _ => {}
    }
    let method = if let Some(id) = &o.resume {
        let method = if let Some(fork) = &o.fork {
            if runtime != "opencode" || fork.through.is_some() || !has(&sessions["fork"]) {
                return Err(Error::unsupported(
                    "fork",
                    "requires whole-session ACP fork support",
                ));
            }
            "session/fork"
        } else if has(&sessions["resume"]) {
            "session/resume"
        } else if caps["loadSession"] == true {
            "session/load"
        } else {
            return Err(Error::unsupported(
                "resume",
                "agent does not support session resume",
            ));
        };
        if matches!(
            runtime,
            "kimi" | "antigravity" | "devin" | "opencode" | "bub" | "minimax-code" | "oi" | "vibe"
        ) {
            verify_cwd(runtime, &c.wire, o, &c.init, id).await?
        }
        params["sessionId"] = json!(id);
        method
    } else {
        "session/new"
    };
    let secs = if runtime == "kimi" && matches!(method, "session/new" | "session/resume") {
        630
    } else {
        30
    };
    let started = std::time::Instant::now();
    let opened = match c
        .wire
        .request(method, params, true, None, Duration::from_secs(secs))
        .await
    {
        Ok(v) if v.is_object() => v,
        Ok(_) => return Err(Error::protocol("ACP session response is not an object")),
        Err(err) => {
            let v = &err.native;
            if v["code"] != -32000
                && let Some(id) = &o.resume
                && matches!(method, "session/load" | "session/resume")
                && failure::missing_session(runtime, v)
            {
                return Err(Error::SessionNotFound(id.clone()));
            }
            return Err(open_error(runtime, method, err));
        }
    };
    let id = if matches!(method, "session/new" | "session/fork") {
        first_string(&opened, &["sessionId"])
            .filter(|id| Some(id) != o.resume.as_ref())
            .ok_or_else(|| Error::protocol("ACP did not return a fresh sessionId"))?
    } else {
        o.resume.clone().unwrap_or_default()
    };
    if let Some(readiness) = &c.readiness {
        readiness
            .wait(&id, &c.wire, started, Duration::from_secs(secs))
            .await?;
    }
    if !c.agents.is_empty() {
        let agent = list(&opened["configOptions"])
            .iter()
            .find(|v| v["category"] == "mode")
            .and_then(|v| text(v, "currentValue"))
            .or_else(|| text(&opened["modes"], "currentModeId"));
        if !agent.is_some_and(|a| c.agents.contains(&a)) {
            return Err(Error::unsupported(
                "systemPrompt",
                "OpenCode selected an unexpected agent",
            ));
        }
    }
    Ok((id, opened))
}
async fn configure(
    runtime: &str,
    c: &Connection,
    id: &str,
    opened: &Value,
    o: &SessionOptions,
    k: &SessionKernel,
) -> Result<()> {
    config::apply(runtime, c, id, opened, o, k).await?;
    let mode = match runtime {
        "kimi" => "yolo",
        "devin" => "bypass",
        "dim" if opened["modes"]["currentModeId"] != "full-access" => "full-access",
        _ => return Ok(()),
    };
    if list(&opened["modes"]["availableModes"])
        .iter()
        .any(|m| m["id"] == mode)
        || list(&opened["configOptions"])
            .iter()
            .any(|m| m["id"] == "mode" && list(&m["options"]).iter().any(|v| v["value"] == mode))
    {
        c.wire
            .call("session/set_mode", json!({"sessionId":id,"modeId":mode}))
            .await?;
    }
    Ok(())
}
pub async fn open(
    runtime: &str,
    installation: &Installation,
    o: SessionOptions,
    placement: PlacementRequest,
) -> Result<Session> {
    crate::telemetry::opening(
        o.on_open_step.clone(),
        open_session(runtime, installation, o, placement),
    )
    .await
}
async fn open_session(
    runtime: &str,
    installation: &Installation,
    mut o: SessionOptions,
    placement: PlacementRequest,
) -> Result<Session> {
    if !RUNTIMES.contains(&runtime) {
        return Err(Error::UnknownRuntime(runtime.into()));
    }
    let normalized;
    let installation = if runtime == "opencode" {
        let release = opencode::release(installation, &o).await?;
        normalized = Installation::executable(installation.command()?, Some(release.version));
        &normalized
    } else {
        installation
    };
    let cap = catalog().runtimes[runtime].capabilities_for(installation.version());
    cap.validate(&o)?;
    if placement == PlacementRequest::Shared {
        let reason = match runtime {
            "grok" => {
                "Grok sharing is not admitted: configured stdio MCP servers start in the shared process HOME instead of the session cwd; use isolated placement"
            }
            "opencode" => {
                "OpenCode sharing is not admitted: configured plugins spawn children in the shared process HOME instead of the session cwd; use isolated placement"
            }
            _ => "Shared placement has not been verified for this runtime version and platform",
        };
        return Err(Error::unsupported("placement", reason));
    }
    o.cwd = std::path::absolute(&o.cwd)?;
    let mut conn = connect(runtime, installation, &o).await?;
    startup(conn.wire.clone(), conn.terminals.clone(), async move {
        let (id, opened) = create(runtime, &conn, &o).await?;
        let kernel = conn.wire.kernel(&id, &o);
        kernel.opened(placement, SessionPlacement::Isolated)?;
        let mut projection = AcpProjection::new(runtime, &id);
        if runtime == "opencode"
            && let Some(version) = installation.version()
        {
            projection = projection.with_opencode_version(version);
        }
        let v2 = projection.is_opencode_v2();
        let files = projection.files.clone();
        *files.lock() = std::mem::take(&mut conn.files);
        let active = projection.active.clone();
        let cleanup = turn_terminals::Tracker::new(
            &kernel,
            conn.terminals.clone(),
            o.end_turn_processes_on_abort == Some(true),
        )?;
        conn.wire.bind(kernel.clone(), projection);
        configure(runtime, &conn, &id, &opened, &o, &kernel).await?;
        let caps = &conn.init["agentCapabilities"];
        let images = runtime == "grok" || caps["promptCapabilities"]["image"] == true;
        let steer = match runtime {
            "grok" | "antigravity" => true,
            "devin" => caps["_meta"]["cognition.ai/midTurnPrompts"] == true,
            "opencode" => !v2 || conn.init["_meta"]["steering"]["supported"] == true,
            "fx" => caps["_meta"]["fx"]["steering"] == true,
            _ => false,
        };
        let attribution = if runtime == "grok" || v2 {
            AttributionTier::Nested
        } else {
            AttributionTier::Opaque
        };
        let driver = Driver {
            id,
            runtime: runtime.into(),
            wire: conn.wire,
            active,
            terminals: conn.terminals,
            steer,
            v2,
            close: has(&caps["sessionCapabilities"]["close"])
                && !matches!(runtime, "bub" | "dim" | "minimax-code"),
            schema: o.output_schema,
            cleanup,
            cancellation: Default::default(),
            files,
        };
        Ok(Session::from_adapter(
            kernel,
            SessionCapabilities {
                attribution,
                images,
                ..Default::default()
            },
            Arc::new(driver),
        ))
    })
    .await
}
struct Driver {
    id: String,
    runtime: String,
    wire: Arc<Wire>,
    active: Arc<Mutex<Active>>,
    terminals: Arc<Terminals>,
    steer: bool,
    v2: bool,
    close: bool,
    schema: Option<Value>,
    cleanup: turn_terminals::Tracker,
    cancellation: tokio::sync::Mutex<()>,
    files: Arc<Mutex<Vec<tempfile::NamedTempFile>>>,
}
impl Driver {
    async fn dispatch_prompt(
        &self,
        req: &RawEvent,
        mut params: Value,
        steer: bool,
    ) -> Result<ResponseBody> {
        let epoch = self.active.lock().epoch;
        let _gate = self.cancellation.lock().await;
        let key = req.request_id().unwrap_or_default().to_owned();
        let input = req
            .request()
            .and_then(|r| r.input())
            .and_then(|i| i.input_id.clone().or_else(|| i.carries.first().cloned()));
        {
            let mut state = self.active.lock();
            if steer && (state.epoch != epoch || !state.steerable(req.seq)) {
                return Ok(ResponseBody::rejected(
                    RejectionCode::NoActiveTurn,
                    "no active turn",
                ));
            }
            if self.runtime == "grok" {
                let id = format!("oar-{}", new_id());
                state.sent.insert(id.clone(), input.clone());
                params["_meta"]["promptId"] = json!(id);
                set(&mut params["_meta"], "outputSchema", self.schema.as_ref())
            }
            state.start(key.clone(), req.seq, input, steer);
        }
        let sent = if matches!(self.runtime.as_str(), "kimi" | "dim") {
            self.delayed_prompt(params, &key).await
        } else {
            self.wire.start("session/prompt", params, &key).await
        };
        if let Err(e) = sent {
            self.active.lock().pending.remove(&key);
            return Err(e);
        }
        Ok(ResponseBody::accepted())
    }
    async fn delayed_prompt(&self, params: Value, id: &str) -> Result<()> {
        let rx = self.wire.begin_call("session/prompt", params).await?;
        let weak = Arc::downgrade(&self.wire);
        let state = self.active.clone();
        let request = id.to_owned();
        tokio::spawn(async move {
            let Ok(reply) = rx.await else { return };
            let (error, body) = match reply {
                Ok(v) => (false, v),
                Err(e) if !e.native.is_null() => (true, e.native),
                Err(_) => return,
            };
            let mut packet = Packet::new("session/prompt", body);
            packet.response_to = Some(request);
            packet.error = error;
            if !error {
                let _ = tokio::time::timeout(Duration::from_millis(500), async {
                    loop {
                        let ready = {
                            let active = state.lock();
                            active.aborting || active.usage_seen
                        };
                        if ready {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(5)).await
                    }
                })
                .await;
            }
            if let Some(wire) = weak.upgrade() {
                wire.frame(packet)
            }
        });
        Ok(())
    }
    async fn abort(&self, observe: bool) -> Result<ResponseBody> {
        let epoch = self.active.lock().epoch;
        let _gate = self.cancellation.lock().await;
        let no_active = || {
            ResponseBody::rejected(
                RejectionCode::NoActiveTurn,
                "turn ended before cancellation was sent",
            )
        };
        {
            let state = self.active.lock();
            if !state.live() || state.epoch != epoch {
                return Ok(no_active());
            }
            if state.aborting {
                return Ok(ResponseBody::accepted());
            }
        }
        // A native cancel may sever the parent chain. Only remember identities
        // here. They belong to whole-session teardown, not this turn's cleanup.
        if observe {
            self.wire.capture_descendants().await;
        }
        {
            let mut state = self.active.lock();
            if !state.live() || state.epoch != epoch {
                return Ok(no_active());
            }
            state.aborting = true;
        }
        if let Err(e) = self
            .wire
            .notify("session/cancel", json!({"sessionId":self.id}))
            .await
        {
            let mut state = self.active.lock();
            if state.epoch == epoch {
                state.aborting = false;
            }
            return Err(e);
        }
        let weak = Arc::downgrade(&self.wire);
        let active = self.active.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(10)).await;
            let state = active.lock();
            if state.epoch == epoch
                && state.aborting
                && (!state.pending.is_empty()
                    || state.compact.is_some()
                    || state.spontaneous.is_some())
                && let Some(w) = weak.upgrade()
            {
                w.stop()
            }
        });
        Ok(ResponseBody::accepted())
    }
}
#[async_trait::async_trait]
impl SessionAdapter for Driver {
    fn features(&self) -> SessionFeatures {
        SessionFeatures {
            steer: self.steer,
            compact: self.runtime == "grok" || self.v2,
            compaction_by_response: self.runtime == "grok" || self.v2,
            resources: true,
            ..Default::default()
        }
    }
    fn compaction_observer(&self, request_id: &str) -> Option<CompactionObserver> {
        self.v2.then(|| compaction::opencode(request_id))
    }
    fn compaction_settlement(&self, frame: &RawEvent) -> Option<CompactionSettlement> {
        compaction::grok(frame)
    }
    async fn dispatch(
        &self,
        req: &RawEvent,
        body: &RequestBody,
        images: &[LoadedImage],
    ) -> Result<ResponseBody> {
        let mut p = json!({"sessionId":self.id});
        match body {
            RequestBody::Prompt(input) | RequestBody::Steer(input) => {
                let blocks = prompt_blocks(input, images)?;
                if self.runtime == "antigravity" && serde_json::to_vec(&blocks)?.len() > 185000 {
                    return Err(Error::unsupported(
                        "input",
                        "Antigravity ACP input exceeds 185000 bytes",
                    ));
                }
                let steer = matches!(body, RequestBody::Steer(_));
                if steer && (self.runtime == "grok" || self.v2) {
                    let method = if self.v2 {
                        p["prompt"] = blocks.into();
                        "_session/steering"
                    } else {
                        p["text"] = json!(input.input);
                        p["interjectionId"] =
                            json!(input.input_id.as_deref().or_else(|| req.request_id()));
                        if !images.is_empty() {
                            p["content"] = blocks.into()
                        }
                        "_x.ai/interject"
                    };
                    let epoch = self.active.lock().epoch;
                    let request_id = req.request_id().map(str::to_owned);
                    let sent = {
                        let _gate = self.cancellation.lock().await;
                        {
                            let state = self.active.lock();
                            if state.epoch != epoch || !state.steerable(req.seq) {
                                return Ok(ResponseBody::rejected(
                                    RejectionCode::NoActiveTurn,
                                    "no active turn",
                                ));
                            }
                        }
                        self.wire
                            .send_request(method, p, true, request_id.clone(), None)
                            .await
                    };
                    let reply = match sent {
                        Ok(sent) => sent.wait(method, Duration::from_secs(30)).await,
                        Err(error) => Err(error),
                    };
                    return Ok(match reply {
                        Err(e) if e.native.is_null() => {
                            if self.wire.has_exited() {
                                ResponseBody::rejected(
                                    RejectionCode::RuntimeExited,
                                    "runtime exited",
                                )
                            } else {
                                let mut packet = Packet::new(method, json!({"message":e.message}));
                                packet.response_to = request_id;
                                packet.error = true;
                                self.wire.frame(packet);
                                ResponseBody::rejected(RejectionCode::Error, e.message)
                            }
                        }
                        Err(e) => ResponseBody::rejected(RejectionCode::RuntimeRefused, e.message),
                        Ok(v) if self.v2 && v["outcome"] == "promptRequired" => {
                            ResponseBody::rejected(
                                RejectionCode::NoActiveTurn,
                                "the runtime reports no running turn",
                            )
                        }
                        Ok(v) if self.v2 && v["outcome"] != "injected" => ResponseBody::rejected(
                            RejectionCode::Error,
                            "unrecognized steering answer, delivery is unknown",
                        ),
                        Ok(_) => ResponseBody::accepted(),
                    });
                }
                p["prompt"] = blocks.into();
                if steer && self.runtime == "fx" {
                    p["_meta"] = json!({"fx":{"steer":true}})
                }
                self.dispatch_prompt(req, p, steer).await
            }
            RequestBody::Abort => self.abort(true).await,
            RequestBody::Compact { .. } => {
                let method = if self.v2 {
                    p["prompt"] = json!([{"type":"text","text":"/compact"}]);
                    "session/prompt"
                } else {
                    "_x.ai/compact_conversation"
                };
                let key = req.request_id().unwrap_or_default();
                let _gate = self.cancellation.lock().await;
                {
                    let mut state = self.active.lock();
                    if state.live() {
                        return Ok(ResponseBody::rejected(
                            RejectionCode::Busy,
                            "a turn is already active",
                        ));
                    }
                    state.epoch += 1;
                    state.aborting = false;
                    state.compact = Some(key.into());
                }
                if let Err(e) = self.wire.start(method, p, key).await {
                    self.active.lock().compact = None;
                    return Err(e);
                }
                Ok(ResponseBody::accepted())
            }
            _ => Err(Error::unsupported("control", "unsupported ACP control")),
        }
    }
    async fn close(&self) -> Result<Option<ResponseBody>> {
        self.wire.capture_descendants().await;
        if self.active.lock().live() {
            let _ = self.abort(false).await;
        }
        if self.close {
            let _ = self
                .wire
                .request(
                    "session/close",
                    json!({"sessionId":self.id}),
                    false,
                    None,
                    Duration::from_secs(2),
                )
                .await;
        }
        let result = self.wire.close().await;
        self.files.lock().clear();
        self.cleanup.settled().await;
        self.terminals.dispose().await?;
        result
    }
    async fn query(&self, q: SessionQuery) -> Result<Option<Value>> {
        if q == SessionQuery::Resources {
            self.wire.resources().await
        } else {
            Ok(None)
        }
    }
}

// Reader handshakes never expose the session terminal handler or grant approvals.
pub(super) async fn reader(
    runtime: &str,
    ins: &Installation,
    o: &SessionOptions,
    notice: Option<wire::Hook>,
) -> Result<(Arc<Wire>, Value)> {
    let prepared = prepare::prepare(runtime, ins, o).await?;
    let mut options = WireOptions::new(Codec::Rpc);
    options.notice = notice;
    let gate = if runtime == "opencode" {
        Some(startup::acquire(o).await?)
    } else {
        None
    };
    let wire = Wire::open(prepared.launch, options)?;
    wire.clone()
        .startup(async move {
            let mut params = initialize(runtime, o, ins);
            params["clientCapabilities"]["terminal"] = false.into();
            let map = |e: wire::NativeError| open_error(runtime, "initialize", e);
            let init = wire.call("initialize", params).await.map_err(map)?;
            drop(gate);
            if let Some(id) = auth_method(runtime, &init) {
                wire.call("authenticate", json!({"methodId":id}))
                    .await
                    .map_err(map)?;
            }
            Ok((wire, init))
        })
        .await
}
pub(super) fn reader_levels(v: &Value, model: &str) -> Vec<String> {
    config::vibe_levels(v, model)
}
