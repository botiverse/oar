//! Deterministic in-process adapter for consumer tests. It uses the same
//! admission, delivery, observation and disposal path as process adapters.
use crate::*;
use futures_util::{FutureExt, future::BoxFuture};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{
    future::Future,
    panic::AssertUnwindSafe,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};
use tokio_util::sync::CancellationToken;

pub(crate) const APPROVAL_REFUSAL: &str = "The scripted runtime asks no approval requests";
type Script = Arc<dyn Fn(ScriptedTurn) -> BoxFuture<'static, Result<()>> + Send + Sync>;
#[derive(Clone)]
pub struct ScriptedRuntime {
    pub id: String,
    pub model: String,
    pub steer: bool,
    script: Script,
}
pub fn scripted_runtime<F, Fut>(turn: F) -> ScriptedRuntime
where
    F: Fn(ScriptedTurn) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<()>> + Send + 'static,
{
    ScriptedRuntime {
        id: "scripted".into(),
        model: "scripted-1".into(),
        steer: true,
        script: Arc::new(move |t| Box::pin(turn(t))),
    }
}
impl ScriptedRuntime {
    pub fn named(mut self, name: impl Into<String>) -> Self {
        self.id = name.into();
        self
    }
    pub fn with_steer(mut self, enabled: bool) -> Self {
        self.steer = enabled;
        self
    }
    pub async fn session(&self, options: SessionOptions) -> Result<Session> {
        options.validate()?;
        if options.approvals.is_some() {
            return Err(Error::unsupported("approvals", APPROVAL_REFUSAL));
        }
        for (name, provided) in [
            ("effort", options.effort.is_some()),
            ("modelRequests", options.model_requests.is_some()),
            ("fork", options.fork.is_some()),
        ] {
            if provided {
                return Err(Error::unsupported(
                    name,
                    "scripted runtime does not expose this setting",
                ));
            }
        }
        let k = SessionKernel::configured(options.resume.clone().unwrap_or_else(new_id), &options)?;
        k.opened(PlacementRequest::Auto, SessionPlacement::InProcess)?;
        k.frame(FrameBody::new(
            "scripted/model",
            json!({"model":self.model}),
            vec![EventBody::Model {
                model: self.model.clone(),
            }],
        ));
        let driver = ScriptDriver {
            options: Arc::new(options),
            runtime: self.clone(),
            state: Arc::new(ScriptState {
                kernel: k.clone(),
                totals: Mutex::default(),
                active: Mutex::default(),
                tasks: Arc::default(),
            }),
        };
        Ok(Session::from_adapter(
            k,
            SessionCapabilities {
                images: true,
                ..Default::default()
            },
            Arc::new(driver),
        ))
    }
}
struct Active {
    cancel: CancellationToken,
    steered: Mutex<Vec<String>>,
    done: AtomicBool,
}
struct ScriptState {
    kernel: SessionKernel,
    totals: Mutex<TokenTotals>,
    active: Mutex<Option<Arc<Active>>>,
    tasks: Arc<AtomicU64>,
}
impl ScriptState {
    fn finish(&self, turn: &Arc<Active>, outcome: TurnOutcome) {
        if turn.done.swap(true, Ordering::AcqRel) {
            return;
        }
        let mut active = self.active.lock();
        if !active.as_ref().is_some_and(|a| Arc::ptr_eq(a, turn)) {
            return;
        }
        *active = None;
        drop(active);
        let tokens = *self.totals.lock();
        let total = tokens.input + tokens.output;
        let usage = UsageReport {
            tokens: Some(tokens),
            context: Some(ContextUsage {
                tokens: Some(total),
                context_window: Some(200_000),
                percent: Some(total as f64 / 200_000.0 * 100.0),
            }),
            ..Default::default()
        };
        self.kernel.frame(FrameBody::new(
            "scripted/end",
            json!({"outcome":outcome}),
            vec![EventBody::Usage { usage }, EventBody::end(outcome)],
        ));
    }
    fn stop(&self) -> bool {
        let current = self.active.lock().clone();
        if let Some(a) = current {
            a.cancel.cancel();
            self.finish(&a, TurnOutcome::Aborted);
            true
        } else {
            false
        }
    }
}
struct ScriptDriver {
    runtime: ScriptedRuntime,
    state: Arc<ScriptState>,
    options: Arc<SessionOptions>,
}
impl Drop for ScriptDriver {
    fn drop(&mut self) {
        if let Some(a) = self.state.active.lock().take() {
            a.done.store(true, Ordering::Release);
            a.cancel.cancel()
        }
    }
}
fn tokens(text: &str) -> i64 {
    text.encode_utf16().count().div_ceil(4) as i64
}
#[async_trait::async_trait]
impl SessionAdapter for ScriptDriver {
    fn features(&self) -> SessionFeatures {
        SessionFeatures {
            steer: self.runtime.steer,
            ..Default::default()
        }
    }
    async fn dispatch(
        &self,
        _request: &RawEvent,
        body: &RequestBody,
        _images: &[LoadedImage],
    ) -> Result<ResponseBody> {
        let inactive = || ResponseBody::rejected(RejectionCode::NoActiveTurn, "no active turn");
        match body {
            RequestBody::Prompt(i) => {
                let active = Arc::new(Active {
                    cancel: CancellationToken::new(),
                    steered: Mutex::default(),
                    done: AtomicBool::new(false),
                });
                {
                    let mut current = self.state.active.lock();
                    if current.is_some() {
                        return Ok(ResponseBody::rejected(RejectionCode::Busy, "busy"));
                    }
                    *current = Some(active.clone());
                }
                self.state.totals.lock().input += tokens(&i.input);
                let state = self.state.clone();
                let turn = ScriptedTurn {
                    input: i.input.clone(),
                    images: i.images.clone(),
                    options: self.options.clone(),
                    signal: active.cancel.clone(),
                    active: active.clone(),
                    state: state.clone(),
                    calls: Arc::default(),
                };
                let work = self.runtime.script.clone();
                tokio::spawn(async move {
                    tokio::task::yield_now().await;
                    let outcome = tokio::select! {
                        biased;
                        _=active.cancel.cancelled()=>TurnOutcome::Aborted,
                        result=AssertUnwindSafe(async{work(turn).await}).catch_unwind()=>match result{
                            Ok(Ok(()))=>TurnOutcome::completed(),
                            Ok(Err(e))=>TurnOutcome::failed(FailureClass::Unknown,e.to_string()),
                            Err(_)=>TurnOutcome::failed(FailureClass::Unknown,"scripted turn panicked")
                        }
                    };
                    state.finish(&active, outcome);
                });
            }
            RequestBody::Steer(i) => {
                let Some(a) = self.state.active.lock().clone() else {
                    return Ok(inactive());
                };
                a.steered.lock().push(i.input.clone());
            }
            RequestBody::Abort => {
                if !self.state.stop() {
                    return Ok(inactive());
                }
            }
            _ => {
                return Ok(ResponseBody::rejected(
                    RejectionCode::Unsupported,
                    "unsupported scripted control",
                ));
            }
        }
        Ok(ResponseBody::accepted())
    }
    async fn close(&self) -> Result<Option<ResponseBody>> {
        self.state.stop();
        self.state.kernel.process_exited(Some(0), None);
        Ok(None)
    }
}
#[derive(Clone)]
pub struct ScriptedTurn {
    pub input: String,
    pub images: Vec<InputImage>,
    pub options: Arc<SessionOptions>,
    pub signal: CancellationToken,
    active: Arc<Active>,
    state: Arc<ScriptState>,
    calls: Arc<AtomicU64>,
}
impl ScriptedTurn {
    pub fn steered(&self) -> Vec<String> {
        self.active.steered.lock().clone()
    }
    fn live(&self) -> bool {
        !self.active.done.load(Ordering::Acquire)
            && !self.signal.is_cancelled()
            && self.state.kernel.unreachable().is_none()
    }
    pub fn emit(&self, ty: &str, native: Value, events: Vec<EventBody>) {
        if self.live() {
            self.state.kernel.frame(FrameBody::new(ty, native, events));
        }
    }
    pub fn say(&self, text: impl Into<String>) {
        if !self.live() {
            return;
        }
        let text = text.into();
        self.state.totals.lock().output += tokens(&text);
        self.emit(
            "scripted/text",
            json!({"text":text}),
            vec![EventBody::text(text)],
        );
    }
    pub fn think(&self, text: impl Into<String>) {
        let text = text.into();
        self.emit(
            "scripted/reasoning",
            json!({"text":text}),
            vec![EventBody::Reasoning {
                content: ReasoningContent::Text { text },
                message_id: None,
            }],
        )
    }
    pub fn exit(&self, code: Option<i32>) {
        if !self.live() {
            return;
        }
        self.active.done.store(true, Ordering::Release);
        self.state.active.lock().take();
        self.state.kernel.process_exited(code, None);
        self.active.cancel.cancel()
    }
    pub async fn tool<F, Fut>(&self, name: &str, input: &str, work: F) -> Result<()>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<Value>>,
    {
        if !self.live() {
            return Ok(());
        }
        let id = format!("call-{}", self.calls.fetch_add(1, Ordering::Relaxed) + 1);
        self.emit(
            "scripted/tool_start",
            json!({"callId":id,"name":name,"input":input}),
            vec![EventBody::tool_start(&id, name, Some(input.into()))],
        );
        let value = work().await;
        let (output, result) = match &value {
            Ok(v) => (v.clone(), ToolResult::Ok),
            Err(e) => (Value::String(e.to_string()), ToolResult::Failed),
        };
        self.emit(
            "scripted/tool_end",
            json!({"callId":id,"output":output,"result":result}),
            vec![EventBody::tool_end(id, tool_content(&output), Some(result))],
        );
        value.map(|_| ())
    }
    pub fn task(&self, spec: ScriptedTaskSpec) -> ScriptedTask {
        let task_id = format!(
            "task-{}",
            self.state.tasks.fetch_add(1, Ordering::Relaxed) + 1
        );
        let event = EventBody::TaskStarted {
            task_id: task_id.clone(),
            task_type: spec.task_type,
            background: spec.background,
            description: spec.description,
            native_type: None,
            tool_call_id: None,
            child_session_id: None,
            model: None,
            ambient: None,
        };
        self.emit("scripted/task_started", json!(event), vec![event]);
        ScriptedTask {
            task_id,
            open: Arc::new(AtomicBool::new(self.live())),
            kernel: self.state.kernel.clone(),
        }
    }
}
pub struct ScriptedTaskSpec {
    pub task_type: TaskType,
    pub description: Option<String>,
    pub background: Option<bool>,
}
#[derive(Clone)]
pub struct ScriptedTask {
    pub task_id: String,
    open: Arc<AtomicBool>,
    kernel: SessionKernel,
}
impl ScriptedTask {
    pub fn update(&self, status: Option<TaskStatus>, description: Option<String>) {
        if self.open.load(Ordering::Acquire) && self.kernel.unreachable().is_none() {
            let event = EventBody::TaskUpdated {
                task_id: self.task_id.clone(),
                status,
                description,
                background: None,
                error: None,
            };
            self.kernel.frame(FrameBody::new(
                "scripted/task_updated",
                json!(event),
                vec![event],
            ));
        }
    }
    pub fn end(
        &self,
        status: TaskEndStatus,
        summary: Option<String>,
        output: Option<String>,
        output_file: Option<String>,
    ) {
        if self.open.swap(false, Ordering::AcqRel) && self.kernel.unreachable().is_none() {
            let event = EventBody::TaskEnded {
                task_id: self.task_id.clone(),
                status,
                summary,
                output,
                output_file,
            };
            self.kernel.frame(FrameBody::new(
                "scripted/task_ended",
                json!(event),
                vec![event],
            ));
        }
    }
}
