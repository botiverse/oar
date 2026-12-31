//! Runtime-author interface. All adapters publish through one ordered log.
//! Reentrant callbacks run outside the log lock. An observer owns a FIFO so
//! that replay, concurrent producers and nested emissions have one order.
use crate::*;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{Arc, Weak},
};
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};
use uuid::Uuid;

pub fn new_id() -> String {
    Uuid::new_v4().to_string()
}
pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Debug, Clone, Default)]
pub struct RecordAt {
    pub session_id: Option<String>,
    pub agent_path: Vec<String>,
    pub span_id: Option<String>,
    pub received_at: Option<i64>,
}
impl RecordAt {
    pub fn span(span: impl Into<String>) -> Self {
        Self {
            span_id: Some(span.into()),
            ..Default::default()
        }
    }
    pub fn at(r: &RawEvent) -> Self {
        Self {
            session_id: Some(r.session_id.clone()),
            agent_path: r.agent_path.clone(),
            span_id: r.span_id.clone(),
            received_at: None,
        }
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Decision {
    Accepted,
    Rejected,
}
#[serde_with::skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlOutcome {
    pub kind: Decision,
    pub request_id: String,
    pub seq: i64,
    pub request: RecordRef,
    pub response: RecordRef,
    pub code: Option<RejectionCode>,
    pub reason: Option<String>,
    pub failure: Option<FailureClass>,
}
impl ControlOutcome {
    pub fn from_records(request: RecordRef, response: RecordRef) -> Self {
        let rejection = match response.response() {
            Some(ResponseBody::Rejected {
                code,
                reason,
                failure,
                ..
            }) => Some((*code, reason.clone(), *failure)),
            Some(ResponseBody::Exited { .. }) => {
                Some((RejectionCode::RuntimeExited, "runtime exited".into(), None))
            }
            Some(ResponseBody::Released { .. }) => Some((
                RejectionCode::SessionReleased,
                "session released; native work may continue".into(),
                None,
            )),
            _ => None,
        };
        let (kind, code, reason, failure) = if let Some((c, r, f)) = rejection {
            (Decision::Rejected, Some(c), Some(r), f)
        } else {
            (Decision::Accepted, None, None, None)
        };
        Self {
            kind,
            seq: request.seq,
            request_id: request.request_id().unwrap_or_default().into(),
            request,
            response,
            code,
            reason,
            failure,
        }
    }
    pub fn accepted(&self) -> bool {
        self.kind == Decision::Accepted
    }
    pub fn ensure_accepted(&self) -> Result<()> {
        if let Some(code) = self.code {
            return Err(Error::Rejected {
                code,
                reason: self.reason.clone().unwrap_or_default(),
            });
        }
        Ok(())
    }
    pub fn input_id(&self) -> Option<&str> {
        self.request.request()?.input()?.input_id.as_deref()
    }
}

struct Buffer {
    queued: VecDeque<RecordRef>,
    draining: bool,
    closed: bool,
}
struct Listener {
    after: i64,
    callback: Box<dyn Fn(RecordRef) + Send + Sync>,
    buffer: Mutex<Buffer>,
}
impl Listener {
    fn offer(&self, r: &RecordRef) -> bool {
        if r.seq <= self.after {
            return false;
        }
        let mut b = self.buffer.lock();
        if b.closed {
            return false;
        }
        b.queued.push_back(r.clone());
        !std::mem::replace(&mut b.draining, true)
    }
    fn drain(&self) {
        loop {
            let r = {
                let mut b = self.buffer.lock();
                match b.queued.pop_front() {
                    Some(r) => r,
                    None => {
                        b.draining = false;
                        return;
                    }
                }
            };
            let _ = catch_unwind(AssertUnwindSafe(|| (self.callback)(r)));
        }
    }
}
/// Unsubscribes when dropped. Callback panics are isolated from the driver.
#[must_use = "dropping the subscription unsubscribes immediately"]
pub struct Subscription {
    listener: Arc<Listener>,
}
impl Drop for Subscription {
    fn drop(&mut self) {
        let mut b = self.listener.buffer.lock();
        b.closed = true;
        b.queued.clear()
    }
}
struct Channel {
    after: i64,
    tx: UnboundedSender<RecordRef>,
}
struct Retention {
    limit: usize,
    held: usize,
    sizes: VecDeque<(usize, usize)>,
}
fn is_tool(e: &EventBody) -> bool {
    matches!(
        e,
        EventBody::ToolCallStarted { .. }
            | EventBody::ToolCallInput { .. }
            | EventBody::ToolCallInputDelta { .. }
            | EventBody::ToolCallEnded { .. }
            | EventBody::ToolCallProgress { .. }
    )
}
impl Retention {
    fn apply(&mut self, log: &mut [RecordRef]) {
        let Some(last) = log.last() else { return };
        let Record::Frame { body } = &last.record else {
            return;
        };
        let tools: Vec<_> = body.events.iter().filter(|e| is_tool(e)).collect();
        let size = serde_json::to_vec(&body.native).map_or(0, |v| v.len())
            + if tools.is_empty() {
                0
            } else {
                serde_json::to_vec(&tools).map_or(0, |v| v.len())
            };
        self.held = self.held.saturating_add(size);
        self.sizes.push_back((log.len() - 1, size));
        while self.held > self.limit && self.sizes.len() > 1 {
            let Some((index, size)) = self.sizes.pop_front() else {
                break;
            };
            self.held -= size;
            let Record::Frame { body } = &mut Arc::make_mut(&mut log[index]).record else {
                continue;
            };
            body.elided = true;
            body.native = serde_json::Value::Null;
            for e in &mut body.events {
                match e {
                    EventBody::ToolCallStarted { input, .. } => *input = None,
                    EventBody::ToolCallProgress {
                        output,
                        output_delta,
                        ..
                    } => {
                        *output = None;
                        *output_delta = None
                    }
                    EventBody::ToolCallEnded {
                        content, output, ..
                    } => {
                        *content = None;
                        *output = None
                    }
                    EventBody::ToolCallInput { input, .. } => *input = String::new(),
                    EventBody::ToolCallInputDelta { delta, .. } => *delta = String::new(),
                    _ => {}
                }
            }
        }
    }
}
#[derive(Default)]
struct State {
    log: Vec<RecordRef>,
    status: StatusState,
    graph: SessionGraph,
    channels: Vec<Channel>,
    listeners: Vec<Weak<Listener>>,
    retention: Option<Retention>,
    exited: bool,
    pending_exit: Option<tokio_util::sync::CancellationToken>,
    released: bool,
    // A failed close can be retried, but controls must stay blocked between attempts.
    disposed: bool,
    pending_dispose: Option<String>,
    configuring: Option<String>,
    placement: Option<SessionPlacement>,
}
impl State {
    fn blocked(&self) -> Option<ResponseBody> {
        if self.exited {
            Some(ResponseBody::rejected(
                RejectionCode::RuntimeExited,
                "runtime exited",
            ))
        } else if self.disposed {
            Some(ResponseBody::rejected(
                RejectionCode::Disposed,
                "session disposed",
            ))
        } else if self.released {
            Some(ResponseBody::rejected(
                RejectionCode::SessionReleased,
                "session released; its runtime process may still be running",
            ))
        } else {
            None
        }
    }
    fn commit(&mut self, id: &str, r: &RecordRef, ready: &mut Vec<Arc<Listener>>) {
        if r.is_root(id) {
            if let Record::Response { request_id, .. } = &r.record {
                if self.pending_dispose.as_ref() == Some(request_id) {
                    self.pending_dispose = None;
                }
                if self.configuring.as_ref() == Some(request_id) {
                    self.configuring = None;
                }
            }
            match &r.record {
                Record::Response {
                    body: ResponseBody::Exited { .. },
                    ..
                } => {
                    self.exited = true;
                    if let Some(done) = self.pending_exit.take() {
                        done.cancel();
                    }
                }
                Record::Response {
                    body: ResponseBody::Released { .. },
                    ..
                } => self.released = true,
                Record::Response {
                    body: ResponseBody::Opened { placement },
                    ..
                } => self.placement = Some(*placement),
                Record::Request {
                    id,
                    direction: RequestDirection::ToRuntime,
                    body: RequestBody::Dispose,
                } => {
                    self.disposed = true;
                    self.pending_dispose = Some(id.clone());
                }
                _ => {}
            }
        }
        self.graph.observe(r);
        self.status.observe(r, Some(id));
        self.log.push(r.clone());
        self.channels.retain(|ch| {
            !ch.tx.is_closed() && (r.seq <= ch.after || ch.tx.send(r.clone()).is_ok())
        });
        self.listeners.retain(|weak| {
            if let Some(l) = weak.upgrade() {
                if l.offer(r) {
                    ready.push(l)
                }
                true
            } else {
                false
            }
        });
        if let Some(retention) = &mut self.retention {
            retention.apply(&mut self.log)
        }
    }
}
struct Inner {
    id: String,
    state: Mutex<State>,
    redactor: Redactor,
}
#[derive(Clone)]
pub struct SessionKernel(Arc<Inner>);
impl Default for SessionKernel {
    fn default() -> Self {
        Self::new(new_id())
    }
}
impl SessionKernel {
    pub fn new(id: impl Into<String>) -> Self {
        Self::build(id.into(), Redactor::default(), None)
    }
    pub fn configured(id: impl Into<String>, options: &SessionOptions) -> Result<Self> {
        options.validate()?;
        Ok(Self::build(
            id.into(),
            Redactor::from_options(options),
            options.retained_bytes,
        ))
    }
    pub(crate) fn build(id: String, redactor: Redactor, limit: Option<usize>) -> Self {
        let mut state = State {
            retention: limit.map(|limit| Retention {
                limit,
                held: 0,
                sizes: VecDeque::new(),
            }),
            ..State::default()
        };
        state.graph.node(&id);
        Self(Arc::new(Inner {
            id,
            state: Mutex::new(state),
            redactor,
        }))
    }
    pub fn id(&self) -> &str {
        &self.0.id
    }
    pub fn redactor(&self) -> &Redactor {
        &self.0.redactor
    }
    pub fn records(&self) -> Vec<RecordRef> {
        self.0.state.lock().log.clone()
    }
    pub fn graph(&self) -> SessionGraph {
        self.0.state.lock().graph.clone()
    }
    pub fn status(&self) -> QueryResult<AgentStatus> {
        self.0.state.lock().status.query()
    }
    pub fn placement(&self) -> Option<SessionPlacement> {
        self.0.state.lock().placement
    }
    // Stdout can close before the child exits. A pending reply may also keep
    // the exit queued after the reader finishes. Wait for the log commit.
    pub(crate) fn output_closed(&self) {
        let mut state = self.0.state.lock();
        if !state.exited {
            state.pending_exit.get_or_insert_default();
        }
    }
    pub(crate) async fn sync_exit(&self) {
        let pending = self.0.state.lock().pending_exit.clone();
        if let Some(done) = pending {
            done.cancelled().await;
        }
    }
    pub fn unreachable(&self) -> Option<ResponseBody> {
        self.0.state.lock().blocked()
    }
    pub fn cursor(&self) -> Cursor {
        Cursor {
            session_id: self.id().into(),
            after_seq: self.0.state.lock().log.len() as i64 - 1,
        }
    }
    pub fn start(&self) -> Cursor {
        Cursor::start(self.id())
    }
    pub fn validate_cursor(&self, cursor: &Cursor) -> Result<()> {
        if cursor.session_id != self.id() {
            return Err(Error::CursorMismatch {
                expected: self.id().into(),
                actual: cursor.session_id.clone(),
            });
        }
        Ok(())
    }
    pub fn raw_events(&self, cursor: Option<&Cursor>) -> Result<UnboundedReceiver<RecordRef>> {
        let (rx, _) = self.channel(cursor, false)?;
        Ok(rx)
    }
    fn channel(
        &self,
        cursor: Option<&Cursor>,
        prefix: bool,
    ) -> Result<(UnboundedReceiver<RecordRef>, i64)> {
        if let Some(c) = cursor {
            self.validate_cursor(c)?
        }
        let (tx, rx) = mpsc::unbounded_channel();
        let mut state = self.0.state.lock();
        let after = cursor.map_or(state.log.len() as i64 - 1, |c| c.after_seq);
        let from = if prefix {
            0
        } else {
            after.saturating_add(1).max(0) as usize
        };
        for r in state.log.iter().skip(from) {
            if !prefix
                || r.seq > after
                || matches!(r.record, Record::Request { .. } | Record::Response { .. })
            {
                let _ = tx.send(r.clone());
            }
        }
        state.channels.retain(|c| !c.tx.is_closed());
        state.channels.push(Channel {
            after: if prefix { -1 } else { after },
            tx,
        });
        Ok((rx, after))
    }
    pub fn events(&self, cursor: Option<&Cursor>) -> Result<EventStream> {
        let (rx, after) = self.channel(cursor, true)?;
        Ok(EventStream::new(rx, after))
    }
    pub fn subscribe<F>(&self, cursor: Option<&Cursor>, callback: F) -> Result<Subscription>
    where
        F: Fn(RecordRef) + Send + Sync + 'static,
    {
        if let Some(c) = cursor {
            self.validate_cursor(c)?
        }
        let mut state = self.0.state.lock();
        let after = cursor.map_or(state.log.len() as i64 - 1, |c| c.after_seq);
        let listener = Arc::new(Listener {
            after,
            callback: Box::new(callback),
            buffer: Mutex::new(Buffer {
                queued: VecDeque::new(),
                draining: false,
                closed: false,
            }),
        });
        let mut start = false;
        for r in state
            .log
            .iter()
            .skip(after.saturating_add(1).max(0) as usize)
        {
            start |= listener.offer(r);
        }
        state.listeners.push(Arc::downgrade(&listener));
        drop(state);
        if start {
            listener.drain()
        }
        Ok(Subscription { listener })
    }
    fn push(
        &self,
        state: &mut State,
        record: Record,
        at: RecordAt,
        ready: &mut Vec<Arc<Listener>>,
    ) -> RecordRef {
        let envelope = RecordEnvelope {
            session_id: at.session_id.unwrap_or_else(|| self.id().into()),
            agent_path: at.agent_path,
            span_id: at.span_id,
            seq: state.log.len() as i64,
            received_at: at.received_at.unwrap_or_else(now_ms),
        };
        let r = Arc::new(self.0.redactor.record(RawEvent { record, envelope }));
        state.commit(self.id(), &r, ready);
        r
    }
    fn append(&self, record: Record, at: RecordAt) -> RecordRef {
        let mut ready = vec![];
        let r = self.push(&mut self.0.state.lock(), record, at, &mut ready);
        for l in ready {
            l.drain()
        }
        r
    }
    /// Append an externally stamped record without renumbering it.
    pub fn ingest(&self, record: RawEvent) -> Result<RecordRef> {
        let mut state = self.0.state.lock();
        if record.seq != state.log.len() as i64 {
            return Err(Error::protocol(format!(
                "expected seq {}, received {}",
                state.log.len(),
                record.seq
            )));
        }
        let mut ready = vec![];
        let r = Arc::new(self.0.redactor.record(record));
        state.commit(self.id(), &r, &mut ready);
        drop(state);
        for l in ready {
            l.drain()
        }
        Ok(r)
    }
    pub fn opened(&self, requested: PlacementRequest, placement: SessionPlacement) -> Result<()> {
        let mut state = self.0.state.lock();
        if !state.log.is_empty() {
            return Err(Error::protocol(
                "session opening must precede all records and occur once",
            ));
        }
        let id = new_id();
        let mut ready = vec![];
        self.push(
            &mut state,
            Record::Request {
                id: id.clone(),
                direction: RequestDirection::ToRuntime,
                body: RequestBody::Open {
                    placement: requested,
                },
            },
            RecordAt::default(),
            &mut ready,
        );
        self.push(
            &mut state,
            Record::Response {
                request_id: id,
                body: ResponseBody::Opened { placement },
            },
            RecordAt::default(),
            &mut ready,
        );
        drop(state);
        for l in ready {
            l.drain()
        }
        Ok(())
    }
    pub fn frame(&self, body: FrameBody) -> RecordRef {
        self.frame_at(body, RecordAt::default())
    }
    pub fn frame_at(&self, body: FrameBody, at: RecordAt) -> RecordRef {
        self.append(Record::Frame { body }, at)
    }
    pub fn request(&self, body: RequestBody) -> RecordRef {
        self.request_at(
            new_id(),
            RequestDirection::ToRuntime,
            body,
            RecordAt::default(),
        )
    }
    pub fn request_at(
        &self,
        id: impl Into<String>,
        direction: RequestDirection,
        body: RequestBody,
        at: RecordAt,
    ) -> RecordRef {
        self.append(
            Record::Request {
                id: id.into(),
                direction,
                body,
            },
            at,
        )
    }
    pub fn respond(&self, request_id: impl Into<String>, body: ResponseBody) -> RecordRef {
        self.respond_at(request_id, body, RecordAt::default())
    }
    pub fn respond_at(
        &self,
        request_id: impl Into<String>,
        body: ResponseBody,
        at: RecordAt,
    ) -> RecordRef {
        self.append(
            Record::Response {
                request_id: request_id.into(),
                body,
            },
            at,
        )
    }
    // A native write may finish after a concurrent disposal or exit. Check
    // admission and append under the same lock, then notify outside it.
    pub(crate) fn answer_at(
        &self,
        id: &str,
        native: serde_json::Value,
        at: RecordAt,
    ) -> Result<RecordRef> {
        let mut state = self.0.state.lock();
        if let Some(ResponseBody::Rejected { code, reason, .. }) = state.blocked() {
            return Err(Error::Rejected { code, reason });
        }
        let mut ready = vec![];
        let response = self.push(
            &mut state,
            Record::Response {
                request_id: id.into(),
                body: ResponseBody::Answered { native },
            },
            at,
            &mut ready,
        );
        drop(state);
        for listener in ready {
            listener.drain();
        }
        Ok(response)
    }
    pub fn finish(&self, request: RecordRef, decision: ResponseBody) -> ControlOutcome {
        let response = self.respond_at(
            request.request_id().unwrap_or_default(),
            decision,
            RecordAt::at(&request),
        );
        ControlOutcome::from_records(request, response)
    }
    /// Atomically capture the pre-request status. Busy checks must use this
    /// snapshot since publishing a prompt provisionally starts a turn.
    pub fn begin(&self, body: RequestBody) -> (RecordRef, AgentStatus, Option<ResponseBody>) {
        self.begin_session(body, SessionFeatures::default())
    }
    pub(crate) fn begin_session(
        &self,
        body: RequestBody,
        features: SessionFeatures,
    ) -> (RecordRef, AgentStatus, Option<ResponseBody>) {
        let mut state = self.0.state.lock();
        let mut ready = vec![];
        let before = state.status.value();
        // Reserve a setting change in log order, before a reentrant listener
        // can submit another control. Adapter-held input may still be queued.
        let configure = features.configure && matches!(body, RequestBody::Configure { .. });
        let refused = state.blocked().or_else(|| {
            if configure && (before.busy() || state.status.has_queued_input() || state.configuring.is_some()) {
                return Some(ResponseBody::rejected(RejectionCode::Busy, "configure requires an idle session"));
            }
            if state.configuring.is_some()
                && (matches!(body, RequestBody::Prompt(_) | RequestBody::Compact { .. })
                    || features.native_queue && matches!(body, RequestBody::Queue(_)))
            {
                return Some(ResponseBody::rejected(RejectionCode::Busy, "configuration is pending"));
            }
            if body.input().is_some_and(Input::is_empty) {
                return Some(ResponseBody::rejected(
                    RejectionCode::Unsupported,
                    "empty input: give text or images",
                ));
            }
            if let RequestBody::Prompt(input) = &body
                && !input.carries.is_empty()
                && let Some(id) = conversation_of(&state.log).invalid_carry(self.id(), &[], input, "")
            {
                let reason = format!(
                    "carries input {id} is not a withdrawn or adapter-held input owned by this session and agent"
                );
                return Some(ResponseBody::rejected(RejectionCode::Unsupported, reason));
            }
            None
        });
        let request = self.push(
            &mut state,
            Record::Request {
                id: new_id(),
                direction: RequestDirection::ToRuntime,
                body,
            },
            RecordAt::default(),
            &mut ready,
        );
        if configure && refused.is_none() {
            state.configuring = request.request_id().map(str::to_owned);
        }
        drop(state);
        for l in ready {
            l.drain()
        }
        (request, before, refused.or_else(|| self.unreachable()))
    }
    pub async fn control<F, Fut>(&self, body: RequestBody, decide: F) -> ControlOutcome
    where
        F: FnOnce(RecordRef) -> Fut,
        Fut: std::future::Future<Output = Result<ResponseBody>>,
    {
        use futures_util::FutureExt;
        let original = body.clone();
        let (request, _, blocked) = self.begin(body);
        let decision = if let Some(blocked) = blocked {
            blocked
        } else {
            let mut issued = (*request).clone();
            if let Record::Request { body, .. } = &mut issued.record {
                *body = original
            }
            match AssertUnwindSafe(async { decide(Arc::new(issued)).await })
                .catch_unwind()
                .await
            {
                Ok(Ok(result)) => result,
                Ok(Err(e)) => ResponseBody::rejected(
                    RejectionCode::Error,
                    self.redactor().text(&e.to_string()),
                ),
                Err(_) => ResponseBody::rejected(RejectionCode::Error, "control handler panicked"),
            }
        };
        self.finish(request, decision)
    }
    /// A process exit can settle this same request from a different task.
    /// Check ownership and commit under one lock to avoid a second response.
    pub(crate) fn finish_dispose(&self, request: &RawEvent, body: ResponseBody) {
        let mut state = self.0.state.lock();
        let Some(id) = request.request_id() else {
            return;
        };
        if state.pending_dispose.as_deref() != Some(id) {
            return;
        }
        // Cleanup can be retried after an unsolicited exit. A successful
        // retry acknowledges disposal without announcing the same exit twice.
        let body = match body {
            ResponseBody::Exited { .. } if state.exited => ResponseBody::accepted(),
            other => other,
        };
        let mut ready = vec![];
        self.push(
            &mut state,
            Record::Response {
                request_id: id.into(),
                body,
            },
            RecordAt::at(request),
            &mut ready,
        );
        drop(state);
        for listener in ready {
            listener.drain();
        }
    }
    pub fn process_exited(&self, code: Option<i32>, reason: Option<String>) {
        let mut state = self.0.state.lock();
        if state.exited {
            return;
        }
        let request_id = state.pending_dispose.clone().unwrap_or_default();
        let mut ready = vec![];
        self.push(
            &mut state,
            Record::Response {
                request_id,
                body: ResponseBody::Exited { code, reason },
            },
            RecordAt::default(),
            &mut ready,
        );
        drop(state);
        for l in ready {
            l.drain()
        }
    }
}
impl SessionKernel {
    pub(crate) fn native_busy(&self) -> bool {
        let state = self.0.state.lock();
        state.configuring.is_some() || state.status.native_busy()
    }
}

/// Settings for application-defined adapters that own a record stream.
#[derive(Default, Clone)]
pub struct SessionKernelOptions {
    pub session_id: Option<String>,
    pub redactor: Redactor,
    pub retained_bytes: Option<usize>,
}
pub fn create_session_kernel(options: SessionKernelOptions) -> Result<SessionKernel> {
    if options
        .retained_bytes
        .is_some_and(|limit| limit == 0 || limit as u64 > 9_007_199_254_740_991)
    {
        return Err(Error::unsupported(
            "retainedBytes",
            "must be a positive safe integer",
        ));
    }
    Ok(SessionKernel::build(
        options.session_id.unwrap_or_else(new_id),
        options.redactor,
        options.retained_bytes,
    ))
}
/// Attach queue, delivery, turn, observation and disposal controls to a driver.
pub fn seal_session(
    kernel: SessionKernel,
    capabilities: SessionCapabilities,
    adapter: impl SessionAdapter,
) -> Session {
    Session::from_adapter(kernel, capabilities, Arc::new(adapter))
}
/// Input identity on a host-held queue, before native admission.
pub trait HeldInput {
    fn input_id(&self) -> Option<&str>;
}
impl HeldInput for Input {
    fn input_id(&self) -> Option<&str> {
        self.input_id.as_deref()
    }
}
pub fn withdraw_held<T: HeldInput>(held: &mut VecDeque<T>, input_id: &str) -> ResponseBody {
    let prior = held.len();
    held.retain(|h| h.input_id() != Some(input_id));
    if prior == held.len() {
        ResponseBody::rejected(
            RejectionCode::NotQueued,
            "no held input with this inputId is waiting",
        )
    } else {
        ResponseBody::accepted()
    }
}
pub use crate::{LoadedImage, input_images_refusal, with_input_images};
