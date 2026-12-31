//! Experimental app-server WebRTC control plane. Media exchange remains
//! between the application and the native endpoint selected by Codex.
use super::*;
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::Weak};
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CodexRealtimeVersion {
    V1,
    V2,
    #[default]
    V3,
}
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CodexRealtimeOutputModality {
    #[default]
    Audio,
    Text,
}
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CodexRealtimeTextRole {
    #[default]
    User,
    Developer,
    Assistant,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct CodexRealtimeInitialItem {
    pub role: CodexRealtimeTextRole,
    pub text: String,
}
#[derive(Clone, Default)]
pub struct CodexRealtimeStartWebrtcOptions {
    pub sdp: String,
    pub output_modality: CodexRealtimeOutputModality,
    pub version: CodexRealtimeVersion,
    /// None omits the prompt. Some(None) sends a JSON null.
    pub prompt: Option<Option<String>>,
    pub model: Option<String>,
    pub voice_session_id: Option<String>,
    pub realtime_session_id: Option<String>,
    pub include_startup_context: Option<bool>,
    pub initial_items: Option<Vec<CodexRealtimeInitialItem>>,
    pub realtime_start_instructions: Option<String>,
    pub realtime_end_instructions: Option<String>,
    pub timeout: Option<Duration>,
    pub signal: Option<CancellationToken>,
}
impl CodexRealtimeStartWebrtcOptions {
    pub fn new(sdp: impl Into<String>) -> Self {
        Self {
            sdp: sdp.into(),
            ..Default::default()
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexRealtimeWebrtcStarted {
    pub realtime_session_id: Option<String>,
    pub version: String,
    pub sdp: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum CodexRealtimeEvent {
    Started {
        realtime_session_id: Option<String>,
        version: String,
        native: Value,
    },
    Sdp {
        sdp: String,
        native: Value,
    },
    TranscriptDelta {
        role: String,
        delta: String,
        native: Value,
    },
    TranscriptDone {
        role: String,
        text: String,
        native: Value,
    },
    ItemAdded {
        item: Value,
        native: Value,
    },
    ItemStarted {
        item: Value,
        native: Value,
    },
    ItemTranscriptDelta {
        item_id: String,
        delta: String,
        native: Value,
    },
    ItemCompleted {
        item: Value,
        native: Value,
    },
    Error {
        message: String,
        native: Value,
    },
    Closed {
        reason: Option<String>,
        native: Value,
    },
    Other {
        method: String,
        native: Value,
    },
}
pub fn project_realtime_event(method: &str, native: Value) -> CodexRealtimeEvent {
    use CodexRealtimeEvent::*;
    let field = |k| key(&native, k).to_owned();
    match method {
        "thread/realtime/started" => Started {
            realtime_session_id: text(&native, "realtimeSessionId"),
            version: field("version"),
            native,
        },
        "thread/realtime/sdp" => Sdp {
            sdp: field("sdp"),
            native,
        },
        "thread/realtime/transcript/delta" => TranscriptDelta {
            role: field("role"),
            delta: field("delta"),
            native,
        },
        "thread/realtime/transcript/done" => TranscriptDone {
            role: field("role"),
            text: field("text"),
            native,
        },
        "thread/realtime/itemAdded" => ItemAdded {
            item: native["item"].clone(),
            native,
        },
        "thread/realtime/item/started" => ItemStarted {
            item: native["item"].clone(),
            native,
        },
        "thread/realtime/item/transcript/delta" => ItemTranscriptDelta {
            item_id: field("itemId"),
            delta: field("delta"),
            native,
        },
        "thread/realtime/item/completed" => ItemCompleted {
            item: native["item"].clone(),
            native,
        },
        "thread/realtime/error" => Error {
            message: field("message"),
            native,
        },
        "thread/realtime/closed" => Closed {
            reason: text(&native, "reason"),
            native,
        },
        _ => Other {
            method: method.into(),
            native,
        },
    }
}
pub fn build_realtime_start_params(thread: &str, o: &CodexRealtimeStartWebrtcOptions) -> Value {
    let mut v = json!({"threadId":thread,"outputModality":o.output_modality,"version":o.version,"transport":{"type":"webrtc","sdp":o.sdp}});
    set(&mut v, "prompt", o.prompt.as_ref());
    set(&mut v, "model", o.model.as_ref());
    set(&mut v, "voiceSessionId", o.voice_session_id.as_ref());
    set(&mut v, "realtimeSessionId", o.realtime_session_id.as_ref());
    set(&mut v, "includeStartupContext", o.include_startup_context);
    set(&mut v, "initialItems", o.initial_items.as_ref());
    set(
        &mut v,
        "realtimeStartInstructions",
        o.realtime_start_instructions.as_ref(),
    );
    set(
        &mut v,
        "realtimeEndInstructions",
        o.realtime_end_instructions.as_ref(),
    );
    v
}
struct Pending {
    id: u64,
    started: Option<(Option<String>, String)>,
    sdp: Option<String>,
    tx: oneshot::Sender<Result<CodexRealtimeWebrtcStarted>>,
}
type Observer = Arc<dyn Fn(&CodexRealtimeEvent) + Send + Sync>;
#[derive(Default)]
struct State {
    next: u64,
    active: bool,
    pending: Option<Pending>,
    exited: Option<String>,
    channels: Vec<mpsc::UnboundedSender<CodexRealtimeEvent>>,
    observers: BTreeMap<u64, Observer>,
}
impl State {
    fn fail(&mut self, message: String) {
        if let Some(pending) = self.pending.take() {
            self.active = false;
            let _ = pending.tx.send(Err(Error::protocol(message)));
        }
    }
    fn observe(&mut self, event: &CodexRealtimeEvent) {
        match event {
            CodexRealtimeEvent::Started {
                realtime_session_id,
                version,
                ..
            } => {
                self.active = true;
                if let Some(p) = &mut self.pending {
                    p.started = Some((realtime_session_id.clone(), version.clone()))
                }
            }
            CodexRealtimeEvent::Sdp { sdp, .. } => {
                if sdp.is_empty() {
                    self.fail("Codex realtime returned an empty SDP answer".into())
                } else if let Some(p) = &mut self.pending {
                    p.sdp = Some(sdp.clone())
                }
            }
            CodexRealtimeEvent::Error { message, .. } => self.fail(if message.is_empty() {
                "Codex realtime start failed".into()
            } else {
                message.clone()
            }),
            CodexRealtimeEvent::Closed { reason, .. } => {
                if reason.as_deref() == Some("requested")
                    && self.pending.as_ref().is_some_and(|p| p.started.is_none())
                {
                    return;
                }
                self.active = false;
                self.fail(format!(
                    "Codex realtime session closed before SDP answer{}",
                    reason
                        .as_ref()
                        .map(|s| format!(": {s}"))
                        .unwrap_or_default()
                ));
            }
            _ => {}
        }
        if self
            .pending
            .as_ref()
            .is_some_and(|p| p.started.is_some() && p.sdp.is_some())
        {
            let p = self.pending.take().unwrap();
            let (realtime_session_id, version) = p.started.unwrap();
            let _ = p.tx.send(Ok(CodexRealtimeWebrtcStarted {
                realtime_session_id,
                version,
                sdp: p.sdp.unwrap(),
            }));
        }
    }
}
struct Inner {
    wire: Weak<Wire>,
    thread: String,
    state: Mutex<State>,
    redactor: Redactor,
}
#[derive(Clone)]
pub struct CodexRealtimeSession(Arc<Inner>);
#[must_use = "keep the subscription until you no longer need notifications"]
pub struct CodexRealtimeSubscription {
    inner: Weak<Inner>,
    key: u64,
}
impl Drop for CodexRealtimeSubscription {
    fn drop(&mut self) {
        if let Some(inner) = self.inner.upgrade() {
            inner.state.lock().observers.remove(&self.key);
        }
    }
}
/// If the caller drops the start future, clear only that attempt. Otherwise a
/// later call can be locked out forever by an abandoned pending handshake.
struct Attempt<'a>(&'a CodexRealtimeSession, u64);
impl Drop for Attempt<'_> {
    fn drop(&mut self) {
        let mut state = self.0.0.state.lock();
        if state.pending.as_ref().is_some_and(|p| p.id == self.1) {
            state.pending = None;
            state.active = false;
            if let Ok(handle) = tokio::runtime::Handle::try_current()
                && let Some(w) = self.0.0.wire.upgrade()
            {
                let thread = self.0.0.thread.clone();
                handle.spawn(async move {
                    let _ = w
                        .call("thread/realtime/stop", json!({"threadId":thread}))
                        .await;
                });
            }
        }
    }
}
impl CodexRealtimeSession {
    pub(super) fn attach(wire: &Arc<Wire>, kernel: &SessionKernel) -> Result<(Self, Subscription)> {
        let this = Self(Arc::new(Inner {
            wire: Arc::downgrade(wire),
            thread: kernel.id().into(),
            redactor: kernel.redactor().clone(),
            state: Default::default(),
        }));
        let weak = Arc::downgrade(&this.0);
        let listener = kernel.subscribe(Some(&kernel.start()), move |raw| {
            let Some(inner) = weak.upgrade() else { return };
            if !raw.is_root(&inner.thread) {
                return;
            }
            let session = Self(inner);
            match &raw.record {
                Record::Frame { body } if body.ty.starts_with("thread/realtime/") => {
                    session.observe(project_realtime_event(&body.ty, body.native.clone()))
                }
                Record::Response {
                    body: ResponseBody::Exited { reason, .. },
                    ..
                } => session.exited(reason.as_deref().unwrap_or("app-server exited")),
                _ => {}
            }
        })?;
        Ok((this, listener))
    }
    fn observe(&self, event: CodexRealtimeEvent) {
        let listeners = {
            let mut state = self.0.state.lock();
            if state.exited.is_some() {
                return;
            }
            state.observe(&event);
            state.channels.retain(|tx| tx.send(event.clone()).is_ok());
            state.observers.values().cloned().collect::<Vec<_>>()
        };
        for listener in listeners {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| listener(&event)));
        }
    }
    pub(super) fn exited(&self, reason: &str) {
        let mut s = self.0.state.lock();
        if s.exited.is_none() {
            s.exited = Some(reason.into());
            s.active = false;
            s.fail(format!(
                "Codex app-server exited before realtime SDP answer ({reason})"
            ));
            s.channels.clear();
            s.observers.clear();
        }
    }
    fn wire(&self) -> Result<Arc<Wire>> {
        if let Some(reason) = &self.0.state.lock().exited {
            return Err(Error::Unavailable(format!(
                "Codex session is no longer running ({reason})"
            )));
        }
        self.0
            .wire
            .upgrade()
            .ok_or_else(|| Error::Unavailable("Codex session is no longer running".into()))
    }
    pub fn active(&self) -> bool {
        self.0.state.lock().active
    }
    pub fn events(&self) -> mpsc::UnboundedReceiver<CodexRealtimeEvent> {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut s = self.0.state.lock();
        if s.exited.is_none() {
            s.channels.push(tx)
        }
        rx
    }
    pub fn on_event(
        &self,
        listener: impl Fn(&CodexRealtimeEvent) + Send + Sync + 'static,
    ) -> CodexRealtimeSubscription {
        let mut s = self.0.state.lock();
        s.next += 1;
        let key = s.next;
        if s.exited.is_none() {
            s.observers.insert(key, Arc::new(listener));
        }
        CodexRealtimeSubscription {
            inner: Arc::downgrade(&self.0),
            key,
        }
    }
    pub async fn start_webrtc(
        &self,
        o: CodexRealtimeStartWebrtcOptions,
    ) -> Result<CodexRealtimeWebrtcStarted> {
        let timeout = o.timeout.unwrap_or(Duration::from_secs(20));
        if timeout.as_millis() == 0 || timeout.as_millis() > i32::MAX as u128 {
            return Err(Error::invalid("invalid realtime timeout"));
        }
        if o.sdp.trim().is_empty() {
            return Err(Error::invalid(
                "Codex realtime WebRTC start requires a non-empty SDP offer",
            ));
        }
        let wire = self.wire()?;
        let params = build_realtime_start_params(&self.0.thread, &o);
        let cancel = o.signal.unwrap_or_default();
        let (tx, rx) = oneshot::channel();
        let id = {
            let mut s = self.0.state.lock();
            if s.exited.is_some() {
                return Err(Error::Unavailable(
                    "Codex session is no longer running".into(),
                ));
            }
            if s.pending.is_some() {
                return Err(Error::invalid(
                    "A Codex realtime handshake is already in progress",
                ));
            }
            if s.active {
                return Err(Error::invalid("A Codex realtime session is already active"));
            }
            if cancel.is_cancelled() {
                return Err(Error::Cancelled);
            }
            s.next += 1;
            let id = s.next;
            s.pending = Some(Pending {
                id,
                started: None,
                sdp: None,
                tx,
            });
            s.active = true;
            id
        };
        let _guard = Attempt(self, id);
        let request = async {
            let reply = wire
                .request("thread/realtime/start", params, false, None, timeout)
                .await;
            if let Err(err) = reply {
                let mut s = self.0.state.lock();
                if s.pending.as_ref().is_some_and(|p| p.id == id) {
                    s.fail(self.0.redactor.text(&err.message))
                }
            }
            std::future::pending::<()>().await
        };
        tokio::select! {biased;
            result=rx=>result.map_err(|_|Error::protocol("Codex realtime handshake interrupted"))?,
            _=cancel.cancelled()=>Err(Error::Cancelled),
            _=tokio::time::sleep(timeout)=>Err(Error::timeout("Codex realtime SDP answer")),
            _=request=>unreachable!()
        }
    }
    async fn call(&self, method: &str, v: Value) -> Result<()> {
        self.wire()?
            .call(method, v)
            .await
            .map_err(|e| Error::protocol(self.0.redactor.text(&e.message)))?;
        Ok(())
    }
    pub async fn stop(&self) -> Result<()> {
        let r = self
            .call("thread/realtime/stop", json!({"threadId":self.0.thread}))
            .await;
        let mut s = self.0.state.lock();
        s.active = false;
        s.fail("Codex realtime session stopped before SDP answer".into());
        r
    }
    pub async fn append_text(&self, text: &str, role: Option<CodexRealtimeTextRole>) -> Result<()> {
        self.call(
            "thread/realtime/appendText",
            json!({"threadId":self.0.thread,"text":text,"role":role.unwrap_or_default()}),
        )
        .await
    }
    pub async fn append_speech(&self, text: &str) -> Result<()> {
        self.call(
            "thread/realtime/appendSpeech",
            json!({"threadId":self.0.thread,"text":text}),
        )
        .await
    }
}
pub fn experimental_codex_realtime(session: &Session) -> Option<CodexRealtimeSession> {
    session.driver_as::<Driver>().map(|d| d.realtime.clone())
}
