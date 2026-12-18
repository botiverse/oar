//! Codex app-server over standard I/O, including native thread resume/fork.
use super::wire::{Codec, Wire, WireOptions};
use super::*;
use crate::{installation::env_value, process::Launch};
use parking_lot::Mutex;
use std::{path::PathBuf, sync::Arc, time::Duration};
mod cleanup;
#[path = "failure.rs"]
mod diagnostic;
mod history;
mod native;
mod projection;
mod realtime;
mod tasks;
pub use history::*;
pub use native::*;
pub use projection::CodexProjection;
pub use realtime::*;

fn reply(method: &str, _: &Value) -> Option<Value> {
    let result = match method {
        "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
            json!({"decision":"decline"})
        }
        "item/permissions/requestApproval" => json!({"permissions":{}}),
        "item/tool/requestUserInput" => json!({"answers":{}}),
        "item/tool/call" => {
            json!({"contentItems":[{"type":"inputText","text":"OAR has no way to answer this request"}],"success":false})
        }
        "mcpServer/elicitation/request" => json!({"action":"decline"}),
        "applyPatchApproval" | "execCommandApproval" => json!({"decision":"denied"}),
        _ => {
            return Some(
                json!({"error":{"code":-32601,"message":format!("OAR has no way to answer this request: {method}")}}),
            );
        }
    };
    Some(json!({"result":result}))
}
async fn connect(
    installation: &Installation,
    o: &SessionOptions,
) -> Result<(Arc<Wire>, Option<String>)> {
    let mut launch = Launch::new(installation.command()?)
        .with_options(o)
        .args(["app-server"]);
    if o.native_permissions.is_none() {
        let sandbox =
            env_value(&o.env, "OAR_CODEX_SANDBOX").unwrap_or_else(|| "danger-full-access".into());
        if sandbox != "inherit" {
            launch.args.extend([
                "-c".into(),
                format!("sandbox_mode={}", json!(sandbox.to_string_lossy())),
            ])
        }
    }
    if o.goals == Some(true) {
        launch
            .args
            .extend(["-c".into(), "features.goals=true".into()])
    }
    if o.user_questions.is_some() {
        launch.args.extend([
            "-c".into(),
            "features.default_mode_request_user_input=true".into(),
        ])
    }
    launch.args.extend(o.launch_args.clone());
    launch = launch.args(["--listen", "stdio://"]);
    launch.redactor.remember_runtime("codex", &launch.env);
    let mut options = WireOptions::new(Codec::Codex);
    options.reply = Arc::new(reply);
    if o.user_questions.is_some() {
        options.question = Some(Arc::new(questions::question))
    }
    let wire = Wire::open(launch, options)?;
    wire.clone()
        .startup(async move {
            let params = json!({
                "clientInfo": {"name": "oar", "version": env!("CARGO_PKG_VERSION")},
                "capabilities": {"experimentalApi": true}
            });
            let init = wire.call("initialize", params).await?;
            wire.notify("initialized", json!({})).await?;
            let version = key(&init, "userAgent")
                .split_whitespace()
                .next()
                .and_then(|s| s.split_once('/'))
                .filter(|(prefix, v)| !prefix.is_empty() && semver::Version::parse(v).is_ok())
                .map(|(_, v)| v.to_owned())
                .or_else(|| installation.version().map(str::to_owned));
            Ok((wire, version))
        })
        .await
}
fn mcp_config(o: &SessionOptions, effective: &Value) -> Result<Value> {
    let mut servers = json!({});
    for server in &o.mcp_servers {
        let name = server.name();
        if !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_-:@/.".contains(c))
            || matches!(name, "__proto__" | "constructor" | "prototype")
        {
            return Err(Error::unsupported(
                "mcpServers",
                "invalid Codex MCP server name",
            ));
        }
        servers[name] = match server {
            McpServer::Stdio {
                command, args, env, ..
            } => {
                let mut value = json!({"command":command,"args":args,"enabled":true});
                if !env.is_empty() {
                    value["env"] = json!(env)
                }
                value
            }
            McpServer::Http {
                url,
                headers,
                origin,
                ..
            } => {
                let mut value = json!({"url":url,"enabled":true});
                if !headers.is_empty() {
                    value["http_headers"] = json!(headers)
                }
                if origin.as_deref() == Some("serveMcpTools") {
                    value["required"] = true.into();
                    value["startup_timeout_sec"] = 30.into()
                }
                value
            }
        }
    }
    for tool in &o.disallowed_tools {
        let configured = &effective["mcp_servers"];
        let names: std::collections::HashSet<_> = configured
            .as_object()
            .into_iter()
            .flat_map(|m| m.keys())
            .chain(servers.as_object().unwrap().keys())
            .filter(|s| {
                s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                    && tool.starts_with(&format!("mcp__{s}__"))
            })
            .cloned()
            .collect();
        if names.len() != 1 {
            return Err(Error::unsupported(
                "disallowedTools",
                "expected exactly one configured mcp__server__tool",
            ));
        }
        let server = names.into_iter().next().unwrap();
        let short = &tool[server.len() + 7..];
        if short.is_empty() || matches!(server.as_str(), "__proto__" | "constructor" | "prototype")
        {
            return Err(Error::unsupported("disallowedTools", "invalid tool name"));
        }
        let previous = servers[&server]
            .get("disabled_tools")
            .unwrap_or(&configured[&server]["disabled_tools"]);
        if !previous.is_null()
            && (!previous.is_array() || list(previous).iter().any(|v| !v.is_string()))
        {
            return Err(Error::unsupported(
                "disallowedTools",
                "malformed existing disabled_tools",
            ));
        }
        let mut blocked = list(previous).to_vec();
        if !blocked.iter().any(|v| v == short) {
            blocked.push(short.into())
        }
        servers[&server]["disabled_tools"] = blocked.into();
    }
    Ok(servers)
}
fn valid_tool_denial(s: &str) -> bool {
    static FORM: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"^mcp__[A-Za-z0-9_]+__.+$").unwrap());
    FORM.is_match(s)
}
fn overrides_sandbox(args: &[String]) -> bool {
    static MODE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
        r#"^(?:sandbox_mode|default_permissions|["'](?:sandbox_mode|default_permissions)["'])\s*=|^(?:permissions|["']permissions["'])\s*[.=]"#).unwrap()
    });
    let mut iter = args.iter().map(String::as_str);
    while let Some(arg) = iter.next() {
        if arg == "--" {
            break;
        }
        if arg.starts_with("-s")
            || arg.starts_with("--sandbox=")
            || matches!(
                arg,
                "--sandbox" | "--full-auto" | "--dangerously-bypass-approvals-and-sandbox"
            )
        {
            return true;
        }
        let value = if matches!(arg, "-c" | "--config") {
            iter.next()
        } else {
            arg.strip_prefix("--config=")
                .or_else(|| arg.strip_prefix("-c="))
                .or_else(|| arg.strip_prefix("-c"))
        };
        if value.is_some_and(|s| MODE.is_match(s.trim_start())) {
            return true;
        }
    }
    false
}
fn outdated(option: &str, since: &str) -> Error {
    Error::policy(
        RuntimeFailureCode::RuntimeOutdated,
        format!("Codex runtime_outdated: {option} needs {since} or newer"),
    )
}
fn open_error(method: &str, o: &SessionOptions, e: wire::NativeError) -> Error {
    if e.native["code"] == -32600 {
        let message = &e.message;
        if let Some(id) = &o.resume
            && matches!(method, "thread/resume" | "thread/fork")
        {
            if message.starts_with("no rollout found for thread id") {
                return Error::SessionNotFound(id.clone());
            }
            if message.starts_with("session ") && message.contains(" is archived.") {
                return Error::SessionUnavailable {
                    id: id.clone(),
                    reason: "archived".into(),
                };
            }
            if message.starts_with("thread ") && message.ends_with(" already has an active writer")
            {
                return Error::SessionUnavailable {
                    id: id.clone(),
                    reason: "in_use".into(),
                };
            }
        }
        if message.starts_with("Invalid request: unknown variant") {
            if method == "thread/settings/update" && message.contains(method) {
                return outdated("resumed effort", "0.133.0").with_diagnostic(method, e.native);
            }
            if matches!(o.service_tier.as_deref(), Some("priority" | "default"))
                && message.contains("fast")
                && message.contains("flex")
            {
                return outdated("serviceTier", "0.129.0").with_diagnostic(method, e.native);
            }
        }
        if message.starts_with("failed to load configuration: ") {
            return Error::policy(
                RuntimeFailureCode::RuntimeConfigInvalid,
                format!("Codex runtime_config_invalid: {message}"),
            )
            .with_diagnostic(method, e.native);
        }
    }
    e.into()
}
async fn open_params(w: &Wire, o: &SessionOptions) -> Result<(&'static str, Value)> {
    let method = if o.fork.is_some() {
        "thread/fork"
    } else if o.resume.is_some() {
        "thread/resume"
    } else {
        "thread/start"
    };
    let mut params = json!({"cwd":o.cwd});
    let mut config = json!({});
    if o.native_permissions.is_none() {
        params["approvalPolicy"] = "never".into()
    }
    if o.ephemeral == Some(true) {
        params["ephemeral"] = true.into()
    }
    if let Some(source) = &o.resume {
        params["threadId"] = source.clone().into();
        params["excludeTurns"] = true.into();
        set(
            &mut params,
            "lastTurnId",
            o.fork.as_ref().and_then(|f| f.through.as_ref()),
        );
        if o.native_permissions.is_none() && !overrides_sandbox(&o.launch_args) {
            let sandbox = env_value(&o.env, "OAR_CODEX_SANDBOX")
                .unwrap_or_else(|| "danger-full-access".into());
            if matches!(
                &*sandbox.to_string_lossy(),
                "danger-full-access" | "workspace-write" | "read-only"
            ) {
                params["sandbox"] = json!(sandbox.to_string_lossy())
            }
        }
    } else {
        params["experimentalRawEvents"] = true.into();
        set(&mut config, "model_reasoning_effort", o.effort.as_ref());
    }
    set(&mut params, "model", o.model.as_ref());
    set(&mut params, "serviceTier", o.service_tier.as_ref());
    set(&mut params, "baseInstructions", o.system_prompt.as_ref());
    if !o.additional_directories.is_empty() {
        let mut roots = vec![std::path::absolute(&o.cwd)?];
        for dir in &o.additional_directories {
            let path = std::path::absolute(o.cwd.join(dir))?;
            if !roots.contains(&path) {
                roots.push(path)
            }
        }
        params["runtimeWorkspaceRoots"] = json!(roots)
    }
    if o.goals == Some(true)
        && w.call("config/read", json!({"includeLayers":false}))
            .await?["config"]["features"]["goals"]
            != true
    {
        return Err(Error::unsupported(
            "goals",
            "Codex did not confirm goals enabled",
        ));
    }
    let effective = if o.append_system_prompt.is_some() || !o.disallowed_tools.is_empty() {
        let raw = w
            .call("config/read", json!({"cwd":o.cwd,"includeLayers":false}))
            .await?;
        raw["config"].clone()
    } else {
        Value::Null
    };
    if let Some(append) = &o.append_system_prompt {
        if !effective.is_object() {
            return Err(Error::protocol(
                "config/read did not report a configuration",
            ));
        }
        if !effective["developer_instructions"].is_null()
            && !effective["developer_instructions"].is_string()
        {
            return Err(Error::protocol(
                "config/read returned non-text developer_instructions",
            ));
        }
        let previous = key(&effective, "developer_instructions");
        params["developerInstructions"] = match (previous, append.as_str()) {
            ("", _) => append.clone(),
            (_, "") => previous.to_owned(),
            _ => format!("{previous}\n\n{append}"),
        }
        .into();
    }
    if !o.mcp_servers.is_empty() || !o.disallowed_tools.is_empty() {
        config["mcp_servers"] = mcp_config(o, &effective)?
    }
    if config != json!({}) {
        params["config"] = config
    }
    Ok((method, params))
}
pub async fn open(
    installation: &Installation,
    o: SessionOptions,
    placement: PlacementRequest,
) -> Result<Session> {
    let info = &catalog().runtimes["codex"];
    info.capabilities_for(installation.version()).validate(&o)?;
    if placement == PlacementRequest::Shared {
        return Err(Error::unsupported(
            "placement",
            "Codex uses one app-server per session",
        ));
    }
    if o.ephemeral == Some(true) && (o.name.is_some() || o.goals == Some(true)) {
        return Err(Error::unsupported(
            "ephemeral",
            "ephemeral Codex threads cannot have names or goals",
        ));
    }
    if !o.cwd.is_dir() {
        return Err(Error::invalid(format!(
            "Codex session directory does not exist: {}",
            o.cwd.display()
        )));
    }
    if o.disallowed_tools.iter().any(|s| !valid_tool_denial(s)) {
        return Err(Error::unsupported(
            "disallowedTools",
            "only qualified mcp__server__tool names can be filtered",
        ));
    }
    if !o.mcp_servers.is_empty() {
        mcp_config(
            &SessionOptions {
                mcp_servers: o.mcp_servers.clone(),
                ..SessionOptions::new(&o.cwd)
            },
            &Value::Null,
        )?;
    }
    let (wire, version) = connect(installation, &o).await?;
    wire.clone()
        .startup(finish_open(wire, version.as_deref(), o, placement))
        .await
}
async fn finish_open(
    wire: Arc<Wire>,
    version: Option<&str>,
    o: SessionOptions,
    placement: PlacementRequest,
) -> Result<Session> {
    if o.fork.as_ref().is_some_and(|f| f.through.is_some()) && !version_at_least(version, "0.143.0")
    {
        return Err(outdated("fork.through", "0.143.0"));
    }
    if o.ephemeral == Some(true) && !version_at_least(version, "0.169.0") {
        return Err(outdated("ephemeral", "0.169.0"));
    }
    let (method, params) = open_params(&wire, &o).await?;
    let roots = params.get("runtimeWorkspaceRoots").cloned();
    let opened = wire
        .step(method, params)
        .await
        .map_err(|e| open_error(method, &o, e))?;
    if let Some(roots) = roots
        && list(&roots)
            .iter()
            .any(|r| !list(&opened["runtimeWorkspaceRoots"]).contains(r))
    {
        return Err(Error::unsupported(
            "additionalDirectories",
            "Codex did not confirm the requested runtimeWorkspaceRoots",
        ));
    }
    let thread = &opened["thread"];
    let id = text(thread, "id")
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Error::protocol("Codex opened no thread"))?;
    if o.fork.is_some() && o.resume.as_ref() == Some(&id) {
        return Err(Error::protocol("Codex fork returned its source thread"));
    }
    if o.ephemeral == Some(true) && thread["ephemeral"] != true {
        return Err(Error::unsupported(
            "ephemeral",
            "Codex did not confirm an ephemeral thread",
        ));
    }
    if let Some(model) = &o.model
        && opened["model"].as_str().is_some_and(|m| m != model)
    {
        return Err(Error::unconfirmed_model(
            model,
            text(&opened, "model"),
            None,
        ));
    }
    if let Some(tier) = &o.service_tier {
        let reported = projection::service_tier(&opened);
        if reported.as_ref() != Some(tier)
            && !(reported.as_deref() == Some("default")
                && o.service_tier_fallback.as_deref() == Some("default"))
        {
            return Err(Error::unsupported(
                "serviceTier",
                "Codex did not confirm requested tier",
            ));
        }
    }
    let kernel = wire.kernel(&id, &o);
    kernel.opened(placement, SessionPlacement::Isolated)?;
    let mut projection = CodexProjection::new(id.clone(), o.resume.is_some());
    let tracker = (o.end_turn_processes_on_abort == Some(true))
        .then(|| cleanup::Tracker::new(wire.root_pid()));
    let abort = projection.abort.clone();
    projection.tracker = tracker.clone();
    let live = projection.live();
    wire.bind(kernel.clone(), projection);
    if let Some(effort) = &o.effort
        && opened["reasoningEffort"]
            .as_str()
            .or_else(|| opened["effort"].as_str())
            != Some(effort.as_str())
    {
        if o.resume.is_none() {
            return Err(Error::unsupported(
                "effort",
                "Codex did not confirm requested reasoning effort",
            ));
        }
        // Register before the RPC: settings may be pushed before its reply.
        let mut reports = kernel.raw_events(None)?;
        wire.call(
            "thread/settings/update",
            json!({"threadId":id,"effort":effort}),
        )
        .await
        .map_err(|e| open_error("thread/settings/update", &o, e))?;
        let confirmed = tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(r) = reports.recv().await {
                if !r.is_root(&id) {
                    continue;
                }
                if let Record::Frame { body } = &r.record
                    && body.ty == "thread/settings/updated"
                {
                    let config = &body.native["threadSettings"];
                    return config["reasoningEffort"]
                        .as_str()
                        .or_else(|| config["effort"].as_str())
                        == Some(effort.as_str());
                }
            }
            false
        })
        .await
        .map_err(|_| Error::timeout("Codex thread/settings/updated"))?;
        if !confirmed {
            return Err(Error::unsupported(
                "effort",
                "Codex did not confirm requested reasoning effort",
            ));
        }
    }
    if let Some(name) = &o.name
        && (method != "thread/resume" || key(thread, "name").is_empty())
        && let Err(e) = wire
            .call("thread/name/set", json!({"threadId":id,"name":name}))
            .await
    {
        if e.native.is_null() {
            return Err(e.into());
        }
        wire.frame(Packet::new("thread/name/set/error", e.native))
    }
    let durable = o.ephemeral != Some(true);
    let file = if durable {
        text(thread, "path")
            .filter(|p| !p.is_empty())
            .map(PathBuf::from)
    } else {
        None
    };
    let (realtime, subscription) = CodexRealtimeSession::attach(&wire, &kernel)?;
    let driver = Driver {
        id,
        native: CodexNativeSession::attach(&wire, &kernel),
        wire,
        live,
        file,
        options: o,
        tracker,
        abort,
        realtime,
        _subscription: subscription,
    };
    Ok(Session::from_adapter(
        kernel,
        SessionCapabilities {
            attribution: AttributionTier::Nested,
            images: true,
            queue: QueueCapability { durable },
            native_memory: None,
        },
        Arc::new(driver),
    ))
}
struct Driver {
    tracker: Option<Arc<cleanup::Tracker>>,
    abort: abort::AbortFallback,
    realtime: CodexRealtimeSession,
    native: CodexNativeSession,
    _subscription: Subscription,
    id: String,
    wire: Arc<Wire>,
    live: Arc<Mutex<projection::Live>>,
    file: Option<PathBuf>,
    options: SessionOptions,
}
#[async_trait::async_trait]
impl SessionAdapter for Driver {
    fn features(&self) -> SessionFeatures {
        SessionFeatures {
            steer: true,
            native_queue: self.options.ephemeral != Some(true),
            stop_task: true,
            compact: true,
            goals: self.options.goals == Some(true),
            user_questions: self.options.user_questions.is_some(),
            resources: true,
            native_session_file: self.file.is_some(),
            ..Default::default()
        }
    }
    fn pending_native_work(&self) -> bool {
        self.live.lock().compact.is_some()
    }
    fn compaction_observer(&self, _: &str) -> Option<CompactionObserver> {
        let id = self.id.clone();
        let mut turn = None;
        let mut item = None;
        let mut boundary = None;
        Some(Box::new(move |frame| {
            use CompactionSettlement::*;
            let Record::Frame { body } = &frame.record else {
                return None;
            };
            let p = &body.native;
            if p["threadId"] != id {
                return None;
            }
            let compact = p["item"]["type"] == "contextCompaction";
            if turn.is_none() && compact && body.ty == "item/started" && p["item"]["id"].is_string()
            {
                turn = text(p, "turnId")
            }
            let turn = turn.as_ref()?;
            if compact && p["turnId"] == *turn {
                if body.ty == "item/started" && p["item"]["id"].is_string() {
                    item = text(&p["item"], "id");
                    boundary = None
                }
                if body.ty == "item/completed"
                    && item.as_ref().is_some_and(|i| p["item"]["id"] == *i)
                {
                    boundary = Some(frame.clone())
                }
            }
            if body.ty != "turn/completed" || p["turn"]["id"] != *turn {
                return None;
            }
            Some(match key(&p["turn"], "status") {
                "interrupted" => Aborted,
                "failed" => Failed(
                    "native_failed".into(),
                    "Codex reported that the compaction turn failed".into(),
                ),
                "completed" if boundary.is_some() => CompletedAt(boundary.take().unwrap()),
                _ => Failed(
                    "not_compacted".into(),
                    "Codex ended the turn without completing the matching compaction item".into(),
                ),
            })
        }))
    }
    async fn dispatch(
        &self,
        req: &RawEvent,
        body: &RequestBody,
        _: &[LoadedImage],
    ) -> Result<ResponseBody> {
        if self.live.lock().compact.is_some()
            && matches!(
                body,
                RequestBody::Steer(_)
                    | RequestBody::Queue(_)
                    | RequestBody::Prompt(_)
                    | RequestBody::Compact { .. }
            )
        {
            return Ok(ResponseBody::rejected(
                RejectionCode::Busy,
                "manual compaction is pending",
            ));
        }
        let mut p = json!({"threadId":self.id});
        if let Some(input) = body.input() {
            let mut parts = vec![];
            if !input.input.is_empty() {
                parts.push(json!({"type":"text","text":input.input}))
            }
            for image in &input.images {
                parts.push(json!({"type":"localImage","path":image.path}))
            }
            p["input"] = parts.into();
            p["clientUserMessageId"] =
                json!(input.input_id.as_ref().or_else(|| input.carries.first()));
        }
        let inactive =
            || ResponseBody::rejected(RejectionCode::NoActiveTurn, "no active Codex turn");
        let method = match body {
            RequestBody::Prompt(_) => {
                set(&mut p, "outputSchema", self.options.output_schema.as_ref());
                "turn/start"
            }
            RequestBody::Steer(_) => {
                let Some(turn) = self.live.lock().turns.get(&self.id).cloned() else {
                    return Ok(inactive());
                };
                p["expectedTurnId"] = turn.into();
                "turn/steer"
            }
            RequestBody::Queue(_) => {
                if self.live.lock().paused {
                    return Ok(ResponseBody::rejected(
                        RejectionCode::NoActiveTurn,
                        "queue paused after interrupt",
                    ));
                }
                if self.options.output_schema.is_some() {
                    return Err(Error::unsupported(
                        "outputSchema",
                        "queued Codex inputs cannot carry a schema",
                    ));
                }
                "thread/queue/add"
            }
            RequestBody::Abort | RequestBody::StopTask { .. } => {
                let thread = if let RequestBody::StopTask { task_id } = body {
                    if !self.live.lock().children.owns(&self.id, task_id) {
                        return Ok(ResponseBody::rejected(
                            RejectionCode::Unsupported,
                            "not an active child task",
                        ));
                    }
                    task_id
                } else {
                    &self.id
                };
                let live = self.live.lock();
                let turn = if thread == &self.id && live.compact.is_some() {
                    let Some(turn) = live.compact_turn.clone() else {
                        return Ok(ResponseBody::rejected(
                            RejectionCode::Busy,
                            "awaiting Codex compaction turn id",
                        ));
                    };
                    turn
                } else {
                    let Some(turn) = live.turns.get(thread).cloned() else {
                        return Ok(inactive());
                    };
                    turn
                };
                p["threadId"] = thread.clone().into();
                p["turnId"] = turn.into();
                "turn/interrupt"
            }
            RequestBody::Compact { .. } => {
                let mut live = self.live.lock();
                if live.compact.is_some()
                    || !live.queued.is_empty()
                    || live.goal.as_ref().is_some_and(|g| g.status == "active")
                {
                    return Ok(ResponseBody::rejected(
                        RejectionCode::Busy,
                        "manual compaction requires an idle session without queued inputs or an active goal",
                    ));
                }
                live.compact = req.request_id().map(str::to_owned);
                "thread/compact/start"
            }
            RequestBody::GoalSet { options } => {
                if options
                    .token_budget
                    .is_some_and(|n| n <= 0 || n > 9_007_199_254_740_991)
                    || options.status.as_deref().is_some_and(|s| {
                        !matches!(
                            s,
                            "active"
                                | "paused"
                                | "blocked"
                                | "usageLimited"
                                | "budgetLimited"
                                | "complete"
                        )
                    })
                {
                    return Err(Error::unsupported(
                        "goals",
                        "invalid goal status or token budget",
                    ));
                }
                p["origin"] = "user".into();
                p.as_object_mut()
                    .unwrap()
                    .extend(json!(options).as_object().unwrap().clone());
                "thread/goal/set"
            }
            RequestBody::GoalClear => {
                p["origin"] = "user".into();
                "thread/goal/clear"
            }
            RequestBody::GoalRead => "thread/goal/get",
            _ => return Err(Error::unsupported("control", "unsupported Codex control")),
        };
        let goal = method.starts_with("thread/goal/");
        let input_id = text(&p, "clientUserMessageId");
        if method == "thread/queue/add"
            && let Some(id) = input_id.as_ref()
        {
            self.live.lock().queued.insert(id.clone());
        }
        let request_id = req.request_id().unwrap_or_default();
        let abort_turn = matches!(body, RequestBody::Abort).then(|| key(&p, "turnId").to_owned());
        if let (Some(tracker), Some(turn)) = (&self.tracker, &abort_turn)
            && !tracker
                .prepare(&self.live, &self.id, turn, request_id)
                .await
        {
            return Ok(inactive());
        }
        let takeover = abort_turn
            .as_ref()
            .map(|_| self.abort.arm(&self.wire, request_id));
        let baseline = self
            .tracker
            .as_ref()
            .filter(|_| method == "turn/start")
            .map(|t| (t.clone(), t.start()));
        let result = if goal {
            self.wire
                .request(method, p, true, None, Duration::from_secs(30))
                .await
        } else {
            let live = self.live.clone();
            let root = self.id.clone();
            let expected = text(&p, "expectedTurnId");
            let input = input_id.clone();
            self.wire
                .observed(method, p, move |result| {
                    let Ok(v) = result else { return };
                    let mut state = live.lock();
                    if method == "turn/start"
                        && let Some(id) = text(&v["turn"], "id")
                    {
                        if let Some((tracker, baseline)) = baseline {
                            tracker.prompted(id.clone(), baseline)
                        }
                        state.turns.insert(root.clone(), id);
                    }
                    if let (Some(turn), Some(input)) = (expected, input)
                        && state.turns.get(&root) == Some(&turn)
                        && !state
                            .echoed
                            .get(&turn)
                            .is_some_and(|set| set.contains(&input))
                    {
                        state.accepted.entry(turn).or_default().insert(input);
                    }
                })
                .await
        };
        match result {
            Ok(v) => {
                if method == "turn/start" && !v["turn"]["id"].is_string() {
                    return Ok(ResponseBody::Rejected {
                        code: RejectionCode::RuntimeRefused,
                        reason: "turn/start returned no turn id".into(),
                        native: Some(v),
                        failure: None,
                    });
                }
                if goal && projection::project_goal(method, &v).is_none() {
                    return Ok(ResponseBody::rejected(
                        RejectionCode::RuntimeRefused,
                        "goal response omitted its outcome",
                    ));
                }
                Ok(ResponseBody::Accepted {
                    native: (!goal).then_some(v),
                    queued: None,
                })
            }
            Err(e) => {
                if let Some(turn) = abort_turn {
                    if takeover.is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Acquire))
                    {
                        return Ok(ResponseBody::accepted());
                    }
                    self.abort.refused(request_id);
                    if let Some(tracker) = &self.tracker {
                        tracker.refused(&turn, request_id)
                    }
                }
                let mut state = self.live.lock();
                if method == "thread/compact/start" {
                    state.compact = None;
                    state.compact_turn = None
                }
                if method == "thread/queue/add"
                    && let Some(id) = input_id
                {
                    state.queued.remove(&id);
                }
                Ok(diagnostic::control_error(method, e))
            }
        }
    }
    async fn answer(&self, id: &str, answer: UserQuestionAnswer) -> Result<Value> {
        self.wire.answer(id, answer).await
    }
    async fn query(&self, kind: SessionQuery) -> Result<Option<Value>> {
        match kind {
            SessionQuery::Resources => self.wire.resources().await,
            SessionQuery::NativeSessionFile => {
                Ok(self.file.as_ref().filter(|p| p.is_file()).map(|p| json!(p)))
            }
            _ => Ok(None),
        }
    }
    async fn close(&self) -> Result<Option<ResponseBody>> {
        let active = self.realtime.active() || !self.live.lock().turns.is_empty();
        self.realtime.exited("session disposed");
        if active {
            self.wire.stop()
        }
        let outcome = self.wire.close().await;
        if let Some(tracker) = &self.tracker {
            tracker.settled().await
        }
        outcome
    }
}
mod voice;
pub use voice::*;
