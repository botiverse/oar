//! One reader per native subprocess. Responses are routed before waking
//! callers, so notifications in the same OS read keep their wire positions.
use super::{
    host_requests::{Approvals, Route},
    identifier, text,
};
use crate::{
    process::{DiagnosticTail, Launch, Message, Process},
    *,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::{oneshot, watch};
use tokio::time::timeout;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Codec {
    Rpc,
    Codex,
    Pi,
    Stream,
    Droid,
    Bottega,
    Dsh,
}
#[derive(Debug, Clone)]
pub struct Packet {
    pub method: String,
    pub native: Value,
    pub cancelled_request: Option<String>,
    pub response_to: Option<String>,
    pub error: bool,
    pub at: RecordAt,
}
impl Packet {
    pub fn new(method: impl Into<String>, native: Value) -> Self {
        Self {
            method: method.into(),
            native,
            cancelled_request: None,
            response_to: None,
            error: false,
            at: RecordAt {
                received_at: Some(now_ms()),
                ..Default::default()
            },
        }
    }
}
pub trait Projector: Send + 'static {
    fn project(&mut self, packet: &mut Packet) -> Vec<EventBody>;
    fn after(&mut self, _k: &SessionKernel, _packet: &Packet) {}
    fn on_exit(&mut self, _kernel: &SessionKernel) {}
    fn on_request(&mut self, _at: &RecordAt) {}
}
pub type Callback = Arc<dyn Fn(&str, &Value) -> Option<Value> + Send + Sync>;
pub type AsyncCallback = Arc<
    dyn Fn(String, Value) -> futures_util::future::BoxFuture<'static, Option<Value>> + Send + Sync,
>;
pub type Filter = Arc<dyn Fn(&Arc<Wire>, Packet) -> Option<Packet> + Send + Sync>;
pub type Before = Arc<
    dyn Fn(&Arc<Wire>, &Packet) -> Option<futures_util::future::BoxFuture<'static, ()>>
        + Send
        + Sync,
>;
pub type Hook = Arc<dyn Fn(&str, &Value) + Send + Sync>;
#[derive(Clone)]
pub struct WireOptions {
    pub codec: Codec,
    pub stream_callback: Option<Hook>,
    pub ack_as_notification: Option<fn(&str) -> bool>,
    pub before: Option<Before>,
    pub stream_session: Option<String>,
    pub filter: Option<Filter>,
    pub reply: Callback,
    pub question: Option<Callback>,
    pub host_approvals: bool,
    pub sync_exit: bool,
    pub notice: Option<Hook>,
    pub asynchronous: Option<AsyncCallback>,
}
impl WireOptions {
    pub fn new(codec: Codec) -> Self {
        Self {
            codec,
            stream_callback: None,
            ack_as_notification: None,
            before: None,
            stream_session: None,
            filter: None,
            reply: Arc::new(|_, _| None),
            question: None,
            host_approvals: false,
            sync_exit: false,
            notice: None,
            asynchronous: None,
        }
    }
}
enum Ingress {
    Packet(Packet),
    Request(String, String, Value, RecordAt),
    Answer(String, Value, RecordAt),
    Cancelled(FrameBody, RecordAt),
    OutputClosed(watch::Receiver<bool>),
    Exit(process::Exit),
}
#[derive(Default)]
struct Sink {
    exited: bool,
    kernel: Option<SessionKernel>,
    projector: Option<Box<dyn Projector>>,
    pending: Vec<Ingress>,
    approvals: Option<Box<Approvals>>,
    // Stream-json has no thread ID on control callbacks. Keep the projected
    // agent path until the matching answer or withdrawal, including pre-bind frames.
    stream_paths: Option<HashMap<String, Vec<String>>>,
}
impl Sink {
    fn publish(&mut self, entry: Ingress) {
        let (Some(kernel), Some(projector)) = (&self.kernel, &mut self.projector) else {
            self.pending.push(entry);
            return;
        };
        if self.exited {
            return;
        }
        match entry {
            Ingress::Packet(mut p) => {
                let mut events = projector.project(&mut p);
                if let Some(request_id) = p.cancelled_request.take() {
                    events.push(EventBody::AppRequestCancelled { request_id })
                }
                if let Some(approvals) = &mut self.approvals {
                    approvals.observe(kernel, &p, &mut events);
                }
                if let Some(paths) = &mut self.stream_paths {
                    if p.native["type"] == "control_request"
                        && let Some(id) = p.native["request_id"].as_str()
                    {
                        paths.insert(id.to_owned(), p.at.agent_path.clone());
                    }
                    // A late cancellation cannot turn an answered call back
                    // into a withdrawn one.
                    events.retain(|event| match event {
                        EventBody::AppRequestCancelled { request_id } => {
                            paths.remove(request_id).is_some()
                        }
                        _ => true,
                    });
                }
                let frame = FrameBody {
                    ty: p.method.clone(),
                    native: p.native.clone(),
                    response_to: p.response_to.clone(),
                    events,
                    elided: false,
                };
                kernel.frame_at(frame, p.at.clone());
                projector.after(kernel, &p);
            }
            Ingress::Request(id, ty, native, mut at) => {
                if let Some(path) = self.stream_paths.as_ref().and_then(|paths| paths.get(&id)) {
                    at.agent_path.clone_from(path);
                }
                projector.on_request(&at);
                kernel.request_at(
                    id,
                    RequestDirection::ToApp,
                    RequestBody::Native { ty, native },
                    at,
                );
            }
            Ingress::Answer(id, native, mut at) => {
                if let Some(path) = self
                    .stream_paths
                    .as_mut()
                    .and_then(|paths| paths.remove(&id))
                {
                    at.agent_path = path;
                }
                kernel.respond_at(id, ResponseBody::Answered { native }, at);
            }
            Ingress::Cancelled(frame, at) => {
                kernel.frame_at(frame, at);
            }
            Ingress::OutputClosed(finished) => {
                kernel.output_closed(finished);
                if let Some(approvals) = &mut self.approvals {
                    approvals.clear(kernel);
                }
            }
            Ingress::Exit(exit) => {
                self.exited = true;
                if let Some(approvals) = &mut self.approvals {
                    approvals.clear(kernel);
                }
                projector.on_exit(kernel);
                kernel.process_exited(exit.code, exit.reason)
            }
        }
    }
}
type OnReply = Box<dyn FnOnce(&Reply) + Send>;
struct Pending {
    observed: Option<OnReply>,
    method: String,
    emit: bool,
    response_to: Option<String>,
    tx: Option<oneshot::Sender<std::result::Result<Value, NativeError>>>,
}
#[derive(Debug, Clone)]
pub struct NativeError {
    pub native: Value,
    pub message: String,
    /// The transport closed without a reply, independently of stderr text.
    pub exited: bool,
}
impl From<NativeError> for Error {
    fn from(e: NativeError) -> Self {
        if e.exited {
            return Error::Rejected {
                code: RejectionCode::RuntimeExited,
                reason: e.message,
            };
        }
        Error::protocol(e.message)
    }
}
impl NativeError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            native: Value::Null,
            message: message.into(),
            exited: false,
        }
    }
    fn exited(message: impl Into<String>) -> Self {
        Self {
            exited: true,
            ..Self::new(message)
        }
    }
    pub fn refusal(self) -> ResponseBody {
        if self.exited {
            return ResponseBody::rejected(RejectionCode::RuntimeExited, self.message);
        }
        let failure = super::classify_failure(&self.message);
        ResponseBody::Rejected {
            code: RejectionCode::RuntimeRefused,
            reason: self.message,
            native: (!self.native.is_null()).then_some(self.native),
            failure: (failure != FailureClass::Unknown).then_some(failure),
        }
    }
}
type Reply = std::result::Result<Value, NativeError>;
pub(super) struct AwaitingReply<'a> {
    wire: &'a Wire,
    key: String,
    rx: oneshot::Receiver<Reply>,
}
impl AwaitingReply<'_> {
    pub(super) async fn wait(mut self, method: &str, budget: Duration) -> Reply {
        match timeout(budget, &mut self.rx).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => Err(NativeError::exited("runtime disconnected")),
            Err(_) => Err(NativeError::new(format!("timed out waiting for {method}"))),
        }
    }
}
impl Drop for AwaitingReply<'_> {
    fn drop(&mut self) {
        // Futures can be dropped by select! before the internal timeout.
        self.wire.remove_pending(&self.key);
    }
}
pub struct Wire {
    process: Arc<Process>,
    options: WireOptions,
    tail: Mutex<Option<tokio::task::JoinHandle<()>>>,
    counter: AtomicU64,
    stopping: AtomicBool,
    // Closing admission and taking all outstanding calls must be atomic.
    pending: Mutex<Option<HashMap<String, Pending>>>,
    sink: Mutex<Sink>,
    questions: Mutex<HashMap<String, (Value, Value)>>,
    secret_outputs: Mutex<super::questions::SecretOutputs>,
    finished: watch::Receiver<bool>,
    redactor: Redactor,
}
impl Wire {
    pub fn open(launch: Launch, options: WireOptions) -> Result<Arc<Self>> {
        let (process, mut incoming) = Process::open(&launch)?;
        let stream_paths = (options.codec == Codec::Stream).then(HashMap::new);
        let (finish, finished) = watch::channel(false);
        let approvals = options.host_approvals.then(Box::<Approvals>::default);
        let wire = Arc::new(Self {
            process,
            options,
            tail: Mutex::default(),
            counter: AtomicU64::new(1),
            stopping: AtomicBool::new(false),
            pending: Mutex::new(Some(HashMap::new())),
            sink: Mutex::new(Sink {
                approvals,
                stream_paths,
                ..Default::default()
            }),
            questions: Default::default(),
            secret_outputs: Mutex::default(),
            finished,
            redactor: launch.redactor,
        });
        let weak = Arc::downgrade(&wire);
        tokio::spawn(async move {
            let mut stdout = DiagnosticTail::default();
            while let Some(msg) = incoming.recv().await {
                let Some(this) = weak.upgrade() else { break };
                match msg {
                    Message::Line(line) => match serde_json::from_str::<Value>(&line) {
                        Ok(msg) if msg.is_object() => {
                            if this.options.codec == Codec::Stream
                                && msg["type"] == "result"
                                && !msg["parent_tool_use_id"].is_string()
                            {
                                stdout = DiagnosticTail::default();
                            }
                            this.receive(msg).await
                        }
                        _ if this.options.codec == Codec::Stream => {
                            stdout.append(line.as_bytes());
                            stdout.append(b"\n");
                        }
                        _ => this.frame(Packet::new("unparsed", Value::String(line))),
                    },
                    Message::OutputClosed => {
                        if this.options.sync_exit {
                            this.sink
                                .lock()
                                .publish(Ingress::OutputClosed(this.finished.clone()));
                        }
                    }
                    Message::Exit(mut exit) => {
                        if this.options.codec == Codec::Stream
                            && !this.stopping.load(Ordering::Acquire)
                        {
                            let details = [
                                stdout
                                    .report(&this.redactor)
                                    .map(|t| format!("stdout (tail):\n{t}")),
                                exit.reason.take().map(|t| format!("stderr (tail):\n{t}")),
                            ]
                            .into_iter()
                            .flatten()
                            .collect::<Vec<_>>();
                            exit.reason = (!details.is_empty()).then(|| details.join("; "));
                        }
                        let reason = exit
                            .reason
                            .clone()
                            .unwrap_or_else(|| "runtime exited".into());
                        let calls = this.pending.lock().take().unwrap_or_default();
                        for p in calls.into_values() {
                            if let Some(tx) = p.tx {
                                let _ = tx.send(Err(NativeError::exited(&reason)));
                            }
                        }
                        let tail = this.tail.lock().take();
                        if let Some(task) = tail {
                            let _ = task.await;
                        }
                        this.sink.lock().publish(Ingress::Exit(exit));
                        break;
                    }
                }
            }
            finish.send_replace(true);
        });
        Ok(wire)
    }
    /// Preserve the original startup error after waiting for shutdown.
    pub async fn startup<T>(&self, open: impl Future<Output = Result<T>>) -> Result<T> {
        let result = self.process.startup(open).await;
        if result.is_err() {
            let _ = self.close().await;
        }
        result
    }
    pub fn kernel(&self, id: &str, o: &SessionOptions) -> SessionKernel {
        SessionKernel::build(id.to_owned(), self.redactor.clone(), o.retained_bytes)
    }
    pub fn bind(&self, k: SessionKernel, projector: impl Projector) {
        let mut sink = self.sink.lock();
        sink.kernel = Some(k);
        sink.projector = Some(Box::new(projector));
        for entry in std::mem::take(&mut sink.pending) {
            sink.publish(entry)
        }
    }
    pub fn app_request(&self, id: impl Into<String>, ty: &str, native: Value) {
        self.app_request_at(id, ty, native, RecordAt::default());
    }
    pub(super) fn app_request_at(
        &self,
        id: impl Into<String>,
        ty: &str,
        native: Value,
        at: RecordAt,
    ) {
        self.sink
            .lock()
            .publish(Ingress::Request(id.into(), ty.into(), native, at))
    }
    pub fn app_answer(&self, id: impl Into<String>, native: Value) {
        self.app_answer_at(id, native, RecordAt::default());
    }
    pub(super) fn app_answer_at(&self, id: impl Into<String>, native: Value, at: RecordAt) {
        self.sink
            .lock()
            .publish(Ingress::Answer(id.into(), native, at))
    }
    pub fn frame(&self, packet: Packet) {
        self.sink.lock().publish(Ingress::Packet(packet))
    }
    pub async fn send(&self, msg: &Value) -> Result<()> {
        let mut owned;
        let msg = if let Some(id) = &self.options.stream_session
            && !super::key(&msg["request"], "type").starts_with("daemon.")
        {
            if msg.get("session_id").is_some_and(|v| v != id) {
                return Err(Error::protocol("outbound session mismatch"));
            }
            owned = msg.clone();
            owned["session_id"] = json!(id);
            &owned
        } else {
            msg
        };
        if self.stopping.load(Ordering::Acquire) || self.process.exited() {
            return Err(NativeError::exited("runtime exited").into());
        }
        // A failed or timed-out write tears down the child. Notifications and
        // stream messages have no pending RPC to carry the exit back to them.
        self.process.send(msg).await.map_err(|e| match e {
            Error::Io(_) | Error::Unavailable(_) | Error::Timeout(_) => {
                NativeError::exited(e.to_string()).into()
            }
            _ => e,
        })
    }
    fn notification(self: &Arc<Self>, p: Packet) {
        // An adapter may read context stats before publishing a turn end.
        // Keep subsequent notifications ordered without blocking the RPC reader.
        let before = self.options.before.as_ref().and_then(|f| f(self, &p));
        let mut tail = self.tail.lock();
        let previous = tail.take().filter(|t| !t.is_finished());
        if before.is_some() || previous.is_some() {
            let wire = self.clone();
            *tail = Some(tokio::spawn(async move {
                if let Some(task) = previous {
                    let _ = task.await;
                }
                if let Some(work) = before {
                    work.await
                }
                wire.filtered(p)
            }));
        } else {
            drop(tail);
            self.filtered(p)
        }
    }
    fn filtered(self: &Arc<Self>, p: Packet) {
        if let Some(filter) = &self.options.filter {
            if let Some(packet) = filter(self, p) {
                self.frame(packet)
            }
        } else {
            self.frame(p)
        }
    }
    pub async fn notify(&self, method: &str, params: Value) -> Result<()> {
        let msg = self.encode(None, method, params);
        self.send(&msg).await
    }
    fn encode(&self, id: Option<&Value>, method: &str, params: Value) -> Value {
        let mut msg = match self.options.codec {
            Codec::Codex if params.is_null() => json!({"method":method}),
            Codec::Codex => json!({"method":method,"params":params}),
            Codec::Rpc => json!({"jsonrpc":"2.0","method":method,"params":params}),
            Codec::Droid => {
                json!({"jsonrpc":"2.0","type":if id.is_some(){"request"}else{"notification"},"factoryApiVersion":"1.0.0","method":method,"params":params})
            }
            Codec::Pi | Codec::Bottega | Codec::Dsh => {
                let mut msg = params;
                msg[if self.options.codec == Codec::Pi {
                    "type"
                } else {
                    "method"
                }] = method.into();
                msg
            }
            Codec::Stream => {
                let mut request = params;
                if method.starts_with("daemon.") {
                    request["type"] = method.into()
                } else if self.options.stream_session.is_some() && method == "get_models" {
                    request["type"] = "daemon.get_models".into()
                } else {
                    request["subtype"] = method.into()
                }
                json!({"type":"control_request","request_id":id,"request":request})
            }
        };
        if self.options.codec != Codec::Stream
            && let Some(id) = id
        {
            msg["id"] = id.clone()
        }
        msg
    }
    fn remove_pending(&self, key: &str) -> Option<Pending> {
        self.pending.lock().as_mut()?.remove(key)
    }
    async fn issue(
        &self,
        method: &str,
        params: Value,
        pending: Pending,
        fixed: Option<&str>,
    ) -> std::result::Result<String, NativeError> {
        if self.stopping.load(Ordering::Acquire) || self.process.exited() {
            return Err(NativeError::exited("runtime exited"));
        }
        let n = self.counter.fetch_add(1, Ordering::Relaxed);
        let id = if let Some(fixed) = fixed {
            json!(fixed)
        } else if matches!(
            self.options.codec,
            Codec::Stream | Codec::Droid | Codec::Pi | Codec::Bottega | Codec::Dsh
        ) {
            json!(new_id())
        } else {
            json!(n)
        };
        let key = identifier(&id);
        let msg = self.encode(Some(&id), method, params);
        {
            let mut pending_calls = self.pending.lock();
            let Some(calls) = pending_calls.as_mut() else {
                return Err(NativeError::exited("runtime exited"));
            };
            if calls.contains_key(&key) {
                return Err(NativeError::new("duplicate native RPC id"));
            }
            calls.insert(key.clone(), pending);
        }
        if let Err(e) = self.send(&msg).await {
            self.remove_pending(&key);
            return Err(match e {
                Error::Rejected {
                    code: RejectionCode::RuntimeExited,
                    reason,
                } => NativeError::exited(reason),
                _ => NativeError::new(e.to_string()),
            });
        }
        Ok(key)
    }
    pub async fn call(&self, method: &str, params: Value) -> Reply {
        self.request(method, params, false, None, Duration::from_secs(30))
            .await
    }
    pub async fn step(&self, method: &str, params: Value) -> Reply {
        self.request(method, params, true, None, Duration::from_secs(60))
            .await
    }
    pub async fn request(
        &self,
        method: &str,
        params: Value,
        emit: bool,
        response_to: Option<String>,
        budget: Duration,
    ) -> Reply {
        self.request_with_id(method, params, emit, response_to, budget, None)
            .await
    }
    pub async fn request_with_id(
        &self,
        method: &str,
        params: Value,
        emit: bool,
        response_to: Option<String>,
        budget: Duration,
        fixed: Option<&str>,
    ) -> Reply {
        let started = std::time::Instant::now();
        let call = self
            .request_untraced(method, params, emit, response_to, budget, fixed)
            .await;
        if self.options.codec == Codec::Rpc {
            crate::telemetry::response(
                method,
                started,
                budget,
                call.as_ref()
                    .map_err(|e| (e.message.as_str(), !e.native.is_null())),
            );
        }
        call
    }
    pub async fn request_untraced(
        &self,
        method: &str,
        params: Value,
        emit: bool,
        response_to: Option<String>,
        budget: Duration,
        fixed: Option<&str>,
    ) -> Reply {
        self.send_request(method, params, emit, response_to, fixed)
            .await?
            .wait(method, budget)
            .await
    }
    /// Finish writing before releasing the caller's admission lock. The
    /// response may arrive much later, or require another control to settle.
    pub(super) async fn send_request(
        &self,
        method: &str,
        params: Value,
        emit: bool,
        response_to: Option<String>,
        fixed: Option<&str>,
    ) -> std::result::Result<AwaitingReply<'_>, NativeError> {
        let (tx, rx) = oneshot::channel();
        let key = self
            .issue(
                method,
                params,
                Pending {
                    observed: None,
                    method: method.into(),
                    emit,
                    response_to,
                    tx: Some(tx),
                },
                fixed,
            )
            .await?;
        Ok(AwaitingReply {
            wire: self,
            key,
            rx,
        })
    }
    /// Update adapter state synchronously at the reply's position on the wire.
    /// Notifications in the same buffer may already finish the turn.
    pub async fn observed(
        &self,
        method: &str,
        params: Value,
        observe: impl FnOnce(&Reply) + Send + 'static,
    ) -> Reply {
        let (tx, rx) = oneshot::channel();
        let key = self
            .issue(
                method,
                params,
                Pending {
                    observed: Some(Box::new(observe)),
                    method: method.into(),
                    emit: false,
                    response_to: None,
                    tx: Some(tx),
                },
                None,
            )
            .await?;
        AwaitingReply {
            wire: self,
            key,
            rx,
        }
        .wait(method, Duration::from_secs(30))
        .await
    }
    /// The eventual response is turn evidence, not the control acknowledgement.
    pub async fn begin_call(
        &self,
        method: &str,
        params: Value,
    ) -> Result<oneshot::Receiver<Reply>> {
        let (tx, rx) = oneshot::channel();
        self.issue(
            method,
            params,
            Pending {
                observed: None,
                method: method.into(),
                emit: false,
                response_to: None,
                tx: Some(tx),
            },
            None,
        )
        .await?;
        Ok(rx)
    }
    pub async fn start(&self, method: &str, params: Value, request_id: &str) -> Result<()> {
        let fixed = (self.options.codec == Codec::Droid).then_some(request_id);
        self.issue(
            method,
            params,
            Pending {
                observed: None,
                method: method.into(),
                emit: true,
                response_to: Some(request_id.into()),
                tx: None,
            },
            fixed,
        )
        .await?;
        Ok(())
    }
    fn settle(self: &Arc<Self>, key: &str, native: Value, error: bool) -> bool {
        self.settle_record(key, native, error, None)
    }
    fn settle_record(
        self: &Arc<Self>,
        key: &str,
        native: Value,
        error: bool,
        record: Option<Value>,
    ) -> bool {
        let Some(p) = self.remove_pending(key) else {
            return false;
        };
        if p.emit {
            let mut packet = Packet::new(p.method, record.unwrap_or_else(|| native.clone()));
            packet.error = error;
            packet.response_to = p.response_to;
            if packet.method == "droid.compact_session" {
                self.notification(packet)
            } else {
                self.frame(packet)
            }
        }
        if let Some(tx) = p.tx {
            let reply = if error {
                let mut native = native;
                self.redactor.value(&mut native);
                let reason = native
                    .as_str()
                    .or_else(|| native["message"].as_str())
                    .or_else(|| native["error"].as_str())
                    .unwrap_or("native request refused");
                Err(NativeError {
                    message: self.redactor.text(reason),
                    native,
                    exited: false,
                })
            } else {
                Ok(native)
            };
            if let Some(observe) = p.observed {
                observe(&reply);
            }
            let _ = tx.send(reply);
        }
        true
    }
    async fn receive(self: &Arc<Self>, msg: Value) {
        let codec = self.options.codec;
        let ty = msg["type"].as_str().unwrap_or("");
        if codec == Codec::Stream {
            if let Some(id) = &self.options.stream_session
                && msg
                    .get("session_id")
                    .is_some_and(|v| !v.is_null() && v != id)
            {
                self.stop();
                return;
            }
            if ty == "control_cancel_request" {
                self.questions
                    .lock()
                    .remove(&identifier(&msg["request_id"]));
            }
            if ty == "control_response" {
                let r = &msg["response"];
                let id = identifier(&r["request_id"]);
                let error = r["subtype"] == "error";
                let body = if error {
                    r["error"].clone()
                } else {
                    msg.clone()
                };
                if self.settle(&id, body, error) {
                    return;
                }
            }
            if ty == "control_request" {
                let method = text(&msg["request"], "subtype").unwrap_or_else(|| ty.into());
                if let Some(observe) = &self.options.stream_callback {
                    observe(&method, &msg["request"]);
                    return;
                }
                self.frame(Packet::new(ty, msg.clone()));
                self.reverse(msg["request_id"].clone(), method, msg).await;
                return;
            }
        } else if matches!(codec, Codec::Pi | Codec::Bottega | Codec::Dsh) {
            if ty == "response" || ty == "reply" || ty == "error" {
                let key = identifier(&msg["id"]);
                if matches!(codec, Codec::Bottega | Codec::Dsh) {
                    let error = msg.get("result").is_none();
                    let mut data = msg[if error { "error" } else { "result" }].clone();
                    if error && codec == Codec::Dsh && data.is_object() {
                        for field in ["code", "capability"] {
                            if let Some(v) = msg.get(field) {
                                data[field] = v.clone()
                            }
                        }
                    }
                    if self.settle(&key, data, error) {
                        return;
                    }
                } else if self.settle(&key, msg.clone(), ty == "error" || msg["success"] == false) {
                    return;
                }
            }
        } else if let Some(method) = text(&msg, "method") {
            let mut params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
            if !msg["id"].is_null() {
                self.reverse(
                    msg["id"].clone(),
                    method,
                    if codec == Codec::Droid { msg } else { params },
                )
                .await;
                return;
            }
            if codec == Codec::Rpc && self.options.host_approvals && method == "$/cancel_request" {
                let mut sink = self.sink.lock();
                if let Some(id @ (Value::String(_) | Value::Number(_))) = params.get("requestId")
                    && let Some((frame, at)) = sink
                        .approvals
                        .as_mut()
                        .and_then(|a| a.withdraw_acp(&identifier(id)))
                {
                    sink.publish(Ingress::Cancelled(frame, at));
                }
                return;
            }
            if method == "rawResponseItem/completed" && codec == Codec::Codex {
                self.secret_outputs.lock().scrub(&mut params)
            }
            let cancelled_request = if method == "serverRequest/resolved"
                && (params["requestId"].is_string() || params["requestId"].is_number())
            {
                let id = identifier(&params["requestId"]);
                self.questions.lock().remove(&id).map(|_| id)
            } else {
                None
            };
            if let Some(hook) = &self.options.notice {
                hook(&method, &params)
            }
            let mut p = Packet::new(method, if codec == Codec::Droid { msg } else { params });
            p.cancelled_request = cancelled_request;
            self.notification(p);
            return;
        } else if !msg["id"].is_null()
            && (msg.get("result").is_some() || msg.get("error").is_some())
        {
            let error = !msg["error"].is_null();
            let body = if error { &msg["error"] } else { &msg["result"] };
            if self.settle_record(
                &identifier(&msg["id"]),
                body.clone(),
                error,
                (codec == Codec::Droid).then(|| msg.clone()),
            ) {
                return;
            }
        }
        if let Some(hook) = &self.options.notice {
            hook(ty, &msg)
        }
        let kind = if ty.is_empty() { "unknown" } else { ty }.to_owned();
        self.notification(Packet::new(kind, msg));
    }
    async fn reverse(self: &Arc<Self>, id: Value, method: String, params: Value) {
        if self.options.ack_as_notification.is_some_and(|f| f(&method)) {
            if self.write_reply(id, json!({"result":{}})).await.is_ok() {
                self.notification(Packet::new(method, params))
            }
            return;
        }
        let key = identifier(&id);
        let now = Some(now_ms());
        if self.options.host_approvals
            && let Some(route) = Route::parse(self.options.codec, &method)
            && (!matches!(route, Route::StreamJson)
                || (id.is_string()
                    && params["request"].is_object()
                    && super::user_question_of(&method, &params).is_none()))
        {
            let at = RecordAt {
                received_at: now,
                ..route.at(&params)
            };
            // Register before publishing, without awaiting the host on the reader.
            // Keep the native id (number or string) for the actual RPC reply.
            let (tx, rx) = oneshot::channel();
            {
                let mut sink = self.sink.lock();
                if !sink
                    .approvals
                    .as_mut()
                    .is_some_and(|a| a.hold(&key, route, &params, tx))
                {
                    drop(sink);
                    self.stop();
                    return;
                }
                sink.publish(Ingress::Request(key, method, params, at));
            }
            let weak = Arc::downgrade(self);
            tokio::spawn(async move {
                if let Ok(result) = rx.await
                    && let Some(w) = weak.upgrade()
                {
                    let body = match route {
                        Route::StreamJson => result,
                        _ => json!({"result":result}),
                    };
                    let _ = w.write_reply(id, body).await;
                }
            });
            return;
        }
        let at = RecordAt {
            session_id: text(&params, "sessionId"),
            received_at: now,
            ..Default::default()
        };
        let data = if self.options.codec == Codec::Stream {
            &params["request"]
        } else if self.options.codec == Codec::Droid {
            &params["params"]
        } else {
            &params
        };
        let question = self
            .options
            .question
            .as_ref()
            .and_then(|f| f(&method, data));
        if let Some(prompt) = question.as_ref() {
            self.questions
                .lock()
                .insert(key.clone(), (id.clone(), prompt.clone()));
        }
        self.sink.lock().publish(Ingress::Request(
            key.clone(),
            method.clone(),
            params.clone(),
            at.clone(),
        ));
        if question.is_some() {
            return;
        }
        let reply = (self.options.reply)(&method, data);
        if reply.is_none()
            && let Some(callback) = &self.options.asynchronous
        {
            let answer = callback(method, params);
            let weak = Arc::downgrade(self);
            tokio::spawn(async move {
                let reply = answer.await.unwrap_or_else(
                    || json!({"error":{"code":-32601,"message":"unsupported request"}}),
                );
                let Some(w) = weak.upgrade() else { return };
                if w.write_reply(id, reply.clone()).await.is_ok() {
                    w.sink.lock().publish(Ingress::Answer(
                        key,
                        reply.get("result").cloned().unwrap_or(reply),
                        at,
                    ))
                }
            });
            return;
        }
        let reply = reply.unwrap_or_else(
            || json!({"error":{"code":-32601,"message":format!("unsupported request: {method}")}}),
        );
        if self.write_reply(id.clone(), reply.clone()).await.is_ok() {
            self.sink
                .lock()
                .publish(Ingress::Answer(key, self.recorded_reply(id, reply), at))
        }
    }
    fn recorded_reply(&self, id: Value, mut reply: Value) -> Value {
        match self.options.codec {
            Codec::Rpc => reply.get("result").cloned().unwrap_or(reply),
            Codec::Stream => {
                reply["request_id"] = id;
                json!({"type":"control_response","response":reply})
            }
            _ => reply,
        }
    }
    async fn write_reply(&self, id: Value, reply: Value) -> Result<()> {
        let mut msg = reply;
        match self.options.codec {
            Codec::Stream => {
                msg["request_id"] = id;
                msg = json!({"type":"control_response","response":msg});
            }
            Codec::Codex => msg["id"] = id,
            Codec::Droid => {
                msg["id"] = id;
                msg["jsonrpc"] = "2.0".into();
                msg["factoryApiVersion"] = "1.0.0".into();
                msg["type"] = "response".into()
            }
            _ => {
                msg["jsonrpc"] = "2.0".into();
                msg["id"] = id;
            }
        }
        self.send(&msg).await
    }
    pub(super) fn host_approvals(&self) -> bool {
        self.options.host_approvals
    }
    pub(super) fn clear_approvals(&self) {
        if !self.host_approvals() {
            return;
        }
        let mut sink = self.sink.lock();
        let Sink {
            kernel: Some(k),
            approvals: Some(approvals),
            ..
        } = &mut *sink
        else {
            return;
        };
        approvals.clear(k);
    }
    pub(super) fn answer_approval(
        &self,
        id: &str,
        decision: ApprovalDecision,
    ) -> AnswerApprovalOutcome {
        use AnswerApprovalRejectionCode as Code;
        let mut sink = self.sink.lock();
        if sink.exited || self.process.exited() || self.stopping.load(Ordering::Acquire) {
            return AnswerApprovalOutcome::rejected(id, Code::RuntimeExited, "runtime exited");
        }
        let Sink {
            kernel: Some(k),
            approvals: Some(approvals),
            stream_paths,
            ..
        } = &mut *sink
        else {
            return AnswerApprovalOutcome::rejected(
                id,
                Code::Unsupported,
                "host approvals are unavailable",
            );
        };
        let path = stream_paths
            .as_ref()
            .and_then(|paths| paths.get(id))
            .map_or(&[][..], Vec::as_slice);
        let result = approvals.answer(k, id, decision, path);
        if matches!(result, AnswerApprovalOutcome::Answered { .. })
            && let Some(paths) = stream_paths
        {
            paths.remove(id);
        }
        result
    }
    pub async fn answer(&self, id: &str, answer: UserQuestionAnswer) -> Result<Value> {
        let (native_id, prompt) = self
            .questions
            .lock()
            .remove(id)
            .ok_or_else(|| Error::invalid("unknown or cancelled question"))?;
        if self.options.codec == Codec::Codex {
            self.secret_outputs.lock().remember(&prompt, &answer)
        }
        if let Some(paths) = &mut self.sink.lock().stream_paths {
            paths.remove(id);
        }
        let (wire, recorded) =
            super::questions::reply(self.options.codec, &prompt, &answer, &self.redactor);
        self.write_reply(native_id.clone(), wire).await?;
        Ok(self.recorded_reply(native_id, recorded))
    }
    pub async fn exited(&self) {
        let mut finished = self.finished.clone();
        let _ = finished.wait_for(|v| *v).await;
    }
    pub async fn close(&self) -> Result<Option<ResponseBody>> {
        self.stopping.store(true, Ordering::Release);
        let exit = self.process.close().await?;
        let mut finished = self.finished.clone();
        if timeout(Duration::from_secs(2), finished.wait_for(|v| *v))
            .await
            .is_err()
        {
            return Ok(Some(ResponseBody::Exited {
                code: exit.code,
                reason: exit.reason,
            }));
        }
        Ok(None)
    }
    pub async fn resources(&self) -> Result<Option<Value>> {
        Ok(self.process.resources().await?.map(|r| json!(r)))
    }
    pub async fn capture_descendants(&self) {
        self.process.capture_descendants().await;
    }
    pub fn root_pid(&self) -> u32 {
        self.process.pid
    }
    pub fn stop(&self) {
        self.stopping.store(true, Ordering::Release);
        self.process.stop()
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    // Simulate the interval between a dead pipe and publication of process exit.
    #[tokio::test]
    async fn closed_stdin_is_an_exit_for_stream_messages_and_acp_notifications() {
        for codec in [Codec::Stream, Codec::Rpc] {
            let dir = tempfile::tempdir().unwrap();
            let launch = Launch::new("/bin/sh")
                .cwd(dir.path())
                .args(["-c", "exec 0<&-; : > closed; exec /bin/sleep 8"]);
            let wire = Wire::open(launch, WireOptions::new(codec)).unwrap();
            timeout(Duration::from_secs(3), async {
                while !dir.path().join("closed").is_file() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            let result = match codec {
                Codec::Stream => wire.send(&json!({"type":"user"})).await,
                _ => {
                    wire.notify("session/cancel", json!({"sessionId":"s"}))
                        .await
                }
            };
            wire.close().await.unwrap();
            assert!(
                matches!(
                    result,
                    Err(Error::Rejected {
                        code: RejectionCode::RuntimeExited,
                        ..
                    })
                ),
                "{codec:?}: {result:?}"
            );
        }
    }
}
