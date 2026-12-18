use super::*;

type Observer<T> = Arc<dyn Fn(&T) + Send + Sync>;
#[derive(Default)]
struct State {
    agents: IndexMap<String, Subagent>,
    tasks: TaskMap,
    reserved: HashMap<String, usize>,
    unread: VecDeque<SubagentReport>,
    observers: IndexMap<String, Observer<SubagentTaskEvent>>,
    handlers: IndexMap<String, Observer<SubagentReport>>,
}
pub(super) struct Crew {
    options: SubagentsOptions,
    pub(super) slots: Arc<Semaphore>,
    state: Mutex<State>,
    closed: AtomicBool,
    opening: tokio::sync::RwLock<()>,
    wake: watch::Sender<u64>,
}
impl Crew {
    pub(super) fn wake(&self) {
        self.wake
            .send_modify(|counter| *counter = counter.wrapping_add(1))
    }
    pub(super) fn task(&self, event: EventBody) {
        let at = now_ms();
        let observers = {
            let mut state = self.state.lock();
            let r = RawEvent {
                envelope: RecordEnvelope {
                    agent_path: vec![],
                    session_id: String::new(),
                    span_id: None,
                    received_at: at,
                    seq: 0,
                },
                record: Record::Frame {
                    body: FrameBody::new("task", serde_json::Value::Null, vec![]),
                },
            };
            apply_task_event(&mut state.tasks, &event, &r);
            state.observers.values().cloned().collect::<Vec<_>>()
        };
        let ev = SubagentTaskEvent { event, at };
        for f in observers {
            let _ = std::panic::catch_unwind(AssertUnwindSafe(|| f(&ev)));
        }
    }
    pub(super) fn received(&self, report: SubagentReport) {
        let handlers = {
            let state = self.state.lock();
            if state.reserved.contains_key(&report.id) {
                Vec::new()
            } else {
                state.handlers.values().cloned().collect::<Vec<_>>()
            }
        };
        let mut handled = false;
        for handler in handlers {
            handled |= std::panic::catch_unwind(AssertUnwindSafe(|| handler(&report))).is_ok()
        }
        if !handled {
            self.state.lock().unread.push_back(report);
            self.wake()
        }
    }
    fn id_for(state: &State, spawn: &SpawnOptions) -> String {
        let base = spawn.name.as_deref().unwrap_or(&spawn.runtime);
        if spawn.name.is_some() && !state.agents.contains_key(base) {
            return base.into();
        }
        (1usize..)
            .map(|n| format!("{base}-{n}"))
            .find(|id| !state.agents.contains_key(id))
            .expect("available ordinal")
    }
    pub(super) fn closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }
}
/// Dropping this guard removes only its own report or task listener.
#[must_use]
pub struct AgentSubscription {
    crew: Weak<Crew>,
    id: String,
}
impl Drop for AgentSubscription {
    fn drop(&mut self) {
        if let Some(crew) = self.crew.upgrade() {
            let mut state = crew.state.lock();
            state.handlers.shift_remove(&self.id);
            state.observers.shift_remove(&self.id);
        }
    }
}
struct Reservation<'a> {
    crew: &'a Crew,
    id: &'a str,
}
impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        let mut state = self.crew.state.lock();
        if let Some(count) = state.reserved.get_mut(self.id) {
            *count -= 1;
            if *count == 0 {
                state.reserved.remove(self.id);
            }
        }
        drop(state);
        self.crew.wake()
    }
}
#[derive(Clone)]
pub struct Subagents(Arc<Crew>);
pub fn create_subagents(options: SubagentsOptions) -> Subagents {
    Subagents(Arc::new(Crew {
        slots: Arc::new(Semaphore::new(
            options.max_running.min(Semaphore::MAX_PERMITS),
        )),
        options,
        state: Mutex::default(),
        closed: AtomicBool::new(false),
        opening: Default::default(),
        wake: watch::channel(0).0,
    }))
}
impl Subagents {
    pub fn registry(&self) -> &RuntimeRegistry {
        &self.0.options.runtimes
    }
    pub fn get(&self, id: &str) -> Option<Subagent> {
        self.0.state.lock().agents.get(id).cloned()
    }
    pub fn list(&self) -> Vec<SubagentInfo> {
        self.0
            .state
            .lock()
            .agents
            .values()
            .map(Subagent::info)
            .collect()
    }
    pub fn tasks(&self) -> Vec<TaskView> {
        self.0.state.lock().tasks.values().cloned().collect()
    }
    pub fn unread(&self) -> Vec<SubagentReport> {
        self.0.state.lock().unread.iter().cloned().collect()
    }
    pub fn on_task(
        &self,
        f: impl Fn(&SubagentTaskEvent) + Send + Sync + 'static,
    ) -> AgentSubscription {
        let id = new_id();
        self.0
            .state
            .lock()
            .observers
            .insert(id.clone(), Arc::new(f));
        AgentSubscription {
            crew: Arc::downgrade(&self.0),
            id,
        }
    }
    pub fn on_report(
        &self,
        f: impl Fn(&SubagentReport) + Send + Sync + 'static,
    ) -> AgentSubscription {
        let id = new_id();
        self.0.state.lock().handlers.insert(id.clone(), Arc::new(f));
        AgentSubscription {
            crew: Arc::downgrade(&self.0),
            id,
        }
    }
    pub async fn spawn(&self, spawn: SpawnOptions) -> SpawnResult {
        use SpawnRefusalCode::*;
        let crew = &self.0;
        let opts = &crew.options;
        let _pending = crew.opening.read().await;
        if crew.closed() {
            return SpawnResult::refused(Closed, "the subagents are closed");
        }
        let Some(runtime) = self.registry().get(&spawn.runtime) else {
            return SpawnResult::refused(
                UnknownRuntime,
                format!("unknown runtime: {}", spawn.runtime),
            );
        };
        if let Some(why) = runtime.refused_session_options.get("env") {
            return SpawnResult::refused(
                OpenFailed,
                format!("{} cannot be a subagent: {why}", spawn.runtime),
            );
        }
        let depth = std::env::var(SUBAGENT_DEPTH_ENV)
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
            .unwrap_or(0);
        if depth >= opts.max_depth {
            return SpawnResult::refused(
                DepthLimit,
                format!("subagents nest at most {} deep", opts.max_depth),
            );
        }
        let Ok(slot) = crew.slots.clone().try_acquire_owned() else {
            return SpawnResult::refused(
                RunningLimit,
                format!("{} subagents are already running", opts.max_running),
            );
        };
        let mut o = SessionOptions::new(spawn.cwd.as_ref().unwrap_or(&opts.cwd));
        o.env = opts.env.clone();
        o.env.extend(spawn.env.clone());
        o.env
            .insert(SUBAGENT_DEPTH_ENV.into(), Some((depth + 1).to_string()));
        o.model = spawn.model.clone();
        o.resume = spawn.resume.clone();
        o.effort = spawn.effort.clone();
        o.service_tier = spawn.service_tier.clone();
        let installation = match runtime
            .probe(&ProbeOptions {
                env: o.env.clone(),
                ..Default::default()
            })
            .await
        {
            Ok(v @ Installation::Available { .. }) => v,
            Ok(Installation::NotFound) => {
                return SpawnResult::refused(
                    NotInstalled,
                    format!("{} is not installed", runtime.id),
                );
            }
            Ok(Installation::Unsupported { reason, .. }) => {
                return SpawnResult::refused(NotInstalled, reason);
            }
            Err(e) => return SpawnResult::refused(NotInstalled, e.to_string()),
        };
        if crew.closed() {
            return SpawnResult::refused(
                Closed,
                "the subagents were closed during installation discovery",
            );
        }
        let session = match runtime.session(&installation, o.clone()).await {
            Ok(s) => s,
            Err(e) => return SpawnResult::refused(OpenFailed, e.to_string()),
        };
        let log = opts.log_dir.as_ref().map(|dir| {
            let base = format!(
                "{}-{}",
                spawn.name.as_ref().unwrap_or(&runtime.id),
                session.id()
            );
            let valid: String = base
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                        c
                    } else {
                        '_'
                    }
                })
                .collect();
            dir.join(format!("{valid}.jsonl"))
        });
        let logging = if let Some(path) = &log {
            match child::attach_log(&session, path, &runtime.id, &o) {
                Ok(subscription) => Some(subscription),
                Err(e) => {
                    let _ = session.dispose().await;
                    return SpawnResult::refused(OpenFailed, format!("cannot write the log: {e}"));
                }
            }
        } else {
            None
        };
        if crew.closed() {
            let _ = session.dispose().await;
            return SpawnResult::refused(Closed, "the subagents were closed while this one opened");
        }
        let agent = {
            let mut state = crew.state.lock();
            let id = Crew::id_for(&state, &spawn);
            let a = Subagent::new(
                Arc::downgrade(crew),
                SubagentInfo {
                    id: id.clone(),
                    name: spawn.name.clone(),
                    runtime: runtime.id.clone(),
                    session_id: session.id().to_owned(),
                    log,
                    state: SubagentState::Idle,
                    turns: 0,
                },
                session,
                slot,
                logging,
            );
            state.agents.insert(id, a.clone());
            a
        };
        let description = spawn.name.unwrap_or_else(|| {
            spawn
                .task
                .split('\n')
                .next()
                .unwrap_or_default()
                .chars()
                .take(120)
                .collect()
        });
        crew.task(EventBody::TaskStarted {
            task_id: agent.id.clone(),
            task_type: TaskType::Agent,
            native_type: Some("oar-subagent".into()),
            description: Some(description),
            tool_call_id: None,
            child_session_id: Some(agent.session.id().into()),
            model: None,
            background: Some(true),
            ambient: None,
        });
        let failure = match agent.session.prompt(spawn.task).await {
            Ok(reply) if reply.accepted() => None,
            Ok(reply) => Some(reply.reason.unwrap_or_default()),
            Err(e) => Some(e.to_string()),
        };
        if let Some(reason) = failure {
            let _ = agent.close().await;
            crew.state.lock().agents.shift_remove(&agent.id);
            return SpawnResult::refused(Rejected, reason);
        }
        SpawnResult::Spawned { agent }
    }
    pub async fn wait(&self, options: WaitOptions) -> Result<Vec<SubagentReport>> {
        let duration = options.timeout.unwrap_or(Duration::from_secs(30));
        if duration.as_millis() > i32::MAX as u128 {
            return Err(Error::invalid("wait timeout exceeds timer range"));
        }
        let deadline = tokio::time::Instant::now() + duration;
        let cancel = options.signal.unwrap_or_default();
        let mut wake = self.0.wake.subscribe();
        loop {
            if cancel.is_cancelled() {
                return Ok(vec![]);
            }
            let mut reports = vec![];
            {
                let mut state = self.0.state.lock();
                let State {
                    unread, reserved, ..
                } = &mut *state;
                unread.retain(|r| {
                    let take = options
                        .ids
                        .as_ref()
                        .map_or_else(|| !reserved.contains_key(&r.id), |ids| ids.contains(&r.id));
                    if take {
                        reports.push(r.clone())
                    }
                    !take
                })
            }
            if !reports.is_empty() || self.0.closed() || tokio::time::Instant::now() >= deadline {
                return Ok(reports);
            }
            tokio::select! {
                _=wake.changed()=>{},
                _=cancel.cancelled()=>return Ok(vec![]),
                _=tokio::time::sleep_until(deadline)=>return Ok(vec![])
            }
        }
    }
    pub async fn next(
        &self,
        id: &str,
        signal: Option<CancellationToken>,
    ) -> Option<SubagentReport> {
        let cancel = signal.unwrap_or_default();
        let mut wake = self.0.wake.subscribe();
        *self.0.state.lock().reserved.entry(id.into()).or_default() += 1;
        let _reservation = Reservation { crew: &self.0, id };
        loop {
            if cancel.is_cancelled() {
                return None;
            }
            {
                let mut state = self.0.state.lock();
                if let Some(i) = state.unread.iter().position(|r| r.id == id) {
                    return state.unread.remove(i);
                }
                if self.0.closed() || state.agents.get(id)?.info().state == SubagentState::Closed {
                    return None;
                }
            }
            tokio::select! {_=wake.changed()=>{},_=cancel.cancelled()=>return None}
        }
    }
    pub async fn close(&self) -> Result<()> {
        self.0.closed.store(true, Ordering::Release);
        self.0.wake();
        let _guard = self.0.opening.write().await;
        let agents = self
            .0
            .state
            .lock()
            .agents
            .values()
            .cloned()
            .collect::<Vec<_>>();
        let results = futures_util::future::join_all(agents.iter().map(Subagent::close)).await;
        self.0.wake();
        results.into_iter().collect()
    }
}
