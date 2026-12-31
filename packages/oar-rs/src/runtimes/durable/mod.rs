//! Pi Durable over a host-owned Harness. The host retains ownership of its
//! providers, database and workers. Dropping an OAR session only detaches its watch.
use super::*;
use crate::EventBody as E;
use indexmap::IndexSet;
use parking_lot::Mutex;
use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{sync::mpsc, time::timeout};
use tokio_util::sync::CancellationToken;
mod projection;
pub use projection::*;
use projection::{agent, inbox, inputs, live};

/// The initial ConversationView and lossless, ordered WatchCall stream.
pub struct DurableObservation {
    pub id: u64,
    pub initial: Value,
    pub updates: mpsc::UnboundedReceiver<Value>,
    pub detach: CancellationToken,
}
#[async_trait::async_trait]
pub trait DurableHarness: Send + Sync + 'static {
    /// Returns a fresh catalog on every open, including resume.
    async fn models(&self) -> Result<Vec<ModelEntry>>;
    /// Atomically configure and subscribe. On resume the host must reject
    /// changes to an active run's settings inside its transaction.
    async fn open(&self, id: Option<u64>, agent_change: Value) -> Result<DurableObservation>;
    fn resume(&self) -> Result<()>;
    async fn submission_by_request(
        &self,
        conversation: u64,
        input_id: &str,
    ) -> Result<Option<Value>>;
    async fn submission(&self, id: u64) -> Result<Option<Value>>;
    async fn submit(&self, conversation: u64, input: Value) -> Result<u64>;
    async fn withdraw(&self, submission: u64) -> Result<String>;
    async fn abort(&self, conversation: u64) -> Result<()>;
}
struct Backend(Arc<dyn DurableHarness>);
pub fn create_pi_durable_runtime(harness: Arc<dyn DurableHarness>) -> Runtime {
    Runtime::custom(catalog().runtimes["pi-durable"].clone(), Backend(harness))
}
fn model_id(agent: &Value) -> Option<String> {
    Some(format!(
        "{}/{}",
        agent["model"]["provider"].as_str()?,
        agent["model"]["modelId"].as_str()?
    ))
}
fn validate_change(o: &SessionOptions, models: &[ModelEntry]) -> Result<(Option<u64>, Value)> {
    let id = o
        .resume
        .as_ref()
        .map(|id| {
            id.parse::<u64>()
                .ok()
                .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991 && n.to_string() == *id)
                .ok_or_else(|| {
                    Error::invalid("expected a canonical positive integer conversation id")
                })
        })
        .transpose()?;
    let mut change = json!({"cwd":o.cwd});
    if let Some(model) = &o.model {
        let (provider, id) = model
            .split_once('/')
            .filter(|(p, id)| {
                !p.is_empty() && !id.is_empty() && models.iter().any(|m| m.id == *model)
            })
            .ok_or_else(|| {
                Error::runtime_failure(
                    FailureClass::ModelUnavailable,
                    format!("unregistered pi-durable model {model}"),
                )
            })?;
        change["model"] = json!({"provider":provider,"modelId":id})
    }
    if let Some(effort) = &o.effort {
        if !matches!(
            effort.as_str(),
            "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
        ) {
            return Err(Error::unsupported("effort", "unknown Pi thinking level"));
        }
        change["thinkingLevel"] = effort.clone().into()
    }
    set(&mut change, "instructions", o.append_system_prompt.as_ref());
    Ok((id, change))
}
fn check_agent(o: &SessionOptions, models: &[ModelEntry], initial: &Value) -> Result<()> {
    let reported = model_id(agent(initial));
    if let Some(model) = &o.model
        && reported.as_ref() != Some(model)
    {
        return Err(Error::unconfirmed_model(
            model,
            reported,
            Some(models.iter().map(|m| m.id.clone()).collect()),
        ));
    }
    if let Some(effort) = &o.effort {
        let entry = models.iter().find(|m| Some(&m.id) == reported.as_ref());
        if agent(initial)["thinkingLevel"] != *effort
            || entry.is_none_or(|m| {
                m.effort_levels
                    .as_ref()
                    .map_or(effort != "off", |levels| !levels.contains(effort))
            })
        {
            return Err(Error::unsupported(
                "effort",
                "Pi Durable model does not support this thinking level",
            ));
        }
    }
    Ok(())
}
fn host_env(env: &Environment) -> Result<()> {
    if !env.is_empty() {
        return Err(Error::unsupported(
            "env",
            "pi-durable runs in the host environment",
        ));
    }
    Ok(())
}
#[async_trait::async_trait]
impl RuntimeBackend for Backend {
    async fn installation(&self, o: &ProbeOptions) -> Result<Installation> {
        host_env(&o.env)?;
        Ok(Installation::bundled())
    }
    async fn list_models(&self, _: &Installation, o: &SessionOptions) -> Result<Vec<Value>> {
        host_env(&o.env)?;
        Ok(self
            .0
            .models()
            .await?
            .into_iter()
            .map(|m| json!(m))
            .collect())
    }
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
                "pi-durable requires a host Harness".into(),
            ));
        }
        if p != PlacementRequest::Auto {
            return Err(Error::unsupported(
                "placement",
                "pi-durable executes in the host",
            ));
        }
        catalog().runtimes["pi-durable"].capabilities.validate(&o)?;
        let models = self.0.models().await?;
        let (resume, change) = validate_change(&o, &models)?;
        let DurableObservation {
            id,
            initial,
            updates,
            detach,
        } = self.0.open(resume, change).await?;
        let guard = detach.clone().drop_guard();
        if id == 0 || resume.is_some_and(|v| v != id) {
            return Err(Error::protocol("wrong durable conversation id"));
        }
        check_agent(&o, &models, &initial)?;
        let k = SessionKernel::configured(id.to_string(), &o)?;
        k.opened(p, SessionPlacement::InProcess)?;
        let active = live(&initial)["run"].is_object();
        let (state, snapshot) = DurableProjection::new(initial);
        k.frame(snapshot);
        self.0.resume()?;
        let shared = Arc::new(Shared {
            harness: self.0.clone(),
            id,
            k: k.clone(),
            active: AtomicBool::new(active),
            meta: Mutex::default(),
            detach,
        });
        let task = tokio::spawn(shared.clone().watch(state, updates));
        let driver = Driver {
            shared,
            task: Mutex::new(Some(task)),
            admit: Default::default(),
            queued: Default::default(),
        };
        guard.disarm();
        Ok(Session::from_adapter(
            k,
            SessionCapabilities {
                queue: QueueCapability { durable: true },
                attribution: AttributionTier::Opaque,
                ..Default::default()
            },
            Arc::new(driver),
        ))
    }
}
#[derive(Default)]
struct Meta {
    queued: IndexSet<u64>,
    dropped: HashSet<u64>,
    withdrawn: HashSet<u64>,
    requests: HashMap<u64, (String, Option<String>)>,
}
impl Meta {
    fn dropped(&mut self, records: &[Value]) -> Vec<E> {
        let mut events = vec![];
        for r in records {
            let Some(id) = r["id"].as_u64() else { continue };
            if r["status"] != "queued" {
                self.queued.shift_remove(&id);
            }
            if r["status"] != "unanswered"
                || r["reason"] != "aborted"
                || r.get("entry").is_some()
                || self.withdrawn.contains(&id)
                || !self.dropped.insert(id)
            {
                continue;
            }
            let meta = self.requests.remove(&id);
            let input_id = text(r, "requestId").or_else(|| meta.as_ref().and_then(|t| t.1.clone()));
            if input_id.is_some() || meta.is_some() {
                events.push(E::InputDropped {
                    request_id: meta.map(|t| t.0),
                    input_id,
                    reason: InputDrop::TurnInterrupted,
                    failure: None,
                    message: None,
                })
            }
        }
        events
    }
}
struct Shared {
    harness: Arc<dyn DurableHarness>,
    id: u64,
    k: SessionKernel,
    active: AtomicBool,
    meta: Mutex<Meta>,
    detach: CancellationToken,
}
impl Shared {
    fn frame(&self, ty: &str, native: Value) {
        self.k.frame(FrameBody::new(ty, native, vec![]));
    }
    fn error(&self, e: Error) {
        self.frame(
            "pi-durable/submissions_error",
            json!({"name":"Error","message":e.to_string()}),
        )
    }
    async fn receipts(&self, ids: impl IntoIterator<Item = u64>) -> Vec<Value> {
        let mut records = vec![];
        for id in ids {
            match self.harness.submission(id).await {
                Ok(r) => records.push(r.unwrap_or(Value::Null)),
                Err(e) => {
                    self.error(e);
                    return vec![];
                }
            }
        }
        records
    }
    async fn advance(&self, state: &mut DurableProjection, call: Value) {
        let v = &call["value"];
        let ending = run_ended(&state.view, &call);
        let run = inputs(v);
        let current = inbox(v);
        let user = appended_entries(&state.view, &call)
            .iter()
            .any(|e| list(&e["model"]).iter().any(|m| m["role"] == "user"));
        let placed = if user {
            self.receipts(run.iter().copied()).await
        } else {
            vec![]
        };
        let mut candidates = inbox(&state.view);
        {
            let meta = self.meta.lock();
            candidates.extend(meta.queued.iter().copied());
            candidates.retain(|id| {
                !current.contains(id)
                    && !run.contains(id)
                    && !placed.iter().any(|r| r["id"] == *id)
                    && !meta.dropped.contains(id)
                    && !meta.withdrawn.contains(id)
            });
        }
        let records = self.receipts(candidates).await;
        let mut dropped = self.meta.lock().dropped(&records);
        if !dropped.is_empty() {
            self.frame("pi-durable/submissions", json!(records))
        }
        let outcome = if !ending {
            None
        } else if !live(&state.view)["run"]["afterRun"].is_null() {
            Some(TurnOutcome::completed())
        } else {
            let settled = self.receipts(state.run_inputs.iter().copied()).await;
            dropped.extend(self.meta.lock().dropped(&settled));
            let result = submission_outcome(&settled);
            self.frame("pi-durable/submissions", json!(settled));
            result
        };
        self.active
            .store(live(v)["run"].is_object(), Ordering::Release);
        self.k.frame(state.fold(call, &placed, outcome, dropped));
    }
    async fn watch(
        self: Arc<Self>,
        mut state: DurableProjection,
        mut updates: mpsc::UnboundedReceiver<Value>,
    ) {
        loop {
            let call = tokio::select! {biased;_=self.detach.cancelled()=>return,v=updates.recv()=>v.unwrap_or_else(||json!({"kind":"closed"}))};
            match key(&call, "kind") {
                "failed" => self.frame("pi-durable/watch_error", call["error"].clone()),
                "value" => {
                    tokio::select! {biased;_=self.detach.cancelled()=>return,_=self.advance(&mut state,call)=>{}}
                }
                _ => {
                    self.frame("pi-durable/watch_closed", call);
                    self.k.process_exited(None, None);
                    self.detach.cancel();
                    return;
                }
            }
        }
    }
}
struct Driver {
    shared: Arc<Shared>,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    admit: tokio::sync::Mutex<()>,
    queued: Mutex<HashMap<String, Arc<AtomicBool>>>,
}
impl Drop for Driver {
    fn drop(&mut self) {
        self.shared.detach.cancel()
    }
}
fn accepted(native: Value) -> ResponseBody {
    ResponseBody::Accepted {
        native: Some(native),
        queued: None,
    }
}
fn no_turn() -> ResponseBody {
    ResponseBody::rejected(RejectionCode::NoActiveTurn, "no active turn")
}
impl Driver {
    async fn prior(&self, i: &Input, idle: bool) -> Result<Option<ResponseBody>> {
        let s = &self.shared;
        let Some(rid) = &i.input_id else {
            return Ok(None);
        };
        let Some(native) = s.harness.submission_by_request(s.id, rid).await? else {
            return Ok(None);
        };
        let mut ev = vec![];
        if idle
            && !s.active.load(Ordering::Acquire)
            && let Some(outcome) = submission_outcome(std::slice::from_ref(&native))
        {
            ev.push(E::TurnEnded {
                outcome,
                input_id: None,
                input_ids: None,
                fork_anchor: None,
            })
        }
        s.k.frame(FrameBody::new("pi-durable/submission", native.clone(), ev));
        Ok(Some(accepted(native)))
    }
    async fn submit(
        &self,
        r: &RawEvent,
        b: &RequestBody,
        i: &Input,
        pending: &AtomicBool,
    ) -> Result<ResponseBody> {
        let s = &self.shared;
        let active = s.active.load(Ordering::Acquire);
        let steer = matches!(b, RequestBody::Steer(_));
        let prompt = matches!(b, RequestBody::Prompt(_));
        if steer && !active {
            return Ok(no_turn());
        }
        if let Some(result) = self.prior(i, prompt).await? {
            return Ok(result);
        }
        if pending.load(Ordering::Acquire) {
            return Ok(ResponseBody::accepted());
        }
        if prompt && active {
            return Ok(ResponseBody::rejected(RejectionCode::Busy, "busy"));
        }
        let mut data = json!({"type":"input","content":i.input,"whenBusy":if prompt{"reject"}else if steer{"steer"}else{"followUp"}});
        if steer {
            data["whenIdle"] = "reject".into()
        }
        set(&mut data, "requestId", i.input_id.as_ref());
        let id = match s.harness.submit(s.id, data).await {
            Ok(id) => id,
            Err(Error::Rejected { code, reason }) => {
                return Ok(ResponseBody::rejected(code, reason));
            }
            Err(e) => {
                return Ok(ResponseBody::rejected(
                    RejectionCode::RuntimeRefused,
                    e.to_string(),
                ));
            }
        };
        s.meta.lock().requests.insert(
            id,
            (
                r.request_id().unwrap_or_default().into(),
                i.input_id.clone(),
            ),
        );
        let result = match s.harness.submission(id).await {
            Ok(Some(native)) => {
                if native["status"] == "queued" {
                    s.meta.lock().queued.insert(id);
                }
                s.frame("pi-durable/submission", native.clone());
                accepted(native)
            }
            Ok(None) => ResponseBody::accepted(),
            Err(e) => {
                s.error(e);
                ResponseBody::accepted()
            }
        };
        Ok(result)
    }
}
#[async_trait::async_trait]
impl SessionAdapter for Driver {
    fn features(&self) -> SessionFeatures {
        SessionFeatures {
            steer: true,
            native_queue: true,
            native_withdraw: true,
            ..Default::default()
        }
    }
    async fn duplicate_prompt(&self, i: &Input) -> Result<Option<ResponseBody>> {
        let _guard = self.admit.lock().await;
        self.prior(i, false).await
    }
    async fn dispatch(
        &self,
        r: &RawEvent,
        b: &RequestBody,
        _: &[LoadedImage],
    ) -> Result<ResponseBody> {
        let s = &self.shared;
        match b {
            RequestBody::Withdraw { input_id } => {
                let pending = self.queued.lock().get(input_id).cloned();
                if let Some(p) = &pending {
                    p.store(true, Ordering::Release)
                }
                let _guard = self.admit.lock().await;
                if let Some(record) = s.harness.submission_by_request(s.id, input_id).await?
                    && let Some(id) = record["id"].as_u64()
                {
                    let native = s.harness.withdraw(id).await?;
                    if native == "aborted" {
                        s.meta.lock().withdrawn.insert(id);
                        return Ok(accepted(native.into()));
                    }
                    return Ok(ResponseBody::Rejected {
                        code: RejectionCode::NotQueued,
                        reason: native.clone(),
                        native: Some(native.into()),
                        failure: None,
                    });
                }
                Ok(if pending.is_some() {
                    ResponseBody::accepted()
                } else {
                    ResponseBody::rejected(
                        RejectionCode::NotQueued,
                        "No submission with this inputId",
                    )
                })
            }
            RequestBody::Abort => {
                drop(self.admit.lock().await);
                if !s.active.load(Ordering::Acquire) {
                    return Ok(no_turn());
                }
                let harness = s.harness.clone();
                let id = s.id;
                let task = tokio::spawn(async move { harness.abort(id).await });
                if let Ok(r) = timeout(Duration::from_secs(10), task).await {
                    r.map_err(|_| Error::protocol("durable abort stopped unexpectedly"))??
                }
                Ok(ResponseBody::accepted())
            }
            RequestBody::Prompt(i) | RequestBody::Queue(i) | RequestBody::Steer(i) => {
                let pending = Arc::new(AtomicBool::new(false));
                let queue_id = i
                    .input_id
                    .as_ref()
                    .filter(|_| matches!(b, RequestBody::Queue(_)));
                if let Some(id) = queue_id {
                    self.queued.lock().insert(id.clone(), pending.clone());
                }
                let _guard = self.admit.lock().await;
                let result = self.submit(r, b, i, &pending).await;
                if let Some(id) = queue_id {
                    self.queued.lock().remove(id);
                }
                result
            }
            _ => Err(Error::unsupported("control", "unknown Durable control")),
        }
    }
    async fn close(&self) -> Result<Option<ResponseBody>> {
        self.shared.detach.cancel();
        let task = self.task.lock().take();
        if let Some(task) = task {
            task.await
                .map_err(|_| Error::protocol("durable watch failed"))?
        }
        Ok(None)
    }
}
