//! Factory Droid's stream-jsonrpc protocol. Message ids are native turn
//! identities, distinct from the RPC ids used for handbacks and refusals.
use super::{
    wire::{Codec, NativeError, Wire, WireOptions},
    *,
};
use crate::{EventBody as E, process::Launch};
use parking_lot::Mutex;
use std::{sync::Arc, time::Duration};
mod projection;
pub use projection::*;
use tokio::sync::watch;

pub fn factory_open_request(o: &SessionOptions) -> Result<(&'static str, Value)> {
    let (method, mut params) = if let Some(id) = &o.resume {
        if o.system_prompt.is_some() || o.append_system_prompt.is_some() {
            return Err(Error::unsupported(
                if o.system_prompt.is_some() {
                    "systemPrompt"
                } else {
                    "appendSystemPrompt"
                },
                "droid keeps the saved prompt on resume",
            ));
        }
        (
            "droid.load_session",
            json!({"sessionId":id,"messageLimit":1}),
        )
    } else {
        let mut params = json!({"machineId":"default","cwd":o.cwd,"sessionOriginHint":"sdk","skipPermissionsUnsafe":true});
        set(&mut params, "modelId", o.model.as_ref());
        set(&mut params, "reasoningEffort", o.effort.as_ref());
        if let Some(system) = &o.system_prompt {
            params["systemPrompt"] = json!(
                o.append_system_prompt
                    .as_ref()
                    .map_or_else(|| system.clone(), |a| format!("{system}\n\n{a}"))
            )
        } else if let Some(append) = &o.append_system_prompt {
            params["systemPrompt"] = json!({"type":"preset","preset":"droid","append":append})
        }
        ("droid.initialize_session", params)
    };
    if !o.mcp_servers.is_empty() {
        params["mcpServers"]=Value::Array(o.mcp_servers.iter().map(|s|match s{
            McpServer::Stdio{name,command,args,env}=>json!({"name":name,"command":command,"args":args,"env":env}),
            McpServer::Http{name,url,headers,..}=>json!({"type":"http","name":name,"url":url,"headers":headers.iter().map(|(k,v)|json!({"name":k,"value":v})).collect::<Vec<_>>()})
        }).collect())
    }
    Ok((method, params))
}
fn reply(method: &str, p: &Value) -> Option<Value> {
    Some(match method {
        "droid.request_permission" => {
            if let Some(v) = ["proceed_once", "cancel"]
                .into_iter()
                .find(|v| list(&p["options"]).iter().any(|o| o["value"] == *v))
            {
                json!({"result":{"selectedOption":v}})
            } else {
                json!({"error":{"code":-32602,"message":"droid offered neither proceed_once nor cancel"}})
            }
        }
        "droid.ask_user" => json!({"result":{"cancelled":true,"answers":[]}}),
        "droid.pick_options" => json!({"result":{"cancelled":true,"selectedIds":[]}}),
        _ => return None,
    })
}
pub(super) fn launch(ins: &Installation, o: &SessionOptions) -> Result<Launch> {
    managed_args(
        &o.launch_args,
        &[
            "--input-format",
            "--output-format",
            "-o",
            "--session-id",
            "-s",
            "--fork",
            "--cwd",
            "-f",
            "--file",
            "--",
        ],
    )?;
    let launch = Launch::new(ins.command()?)
        .args([
            "exec",
            "--input-format",
            "stream-jsonrpc",
            "--output-format",
            "stream-jsonrpc",
        ])
        .args(o.launch_args.clone())
        .with_options(o);
    launch.redactor.remember_runtime("factory", &o.env);
    Ok(launch)
}
fn confirmation(o: &SessionOptions, settings: &Value) -> Result<()> {
    if let Some(model) = &o.model
        && settings["modelId"] != *model
    {
        return Err(Error::unconfirmed_model(
            model,
            text(settings, "modelId"),
            None,
        ));
    }
    if let Some(effort) = &o.effort
        && settings["reasoningEffort"] != *effort
    {
        return Err(Error::unsupported(
            "effort",
            "Droid did not confirm reasoning effort",
        ));
    }
    Ok(())
}
fn open_error(e: NativeError, o: &SessionOptions) -> Error {
    if e.native["code"] == -32004
        && let Some(id) = &o.resume
    {
        return Error::SessionNotFound(id.clone());
    }
    if e.native["code"] == -32602 && e.message.contains("reasoningEffort") && o.effort.is_some() {
        return Error::unsupported("effort", e.message);
    }
    e.into()
}
async fn context_read(w: &Wire) {
    let _ = w
        .request(
            "droid.get_context_stats",
            json!({}),
            true,
            None,
            Duration::from_secs(1),
        )
        .await;
}
fn options(state: Arc<Mutex<Live>>, settings: watch::Sender<Value>) -> WireOptions {
    let mut opts = WireOptions::new(Codec::Droid);
    opts.reply = Arc::new(reply);
    opts.notice = Some(Arc::new(move |method, params| {
        if method == "droid.session_notification"
            && params["notification"]["type"] == "settings_updated"
        {
            settings.send_replace(params["notification"]["settings"].clone());
        }
    }));
    opts.before = Some(Arc::new(move |wire, p| {
        let n = &p.native["params"]["notification"];
        let live = state.lock();
        let refresh = match key(n, "type") {
            "agent_turn_completed" => n["reason"] != "cancelled" && live.aborts.is_empty(),
            "session_compacted" => !live.compact,
            _ => {
                p.method == "droid.compact_session"
                    && p.native["result"]["newSessionId"] == live.session_id
                    && p.native["result"]["removedCount"]
                        .as_i64()
                        .is_some_and(|n| n > 0)
            }
        };
        if !refresh {
            return None;
        }
        let w = wire.clone();
        Some(Box::pin(async move { context_read(&w).await }))
    }));
    opts
}
pub async fn open(
    ins: &Installation,
    o: SessionOptions,
    placement: PlacementRequest,
) -> Result<Session> {
    catalog().runtimes["factory"]
        .capabilities_for(ins.version())
        .validate(&o)?;
    if placement == PlacementRequest::Shared {
        return Err(Error::unsupported(
            "placement",
            "Droid owns an isolated process",
        ));
    }
    let (method, params) = factory_open_request(&o)?;
    let projection = FactoryProjection::default();
    let live = projection.live.clone();
    let (tx, mut rx) = watch::channel(Value::Null);
    let wire = Wire::open(launch(ins, &o)?, options(live.clone(), tx))?;
    wire.clone()
        .startup(async move {
            let opened = wire
                .request(method, params, true, None, Duration::from_secs(120))
                .await
                .map_err(|e| open_error(e, &o))?;
            if let Some(id) = &o.resume
                && let Some(saved) = opened["cwd"].as_str()
            {
                verify_cwd(id, &o.cwd, saved)?
            }
            let id = o
                .resume
                .clone()
                .or_else(|| first_string(&opened, &["sessionId"]))
                .ok_or_else(|| Error::protocol("Droid did not supply sessionId"))?;
            live.lock().session_id = id.clone();
            let k = wire.kernel(&id, &o);
            k.opened(placement, SessionPlacement::Isolated)?;
            wire.bind(k.clone(), projection);
            if let Err(error) = confirmation(&o, &opened["settings"]) {
                if o.resume.is_none() {
                    return Err(error);
                }
                let mut update = json!({});
                set(&mut update, "modelId", o.model.as_ref());
                set(&mut update, "reasoningEffort", o.effort.as_ref());
                rx.borrow_and_update();
                wire.step("droid.update_session_settings", update)
                    .await
                    .map_err(|e| open_error(e, &o))?;
                tokio::time::timeout(Duration::from_secs(10), rx.changed())
                    .await
                    .map_err(|_| Error::timeout("Droid settings report"))?
                    .map_err(|_| Error::protocol("Droid disconnected"))?;
                confirmation(&o, &rx.borrow())?
            }
            context_read(&wire).await;
            let capabilities = SessionCapabilities {
                images: true,
                attribution: AttributionTier::Opaque,
                ..Default::default()
            };
            Ok(Session::from_adapter(
                k.clone(),
                capabilities,
                Arc::new(Driver { wire, live, k }),
            ))
        })
        .await
}
struct Driver {
    wire: Arc<Wire>,
    live: Arc<Mutex<Live>>,
    k: SessionKernel,
}
#[async_trait::async_trait]
impl SessionAdapter for Driver {
    fn features(&self) -> SessionFeatures {
        SessionFeatures {
            steer: true,
            resources: true,
            compact: true,
            compaction_by_response: true,
            ..Default::default()
        }
    }
    async fn dispatch(
        &self,
        r: &RawEvent,
        b: &RequestBody,
        images: &[LoadedImage],
    ) -> Result<ResponseBody> {
        let rid = r.request_id().unwrap_or_default();
        let busy = || ResponseBody::rejected(RejectionCode::Busy, "busy");
        let inactive = || ResponseBody::rejected(RejectionCode::NoActiveTurn, "no active turn");
        let (method, params) = {
            let mut live = self.live.lock();
            if live.compact {
                return Ok(busy());
            }
            match b {
                RequestBody::Prompt(i) | RequestBody::Steer(i) => {
                    let message_id = i
                        .input_id
                        .clone()
                        .or_else(|| i.carries.first().cloned())
                        .unwrap_or_else(new_id);
                    if matches!(b, RequestBody::Prompt(_)) {
                        if live.busy() {
                            return Ok(busy());
                        }
                        live.active = Some(message_id.clone())
                    } else if !live.busy() {
                        return Ok(inactive());
                    }
                    live.sent.insert(rid.into(), message_id.clone());
                    let mut params = json!({"text":i.input,"messageId":message_id});
                    if !images.is_empty() {
                        params["images"]=Value::Array(images.iter().map(|i|json!({"type":"base64","data":i.data,"mediaType":i.media_type})).collect())
                    }
                    ("droid.add_user_message", params)
                }
                RequestBody::Abort => {
                    if !live.busy() {
                        return Ok(inactive());
                    }
                    live.aborts.insert(rid.into());
                    let weak = Arc::downgrade(&self.wire);
                    let state = self.live.clone();
                    let token = rid.to_owned();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_secs(10)).await;
                        if state.lock().aborts.contains(&token)
                            && let Some(w) = weak.upgrade()
                        {
                            w.stop()
                        }
                    });
                    ("droid.interrupt_session", json!({}))
                }
                RequestBody::Compact { .. } => {
                    if live.busy() {
                        return Ok(busy());
                    }
                    live.compact = true;
                    ("droid.compact_session", json!({}))
                }
                _ => return Err(Error::unsupported("control", "unknown Droid control")),
            }
        };
        if method == "droid.compact_session" {
            if let Err(e) = self.wire.start(method, params, rid).await {
                self.live.lock().compact = false;
                return Err(e);
            }
            return Ok(ResponseBody::accepted());
        }
        let result = self
            .wire
            .request_with_id(
                method,
                params,
                true,
                Some(rid.into()),
                Duration::from_secs(60),
                Some(rid),
            )
            .await;
        match result {
            Ok(_) => Ok(ResponseBody::accepted()),
            Err(e) => {
                let mut l = self.live.lock();
                l.aborts.remove(rid);
                l.rollback(rid);
                Ok(self.k.unreachable().unwrap_or_else(|| e.refusal()))
            }
        }
    }
    fn compaction_settlement(&self, frame: &RawEvent) -> Option<CompactionSettlement> {
        use CompactionSettlement::*;
        let Record::Frame { body } = &frame.record else {
            return None;
        };
        let v = &body.native;
        if body.ty == "droid.compact_session/error" {
            return Some(Rejected(
                RejectionCode::RuntimeRefused,
                text(&v["error"], "message").unwrap_or_else(|| "Droid refused compaction".into()),
            ));
        }
        let answer = &v["result"];
        Some(
            match (
                answer["newSessionId"].as_str(),
                answer["removedCount"].as_u64(),
            ) {
                (Some(s), _) if s != self.k.id() => Failed(
                    "native_failed".into(),
                    "Droid moved the conversation to another session".into(),
                ),
                (_, Some(0)) => Failed("not_compacted".into(), "Droid removed no messages".into()),
                (Some(_), Some(1..)) => Completed,
                _ => Unconfirmed(
                    "observation_failed".into(),
                    "unverified compact_session response".into(),
                ),
            },
        )
    }
    async fn query(&self, _: SessionQuery) -> Result<Option<Value>> {
        self.wire.resources().await
    }
    async fn close(&self) -> Result<Option<ResponseBody>> {
        self.wire.close().await
    }
}
