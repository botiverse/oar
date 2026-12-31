//! The public session and the adapter boundary.
use crate::*;
use async_trait::async_trait;
use futures_util::FutureExt;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, VecDeque},
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
    time::Duration,
};
use tokio::sync::{Notify, mpsc::UnboundedReceiver, watch};
use tokio_util::sync::CancellationToken;

mod delivery;
mod turns;
pub use delivery::*;
pub use turns::*;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueueCapability {
    pub durable: bool,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCapabilities {
    pub queue: QueueCapability,
    pub attribution: AttributionTier,
    pub images: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_memory: Option<NativeMemory>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeMemory {
    On,
    Off,
}
impl Default for SessionCapabilities {
    fn default() -> Self {
        Self {
            queue: QueueCapability::default(),
            attribution: AttributionTier::None,
            images: false,
            native_memory: None,
        }
    }
}
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SessionFeatures {
    pub steer: bool,
    pub native_queue: bool,
    pub native_withdraw: bool,
    pub stop_task: bool,
    pub compact: bool,
    pub configure: bool,
    pub compact_while_running: bool,
    pub compaction_by_response: bool,
    pub goals: bool,
    pub user_questions: bool,
    pub approvals: bool,
    pub native_session_file: bool,
    pub resources: bool,
    pub last_model_request: bool,
    pub context_breakdown: bool,
    pub native_admission: bool,
    pub retry_held_on_busy: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionResources {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    pub rss: u64,
    pub processes: usize,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionQuery {
    Resources,
    NativeSessionFile,
    LastModelRequest,
    ContextBreakdown,
}
#[serde_with::skip_serializing_none]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct QuestionResponse {
    pub selected: Option<Vec<String>>,
    pub text: Option<String>,
}
#[serde_with::skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum UserQuestionAnswer {
    Answered {
        answers: BTreeMap<String, QuestionResponse>,
    },
    Declined {
        reason: Option<String>,
    },
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum AnswerQuestionOutcome {
    Answered {
        request_id: String,
        seq: i64,
        response: RecordRef,
    },
    Rejected {
        request_id: String,
        code: String,
        reason: String,
    },
}

impl AnswerQuestionOutcome {
    pub(crate) fn rejected(id: &str, code: &str, reason: impl Into<String>) -> Self {
        Self::Rejected {
            request_id: id.into(),
            code: code.into(),
            reason: reason.into(),
        }
    }

    pub(crate) fn from_write(k: &SessionKernel, id: &str, result: Result<RecordRef>) -> Self {
        match result {
            Ok(response) => Self::Answered {
                request_id: id.into(),
                seq: response.seq,
                response,
            },
            Err(error) => {
                let code = match error {
                    Error::Rejected {
                        code: RejectionCode::RuntimeExited,
                        ..
                    } => "runtime_exited",
                    Error::Rejected {
                        code: RejectionCode::Disposed | RejectionCode::SessionReleased,
                        ..
                    } => "disposed",
                    Error::UnsupportedOption { .. } => "unsupported",
                    _ => "error",
                };
                Self::rejected(id, code, k.redactor().text(&error.to_string()))
            }
        }
    }
}

/// A driver only handles native operations. The session owns control records,
/// cursor replay, held queues, admission checks and the observation folds.
/// A driver may publish frames before the dispatch future resolves.
#[async_trait]
pub trait SessionAdapter: std::any::Any + Send + Sync + 'static {
    fn features(&self) -> SessionFeatures {
        SessionFeatures::default()
    }
    /// Busy state outside visible native turns, e.g. an accepted steer whose
    /// parent ended while its successor is still waiting for admission.
    fn pending_native_work(&self) -> bool {
        false
    }
    /// Reject invalid live settings before checking whether the session is idle.
    /// This check must not send anything to the runtime.
    fn configuration_refusal(&self, _change: &SessionConfiguration) -> Option<String> {
        None
    }
    /// Durable adapters may recognize an already accepted id during a running turn.
    async fn duplicate_prompt(&self, _input: &Input) -> Result<Option<ResponseBody>> {
        Ok(None)
    }
    /// Return a frame type once if parked input must be dropped after a lost turn.
    fn take_interrupted_queue(&self) -> Option<&'static str> {
        None
    }
    fn response_span(&self, _request: &RequestBody, _decision: &ResponseBody) -> Option<String> {
        None
    }
    /// Per-request observer for protocols that confirm a compaction over multiple frames.
    fn compaction_observer(&self, _request_id: &str) -> Option<CompactionObserver> {
        None
    }
    fn compaction_settlement(&self, _frame: &RawEvent) -> Option<CompactionSettlement> {
        None
    }
    async fn dispatch(
        &self,
        request: &RawEvent,
        body: &RequestBody,
        images: &[LoadedImage],
    ) -> Result<ResponseBody>;
    /// Stop owned work. Return a release or exit response unless the driver
    /// already called SessionKernel::process_exited. An error or a rejected
    /// response fails this attempt and allows a subsequent dispose to retry.
    async fn close(&self) -> Result<Option<ResponseBody>> {
        Ok(Some(ResponseBody::Exited {
            code: Some(0),
            reason: None,
        }))
    }
    async fn query(&self, _query: SessionQuery) -> Result<Option<Value>> {
        Ok(None)
    }
    /// Settle a pending approval and return the recorded, redacted response.
    async fn answer_approval(
        &self,
        id: &str,
        _decision: ApprovalDecision,
    ) -> AnswerApprovalOutcome {
        AnswerApprovalOutcome::rejected(
            id,
            AnswerApprovalRejectionCode::Unsupported,
            "host approvals are unavailable",
        )
    }
    /// Return the public (redacted) version of the native reply, or a rejection.
    async fn answer(&self, _id: &str, _answer: UserQuestionAnswer) -> Result<Value> {
        Err(Error::unsupported(
            "userQuestions",
            "user questions are unavailable",
        ))
    }
    /// Adapters that serialize writes with incoming frames can commit the
    /// response before releasing those frames. Existing adapters can keep
    /// implementing only `answer` and use the session log for admission.
    async fn answer_question(
        &self,
        kernel: &SessionKernel,
        id: &str,
        answer: UserQuestionAnswer,
    ) -> AnswerQuestionOutcome {
        let mut resolved = false;
        for record in kernel.records().into_iter().rev() {
            if matches!(&record.record, Record::Request { direction: RequestDirection::ToApp, id: key, .. } if key == id)
            {
                let prompt = match record.request() {
                    Some(RequestBody::Native { ty, native }) => user_question_of(ty, native),
                    _ => None,
                };
                let Some(prompt) = prompt else {
                    return AnswerQuestionOutcome::rejected(
                        id,
                        "unknown_request",
                        "no matching question",
                    );
                };
                if resolved {
                    return AnswerQuestionOutcome::rejected(
                        id,
                        "already_resolved",
                        "question was already resolved",
                    );
                }
                if let Err(error) = prompt.validate_answer(&answer) {
                    return AnswerQuestionOutcome::from_write(kernel, id, Err(error));
                }
                let result = self
                    .answer(id, answer)
                    .await
                    .and_then(|native| kernel.answer_at(id, native, RecordAt::at(&record)));
                return AnswerQuestionOutcome::from_write(kernel, id, result);
            }
            resolved |= record.response().is_some() && record.request_id() == Some(id)
                || record.events().iter().any(|e| matches!(e, EventBody::AppRequestCancelled { request_id } if request_id == id));
        }
        AnswerQuestionOutcome::rejected(id, "unknown_request", "question is unknown")
    }
}
struct QueuedInput {
    seq: i64,
    input: Input,
    images: Vec<LoadedImage>,
    retry_after: Option<i64>,
}
impl HeldInput for QueuedInput {
    fn input_id(&self) -> Option<&str> {
        self.input.input_id.as_deref()
    }
}
type Completion = watch::Receiver<Option<std::result::Result<(), String>>>;
struct Inner {
    kernel: SessionKernel,
    driver: Arc<dyn SessionAdapter>,
    capabilities: SessionCapabilities,
    held: Mutex<VecDeque<QueuedInput>>,
    queue_gate: tokio::sync::Mutex<()>,
    last_turn_end: AtomicI64,
    dispose: Mutex<Option<Completion>>,
    answering: Mutex<std::collections::HashSet<String>>,
    watcher: Mutex<Option<Subscription>>,
    shutdown: CancellationToken,
    interrupt: delivery::Interrupts,
}
impl Drop for Inner {
    fn drop(&mut self) {
        self.shutdown.cancel()
    }
}
/// Cloneable handle to one session. Dropping the last handle cancels the
/// background drain. Call dispose for confirmed teardown and the exit record.
#[derive(Clone)]
pub struct Session(Arc<Inner>);
impl std::fmt::Debug for Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Session")
            .field("id", &self.id())
            .field("capabilities", &self.capabilities())
            .finish_non_exhaustive()
    }
}
fn refusal(err: Error) -> ResponseBody {
    let code = match err {
        Error::UnsupportedOption { .. } => RejectionCode::Unsupported,
        Error::SessionNotFound(_) => RejectionCode::SessionNotFound,
        Error::Cancelled => RejectionCode::Aborted,
        Error::Rejected { code, .. } => code,
        _ => RejectionCode::Error,
    };
    ResponseBody::rejected(code, err.to_string())
}
fn identify(mut input: Input) -> Result<Input> {
    if let Some(id) = &input.input_id {
        if id.len() != 36 || uuid::Uuid::parse_str(id).is_err() {
            return Err(Error::invalid("inputId must be a UUID"));
        }
    } else {
        input.input_id = Some(new_id())
    }
    Ok(input)
}
impl Session {
    pub fn from_adapter(
        kernel: SessionKernel,
        capabilities: SessionCapabilities,
        driver: Arc<dyn SessionAdapter>,
    ) -> Self {
        let drain = Arc::new(Notify::new());
        let shutdown = CancellationToken::new();
        let inner = Arc::new(Inner {
            kernel,
            capabilities,
            driver,
            held: Mutex::new(VecDeque::new()),
            queue_gate: Default::default(),
            last_turn_end: AtomicI64::new(-1),
            dispose: Mutex::new(None),
            answering: Mutex::default(),
            watcher: Mutex::new(None),
            shutdown: shutdown.clone(),
            interrupt: Default::default(),
        });
        let weak = Arc::downgrade(&inner);
        let notify = drain.clone();
        let owner = weak.clone();
        *inner.watcher.lock() = Some(
            inner
                .kernel
                .subscribe(None, move |r| {
                    if r.events()
                        .iter()
                        .any(|e| matches!(e, EventBody::TurnEnded { .. }))
                        && let Some(inner) = owner.upgrade()
                        && r.is_root(inner.kernel.id())
                    {
                        inner.last_turn_end.fetch_max(r.seq, Ordering::AcqRel);
                    }
                    if matches!(r.record, Record::Response { .. })
                        || matches!(&r.record,Record::Frame{body} if body.response_to.is_some())
                        || r.events().iter().any(|e| {
                            matches!(
                                e,
                                EventBody::TurnEnded { .. }
                                    | EventBody::InputDropped { .. }
                                    | EventBody::InputHandled { .. }
                                    | EventBody::CompactionEnded { .. }
                            )
                        })
                    {
                        notify.notify_one()
                    }
                })
                .expect("live-only subscription"),
        );
        tokio::spawn(async move {
            loop {
                tokio::select! {_ = shutdown.cancelled()=>break,_=drain.notified()=>{}}
                let Some(inner) = weak.upgrade() else { break };
                Session(inner).drain_one().await;
            }
        });
        Self(inner)
    }
    pub fn id(&self) -> &str {
        self.0.kernel.id()
    }
    pub(crate) fn driver_as<T: SessionAdapter>(&self) -> Option<&T> {
        (self.0.driver.as_ref() as &dyn std::any::Any).downcast_ref()
    }
    pub fn capabilities(&self) -> SessionCapabilities {
        self.0.capabilities
    }
    pub fn features(&self) -> SessionFeatures {
        self.0.driver.features()
    }
    pub fn can_withdraw(&self) -> bool {
        !self.features().native_queue || self.features().native_withdraw
    }
    pub fn placement(&self) -> Option<SessionPlacement> {
        self.0.kernel.placement()
    }
    pub fn cursor(&self) -> Cursor {
        self.0.kernel.cursor()
    }
    pub fn start(&self) -> Cursor {
        self.0.kernel.start()
    }
    pub fn raw_events(&self, cursor: Option<&Cursor>) -> Result<UnboundedReceiver<RecordRef>> {
        self.0.kernel.raw_events(cursor)
    }
    pub fn events(&self, cursor: Option<&Cursor>) -> Result<EventStream> {
        self.0.kernel.events(cursor)
    }
    pub fn subscribe<F: Fn(RecordRef) + Send + Sync + 'static>(
        &self,
        cursor: Option<&Cursor>,
        observer: F,
    ) -> Result<Subscription> {
        self.0.kernel.subscribe(cursor, observer)
    }
    pub fn records(&self) -> Vec<RecordRef> {
        self.0.kernel.records()
    }
    pub fn graph(&self) -> SessionGraph {
        self.0.kernel.graph()
    }
    pub fn status(&self) -> QueryResult<AgentStatus> {
        self.0.kernel.status()
    }
    pub fn model(&self) -> QueryResult<Option<String>> {
        model_of(&self.records(), Some(self.id()))
    }
    pub fn effort(&self) -> QueryResult<Option<String>> {
        effort_of(&self.records(), Some(self.id()))
    }
    pub fn service_tier(&self) -> QueryResult<Option<String>> {
        service_tier_of(&self.records(), Some(self.id()))
    }
    pub fn context_usage(&self) -> QueryResult<Option<ContextUsage>> {
        context_usage_of(&self.records(), Some(self.id()))
    }
    pub fn usage(&self) -> QueryResult<SessionUsage> {
        usage_of(&self.records(), Some(self.id()))
    }
    pub fn conversation(&self) -> ConversationState {
        conversation_of(&self.records())
    }
    pub async fn prompt(&self, input: impl Into<Input>) -> Result<ControlOutcome> {
        let mut input = identify(input.into())?;
        input.admission = self
            .features()
            .native_admission
            .then_some(InputAdmission::Native);
        self.control(RequestBody::Prompt(input)).await
    }
    pub async fn steer(&self, input: impl Into<Input>) -> Result<ControlOutcome> {
        self.control(RequestBody::Steer(identify(input.into())?))
            .await
    }
    pub async fn queue(&self, input: impl Into<Input>) -> Result<ControlOutcome> {
        self.control(RequestBody::Queue(identify(input.into())?))
            .await
    }
    pub async fn withdraw(&self, input_id: impl Into<String>) -> Result<ControlOutcome> {
        self.control(RequestBody::Withdraw {
            input_id: input_id.into(),
        })
        .await
    }
    pub async fn stop_task(&self, task_id: impl Into<String>) -> Result<ControlOutcome> {
        self.control(RequestBody::StopTask {
            task_id: task_id.into(),
        })
        .await
    }
    pub async fn abort(&self) -> Result<ControlOutcome> {
        self.control(RequestBody::Abort).await
    }
    /// Change the model or reasoning effort of an idle session in one operation.
    /// Check `features().configure` first. A successful change is confirmed by
    /// the runtime. Codex 0.133.0+ supports changes but cannot clear effort.
    ///
    /// ```
    /// use oar::{Result, Session, SessionConfiguration};
    ///
    /// async fn select_model(session: &Session) -> Result<()> {
    ///     if session.features().configure {
    ///         let change = SessionConfiguration::new().model("gpt-5.1").effort("low");
    ///         session.configure(change).await?.ensure_accepted()?;
    ///     }
    ///     Ok(())
    /// }
    /// ```
    pub async fn configure(&self, configuration: SessionConfiguration) -> Result<ControlOutcome> {
        self.control(RequestBody::Configure { configuration }).await
    }
    pub async fn goal_set(&self, options: GoalSetOptions) -> Result<ControlOutcome> {
        self.control(RequestBody::GoalSet { options }).await
    }
    pub async fn goal_read(&self) -> Result<ControlOutcome> {
        self.control(RequestBody::GoalRead).await
    }
    pub async fn goal_clear(&self) -> Result<ControlOutcome> {
        self.control(RequestBody::GoalClear).await
    }
    async fn control(&self, body: RequestBody) -> Result<ControlOutcome> {
        if let Some(i) = body.input()
            && !matches!(body, RequestBody::Prompt(_))
            && (!i.carries.is_empty() || i.admission.is_some())
        {
            return Err(Error::invalid(
                "only prompt can carry previous inputs or request admission",
            ));
        }
        let session = self.clone();
        // Dropping a waiting caller must not strand a request without its response.
        tokio::spawn(async move {
            // Publish a held item and its acceptance as one operation relative to withdrawal and draining.
            let _gate = if !session.features().native_queue
                && matches!(body, RequestBody::Queue(_) | RequestBody::Withdraw { .. })
            {
                Some(session.0.queue_gate.lock().await)
            } else {
                None
            };
            session.issue(body, None).await
        })
        .await
        .map_err(|_| Error::protocol("control task failed"))
    }
    async fn issue(&self, body: RequestBody, loaded: Option<&[LoadedImage]>) -> ControlOutcome {
        let k = &self.0.kernel;
        k.sync_exit().await;
        let features = self.features();
        if features.configure
            && let RequestBody::Configure { configuration } = &body
            && let Some(reason) = self.0.driver.configuration_refusal(configuration)
        {
            // Record the invalid request without reserving the idle boundary.
            // Kernel reachability still takes precedence over validation.
            return k
                .control(body, |_| async {
                    Ok(ResponseBody::rejected(RejectionCode::Unsupported, reason))
                })
                .await;
        }
        let (request, before, blocked) = k.begin_session(body.clone(), features);
        self.resolve_control(request, before, blocked, body, loaded)
            .await
    }
    async fn resolve_control(
        &self,
        request: RecordRef,
        before: AgentStatus,
        blocked: Option<ResponseBody>,
        body: RequestBody,
        loaded: Option<&[LoadedImage]>,
    ) -> ControlOutcome {
        let k = &self.0.kernel;
        let decision = if let Some(response) = blocked {
            response
        } else {
            match std::panic::AssertUnwindSafe(self.decide(&request, &body, &before, loaded))
                .catch_unwind()
                .await
            {
                Ok(Ok(response)) => response,
                Ok(Err(err)) => refusal(err),
                Err(_) => ResponseBody::rejected(RejectionCode::Error, "adapter control panicked"),
            }
        };
        if loaded.is_some()
            && let ResponseBody::Rejected {
                ref reason,
                code,
                ref native,
                failure,
            } = decision
            && code != RejectionCode::RuntimeExited
            && k.unreachable().is_none()
            && !(code == RejectionCode::Busy && self.features().retry_held_on_busy)
        {
            let id = request.request_id().unwrap_or_default().to_owned();
            let mut frame = FrameBody::new(
                "queue/refused",
                native
                    .clone()
                    .unwrap_or_else(|| json!({"code":code,"reason":reason})),
                vec![EventBody::InputDropped {
                    request_id: Some(id.clone()),
                    input_id: body.input().and_then(|i| i.carries.first()).cloned(),
                    reason: InputDrop::RuntimeRefused,
                    failure,
                    message: Some(reason.clone()),
                }],
            );
            frame.response_to = Some(id);
            k.frame(frame);
        }
        if let Some(span) = self.0.driver.response_span(&body, &decision) {
            let reply = k.respond_at(
                request.request_id().unwrap_or_default(),
                decision,
                RecordAt::span(span),
            );
            ControlOutcome::from_records(request, reply)
        } else {
            k.finish(request, decision)
        }
    }
    async fn decide(
        &self,
        request: &RawEvent,
        body: &RequestBody,
        before: &AgentStatus,
        loaded: Option<&[LoadedImage]>,
    ) -> Result<ResponseBody> {
        let features = self.features();
        let busy = before.busy() || self.0.driver.pending_native_work();
        let unsupported = || {
            Ok(ResponseBody::rejected(
                RejectionCode::Unsupported,
                "this session does not support this control",
            ))
        };
        match body {
            RequestBody::Prompt(i) if busy && loaded.is_none() => {
                return Ok(self
                    .0
                    .driver
                    .duplicate_prompt(i)
                    .await?
                    .unwrap_or_else(|| ResponseBody::rejected(RejectionCode::Busy, "busy")));
            }
            RequestBody::Steer(_) if !features.steer => return unsupported(),
            RequestBody::Steer(_) | RequestBody::Abort if !busy => {
                return Ok(ResponseBody::rejected(
                    RejectionCode::NoActiveTurn,
                    "no active turn",
                ));
            }
            RequestBody::Withdraw { input_id } if !features.native_queue => {
                return Ok(withdraw_held(&mut self.0.held.lock(), input_id));
            }
            RequestBody::Withdraw { .. } if !self.can_withdraw() => return unsupported(),
            RequestBody::StopTask { .. } if !features.stop_task => return unsupported(),
            RequestBody::GoalSet { .. } | RequestBody::GoalRead | RequestBody::GoalClear
                if !features.goals =>
            {
                return unsupported();
            }
            RequestBody::Configure { .. } if !features.configure => return unsupported(),
            RequestBody::Compact { .. } if !features.compact => return unsupported(),
            RequestBody::Compact { .. } if busy && !features.compact_while_running => {
                return Ok(ResponseBody::rejected(RejectionCode::Busy, "busy"));
            }
            _ => {}
        }
        if let Some(images) = loaded {
            return self.0.driver.dispatch(request, body, images).await;
        }
        let images = if let Some(input) = body.input() {
            load_images(&input.images, self.capabilities().images).await?
        } else {
            vec![]
        };
        if let Some(blocked) = self.0.kernel.unreachable() {
            return Ok(blocked);
        }
        // Image loading and reentrant observers can span a turn boundary. A
        // steer or abort identifies the turn active when the request was logged.
        if matches!(body, RequestBody::Steer(_) | RequestBody::Abort)
            && self.0.last_turn_end.load(Ordering::Acquire) > request.seq
        {
            return Ok(ResponseBody::rejected(
                RejectionCode::NoActiveTurn,
                "the target turn already ended",
            ));
        }
        if let RequestBody::Queue(input) = body
            && !features.native_queue
        {
            let mut held = self.0.held.lock();
            let pos = held.partition_point(|h| h.seq < request.seq);
            held.insert(
                pos,
                QueuedInput {
                    seq: request.seq,
                    input: input.clone(),
                    images,
                    retry_after: None,
                },
            );
            return Ok(ResponseBody::queued());
        }
        self.0.driver.dispatch(request, body, &images).await
    }
    async fn drain_one(&self) {
        let k = &self.0.kernel;
        let mut next = {
            let _gate = self.0.queue_gate.lock().await;
            if k.unreachable().is_some() {
                self.0.held.lock().clear();
                return;
            }
            if let Some(ty) = self.0.driver.take_interrupted_queue() {
                let dropped = std::mem::take(&mut *self.0.held.lock());
                for item in dropped {
                    k.frame(FrameBody::new(
                        ty,
                        Value::Null,
                        vec![EventBody::InputDropped {
                            input_id: item.input.input_id,
                            request_id: None,
                            reason: InputDrop::TurnInterrupted,
                            failure: None,
                            message: None,
                        }],
                    ));
                }
                return;
            }
            if k.native_busy() || self.0.driver.pending_native_work() {
                return;
            }
            let mut held = self.0.held.lock();
            if held
                .front()
                .and_then(|h| h.retry_after)
                .is_some_and(|n| self.0.last_turn_end.load(Ordering::Acquire) <= n)
            {
                return;
            }
            let Some(next) = held.pop_front() else { return };
            next
        };
        let mut input = next.input.clone();
        input.carries = input.input_id.take().into_iter().collect();
        input.admission = self
            .features()
            .native_admission
            .then_some(InputAdmission::Native);
        let outcome = self
            .issue(RequestBody::Prompt(input), Some(&next.images))
            .await;
        // A native steer can start between the prior end and this prompt.
        // Wait for its boundary before retrying, even if other controls wake us.
        if self.features().retry_held_on_busy
            && outcome.code == Some(RejectionCode::Busy)
            && k.unreachable().is_none()
        {
            next.retry_after = Some(outcome.request.seq);
            self.0.held.lock().push_front(next)
        }
    }
    async fn query(&self, query: SessionQuery) -> Result<Option<Value>> {
        if self.0.kernel.unreachable().is_some() && query != SessionQuery::NativeSessionFile {
            return Ok(None);
        }
        let supported = match query {
            SessionQuery::Resources => self.features().resources,
            SessionQuery::LastModelRequest => self.features().last_model_request,
            SessionQuery::ContextBreakdown => self.features().context_breakdown,
            SessionQuery::NativeSessionFile => self.features().native_session_file,
        };
        if !supported {
            return Err(Error::unsupported(
                format!("{query:?}"),
                "query not supported by this session",
            ));
        }
        let redactor = self.0.kernel.redactor();
        let mut result = self
            .0
            .driver
            .query(query)
            .await
            .map_err(|e| redactor.error(e))?;
        if let Some(value) = &mut result {
            redactor.value(value);
        }
        Ok(result)
    }
    pub async fn resources(&self) -> Result<Option<SessionResources>> {
        self.query(SessionQuery::Resources)
            .await?
            .map(serde_json::from_value)
            .transpose()
            .map_err(Into::into)
    }
    pub async fn native_session_file(&self) -> Result<Option<PathBuf>> {
        self.query(SessionQuery::NativeSessionFile)
            .await?
            .map(serde_json::from_value)
            .transpose()
            .map_err(Into::into)
    }
    pub async fn last_model_request(&self) -> Result<Option<Value>> {
        self.query(SessionQuery::LastModelRequest).await
    }
    pub async fn context_breakdown(&self) -> Result<Option<Value>> {
        self.query(SessionQuery::ContextBreakdown).await
    }
    /// Answer a pending native permission request. A rejected ambiguous decision
    /// leaves the request open for another decision. Cancellation also requires a
    /// native cancellation choice on protocols with an explicit option list.
    ///
    /// With [`ApprovalPolicy::Host`], handle [`Session::raw_events`] while
    /// the turn runs. Pass the request ID from the ToApp record. A host that
    /// cannot display a permission prompt can attempt to cancel it and check
    /// the returned outcome for an unsupported decision.
    ///
    /// ```
    /// use oar::{approval_of, AnswerApprovalOutcome, ApprovalDecision, RawEvent,
    ///           Record, RequestBody, RequestDirection, Session};
    ///
    /// async fn cancel_if_unattended(session: &Session, event: &RawEvent)
    ///     -> Option<AnswerApprovalOutcome>
    /// {
    ///     let Record::Request {
    ///         id, direction: RequestDirection::ToApp,
    ///         body: RequestBody::Native { ty, native },
    ///     } = &event.record else { return None };
    ///     let _prompt = approval_of(ty, native)?;
    ///     Some(session.answer_approval(id, ApprovalDecision::Cancel).await)
    /// }
    /// ```
    pub async fn answer_approval(
        &self,
        request_id: &str,
        decision: ApprovalDecision,
    ) -> AnswerApprovalOutcome {
        use AnswerApprovalRejectionCode as Code;
        if !self.features().approvals {
            return AnswerApprovalOutcome::rejected(
                request_id,
                Code::Unsupported,
                "approvals require host mode",
            );
        }
        self.0.kernel.sync_exit().await;
        if self.0.shutdown.is_cancelled() {
            return AnswerApprovalOutcome::rejected(request_id, Code::Disposed, "session disposed");
        }
        if let Some(ResponseBody::Rejected { code, reason, .. }) = self.0.kernel.unreachable() {
            let code = if code == RejectionCode::RuntimeExited {
                Code::RuntimeExited
            } else {
                Code::Disposed
            };
            return AnswerApprovalOutcome::rejected(request_id, code, reason);
        }
        self.0.driver.answer_approval(request_id, decision).await
    }
    pub async fn answer_question(
        &self,
        request_id: &str,
        answer: UserQuestionAnswer,
    ) -> AnswerQuestionOutcome {
        let reject =
            |code: &str, reason: &str| AnswerQuestionOutcome::rejected(request_id, code, reason);
        if !self.features().user_questions {
            return reject("unsupported", "user questions require host mode");
        }
        self.0.kernel.sync_exit().await;
        if self.0.shutdown.is_cancelled() {
            return reject("disposed", "session disposed");
        }
        if let Some(ResponseBody::Rejected { code, reason, .. }) = self.0.kernel.unreachable() {
            return reject(code.as_str(), &reason);
        }
        if !self.0.answering.lock().insert(request_id.into()) {
            return reject("already_resolved", "question is being answered");
        }
        // Poll inline for synchronous subscribers. After a partial write,
        // dropping the caller must not strand a request or truncate a frame.
        let session = self.clone();
        let id = request_id.to_owned();
        let mut write = Box::pin(async move {
            let result = session
                .0
                .driver
                .answer_question(&session.0.kernel, &id, answer)
                .await;
            session.0.answering.lock().remove(&id);
            result
        });
        if let std::task::Poll::Ready(outcome) = futures_util::poll!(&mut write) {
            return outcome;
        }
        tokio::spawn(write).await.unwrap_or_else(|_| {
            self.0.answering.lock().remove(request_id);
            reject("error", "question write interrupted")
        })
    }
    pub async fn dispose(&self) -> Result<()> {
        let mut rx = {
            let mut slot = self.0.dispose.lock();
            slot.get_or_insert_with(|| {
                let (tx, rx) = watch::channel(None);
                let session = self.clone();
                tokio::spawn(async move {
                    let result = session
                        .close()
                        .await
                        .map_err(|e| session.0.kernel.redactor().text(&e.to_string()));
                    if result.is_err() {
                        // Existing waiters keep this receiver. New callers can retry.
                        session.0.dispose.lock().take();
                    }
                    tx.send_replace(Some(result));
                });
                rx
            })
            .clone()
        };
        let result = rx
            .wait_for(Option::is_some)
            .await
            .map_err(|_| Error::protocol("disposal stopped without an outcome"))?
            .clone();
        result
            .unwrap_or_else(|| Err("disposal stopped".into()))
            .map_err(Error::protocol)
    }
    async fn close(&self) -> Result<()> {
        let k = &self.0.kernel;
        let request = k.request(RequestBody::Dispose);
        self.0.held.lock().clear();
        self.0.shutdown.cancel();
        let closed = std::panic::AssertUnwindSafe(async { self.0.driver.close().await })
            .catch_unwind()
            .await
            .unwrap_or_else(|_| Err(Error::protocol("session close handler panicked")));
        let body = match &closed {
            Ok(Some(body)) => body.clone(),
            Ok(None) => ResponseBody::accepted(),
            Err(err) => ResponseBody::rejected(RejectionCode::Error, err.to_string()),
        };
        k.finish_dispose(&request, body);
        match closed? {
            Some(ResponseBody::Rejected { code, reason, .. }) => {
                Err(Error::Rejected { code, reason })
            }
            _ => Ok(()),
        }
    }
}

// A driver can observe stdout EOF while stdin is still writable. Exercise
// the gap deterministically, without assuming any child startup latency.
#[cfg(test)]
#[tokio::test]
async fn eof_defers_questions_and_compaction_until_the_exit_record() {
    struct Driver;
    #[async_trait]
    impl SessionAdapter for Driver {
        fn features(&self) -> SessionFeatures {
            SessionFeatures {
                compact: true,
                user_questions: true,
                ..Default::default()
            }
        }
        async fn dispatch(
            &self,
            _: &RawEvent,
            _: &RequestBody,
            _: &[LoadedImage],
        ) -> Result<ResponseBody> {
            panic!("dispatched a control after EOF")
        }
    }
    let k = SessionKernel::new("s");
    let s = Session::from_adapter(k.clone(), SessionCapabilities::default(), Arc::new(Driver));
    let request = k.request_at(
        "q",
        RequestDirection::ToApp,
        RequestBody::Native {
            ty: "question".into(),
            native: json!({}),
        },
        RecordAt::default(),
    );
    k.output_closed();
    let question = s.answer_question("q", UserQuestionAnswer::Declined { reason: None });
    let compact = s.compact(CompactionOptions::default());
    tokio::pin!(question, compact);
    assert!(futures_util::poll!(&mut question).is_pending());
    assert!(futures_util::poll!(&mut compact).is_pending());
    assert_eq!(s.cursor().after_seq, request.seq);
    k.process_exited(Some(9), None);
    let exit = s.cursor().after_seq;
    assert!(
        matches!(question.await, AnswerQuestionOutcome::Rejected { code, .. } if code == "runtime_exited")
    );
    assert!(
        matches!(compact.await.unwrap(), CompactionOutcome::Rejected {
        request, code: RejectionCode::RuntimeExited, ..
    } if request.seq > exit)
    );
    s.dispose().await.unwrap();
}
