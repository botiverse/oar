//! Push observers over the same incremental reducer used for offline replay.
use crate::*;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::{sync::Arc, time::Duration};
use tokio::sync::{mpsc, watch};
use tokio_util::sync::CancellationToken;

pub fn initial_status() -> StatusState {
    StatusState::default()
}
pub fn reduce_status(state: &mut StatusState, r: &RawEvent, root: Option<&str>) {
    state.observe(r, root)
}
pub fn stall_of(status: &AgentStatus, now: i64, threshold: i64) -> Option<StallInfo> {
    if !status.is_running() {
        return None;
    }
    status.stalled(now, threshold)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentView {
    pub status: AgentStatus,
    pub stall: Option<StallInfo>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SimpleState {
    Idle,
    Busy,
    Stuck,
    Error,
}
pub fn simple_state_of(view: &AgentView) -> SimpleState {
    if view.stall.is_some() {
        SimpleState::Stuck
    } else if view.status.is_running() {
        SimpleState::Busy
    } else if matches!(
        view.status.last_turn_outcome,
        Some(TurnOutcome::Failed { .. })
    ) {
        SimpleState::Error
    } else {
        SimpleState::Idle
    }
}
#[derive(Clone)]
pub struct ObserveAgentOptions {
    pub stall_after: Duration,
    pub tick: Duration,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
}
impl ObserveAgentOptions {
    pub fn new(stall_after: Duration) -> Self {
        Self {
            stall_after,
            tick: Duration::from_secs(1),
            now: Arc::new(now_ms),
        }
    }
    fn view(&self, status: AgentStatus) -> AgentView {
        let stall = stall_of(
            &status,
            (self.now)(),
            self.stall_after.as_millis().min(i64::MAX as u128) as i64,
        );
        AgentView { status, stall }
    }
}
struct Views {
    status: StatusState,
    stalled: bool,
    clients: Vec<mpsc::UnboundedSender<AgentView>>,
}
impl Views {
    fn publish(&mut self, v: AgentView) {
        self.stalled = v.stall.is_some();
        self.clients.retain(|tx| tx.send(v.clone()).is_ok())
    }
}
/// Every subscriber receives the current state, then one message per record
/// and one per change of the silence flag. Dropping the observer stops it.
pub struct AgentObserver {
    views: Arc<Mutex<Views>>,
    options: ObserveAgentOptions,
    stop: CancellationToken,
    records: Option<Subscription>,
}
impl AgentObserver {
    pub fn subscribe(&self) -> mpsc::UnboundedReceiver<AgentView> {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut state = self.views.lock();
        if !self.stop.is_cancelled() {
            let _ = tx.send(self.options.view(state.status.value()));
            state.clients.push(tx)
        }
        rx
    }
    pub fn current(&self) -> AgentView {
        self.options.view(self.views.lock().status.value())
    }
    pub fn dispose(&mut self) {
        self.stop.cancel();
        self.records.take();
        self.views.lock().clients.clear()
    }
}
impl Drop for AgentObserver {
    fn drop(&mut self) {
        self.dispose()
    }
}
pub fn observe_agent(session: &Session, options: ObserveAgentOptions) -> Result<AgentObserver> {
    if options.tick.is_zero() {
        return Err(Error::invalid("agent observer tick must be positive"));
    }
    let id = session.id().to_owned();
    let views = Arc::new(Mutex::new(Views {
        status: StatusState::default(),
        stalled: false,
        clients: vec![],
    }));
    let state = views.clone();
    let o = options.clone();
    let records = session.subscribe(Some(&session.start()), move |r| {
        let mut s = state.lock();
        s.status.observe(&r, Some(&id));
        let value = o.view(s.status.value());
        s.publish(value)
    })?;
    let stop = CancellationToken::new();
    let (state, cancel, o) = (views.clone(), stop.clone(), options.clone());
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _=cancel.cancelled()=>break,
                _=tokio::time::sleep(o.tick)=>{
                    let mut s=state.lock();
                    let value=o.view(s.status.value());
                    if s.stalled!=value.stall.is_some(){s.publish(value)}
                }
            }
        }
    });
    Ok(AgentObserver {
        views,
        options,
        stop,
        records: Some(records),
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StallReport {
    #[serde(flatten)]
    pub stall: StallInfo,
    pub last_record_kind: String,
}
pub struct StallObserver {
    _records: Subscription,
    receiver: mpsc::UnboundedReceiver<StallReport>,
    stop: CancellationToken,
}
impl Drop for StallObserver {
    fn drop(&mut self) {
        self.stop.cancel()
    }
}
impl StallObserver {
    pub async fn recv(&mut self) -> Option<StallReport> {
        self.receiver.recv().await
    }
}
fn record_kind(record: &RawEvent) -> String {
    match &record.record {
        Record::Frame { body } => body
            .events
            .last()
            .and_then(|e| serde_json::to_value(e).ok())
            .and_then(|v| v["kind"].as_str().map(|s| format!("frame:{s}")))
            .unwrap_or_else(|| "frame".into()),
        Record::Request { .. } => "request".into(),
        Record::Response { .. } => "response".into(),
    }
}
/// Fires once for each silence episode. A new record re-arms the timer.
pub fn observe_stalls(session: &Session, stall_after: Duration) -> Result<StallObserver> {
    let threshold = i64::try_from(stall_after.as_millis())
        .map_err(|_| Error::invalid("stall delay too large"))?;
    let (tx, mut rx) = watch::channel((AgentStatus::default(), String::new()));
    let id = session.id().to_owned();
    let fold = Mutex::new(StatusState::default());
    let records = session.subscribe(Some(&session.start()), move |r| {
        let mut s = fold.lock();
        s.observe(&r, Some(&id));
        tx.send_replace((s.value(), record_kind(&r)));
    })?;
    let stop = CancellationToken::new();
    let cancel = stop.clone();
    let (send, receiver) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let mut rearm = true;
        loop {
            let (status, last_record_kind) = rx.borrow_and_update().clone();
            let remaining = threshold
                .saturating_sub(now_ms().saturating_sub(status.last_event_at.unwrap_or_default()))
                .max(0);
            tokio::select! {
                biased;
                _=cancel.cancelled()=>break,
                result=rx.changed()=>{if result.is_err(){break}rearm=true},
                _=tokio::time::sleep(Duration::from_millis(remaining as u64)),if rearm&&status.is_running()=>{
                    if let Some(stall)=stall_of(&status,now_ms(),threshold){
                        if send.send(StallReport{stall,last_record_kind}).is_err(){break}
                        rearm=false;
                    }
                }
            }
        }
    });
    Ok(StallObserver {
        _records: records,
        receiver,
        stop,
    })
}

fn observe_state<T: Clone + Send + 'static>(
    session: &Session,
    cursor: Option<&Cursor>,
    value: T,
    mutator: impl Fn(&mut T, &RawEvent) + Send + Sync + 'static,
    observer: impl Fn(T) + Send + Sync + 'static,
) -> Result<Subscription> {
    let after = cursor.cloned().unwrap_or_else(|| session.cursor());
    if after.session_id != session.id() {
        return Err(Error::CursorMismatch {
            expected: session.id().into(),
            actual: after.session_id,
        });
    }
    let initial = cursor.is_none();
    let state = Mutex::new(value);
    session.subscribe(Some(&session.start()), move |r| {
        let mut state = state.lock();
        mutator(&mut state, &r);
        if r.seq > after.after_seq || initial && r.seq == after.after_seq {
            let snapshot = state.clone();
            drop(state);
            observer(snapshot)
        }
    })
}
pub fn observe_session_view(
    session: &Session,
    cursor: Option<&Cursor>,
    observer: impl Fn(SessionView) + Send + Sync + 'static,
) -> Result<Subscription> {
    let id = session.id().to_string();
    observe_state(
        session,
        cursor,
        initial_session_view(Some(session.id())),
        move |v, r| v.observe(r, &id),
        observer,
    )
}
pub fn observe_conversation(
    session: &Session,
    cursor: Option<&Cursor>,
    observer: impl Fn(ConversationState) + Send + Sync + 'static,
) -> Result<Subscription> {
    observe_state(
        session,
        cursor,
        ConversationState::default(),
        |v, r| v.observe(r, ""),
        observer,
    )
}
