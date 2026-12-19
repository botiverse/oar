use super::*;
use std::sync::atomic::{AtomicBool, Ordering};
#[derive(Clone)]
struct Run {
    key: String,
    id: Option<String>,
    compact: Option<String>,
    steer: bool,
    cancel: CancellationToken,
    done: CancellationToken,
}
struct Shared {
    sdk: Arc<dyn CursorSdk>,
    k: SessionKernel,
    compact: bool,
    active: watch::Sender<Option<Run>>,
    force: AtomicBool,
    projection: Mutex<CursorProjection>,
    stop: CancellationToken,
}
struct Driver(Arc<Shared>);
impl Drop for Driver {
    fn drop(&mut self) {
        self.0.stop.cancel();
        self.0.sdk.stop()
    }
}
pub(super) fn start(
    k: SessionKernel,
    sdk: Arc<dyn CursorSdk>,
    compact: bool,
    resume: bool,
) -> Session {
    let (active, _) = watch::channel(None);
    let state = Arc::new(Shared {
        sdk,
        k: k.clone(),
        compact,
        active,
        force: AtomicBool::new(resume),
        projection: Default::default(),
        stop: CancellationToken::new(),
    });
    Session::from_adapter(
        k,
        SessionCapabilities {
            attribution: AttributionTier::Attributed,
            images: true,
            ..Default::default()
        },
        Arc::new(Driver(state)),
    )
}
fn refused(reason: impl Into<String>) -> ResponseBody {
    ResponseBody::rejected(RejectionCode::RuntimeRefused, reason)
}
fn no_turn() -> ResponseBody {
    ResponseBody::rejected(RejectionCode::NoActiveTurn, "no active turn")
}
impl Shared {
    fn delta(&self, v: Value, run: &Run) {
        let (mut at, body) = self.projection.lock().delta(v);
        at.span_id = run.id.clone();
        self.k.frame_at(body, at);
    }
    fn stream(&self, v: Value) {
        let (at, body) = cursor_stream_frame(v, self.k.id());
        self.k.frame_at(body, at);
    }
    fn end(&self, run: &Run) {
        self.active.send_if_modified(|slot| {
            if slot.as_ref().is_some_and(|r| r.key == run.key) {
                slot.take();
                true
            } else {
                false
            }
        });
        run.done.cancel();
    }
    async fn launch(
        self: &Arc<Self>,
        message: Value,
        compact: Option<String>,
    ) -> Result<ResponseBody> {
        let mut run = Run {
            key: new_id(),
            id: None,
            compact,
            steer: false,
            cancel: CancellationToken::new(),
            done: CancellationToken::new(),
        };
        if !self.active.send_if_modified(|slot| {
            if slot.is_none() {
                *slot = Some(run.clone());
                true
            } else {
                false
            }
        }) {
            return Ok(ResponseBody::rejected(RejectionCode::Busy, "busy"));
        }
        let (updates, mut deltas) = mpsc::unbounded_channel();
        let sdk = self.sdk.clone();
        let force = self.force.load(Ordering::Acquire);
        let key = run.key.clone();
        let mut launch = tokio::spawn(async move {
            sdk.call("send", json!([key, message, force]), Some(updates))
                .await
        });
        let answer = tokio::select! {
            _=self.stop.cancelled()=>None,
            result=timeout(Duration::from_secs(60),&mut launch)=>result.ok()
        };
        let Some(answer) = answer else {
            self.end(&run);
            let sdk = self.sdk.clone();
            tokio::spawn(async move {
                if let Ok(Ok(_)) = launch.await {
                    let _ = sdk.call("cancel", json!([run.key]), None).await;
                    let _ = sdk.call("release", json!([run.key]), None).await;
                }
            });
            return Ok(refused(
                "Cursor did not start the run before disposal or its launch deadline",
            ));
        };
        match answer {
            Ok(Ok(v)) if v["runId"].is_string() => {
                run.id = text(&v, "runId");
                run.steer = v["steer"] == true;
                self.force.store(false, Ordering::Release);
                while let Ok(event) = deltas.try_recv() {
                    self.delta(event, &run)
                }
                self.active.send_replace(Some(run.clone()));
                let owner = self.clone();
                let current = run.clone();
                tokio::spawn(async move {
                    tokio::select! {_=owner.stop.cancelled()=>owner.end(&current),_=owner.observe(&current,deltas)=>{}}
                });
                if run.cancel.is_cancelled() {
                    let _ = timeout(
                        Duration::from_secs(10),
                        self.sdk.call("cancel", json!([run.key]), None),
                    )
                    .await;
                }
                Ok(ResponseBody::Accepted {
                    native: Some(json!({"runId":run.id})),
                    queued: None,
                })
            }
            other => {
                while let Ok(event) = deltas.try_recv() {
                    self.delta(event, &run)
                }
                self.end(&run);
                let reason = match other {
                    Ok(Err(err)) => err.to_string(),
                    _ => "Cursor SDK returned no run".into(),
                };
                Ok(refused(reason))
            }
        }
    }
    async fn observe(&self, run: &Run, mut deltas: mpsc::UnboundedReceiver<Value>) {
        let (tx, mut stream) = mpsc::unbounded_channel();
        let messages = self.sdk.call("stream", json!([run.key]), Some(tx));
        tokio::pin!(messages);
        let wait = self.sdk.call("wait", json!([run.key]), None);
        tokio::pin!(wait);
        let mut closed = false;
        let mut result = None;
        let mut timer = None;
        let at = RecordAt {
            span_id: run.id.clone(),
            ..Default::default()
        };
        while !closed || result.is_none() {
            tokio::select! {
                biased;
                Some(v)=deltas.recv()=>self.delta(v,run),
                Some(v)=stream.recv()=>self.stream(v),
                output=&mut messages,if !closed=>{
                    closed=true;
                    while let Ok(v)=stream.try_recv(){self.stream(v)}
                    if let Err(e)=output{self.k.frame_at(FrameBody::new("cursor/stream_failed",json!({"message":e.to_string()}),vec![]),at.clone());}
                }
                output=&mut wait,if result.is_none()=>{
                    result=Some(output);timer=Some(tokio::time::Instant::now()+Duration::from_secs(2));
                }
                _=async{if let Some(deadline)=timer{tokio::time::sleep_until(deadline).await}},if timer.is_some()=>{
                    self.k.frame_at(FrameBody::new("cursor/stream_unclosed",json!({"timeoutMs":2000}),vec![]),at.clone());break
                }
            }
        }
        while let Ok(v) = deltas.try_recv() {
            self.delta(v, run)
        }
        let mut body = match result.expect("wait settled") {
            Ok(v) => cursor_result(v),
            Err(e) => {
                let msg = e.to_string();
                let mut events = vec![];
                if run.compact.is_none() {
                    events.push(E::TurnEnded {
                        outcome: failure(&msg),
                        input_id: None,
                        input_ids: None,
                        fork_anchor: None,
                    })
                }
                FrameBody::new("cursor/run_failed", json!({"message":msg}), events)
            }
        };
        body.response_to = run.compact.clone();
        self.end(run);
        self.k.frame_at(body, at);
        let _ = self.sdk.call("release", json!([run.key]), None).await;
    }
    async fn steer(&self, i: &Input) -> Result<ResponseBody> {
        if !i.images.is_empty() {
            return Ok(ResponseBody::rejected(
                RejectionCode::Unsupported,
                "Cursor steers with text only",
            ));
        }
        let mut rx = self.active.subscribe();
        let run = rx
            .wait_for(|r| r.as_ref().is_none_or(|r| r.id.is_some()))
            .await
            .ok()
            .and_then(|v| v.clone());
        let Some(r) = run else { return Ok(no_turn()) };
        if r.compact.is_some() {
            return Ok(ResponseBody::rejected(
                RejectionCode::Busy,
                "compaction in progress",
            ));
        }
        if !r.steer {
            return Ok(refused(
                "not_steerable: this Cursor run takes no mid-run input",
            ));
        }
        let ack = tokio::select! {
            _=r.done.cancelled()=>return Ok(refused("not_steerable: the run ended before Cursor took the input")),
            v=self.sdk.call("steer",json!([r.key,i.input]),None)=>v?
        };
        if ack == "revert_to_followup" {
            return Ok(ResponseBody::Rejected {
                code: RejectionCode::RuntimeRefused,
                reason: "not_steerable: Cursor handed the input back".into(),
                native: Some(json!({"ack":ack})),
                failure: None,
            });
        }
        let ack = if ack == "complete_delivered" {
            "complete_delivered"
        } else if ack["outcome"] == "queued" {
            "queued"
        } else {
            return Err(Error::protocol("unexpected Cursor steer acknowledgement"));
        };
        Ok(ResponseBody::Accepted {
            native: Some(json!({"ack":ack})),
            queued: None,
        })
    }
    async fn abort(&self) -> Result<ResponseBody> {
        let Some(run) = self.active.borrow().clone() else {
            return Ok(no_turn());
        };
        if run.id.is_none() {
            run.cancel.cancel();
            if self
                .active
                .borrow()
                .as_ref()
                .is_none_or(|r| r.key != run.key || r.id.is_none())
            {
                return Ok(ResponseBody::accepted());
            }
        }
        if let Ok(Err(e)) = timeout(
            Duration::from_secs(10),
            self.sdk.call("cancel", json!([run.key]), None),
        )
        .await
        {
            tokio::task::yield_now().await;
            return Ok(if run.done.is_cancelled() {
                no_turn()
            } else {
                refused(e.to_string())
            });
        }
        Ok(ResponseBody::accepted())
    }
}
#[async_trait::async_trait]
impl SessionAdapter for Driver {
    fn features(&self) -> SessionFeatures {
        SessionFeatures {
            steer: true,
            compact: self.0.compact,
            compaction_by_response: true,
            ..Default::default()
        }
    }
    fn pending_native_work(&self) -> bool {
        self.0.active.borrow().is_some()
    }
    fn response_span(&self, b: &RequestBody, r: &ResponseBody) -> Option<String> {
        if matches!(b, RequestBody::Compact { .. })
            && let ResponseBody::Accepted {
                native: Some(v), ..
            } = r
        {
            return text(v, "runId");
        }
        None
    }
    fn compaction_settlement(&self, frame: &RawEvent) -> Option<CompactionSettlement> {
        use CompactionSettlement::*;
        let Record::Frame { body } = &frame.record else {
            return None;
        };
        let gap = || {
            Unconfirmed(
                "observation_failed".into(),
                "Cursor ended the summary run without a confirmed summary".into(),
            )
        };
        if body.ty != "cursor/run_result" || text(&body.native, "id") != frame.span_id {
            return Some(gap());
        }
        let records = self.0.k.records();
        let mut summary = None;
        for r in records
            .iter()
            .rev()
            .filter(|r| r.seq < frame.seq && r.span_id == frame.span_id)
        {
            let Record::Frame { body } = &r.record else {
                continue;
            };
            match body.ty.as_str() {
                "cursor/stream_unclosed" | "cursor/stream_failed" => return Some(gap()),
                "cursor/stream/summary" if summary.is_none() => {
                    for ev in &body.events {
                        if let E::CompactionEnded { outcome, .. } = ev {
                            summary = Some(if *outcome == CompactionResult::Completed {
                                CompletedAt(r.clone())
                            } else {
                                Failed(
                                    "native_failed".into(),
                                    "Cursor reported a summary error".into(),
                                )
                            })
                        }
                    }
                }
                _ => {}
            }
        }
        Some(
            summary.unwrap_or_else(|| match key(&body.native, "status") {
                "cancelled" => Aborted,
                "error" => Failed("native_failed".into(), "Cursor summary run failed".into()),
                _ => gap(),
            }),
        )
    }
    async fn dispatch(
        &self,
        r: &RawEvent,
        b: &RequestBody,
        images: &[LoadedImage],
    ) -> Result<ResponseBody> {
        match b {
            RequestBody::Prompt(i) => {
                let message = if images.is_empty() {
                    json!(i.input)
                } else {
                    json!({"text":i.input,"images":images.iter().map(|i|json!({"data":i.data,"mimeType":i.media_type})).collect::<Vec<_>>()})
                };
                self.0.launch(message, None).await
            }
            RequestBody::Steer(i) => self.0.steer(i).await,
            RequestBody::Abort => self.0.abort().await,
            RequestBody::Compact { .. } => {
                self.0
                    .launch(Value::Null, r.request_id().map(str::to_string))
                    .await
            }
            _ => Err(Error::unsupported("control", "unknown Cursor control")),
        }
    }
    async fn close(&self) -> Result<Option<ResponseBody>> {
        let s = &self.0;
        let run = s.active.borrow().clone();
        if let Some(run) = run {
            run.cancel.cancel();
            if run.id.is_some() {
                let _ = timeout(Duration::from_secs(5), async {
                    let _ = s.sdk.call("cancel", json!([run.key]), None).await;
                    run.done.cancelled().await
                })
                .await;
            }
        }
        s.stop.cancel();
        let _ = timeout(Duration::from_secs(5), s.sdk.call("close", json!([]), None)).await;
        s.sdk.shutdown().await?;
        Ok(None)
    }
}
