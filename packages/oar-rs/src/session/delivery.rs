use super::*;
use serde_with::skip_serializing_none;
use std::collections::HashSet;
use tokio::time::Instant;

pub type InputMerger = Arc<dyn Fn(&[Input]) -> Result<Input> + Send + Sync>;
#[derive(Clone)]
pub struct DeliverOptions {
    pub when: DeliverWhen,
    pub max_wait: Duration,
    pub merge: Option<InputMerger>,
}
impl Default for DeliverOptions {
    fn default() -> Self {
        Self {
            when: DeliverWhen::Now,
            max_wait: Duration::ZERO,
            merge: None,
        }
    }
}
impl From<DeliverWhen> for DeliverOptions {
    fn from(when: DeliverWhen) -> Self {
        Self {
            when,
            ..Default::default()
        }
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Landed {
    Prompted,
    Steered,
    Queued,
    Rejected,
}
#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliverResult {
    pub landed: Landed,
    pub input_id: String,
    pub result: Option<ControlOutcome>,
    pub code: Option<RejectionCode>,
    pub reason: Option<String>,
    pub failure: Option<FailureClass>,
    pub merged_input_ids: Option<Vec<String>>,
    pub undelivered_input_ids: Option<Vec<String>>,
}
impl DeliverResult {
    fn from_control(landed: Landed, input_id: String, result: ControlOutcome) -> Self {
        Self {
            landed: if result.accepted() {
                landed
            } else {
                Landed::Rejected
            },
            input_id,
            code: result.code,
            reason: result.reason.clone(),
            failure: result.failure,
            result: Some(result),
            merged_input_ids: None,
            undelivered_input_ids: None,
        }
    }
    fn reject(
        input_id: String,
        code: RejectionCode,
        reason: impl Into<String>,
        ids: Vec<String>,
    ) -> Self {
        Self {
            landed: Landed::Rejected,
            input_id,
            result: None,
            code: Some(code),
            reason: Some(reason.into()),
            failure: None,
            merged_input_ids: None,
            undelivered_input_ids: Some(ids),
        }
    }
}

type BatchReceiver = watch::Receiver<Option<DeliverResult>>;
struct Batch {
    deadline: Instant,
    collecting: bool,
    done: BatchReceiver,
    changed: Arc<Notify>,
}
#[derive(Default)]
pub(super) struct Interrupts(tokio::sync::Mutex<Option<Batch>>);
async fn wait(mut rx: BatchReceiver) -> Result<DeliverResult> {
    let outcome = rx
        .wait_for(Option::is_some)
        .await
        .map_err(|_| Error::protocol("interrupt batch failed"))?;
    outcome
        .clone()
        .ok_or_else(|| Error::protocol("missing interrupt outcome"))
}
impl Session {
    pub async fn steer_or_queue(&self, input: impl Into<Input>) -> Result<DeliverResult> {
        let input = identify(input.into())?;
        let id = input.input_id.clone().unwrap_or_default();
        if self.features().steer {
            let result = self.steer(input.clone()).await?;
            if result.accepted() {
                return Ok(DeliverResult::from_control(Landed::Steered, id, result));
            }
        }
        Ok(DeliverResult::from_control(
            Landed::Queued,
            id,
            self.queue(input).await?,
        ))
    }
    pub async fn deliver(
        &self,
        input: impl Into<Input>,
        options: impl Into<DeliverOptions>,
    ) -> Result<DeliverResult> {
        let input = identify(input.into())?;
        let options = options.into();
        let id = input.input_id.clone().unwrap_or_default();
        if options.max_wait.as_millis() > i32::MAX as u128 {
            return Err(Error::invalid("max_wait exceeds timer range"));
        }
        let mut last = None;
        for _ in 0..4 {
            let pending = {
                self.0
                    .interrupt
                    .0
                    .lock()
                    .await
                    .as_ref()
                    .map(|b| (b.collecting, b.done.clone()))
            };
            if let Some((collecting, done)) = pending {
                if !collecting && options.when == DeliverWhen::Interrupt {
                    return self.interrupt(input, options).await;
                }
                wait(done).await?;
                continue;
            }
            if options.when == DeliverWhen::WhenIdle {
                self.await_idle().await?;
            }
            if !self.status().value.is_running() {
                let result = self.prompt(input.clone()).await?;
                if result.code != Some(RejectionCode::Busy) {
                    return Ok(DeliverResult::from_control(Landed::Prompted, id, result));
                }
                last = Some(result);
            }
            if options.when == DeliverWhen::WhenIdle {
                continue;
            }
            if options.when == DeliverWhen::Interrupt && !self.features().steer {
                return self.interrupt(input, options).await;
            }
            if options.when != DeliverWhen::AfterTurn && self.features().steer {
                let target = self.status().value.since_seq;
                let result = self.steer(input.clone()).await?;
                if result.accepted() {
                    return Ok(DeliverResult::from_control(Landed::Steered, id, result));
                }
                if target.is_none() || self.status().value.since_seq != target {
                    continue;
                }
                if !matches!(
                    result.code,
                    Some(RejectionCode::Unsupported | RejectionCode::NoActiveTurn)
                ) {
                    return Ok(DeliverResult::from_control(Landed::Rejected, id, result));
                }
            }
            return Ok(DeliverResult::from_control(
                Landed::Queued,
                id,
                self.queue(input).await?,
            ));
        }
        Ok(if let Some(result) = last {
            DeliverResult::from_control(Landed::Rejected, id, result)
        } else {
            DeliverResult::reject(
                id,
                RejectionCode::Busy,
                "the session kept changing state; nothing was delivered",
                vec![],
            )
        })
    }
    async fn interrupt(&self, input: Input, options: DeliverOptions) -> Result<DeliverResult> {
        let id = input.input_id.clone().unwrap_or_default();
        if !self.can_withdraw() {
            return Ok(DeliverResult::reject(
                id.clone(),
                RejectionCode::Unsupported,
                "interrupt requires withdrawal of held inputs",
                vec![id],
            ));
        }
        let (queued, done) = loop {
            let mut slot = self.0.interrupt.0.lock().await;
            if let Some(b) = slot.as_ref()
                && b.collecting
            {
                let done = b.done.clone();
                drop(slot);
                wait(done).await?;
                continue;
            }
            let prior = self.status();
            if !prior.value.is_running() {
                drop(slot);
                return Ok(DeliverResult::from_control(
                    Landed::Prompted,
                    id,
                    self.prompt(input).await?,
                ));
            }
            let queued = self.queue(input.clone()).await?;
            if !queued.accepted() {
                let mut r = DeliverResult::from_control(Landed::Rejected, id.clone(), queued);
                r.undelivered_input_ids = Some(vec![id]);
                return Ok(r);
            }
            let deadline = Instant::now() + options.max_wait;
            let done = if let Some(batch) = slot.as_mut() {
                batch.deadline = batch.deadline.min(deadline);
                batch.changed.notify_one();
                batch.done.clone()
            } else {
                let (tx, done) = watch::channel(None);
                *slot = Some(Batch {
                    deadline,
                    collecting: false,
                    done: done.clone(),
                    changed: Arc::new(Notify::new()),
                });
                let s = self.clone();
                let merge = options.merge.clone();
                let since = prior.value.since_seq.unwrap_or(prior.seq);
                tokio::spawn(async move {
                    tokio::task::yield_now().await;
                    let result = s.collect_interrupt(since, merge).await;
                    let mut slot = s.0.interrupt.0.lock().await;
                    *slot = None;
                    tx.send_replace(Some(result.unwrap_or_else(|e| {
                        DeliverResult::reject(
                            String::new(),
                            RejectionCode::Error,
                            e.to_string(),
                            vec![],
                        )
                    })));
                });
                done
            };
            break (queued, done);
        };
        let mut r = wait(done).await?;
        let included = r
            .merged_input_ids
            .as_ref()
            .or(r.undelivered_input_ids.as_ref())
            .is_some_and(|ids| ids.contains(&id));
        if included {
            r.input_id = id;
            Ok(r)
        } else {
            Ok(DeliverResult {
                merged_input_ids: r.merged_input_ids,
                undelivered_input_ids: r.undelivered_input_ids,
                ..DeliverResult::from_control(Landed::Queued, id, queued)
            })
        }
    }
    async fn collect_interrupt(
        &self,
        since: i64,
        merge: Option<InputMerger>,
    ) -> Result<DeliverResult> {
        let mut tools = HashSet::new();
        let mut rx = self.raw_events(Some(&Cursor {
            session_id: self.id().into(),
            after_seq: since - 1,
        }))?;
        let mut ended = false;
        loop {
            while let Ok(r) = rx.try_recv() {
                if !r.is_root(self.id()) {
                    continue;
                }
                for event in r.events() {
                    match event {
                        EventBody::ToolCallStarted { call_id, .. } => {
                            tools.insert(call_id.clone());
                        }
                        EventBody::ToolCallEnded { call_id, .. } => {
                            tools.remove(call_id);
                        }
                        EventBody::TurnEnded { .. } => ended = true,
                        _ => {}
                    }
                }
            }
            if ended || tools.is_empty() || self.0.kernel.unreachable().is_some() {
                break;
            }
            let (deadline, notify) = {
                let slot = self.0.interrupt.0.lock().await;
                let batch = slot
                    .as_ref()
                    .ok_or_else(|| Error::protocol("interrupt batch disappeared"))?;
                (batch.deadline, batch.changed.clone())
            };
            tokio::select! {
                _=tokio::time::sleep_until(deadline)=>break,
                _=notify.notified()=>{},
                record=rx.recv()=>{
                    let Some(r)=record else{break};
                    if r.is_root(self.id()){
                        for e in r.events(){match e{
                            EventBody::ToolCallStarted{call_id,..}=>{tools.insert(call_id.clone());}
                            EventBody::ToolCallEnded{call_id,..}=>{tools.remove(call_id);}
                            EventBody::TurnEnded{..}=>ended=true,_=>{}
                        }}
                    }
                }
            }
        }
        if let Some(batch) = self.0.interrupt.0.lock().await.as_mut() {
            batch.collecting = true
        }
        let conversation = self.conversation();
        let mut held: Vec<_> = conversation
            .inputs
            .values()
            .filter_map(|i| {
                let a = i.attempts.last()?;
                (a.request.is_root(self.id())
                    && matches!(a.request.request(), Some(RequestBody::Queue(_)))
                    && a.state == AttemptState::Accepted)
                    .then_some((a.request.seq, i))
            })
            .collect();
        held.sort_by_key(|(seq, _)| *seq);
        let mut inputs = Vec::new();
        let mut ids = vec![];
        let mut failure = None;
        for (_, i) in held {
            let Some(id) = &i.content.input_id else {
                continue;
            };
            if i.reason != Some(DropReason::NeverSent) {
                let outcome = self.withdraw(id).await?;
                if outcome.code == Some(RejectionCode::NotQueued) {
                    continue;
                }
                if !outcome.accepted() {
                    failure = Some(outcome)
                }
            }
            ids.push(id.clone());
            inputs.push(i.content.clone());
        }
        if let Some(r) = failure {
            return Ok(DeliverResult {
                undelivered_input_ids: Some(ids),
                ..DeliverResult::from_control(Landed::Rejected, String::new(), r)
            });
        }
        if inputs.is_empty() {
            return Ok(DeliverResult::reject(
                String::new(),
                RejectionCode::NotQueued,
                "no held inputs remain",
                ids,
            ));
        }
        if !ended && self.status().value.is_running() && self.0.kernel.unreachable().is_none() {
            let abort = self.abort().await?;
            if !abort.accepted() && self.status().value.is_running() {
                return Ok(DeliverResult {
                    undelivered_input_ids: Some(ids),
                    ..DeliverResult::from_control(Landed::Rejected, String::new(), abort)
                });
            }
            self.await_idle().await?;
        }
        if let Some(ResponseBody::Rejected { code, reason, .. }) = self.0.kernel.unreachable() {
            return Ok(DeliverResult::reject(String::new(), code, reason, ids));
        }
        let mut combined = if let Some(merge) = merge {
            match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| merge(&inputs))) {
                Ok(Ok(input)) => input,
                Ok(Err(e)) => {
                    return Ok(DeliverResult::reject(
                        String::new(),
                        RejectionCode::Error,
                        e.to_string(),
                        ids,
                    ));
                }
                Err(_) => {
                    return Ok(DeliverResult::reject(
                        String::new(),
                        RejectionCode::Error,
                        "input merger panicked",
                        ids,
                    ));
                }
            }
        } else {
            Input {
                input: inputs
                    .iter()
                    .map(|i| i.input.as_str())
                    .collect::<Vec<_>>()
                    .join("\n\n"),
                images: inputs.into_iter().flat_map(|i| i.images).collect(),
                ..Default::default()
            }
        };
        combined.carries = ids.clone();
        combined.input_id = None;
        let result = self.prompt(combined).await?;
        let mut out = DeliverResult::from_control(Landed::Prompted, String::new(), result);
        if out.landed == Landed::Prompted {
            out.merged_input_ids = Some(ids)
        } else {
            out.undelivered_input_ids = Some(ids)
        }
        Ok(out)
    }
}
