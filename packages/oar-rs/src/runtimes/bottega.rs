//! The Bottega serve protocol.
use super::{
    wire::{Codec, Wire, WireOptions},
    *,
};
use crate::{EventBody as E, process::Launch};
use parking_lot::Mutex;
mod setup;
pub use setup::{BottegaChildProcess, BottegaRuntimeOptions, create_bottega_runtime};
pub(crate) use setup::{models, probe};
use std::{sync::Arc, time::Duration};
#[derive(Default)]
struct Live {
    active: bool,
    pending: Option<(String, Option<String>)>,
    epoch: u64,
}
#[derive(Default)]
pub struct BottegaProjection {
    model: Option<String>,
    tokens: TokenTotals,
    live: Arc<Mutex<Live>>,
}
fn route(v: &Value) -> Option<String> {
    Some(format!(
        "{}/{}",
        first_string(v, &["provider"])?,
        first_string(v, &["model"])?
    ))
}
impl Projector for BottegaProjection {
    fn project(&mut self, p: &mut Packet) -> Vec<E> {
        let v = &p.native;
        let mut ev = vec![];
        let ty = v["type"].as_str().unwrap_or("line");
        p.method = format!("bottega/{ty}");
        match ty {
            "turn_started" => {
                let mut live = self.live.lock();
                live.pending = None;
                live.active = true;
                live.epoch += 1;
                ev.push(E::TurnActive {
                    input_id: first_string(v, &["inputId"]),
                })
            }
            "turn_ended" => {
                let mut live = self.live.lock();
                live.active = false;
                live.pending = None;
                let reason = first_string(v, &["reason"]);
                let outcome = match key(v, "outcome") {
                    "completed" => TurnOutcome::completed(),
                    "aborted" => TurnOutcome::Aborted,
                    "capped" => TurnOutcome::failed(
                        FailureClass::LimitReached,
                        reason
                            .unwrap_or_else(|| "bottega stopped the turn at its step limit".into()),
                    ),
                    "failed" => TurnOutcome::failed(
                        FailureClass::Unknown,
                        reason.unwrap_or_else(|| "bottega reported a failed turn".into()),
                    ),
                    _ => TurnOutcome::failed(
                        FailureClass::Unknown,
                        format!("bottega ended the turn with {}", v["outcome"]),
                    ),
                };
                let ids: Vec<_> = list(&v["inputIds"])
                    .iter()
                    .filter_map(|s| s.as_str().map(String::from))
                    .collect();
                ev.push(E::TurnEnded {
                    outcome,
                    input_ids: (!ids.is_empty()).then_some(ids),
                    input_id: None,
                    fork_anchor: None,
                })
            }
            "said" => {
                let word = key(v, "text").to_owned();
                let id = first_string(v, &["id"]);
                if v["who"] == "agent" {
                    ev.push(E::TextDelta {
                        text: word,
                        message_id: id,
                        phase: None,
                    })
                } else {
                    ev.push(E::UserMessage {
                        input: word,
                        input_id: first_string(v, &["inputId"]),
                        native_message_id: id,
                        turn_id: None,
                        evidence: InputEvidence::Conversation,
                    })
                }
            }
            "action" => {
                let note = first_string(v, &["note"]);
                if v["tool"] == "unsent" {
                    ev.push(reasoning(Some(note.unwrap_or_default()), None))
                } else if let (Some(id), Some(tool)) =
                    (first_string(v, &["id"]), first_string(v, &["tool"]))
                {
                    ev.push(E::tool_start(&id, tool, first_string(v, &["args"])));
                    ev.push(E::tool_end(
                        id,
                        note.map(|text| vec![ToolOutputPart::Text { text }]),
                        None,
                    ))
                }
            }
            "step" => {
                if let Some(model) = route(v)
                    && self.model.as_ref() != Some(&model)
                {
                    self.model = Some(model.clone());
                    ev.push(E::Model { model })
                }
                let u = &v["usage"];
                if u["input"].is_i64() && u["output"].is_i64() {
                    let t = pi::pi_tokens(u);
                    self.tokens = self.tokens + t;
                    ev.push(E::Usage {
                        usage: UsageReport {
                            tokens: Some(self.tokens),
                            context: Some(context(Some(t.input), v["contextBudget"].as_i64())),
                            ..Default::default()
                        },
                    })
                }
            }
            "input_dropped" => {
                let pending = self.live.lock().pending.take();
                let (request_id, input_id) = if let Some(id) = first_string(v, &["inputId"]) {
                    (None, Some(id))
                } else if let Some((r, i)) = pending {
                    (Some(r), i)
                } else {
                    return ev;
                };
                ev.push(E::InputDropped {
                    input_id,
                    request_id,
                    reason: InputDrop::RuntimeRefused,
                    message: first_string(v, &["reason"]),
                    failure: None,
                })
            }
            _ => {}
        }
        ev
    }
}
pub async fn open(
    ins: &Installation,
    o: SessionOptions,
    placement: PlacementRequest,
) -> Result<Session> {
    configured_open(&bottega_runtime(), ins, o, placement).await
}
pub(crate) async fn configured_open(
    runtime: &Runtime,
    ins: &Installation,
    o: SessionOptions,
    placement: PlacementRequest,
) -> Result<Session> {
    catalog().runtimes["bottega"]
        .capabilities_for(ins.version())
        .validate(&o)?;
    if placement == PlacementRequest::Shared {
        return Err(Error::unsupported(
            "placement",
            "Bottega uses an isolated process",
        ));
    }
    let mut params = json!({"cwd":o.cwd});
    if let Some(model) = &o.model {
        let (provider, name) = model
            .split_once('/')
            .filter(|(a, b)| !a.is_empty() && !b.is_empty())
            .ok_or_else(|| Error::unsupported("model", "expected provider/model"))?;
        params["provider"] = provider.into();
        params["model"] = name.into()
    }
    if let Some(level) = &o.effort {
        if !matches!(
            level.as_str(),
            "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
        ) {
            return Err(Error::unsupported(
                "effort",
                "unknown Bottega thinking level",
            ));
        }
        params["thinking"] = json!(level)
    }
    set(&mut params, "instructions", o.append_system_prompt.as_ref());
    set(&mut params, "sessionId", o.resume.as_ref());
    let (tx, mut rx) = tokio::sync::watch::channel(None);
    let mut options = WireOptions::new(Codec::Bottega);
    options.notice = Some(Arc::new(move |ty, msg| {
        if ty == "ready" {
            tx.send_replace(Some(msg["protocol"] == 1));
        }
    }));
    let wire = Wire::open(setup::command(runtime, ins, &o)?.args(["serve"]), options)?;
    wire.clone()
        .startup(async move {
            let ready = tokio::select! {
                ready = tokio::time::timeout(Duration::from_secs(15), rx.wait_for(Option::is_some)) => {
                    ready.map_err(|_| Error::timeout("bottega serve ready"))?
                        .map_err(|_| Error::protocol("bottega exited during initialization"))?.unwrap_or(false)
                }
                _ = wire.exited() => return Err(Error::protocol("bottega exited during initialization")),
            };
            if !ready {
                return Err(Error::protocol("expected Bottega serve protocol 1"));
            }
            let method = if o.resume.is_some() { "resume" } else { "open" };
            let opened = match wire
                .request(method, params, false, None, Duration::from_secs(60))
                .await
            {
                Err(e) if e.native["code"] == "session_not_found" => {
                    return Err(Error::SessionNotFound(o.resume.clone().unwrap_or_default()));
                }
                Err(e) if e.native["code"] == "unsupported_thinking" => {
                    return Err(Error::unsupported("effort", e.message));
                }
                Err(e) => return Err(e.into()),
                Ok(v) => v,
            };
            let model = route(&opened);
            if let Some(want) = &o.model
                && model.as_ref() != Some(want)
            {
                return Err(Error::unconfirmed_model(want, model, None));
            }
            if let Some(effort) = &o.effort
                && opened["thinking"] != *effort
            {
                return Err(Error::unsupported(
                    "effort",
                    "Bottega did not confirm thinking level",
                ));
            }
            let id = first_string(&opened, &["sessionId"])
                .filter(|id| o.resume.as_ref().is_none_or(|s| s == id))
                .ok_or_else(|| Error::protocol("invalid Bottega session id"))?;
            let kernel = wire.kernel(&id, &o);
            kernel.opened(placement, SessionPlacement::Isolated)?;
            let projection = BottegaProjection {
                model: model.clone(),
                ..Default::default()
            };
            let live = projection.live.clone();
            wire.bind(kernel.clone(), projection);
            let mut ev = vec![];
            if let Some(model) = model {
                ev.push(E::Model { model })
            }
            if let Some(effort) = text(&opened, "thinking") {
                ev.push(E::Effort {
                    effort: Some(effort),
                })
            }
            kernel.frame(FrameBody::new("bottega/opened", opened, ev));
            Ok(Session::from_adapter(
                kernel,
                SessionCapabilities::default(),
                Arc::new(Driver { wire, live }),
            ))
        })
        .await
}
struct Driver {
    wire: Arc<Wire>,
    live: Arc<Mutex<Live>>,
}
#[async_trait::async_trait]
impl SessionAdapter for Driver {
    fn features(&self) -> SessionFeatures {
        SessionFeatures {
            steer: true,
            resources: true,
            retry_held_on_busy: true,
            ..Default::default()
        }
    }
    async fn dispatch(
        &self,
        req: &RawEvent,
        body: &RequestBody,
        _: &[LoadedImage],
    ) -> Result<ResponseBody> {
        let mut params = json!({});
        let method = match body {
            RequestBody::Prompt(i) | RequestBody::Steer(i) => {
                let input_id = i.input_id.clone().or_else(|| i.carries.first().cloned());
                params["text"] = json!(i.input);
                set(&mut params, "inputId", input_id.as_ref());
                set(&mut params, "origin", i.origin.as_ref());
                if matches!(body, RequestBody::Steer(_)) {
                    "steer"
                } else {
                    let mut live = self.live.lock();
                    if live.active || live.pending.is_some() {
                        return Ok(ResponseBody::rejected(RejectionCode::Busy, "busy"));
                    }
                    live.pending = Some((req.request_id().unwrap_or_default().into(), input_id));
                    "prompt"
                }
            }
            RequestBody::Abort => "cancel",
            _ => return Err(Error::unsupported("control", "unsupported Bottega control")),
        };
        let epoch = self.live.lock().epoch;
        Ok(match self.wire.call(method, params).await {
            Ok(v) => {
                if method == "cancel" {
                    let weak = Arc::downgrade(&self.wire);
                    let live = self.live.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_secs(10)).await;
                        let l = live.lock();
                        if l.epoch == epoch
                            && l.active
                            && let Some(w) = weak.upgrade()
                        {
                            w.stop()
                        }
                    });
                }
                ResponseBody::Accepted {
                    native: Some(v),
                    queued: None,
                }
            }
            Err(e) => {
                if method == "prompt" {
                    self.live.lock().pending = None
                }
                match key(&e.native, "code") {
                    "busy" => ResponseBody::rejected(RejectionCode::Busy, "busy"),
                    "no_active_turn" => {
                        ResponseBody::rejected(RejectionCode::NoActiveTurn, "no active turn")
                    }
                    _ => e.refusal(),
                }
            }
        })
    }
    async fn query(&self, _: SessionQuery) -> Result<Option<Value>> {
        self.wire.resources().await
    }
    async fn close(&self) -> Result<Option<ResponseBody>> {
        if let Err(e) = self
            .wire
            .request("dispose", json!({}), false, None, Duration::from_secs(8))
            .await
        {
            self.wire
                .frame(Packet::new("bottega/dispose_failed", e.native))
        }
        self.wire.close().await
    }
}
