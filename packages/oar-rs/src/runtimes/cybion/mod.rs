//! Cybion Threads. The host supplies the API endpoint and credentials.
//! Reopening a thread starts the history cursor at the latest persisted id.
use super::*;
use crate::EventBody as E;
use parking_lot::Mutex;
use std::{sync::Arc, time::Duration};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
mod client;
mod projection;
use client::Api;
pub use projection::history_frame;
use projection::{Usage, outcome, totals};

#[derive(Clone)]
pub struct CybionOptions {
    pub base_url: String,
    pub api_key: String,
}
impl CybionOptions {
    pub fn new(base_url: impl Into<String>, api_key: impl Into<String>) -> Self {
        Self {
            base_url: base_url.into(),
            api_key: api_key.into(),
        }
    }
}
pub fn create_cybion_runtime(o: CybionOptions) -> Result<Runtime> {
    Ok(Runtime::custom(
        catalog().runtimes["cybion"].clone(),
        Api::new(o)?,
    ))
}
#[async_trait::async_trait]
impl RuntimeBackend for Api {
    async fn session(
        &self,
        i: &Installation,
        o: SessionOptions,
        p: PlacementRequest,
    ) -> Result<Session> {
        if !matches!(
            i,
            Installation::Available {
                via: InstallationVia::Bundled,
                ..
            }
        ) {
            return Err(Error::Unavailable(
                "Cybion requires its bundled installation".into(),
            ));
        }
        if p != PlacementRequest::Auto {
            return Err(Error::unsupported(
                "placement",
                "Cybion runs on its own Workers",
            ));
        }
        catalog().runtimes["cybion"].capabilities.validate(&o)?;
        let thread = self.thread(&o).await?;
        let id = first_string(&thread, &["id"])
            .ok_or_else(|| Error::protocol("Cybion did not supply a Thread id"))?;
        let k = SessionKernel::build(
            id.clone(),
            self.redactor.for_session("cybion", &o),
            o.retained_bytes,
        );
        let model = first_string(&thread, &["model"]);
        let mut events = vec![];
        if let Some(model) = model.clone() {
            events.push(E::Model { model })
        }
        if let Some(effort) = first_string(&thread, &["reasoning_effort"]) {
            events.push(E::Effort {
                effort: Some(effort),
            })
        }
        let usage = Usage {
            opened: totals(&thread),
            reported: None,
            context: thread["context_tokens"].as_i64(),
            model,
        };
        k.frame(FrameBody::new("thread/opened", thread, events));
        let history = self.history(&id).await?;
        let seen = list(&history)
            .iter()
            .filter_map(|e| e["id"].as_i64())
            .max()
            .unwrap_or(0);
        let state = Mutex::new(State {
            turn: None,
            seen,
            usage,
            epoch: 0,
            interrupted: false,
        });
        let tracker = Arc::new(Tracker {
            k: k.clone(),
            api: self.clone(),
            state,
            idle: Notify::new(),
            stop: CancellationToken::new(),
        });
        let driver = Driver {
            tracker,
            submit: Default::default(),
        };
        Ok(Session::from_adapter(
            k,
            SessionCapabilities {
                images: true,
                ..Default::default()
            },
            Arc::new(driver),
        ))
    }
}
#[derive(Default)]
struct Turn {
    after: i64,
    worked: bool,
    quiet: u32,
    polls: u32,
    stopped: bool,
    steer: Option<i64>,
}
struct State {
    turn: Option<Turn>,
    seen: i64,
    usage: Usage,
    epoch: u64,
    interrupted: bool,
}
struct Tracker {
    k: SessionKernel,
    api: Api,
    state: Mutex<State>,
    idle: Notify,
    stop: CancellationToken,
}
impl Tracker {
    fn active(&self) -> Option<u64> {
        let s = self.state.lock();
        s.turn.as_ref().map(|_| s.epoch)
    }
    fn follow(self: &Arc<Self>, record: Option<i64>) {
        let mut s = self.state.lock();
        s.epoch += 1;
        let epoch = s.epoch;
        s.turn = Some(Turn {
            after: record.unwrap_or(s.seen),
            ..Default::default()
        });
        drop(s);
        let owner = self.clone();
        tokio::spawn(async move {
            tokio::select! {_=owner.stop.cancelled()=>{},_=owner.run(epoch)=>{}}
        });
    }
    fn steer(&self, record: Option<i64>) -> bool {
        let mut s = self.state.lock();
        let seen = s.seen;
        if let Some(t) = &mut s.turn {
            t.after = t.after.max(record.unwrap_or(t.after));
            t.steer = Some(t.steer.unwrap_or(i64::MIN).max(record.unwrap_or(seen)));
            t.quiet = 0;
            true
        } else {
            false
        }
    }
    fn finish(&self, v: Value, outcome: TurnOutcome) {
        let ty = if v.is_null() {
            "lost"
        } else {
            v["display_status"].as_str().unwrap_or("ready")
        };
        let event = E::TurnEnded {
            outcome,
            input_id: None,
            input_ids: None,
            fork_anchor: None,
        };
        self.k
            .frame(FrameBody::new(format!("thread/{ty}"), v, vec![event]));
        self.idle.notify_one()
    }
    async fn step(&self, epoch: u64) -> Result<bool> {
        let v = self.api.status(self.k.id()).await?;
        let history = self.api.history(self.k.id()).await?;
        let mut frames = vec![];
        let end = {
            let mut s = self.state.lock();
            if s.epoch != epoch || s.turn.is_none() {
                return Ok(true);
            }
            for item in list(&history) {
                let Some(idx) = item["id"].as_i64().filter(|id| *id > s.seen) else {
                    continue;
                };
                let Some(f) = history_frame(item.clone()) else {
                    continue;
                };
                s.seen = idx;
                let t = s.turn.as_mut().unwrap();
                if t.steer.is_some_and(|n| idx > n) {
                    t.steer = None
                }
                if idx > t.after {
                    t.worked = true;
                    t.quiet = 0
                }
                frames.push(f)
            }
            let ev = s.usage.update(&v);
            if !ev.is_empty() {
                frames.push(FrameBody::new("thread/usage", v.clone(), ev))
            }
            let t = s.turn.as_mut().unwrap();
            if v["status"] == "running" {
                t.worked = true;
                t.quiet = 0;
                t.steer = None
            } else if t.worked {
                t.quiet += 1
            } else {
                t.polls += 1
            }
            let end = if v["display_status"] == "stopped" && (t.worked || t.stopped) {
                Some((v, TurnOutcome::Aborted))
            } else if !t.worked && t.polls >= 60 {
                Some((
                    Value::Null,
                    TurnOutcome::failed(
                        FailureClass::Unknown,
                        "Cybion recorded the input but the Thread never ran a turn",
                    ),
                ))
            } else if t.quiet >= 2 && t.steer.is_none() {
                let result = outcome(&v);
                Some((v, result))
            } else if t.quiet >= 60 {
                Some((
                    v,
                    TurnOutcome::failed(
                        FailureClass::Unknown,
                        "Cybion accepted a steered input but the Thread never ran it",
                    ),
                ))
            } else {
                None
            };
            if end.is_some() {
                s.turn = None
            }
            end
        };
        for f in frames {
            self.k.frame(f);
        }
        if let Some((now, result)) = end {
            self.finish(now, result);
            return Ok(true);
        }
        Ok(false)
    }
    async fn run(&self, epoch: u64) {
        let mut wait = 250;
        let mut failures = 0;
        loop {
            match self.step(epoch).await {
                Ok(true) => return,
                Ok(false) => failures = 0,
                Err(_) => {
                    failures += 1;
                    if failures >= 8 {
                        let mut s = self.state.lock();
                        if s.epoch != epoch {
                            return;
                        }
                        s.turn = None;
                        s.interrupted = true;
                        drop(s);
                        self.finish(
                            Value::Null,
                            TurnOutcome::failed(
                                FailureClass::Unknown,
                                "Cybion stopped answering; the Thread may still be running there",
                            ),
                        );
                        return;
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(wait)).await;
            wait = ((wait * 3).div_ceil(2)).min(2000)
        }
    }
    async fn cancel(&self) -> Result<ResponseBody> {
        let Some(epoch) = self.active() else {
            return Ok(no_turn());
        };
        let reply = self.api.post(self.k.id(), None).await?;
        if let ResponseBody::Accepted {
            native: Some(v), ..
        } = &reply
        {
            let mut s = self.state.lock();
            if s.epoch == epoch
                && v["display_status"] == "stopped"
                && let Some(t) = &mut s.turn
            {
                t.stopped = true
            } else {
                return Ok(ResponseBody::Rejected {
                    code: RejectionCode::NoActiveTurn,
                    reason: "no active turn".into(),
                    native: Some(v.clone()),
                    failure: None,
                });
            }
        }
        Ok(reply)
    }
}
fn no_turn() -> ResponseBody {
    ResponseBody::rejected(RejectionCode::NoActiveTurn, "no active turn")
}
struct Driver {
    tracker: Arc<Tracker>,
    submit: tokio::sync::Mutex<()>,
}
impl Drop for Driver {
    fn drop(&mut self) {
        self.tracker.stop.cancel()
    }
}
#[async_trait::async_trait]
impl SessionAdapter for Driver {
    fn features(&self) -> SessionFeatures {
        SessionFeatures {
            steer: true,
            ..Default::default()
        }
    }
    fn pending_native_work(&self) -> bool {
        self.tracker.active().is_some() || self.submit.try_lock().is_err()
    }
    fn take_interrupted_queue(&self) -> Option<&'static str> {
        std::mem::take(&mut self.tracker.state.lock().interrupted).then_some("cybion/held_dropped")
    }
    async fn dispatch(
        &self,
        _: &RawEvent,
        b: &RequestBody,
        images: &[LoadedImage],
    ) -> Result<ResponseBody> {
        let t = &self.tracker;
        if matches!(b, RequestBody::Abort) {
            return t.cancel().await;
        }
        let _guard = self.submit.lock().await;
        let steer = matches!(b, RequestBody::Steer(_));
        if steer && t.active().is_none() {
            return Ok(no_turn());
        }
        if !steer && t.active().is_some() {
            return Ok(ResponseBody::rejected(RejectionCode::Busy, "busy"));
        }
        let input = b
            .input()
            .ok_or_else(|| Error::invalid("expected Cybion input"))?;
        let mut data = json!({"input":input.input});
        if !images.is_empty() {
            data["images"] = json!(
                images
                    .iter()
                    .map(|i| format!("data:{};base64,{}", i.media_type, i.data))
                    .collect::<Vec<_>>()
            )
        }
        let r = t.api.post(t.k.id(), Some(data)).await?;
        if let ResponseBody::Accepted {
            native: Some(v), ..
        } = &r
            && t.k.unreachable().is_none()
        {
            let idx = v["record_idx"].as_i64();
            if !steer {
                t.follow(idx)
            } else if !t.steer(idx) {
                // The previous turn completed during the POST. Adopt the accepted input without resending.
                let req = t.k.request(RequestBody::Prompt(Input {
                    input: input.input.clone(),
                    images: input.images.clone(),
                    ..Default::default()
                }));
                t.follow(idx);
                t.k.finish(req, ResponseBody::accepted());
            }
        }
        Ok(r)
    }
    async fn close(&self) -> Result<Option<ResponseBody>> {
        let t = &self.tracker;
        let idle = t.idle.notified();
        if t.active().is_some() {
            let _ = tokio::time::timeout(Duration::from_secs(3), idle).await;
        }
        t.stop.cancel();
        Ok(None)
    }
}
