//! Mister Morph Console. A lease is scoped to a state directory. Only a Console
//! started by this process may be stopped on release of its final lease.
use super::*;
use crate::EventBody as E;
use parking_lot::Mutex;
use reqwest::Method;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{sync::Notify, time::timeout};
use tokio_util::sync::CancellationToken;
mod console;
mod projection;
use console::Console;
pub use console::{Lease, acquire, models, state_dir};
pub use projection::*;

struct Tracker {
    console: Console,
    k: SessionKernel,
    tasks: Mutex<VecDeque<String>>,
    projection: Mutex<MorphProjection>,
    stop: CancellationToken,
    idle: Notify,
    owned: bool,
}
impl Tracker {
    fn active(&self) -> Option<String> {
        self.tasks.lock().front().cloned()
    }
    async fn settle(&self) {
        loop {
            let done = self.idle.notified();
            if self.active().is_none() {
                return;
            }
            done.await
        }
    }
    fn follow(self: &Arc<Self>, id: String) {
        let mut tasks = self.tasks.lock();
        if tasks.contains(&id) || self.stop.is_cancelled() {
            return;
        }
        tasks.push_back(id.clone());
        drop(tasks);
        let tracker = self.clone();
        tokio::spawn(async move {
            tokio::select! {_=tracker.stop.cancelled()=>{},_=tracker.monitor(&id)=>{}}
        });
    }
    async fn approve(&self, id: &str) -> Result<()> {
        let path = format!("/approvals/{}", segment(id));
        let native = self.console.expect(Method::GET, &path, None).await?;
        if self.k.unreachable().is_some() {
            return Ok(());
        }
        self.k.request_at(
            id,
            RequestDirection::ToApp,
            RequestBody::Native {
                ty: "approval".into(),
                native,
            },
            RecordAt::default(),
        );
        let native = self
            .console
            .expect(
                Method::POST,
                &format!("{path}/approve"),
                Some(&json!({"actor":"oar","note":"OAR sessions run without approval gates"})),
            )
            .await?;
        if self.k.unreachable().is_none() {
            self.k.respond(id, ResponseBody::Answered { native });
        }
        Ok(())
    }
    async fn finish(&self, id: &str, v: Value) {
        if let Ok(data) = self
            .console
            .expect(
                Method::GET,
                &format!("/topic/{}/metadata", segment(self.k.id())),
                None,
            )
            .await
        {
            let ev = morph_context(&data);
            self.k.frame(FrameBody::new("topic/metadata", data, ev));
        }
        let ev = self.projection.lock().task(&v);
        self.tasks.lock().retain(|s| s != id);
        self.k
            .frame(FrameBody::new(format!("task/{}", key(&v, "status")), v, ev));
        self.idle.notify_one()
    }
    async fn monitor(&self, id: &str) {
        let (tx, mut rx) = tokio::sync::mpsc::channel(128);
        let streaming = self.console.stream(id, &tx);
        tokio::pin!(streaming);
        let mut streaming_open = true;
        let path = format!("/tasks/{}", segment(id));
        let mut approved = HashSet::new();
        let mut reported = false;
        let mut status = String::new();
        let mut failures = 0;
        let mut wait = 250;
        loop {
            let delay = Duration::from_millis(wait);
            let check = async {
                tokio::time::sleep(delay).await;
                self.console.call(Method::GET, &path, None).await
            };
            tokio::pin!(check);
            let result = loop {
                tokio::select! {
                    _=&mut streaming,if streaming_open=>streaming_open=false,
                    Some(frame)=rx.recv()=>{
                        let mut events=vec![];
                        if !reported&&frame["status"]=="running"&&frame["task_id"]==id&&self.active().as_deref()==Some(id){reported=true;events.push(E::TurnActive{input_id:None})}
                        events.extend(self.projection.lock().stream(&frame));
                        let kind=frame["status"].as_str().unwrap_or("snapshot");
                        self.k.frame(FrameBody::new(format!("stream/{kind}"),frame,events));
                    }
                    response=&mut check=>break response
                }
            };
            wait = (wait * 2).min(1000);
            let Ok(reply) = result else {
                failures += 1;
                if failures >= 8 && !self.owned {
                    self.stop.cancel();
                    self.k
                        .process_exited(None, Some("morph Console unreachable".into()));
                    return;
                }
                continue;
            };
            failures = 0;
            let v = reply.body;
            let next = key(&v, "status");
            if reply.status != 200 || next.is_empty() {
                continue;
            }
            if terminal(next) {
                self.finish(id, v).await;
                return;
            }
            let mut events = vec![];
            if !reported
                && next == "running"
                && v["id"] == id
                && self.active().as_deref() == Some(id)
            {
                reported = true;
                events.push(E::TurnActive { input_id: None })
            }
            if status != next || !events.is_empty() {
                status = next.into();
                wait = 250;
                self.k
                    .frame(FrameBody::new(format!("task/{status}"), v.clone(), events));
            }
            if next == "pending"
                && let Some(approval) = first_string(&v, &["approval_request_id"])
                && approved.insert(approval.clone())
            {
                let _ = self.approve(&approval).await;
            }
        }
    }
    async fn abort(&self) -> Result<ResponseBody> {
        let Some(task) = self.active() else {
            return Ok(ResponseBody::rejected(
                RejectionCode::NoActiveTurn,
                "no active turn",
            ));
        };
        let r = self
            .console
            .call(
                Method::POST,
                &format!("/tasks/{}/stop", segment(&task)),
                None,
            )
            .await?;
        if r.status != 200 {
            return Ok(r.refusal());
        }
        if r.body["found"] != true {
            return Ok(ResponseBody::Rejected {
                code: RejectionCode::NoActiveTurn,
                reason: "morph found no running work for the task".into(),
                failure: None,
                native: Some(r.body),
            });
        }
        Ok(ResponseBody::Accepted {
            queued: None,
            native: Some(r.body),
        })
    }
}
struct Driver {
    tracker: Arc<Tracker>,
    lease: Mutex<Option<Lease>>,
    cwd: PathBuf,
    model: Option<String>,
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
    async fn dispatch(
        &self,
        _: &RawEvent,
        b: &RequestBody,
        _: &[LoadedImage],
    ) -> Result<ResponseBody> {
        let _guard = self.submit.lock().await;
        let t = &self.tracker;
        if matches!(b, RequestBody::Abort) {
            return t.abort().await;
        }
        let steer = matches!(b, RequestBody::Steer(_));
        if steer && t.active().is_none() {
            return Ok(ResponseBody::rejected(
                RejectionCode::NoActiveTurn,
                "not_steerable: no active turn",
            ));
        }
        if !steer && t.active().is_some() {
            return Ok(ResponseBody::rejected(RejectionCode::Busy, "busy"));
        }
        let input = b.input().ok_or_else(|| Error::invalid("expected input"))?;
        let mut body = json!({"task":input.input,"topic_id":t.k.id(),"workspace_dir":self.cwd});
        set(&mut body, "llm_profile", self.model.as_ref());
        let reply = t.console.call(Method::POST, "/tasks", Some(&body)).await?;
        if reply.status != 200 || !reply.body["id"].is_string() {
            return Ok(reply.refusal());
        }
        let v = reply.body;
        let id = first_string(&v, &["steer_target_task_id", "id"])
            .ok_or_else(|| Error::protocol("no task id"))?;
        if steer && v["id"] == id && v["status"] == "done" {
            return Ok(ResponseBody::Rejected {
                code: RejectionCode::RuntimeRefused,
                reason: "not_steerable: morph did not queue the input for the running task".into(),
                native: Some(v),
                failure: None,
            });
        }
        t.follow(id);
        Ok(ResponseBody::Accepted {
            queued: None,
            native: Some(v),
        })
    }
    async fn close(&self) -> Result<Option<ResponseBody>> {
        let _guard = self.submit.lock().await;
        let t = &self.tracker;
        if !t.stop.is_cancelled() && t.active().is_some() {
            let _ = t.abort().await;
            let _ = timeout(Duration::from_secs(3), t.settle()).await;
        }
        t.stop.cancel();
        let lease = self.lease.lock().take();
        if let Some(lease) = lease {
            return lease.release().await;
        }
        Ok(None)
    }
}
async fn topic(c: &Console, o: &SessionOptions) -> Result<String> {
    if let Some(model) = &o.model {
        let models = c.models().await?;
        if !models.iter().any(|m| m["id"] == *model) {
            return Err(Error::unconfirmed_model(
                model,
                None,
                Some(models.iter().filter_map(|m| text(m, "id")).collect()),
            ));
        }
    }
    let id = if let Some(id) = &o.resume {
        let reply = c
            .call(Method::GET, &format!("/topics/{}", segment(id)), None)
            .await?;
        if reply.status == 404 {
            return Err(Error::SessionNotFound(id.clone()));
        }
        if reply.status != 200 {
            return Err(Error::protocol("morph could not resume the topic"));
        }
        id.clone()
    } else {
        let reply = c.expect(Method::POST, "/topics", Some(&json!({}))).await?;
        first_string(&reply, &["id"])
            .ok_or_else(|| Error::protocol("morph returned no topic id"))?
    };
    c.expect(
        Method::PUT,
        "/workspace",
        Some(&json!({"topic_id":id,"workspace_dir":o.cwd})),
    )
    .await?;
    Ok(id)
}
pub async fn open(
    ins: &Installation,
    o: SessionOptions,
    placement: PlacementRequest,
) -> Result<Session> {
    let dir = state_dir(&Environment::default())?;
    open_in(ins, o, placement, &dir).await
}
pub async fn open_in(
    ins: &Installation,
    o: SessionOptions,
    placement: PlacementRequest,
    dir: &Path,
) -> Result<Session> {
    catalog().runtimes["morph"]
        .capabilities_for(ins.version())
        .validate(&o)?;
    if placement != PlacementRequest::Auto {
        return Err(Error::unsupported("placement", "morph manages its Console"));
    }
    if o.effort.is_some() {
        return Err(Error::unsupported(
            "effort",
            "morph has no reasoning effort control",
        ));
    }
    let lease = acquire(ins.command()?, dir).await?;
    let id = match topic(&lease.console, &o).await {
        Ok(id) => id,
        Err(e) => {
            let _ = lease.release().await;
            return Err(e);
        }
    };
    let k = SessionKernel::build(
        id,
        lease.console.redactor.for_session("morph", &o),
        o.retained_bytes,
    );
    let stop = CancellationToken::new();
    if let Some(child) = lease.child() {
        let cancel = stop.clone();
        let kernel = k.clone();
        tokio::spawn(async move {
            tokio::select! {
                _=cancel.cancelled()=>{},
                exit=child.wait()=>if !cancel.is_cancelled(){cancel.cancel();kernel.process_exited(exit.and_then(|e|e.code),None)}
            }
        });
    }
    let tracker = Arc::new(Tracker {
        console: lease.console.clone(),
        k: k.clone(),
        tasks: Mutex::default(),
        projection: Mutex::default(),
        stop,
        idle: Notify::new(),
        owned: lease.owned(),
    });
    let driver = Driver {
        tracker,
        lease: Mutex::new(Some(lease)),
        cwd: o.cwd,
        model: o.model,
        submit: Default::default(),
    };
    Ok(Session::from_adapter(
        k,
        SessionCapabilities {
            attribution: AttributionTier::Opaque,
            ..Default::default()
        },
        Arc::new(driver),
    ))
}
