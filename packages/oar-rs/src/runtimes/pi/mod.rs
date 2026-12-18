//! Pi RPC, including admission, post-compaction accounting and held queues.
use super::{
    wire::{Codec, Wire, WireOptions},
    *,
};
use crate::process::Launch;
use parking_lot::Mutex;
use std::{collections::HashMap, path::PathBuf, sync::Arc, time::Duration};
mod failure;
mod projection;
mod setup;
pub use setup::{PI_RPC_MINIMUM_VERSION, PiRuntimeOptions, create_pi_runtime};
pub(crate) use setup::{environment, probe, settings, stable};
mod launch;
pub use launch::{agent_dir, session_dir};
pub use projection::*;
fn model_id(v: &Value) -> Option<String> {
    Some(format!("{}/{}", v["provider"].as_str()?, v["id"].as_str()?))
}
pub(super) struct Opened {
    pub wire: Arc<Wire>,
    pub temp: tempfile::TempDir,
    pub state: Value,
    projector: PiProjection,
}
pub(super) async fn connect(
    config: &PiRuntimeOptions,
    ins: &Installation,
    o: &SessionOptions,
    read: bool,
) -> Result<Opened> {
    let launch = launch::prepare(config, ins, o, read).await?;
    let mut options = WireOptions::new(Codec::Pi);
    let projector = PiProjection::default();
    let running = projector.live.clone();
    let admission = running.clone();
    options.filter = Some(Arc::new(move |wire, p| {
        if p.method == "agent_start" {
            let mut live = admission.lock();
            if live.abort {
                send_abort(wire, &live);
                live.abort = false
            }
        }
        if p.method == "extension_ui_request" {
            let id = text(&p.native, "id").unwrap_or_else(new_id);
            let cancel = matches!(
                key(&p.native, "method"),
                "select" | "confirm" | "input" | "editor"
            );
            wire.app_request(&id, "extension_ui_request", p.native);
            if cancel {
                let wire = wire.clone();
                tokio::spawn(async move {
                    let reply = json!({"type":"extension_ui_response","id":id,"cancelled":true});
                    if wire.send(&reply).await.is_ok() {
                        wire.app_answer(id, reply)
                    }
                });
            }
            return None;
        }
        Some(p)
    }));
    options.before = Some(Arc::new(move |wire, p| {
        if p.method != "agent_settled" {
            return None;
        }
        let wire = wire.clone();
        let live = running.clone();
        Some(Box::pin(async move {
            if let Ok(stats) = wire
                .request(
                    "get_session_stats",
                    json!({}),
                    false,
                    None,
                    Duration::from_secs(2),
                )
                .await
            {
                let c = &stats["data"]["contextUsage"];
                if c.is_object() {
                    live.lock().context = Some(ContextUsage {
                        tokens: c["tokens"].as_i64(),
                        context_window: c["contextWindow"].as_i64(),
                        percent: c["percent"].as_f64(),
                    })
                }
            }
        }))
    }));
    let wire = Wire::open(launch.launch, options)?;
    wire.clone()
        .startup(async move {
            let reply = wire.step("get_state", json!({})).await?;
            if reply["command"] != "get_state" || !reply["data"].is_object() {
                return Err(Error::protocol("invalid Pi get_state response"));
            }
            let state = reply["data"].clone();
            if let Some(id) = &o.resume
                && state["sessionId"] != *id
            {
                return Err(Error::SessionNotFound(id.clone()));
            }
            if let Some(model) = &o.model
                && Some(model) != model_id(&state["model"]).as_ref()
            {
                return Err(Error::unconfirmed_model(
                    model,
                    model_id(&state["model"]),
                    None,
                ));
            }
            if let Some(effort) = &o.effort
                && state["thinkingLevel"] != *effort
            {
                return Err(Error::unsupported(
                    "effort",
                    "Pi did not confirm thinking level",
                ));
            }
            Ok(Opened {
                wire,
                temp: launch.temp,
                state,
                projector,
            })
        })
        .await
}
pub async fn open(
    ins: &Installation,
    o: SessionOptions,
    placement: PlacementRequest,
) -> Result<Session> {
    configured_open(&pi_cli_runtime(), ins, o, placement).await
}
pub(crate) async fn configured_open(
    runtime: &Runtime,
    ins: &Installation,
    o: SessionOptions,
    placement: PlacementRequest,
) -> Result<Session> {
    runtime.session_capabilities(ins).validate(&o)?;
    let config = settings(runtime);
    if placement == PlacementRequest::Shared {
        return Err(Error::unsupported(
            "placement",
            "Pi RPC owns its subprocess",
        ));
    }
    let Opened {
        wire,
        temp,
        state,
        projector,
    } = connect(&config, ins, &o, false).await?;
    wire.clone()
        .startup(async move {
            let id = first_string(&state, &["sessionId"])
                .ok_or_else(|| Error::protocol("Pi did not supply sessionId"))?;
            let kernel = wire.kernel(&id, &o);
            kernel.opened(placement, SessionPlacement::Isolated)?;
            let live = projector.live.clone();
            wire.bind(kernel.clone(), projector);
            let file = text(&state, "sessionFile").map(PathBuf::from);
            let driver = Driver {
                wire,
                live,
                file,
                temp: Mutex::new(Some(temp)),
            };
            Ok(Session::from_adapter(
                kernel,
                SessionCapabilities {
                    images: true,
                    ..Default::default()
                },
                Arc::new(driver),
            ))
        })
        .await
}
fn send_abort(wire: &Arc<Wire>, live: &Live) {
    let id = new_id();
    let fallback = live.fallback.clone();
    fallback.arm(wire, &id);
    let wire = wire.clone();
    tokio::spawn(async move {
        if let Err(e) = wire.call("abort", json!({})).await
            && !e.native.is_null()
        {
            fallback.refused(&id);
            wire.frame(Packet::new("pi/abort_rejected", e.native));
        }
    });
}
struct Driver {
    wire: Arc<Wire>,
    live: Arc<Mutex<Live>>,
    file: Option<PathBuf>,
    temp: Mutex<Option<tempfile::TempDir>>,
}
#[async_trait::async_trait]
impl SessionAdapter for Driver {
    fn features(&self) -> SessionFeatures {
        SessionFeatures {
            native_admission: true,
            steer: true,
            native_session_file: true,
            compact: true,
            resources: true,
            ..Default::default()
        }
    }
    fn pending_native_work(&self) -> bool {
        let live = self.live.lock();
        live.active || live.compact.is_some()
    }
    async fn dispatch(
        &self,
        req: &RawEvent,
        body: &RequestBody,
        images: &[LoadedImage],
    ) -> Result<ResponseBody> {
        let rid = req.request_id().unwrap_or_default().to_owned();
        let (method, params) = match body {
            RequestBody::Prompt(i) | RequestBody::Steer(i) => {
                let steer = matches!(body, RequestBody::Steer(_));
                let mut p = json!({"message":i.input});
                if !images.is_empty() {
                    p["images"] = json!(
                        images
                            .iter()
                            .map(|i| json!({"type":"image","data":i.data,"mimeType":i.media_type}))
                            .collect::<Vec<_>>()
                    )
                }
                {
                    let mut live = self.live.lock();
                    if live.compact.is_some() {
                        return Ok(ResponseBody::rejected(
                            RejectionCode::Busy,
                            "Pi compaction is in progress",
                        ));
                    }
                    if !steer {
                        if live.active {
                            return Ok(ResponseBody::rejected(RejectionCode::Busy, "Pi is busy"));
                        }
                        live.active = true;
                    }
                    live.input.insert(
                        rid.clone(),
                        i.input_id.clone().or_else(|| i.carries.first().cloned()),
                    );
                }
                (if steer { "steer" } else { "prompt" }, p)
            }
            RequestBody::Compact { .. } => {
                let (tx, rx) = tokio::sync::oneshot::channel();
                {
                    let mut live = self.live.lock();
                    if live.active || live.compact.is_some() {
                        return Ok(ResponseBody::rejected(
                            RejectionCode::Busy,
                            "Pi compaction requires an idle session",
                        ));
                    }
                    live.compact = Some(projection::Manual {
                        request: rid.clone(),
                        admission: Some(tx),
                    });
                }
                if let Err(e) = self.wire.start("compact", json!({}), &rid).await {
                    self.live.lock().compact = None;
                    return Err(e);
                }
                // Pi acknowledges via compaction_start. Its RPC response may
                // come much later, even after the compaction_end event.
                return Ok(rx.await.unwrap_or_else(|_| {
                    ResponseBody::rejected(
                        RejectionCode::RuntimeExited,
                        "Pi exited before manual compaction started",
                    )
                }));
            }
            RequestBody::Abort => {
                let mut live = self.live.lock();
                if live.compact.as_ref().is_some_and(|c| c.admission.is_some()) {
                    return Ok(ResponseBody::rejected(
                        RejectionCode::Busy,
                        "Pi has not yet started manual compaction",
                    ));
                }
                if live.native || live.compact.is_some() {
                    send_abort(&self.wire, &live)
                } else if live.active {
                    live.abort = true
                } else {
                    return Ok(ResponseBody::rejected(
                        RejectionCode::NoActiveTurn,
                        "no active Pi turn",
                    ));
                }
                return Ok(ResponseBody::accepted());
            }
            _ => return Err(Error::unsupported("control", "unsupported Pi control")),
        };
        let budget = Duration::from_secs(30);
        let target = (method == "prompt" || method == "steer").then_some(rid.clone());
        match self
            .wire
            .request(method, params, true, target, budget)
            .await
        {
            Ok(_) => Ok(ResponseBody::accepted()),
            Err(e) => {
                let mut live = self.live.lock();
                live.input.remove(&rid);
                if method == "prompt" {
                    live.active = live.native;
                    live.abort = false
                }
                Ok(e.refusal())
            }
        }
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
        let r = self.wire.close().await;
        self.temp.lock().take();
        r
    }
}
