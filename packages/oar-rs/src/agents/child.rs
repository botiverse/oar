use super::crew::Crew;
use super::*;
use std::path::Path;

struct State {
    state: SubagentState,
    turns: u64,
    text: String,
    last: Option<TaskStatus>,
    closing: bool,
    readers: Vec<oneshot::Sender<SubagentReport>>,
    slot: Option<OwnedSemaphorePermit>,
}
struct Child {
    crew: Weak<Crew>,
    info: SubagentInfo,
    state: Mutex<State>,
    observing: Mutex<Option<Subscription>>,
    _logging: Option<Subscription>,
    close_gate: tokio::sync::Mutex<()>,
}
#[derive(Clone)]
pub struct Subagent {
    pub id: String,
    pub runtime: String,
    pub name: Option<String>,
    pub session: Session,
    inner: Arc<Child>,
}
impl std::fmt::Debug for Subagent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.info().fmt(f)
    }
}
impl Child {
    fn updated(&self, status: TaskStatus) {
        if let Some(crew) = self.crew.upgrade() {
            crew.task(EventBody::TaskUpdated {
                task_id: self.info.id.clone(),
                status: Some(status),
                description: None,
                background: None,
                error: None,
            })
        }
    }
    fn ended(&self, outcome: TurnOutcome, at: i64) {
        let (task, last) = match outcome {
            TurnOutcome::Completed { .. } => (TaskEndStatus::Completed, TaskStatus::Completed),
            TurnOutcome::Aborted => (TaskEndStatus::Stopped, TaskStatus::Stopped),
            TurnOutcome::Failed { .. } => (TaskEndStatus::Failed, TaskStatus::Failed),
        };
        let report = {
            let mut s = self.state.lock();
            if s.state == SubagentState::Closed {
                return;
            }
            s.turns += 1;
            s.state = SubagentState::Idle;
            s.slot = None;
            s.last = Some(last);
            let report = SubagentReport {
                id: self.info.id.clone(),
                name: self.info.name.clone(),
                runtime: self.info.runtime.clone(),
                session_id: self.info.session_id.clone(),
                turn: s.turns,
                outcome,
                text: std::mem::take(&mut s.text),
                log: self.info.log.clone(),
                ended_at: at,
            };
            for waiter in s.readers.drain(..) {
                let _ = waiter.send(report.clone());
            }
            report
        };
        if let Some(crew) = self.crew.upgrade() {
            let summary =
                (!report.text.is_empty()).then(|| report.text.chars().take(200).collect());
            crew.received(report);
            crew.task(EventBody::TaskEnded {
                task_id: self.info.id.clone(),
                status: task,
                summary,
                output: None,
                output_file: self.info.log.as_ref().map(|p| p.display().to_string()),
            });
        }
    }
    fn shut(&self) {
        {
            let mut s = self.state.lock();
            s.slot = None;
            s.state = SubagentState::Closed;
            s.readers.clear()
        }
        self.observing.lock().take();
        if let Some(crew) = self.crew.upgrade() {
            crew.wake()
        }
    }
    fn observe(&self, e: Event, status: &AgentStatus) {
        if !e.agent_path.is_empty() || e.session_id != self.info.session_id {
            return;
        }
        let (state, closing) = {
            let s = self.state.lock();
            (s.state, s.closing)
        };
        if state == SubagentState::Closed {
            return;
        }
        match e.body {
            EventBody::TurnEnded { outcome, .. } => self.ended(outcome, e.envelope.received_at),
            EventBody::Exited { code, .. } => {
                if closing {
                    return;
                }
                if state == SubagentState::Running {
                    let code = code.map_or_else(|| "null".into(), |v| v.to_string());
                    self.ended(
                        TurnOutcome::failed(
                            FailureClass::RuntimeExited,
                            format!("the runtime exited ({code})"),
                        ),
                        e.envelope.received_at,
                    )
                }
                self.shut();
            }
            EventBody::Released { .. } => {
                if state == SubagentState::Running {
                    self.ended(
                        status
                            .last_turn_outcome
                            .clone()
                            .unwrap_or(TurnOutcome::Aborted),
                        e.received_at,
                    )
                }
                self.shut()
            }
            EventBody::ControlRejected { .. } => {
                if state == SubagentState::Running && !status.is_running() {
                    let last = {
                        let mut s = self.state.lock();
                        s.state = SubagentState::Idle;
                        s.slot = None;
                        s.last
                    };
                    self.updated(last.unwrap_or(TaskStatus::Pending))
                }
            }
            _ => {
                let running = state == SubagentState::Idle && !closing && status.is_running();
                {
                    let mut s = self.state.lock();
                    if running {
                        s.state = SubagentState::Running;
                        if s.slot.is_none() {
                            s.slot = self
                                .crew
                                .upgrade()
                                .and_then(|c| c.slots.clone().try_acquire_owned().ok())
                        }
                    }
                    if let EventBody::TextDelta { text, .. } = e.body {
                        s.text.push_str(&text)
                    }
                }
                if running {
                    self.updated(TaskStatus::Running)
                }
            }
        }
    }
}
impl Subagent {
    pub(super) fn new(
        crew: Weak<Crew>,
        info: SubagentInfo,
        session: Session,
        slot: OwnedSemaphorePermit,
        logging: Option<Subscription>,
    ) -> Self {
        let inner = Arc::new(Child {
            crew,
            info: info.clone(),
            state: Mutex::new(State {
                state: SubagentState::Idle,
                turns: 0,
                text: String::new(),
                last: None,
                closing: false,
                readers: vec![],
                slot: Some(slot),
            }),
            observing: Mutex::default(),
            _logging: logging,
            close_gate: Default::default(),
        });
        let weak = Arc::downgrade(&inner);
        let reader = Mutex::new(EventsReader::default());
        let status = Mutex::new(StatusState::default());
        *inner.observing.lock() = Some(
            session
                .subscribe(None, move |r| {
                    let Some(child) = weak.upgrade() else { return };
                    if !r.is_root(&child.info.session_id) {
                        return;
                    }
                    let latest = {
                        let mut s = status.lock();
                        s.observe(&r, Some(&child.info.session_id));
                        s.value()
                    };
                    let events = reader.lock().read(&r);
                    for event in events {
                        child.observe(event, &latest)
                    }
                })
                .expect("live subagent observation"),
        );
        Self {
            id: info.id,
            name: info.name,
            runtime: info.runtime,
            session,
            inner,
        }
    }
    pub fn info(&self) -> SubagentInfo {
        let s = self.inner.state.lock();
        SubagentInfo {
            state: s.state,
            turns: s.turns,
            ..self.inner.info.clone()
        }
    }
    /// Observe the next completed turn without taking it from the unread queue.
    pub async fn next_report(&self) -> Option<SubagentReport> {
        let (tx, rx) = oneshot::channel();
        {
            let mut s = self.inner.state.lock();
            if s.state == SubagentState::Closed {
                return None;
            }
            s.readers.retain(|v| !v.is_closed());
            s.readers.push(tx)
        }
        rx.await.ok()
    }
    pub async fn interrupt(&self) -> Result<ControlOutcome> {
        self.session.abort().await
    }
    pub async fn send(&self, message: impl Into<String>, mode: SendMode) -> Result<SendResult> {
        let message = message.into();
        let idle = !self.session.status().value.is_running();
        {
            let mut s = self.inner.state.lock();
            let closed = || SendResult::rejected("closed", format!("{} is closed", self.id));
            let Some(crew) = self.inner.crew.upgrade() else {
                return Ok(closed());
            };
            if s.closing || s.state == SubagentState::Closed || crew.closed() {
                return Ok(closed());
            }
            if idle && mode != SendMode::Steer && s.slot.is_none() {
                let Ok(slot) = crew.slots.clone().try_acquire_owned() else {
                    return Ok(SendResult::rejected(
                        "running_limit",
                        "the running limit is reached",
                    ));
                };
                s.slot = Some(slot)
            }
        }
        let reply = async {
            match mode {
                SendMode::Steer => Ok(SendResult::control(
                    self.session.steer(message).await?,
                    Landed::Steered,
                )),
                SendMode::Queue => Ok(SendResult::control(
                    self.session.queue(message).await?,
                    Landed::Queued,
                )),
                SendMode::Followup => {
                    if idle {
                        let r = self.session.prompt(message.clone()).await?;
                        if r.code != Some(RejectionCode::Busy) {
                            return Ok(SendResult::control(r, Landed::Prompted));
                        }
                    }
                    let r = self.session.steer_or_queue(message).await?;
                    Ok(if r.landed == Landed::Rejected {
                        SendResult::rejected(
                            r.code.map_or("unknown", RejectionCode::as_str),
                            r.reason.unwrap_or_default(),
                        )
                    } else {
                        SendResult::Accepted { landed: r.landed }
                    })
                }
            }
        }
        .await;
        if !matches!(reply, Ok(SendResult::Accepted { .. })) {
            let mut s = self.inner.state.lock();
            if s.state == SubagentState::Idle {
                s.slot = None
            }
        }
        reply
    }
    pub async fn close(&self) -> Result<()> {
        let _guard = self.inner.close_gate.lock().await;
        let open = {
            let mut s = self.inner.state.lock();
            if s.state == SubagentState::Closed {
                return Ok(());
            }
            s.closing = true;
            (s.state == SubagentState::Running).then_some(s.turns)
        };
        let result = self.session.dispose().await;
        if open == Some(self.inner.state.lock().turns) {
            self.inner.ended(TurnOutcome::Aborted, now_ms())
        }
        self.inner.shut();
        result
    }
}
pub(super) fn attach_log(
    s: &Session,
    path: &Path,
    runtime: &str,
    o: &SessionOptions,
) -> Result<Subscription> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?
    }
    let mut header = VoyageHeader::new(runtime, s.id(), o);
    header.recorder = "oar-subagents".into();
    let writer = Mutex::new(open_voyage(path, header)?);
    let id = s.id().to_owned();
    let dispose = Mutex::new(None::<String>);
    let error = Arc::new(Mutex::new(None));
    let failure = error.clone();
    let sub = s.subscribe(Some(&s.start()), move |r| {
        let mut writer = writer.lock();
        if let Err(e) = writer.record(&r) {
            *failure.lock() = Some(e);
            let _ = writer.end("write_failed");
            return;
        }
        if !r.is_root(&id) {
            return;
        }
        let end = match &r.record {
            Record::Request {
                id,
                body: RequestBody::Dispose,
                ..
            } => {
                *dispose.lock() = Some(id.clone());
                None
            }
            Record::Response {
                body: ResponseBody::Exited { .. },
                ..
            } => Some("exited"),
            Record::Response {
                body: ResponseBody::Released { .. },
                ..
            } => Some("released"),
            Record::Response {
                request_id,
                body: ResponseBody::Accepted { .. },
            } if dispose.lock().as_ref() == Some(request_id) => Some("disposed"),
            _ => None,
        };
        if let Some(reason) = end {
            let _ = writer.end(reason);
        }
    })?;
    if let Some(e) = error.lock().take() {
        return Err(e);
    }
    Ok(sub)
}
