use super::*;
use serde_with::skip_serializing_none;
use std::collections::HashSet;
#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TurnTextPart {
    pub text: String,
    pub message_id: Option<String>,
    pub phase: Option<String>,
}
#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InputHandled {
    pub kind: String,
    pub request_id: String,
    pub input_id: Option<String>,
    pub seq: i64,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum TurnEnd {
    Outcome(TurnOutcome),
    Handled(InputHandled),
}
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum InterruptedBy {
    Timeout,
    Signal,
}
#[derive(Debug, Clone, Default)]
pub struct PromptRunOptions {
    pub timeout: Option<Duration>,
    pub signal: Option<CancellationToken>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum PromptRun {
    Handled {
        result: ControlOutcome,
        disposition: InputHandled,
    },
    Rejected {
        result: ControlOutcome,
        code: RejectionCode,
        reason: String,
    },
    Ended {
        result: ControlOutcome,
        outcome: TurnOutcome,
        text: String,
        text_parts: Vec<TurnTextPart>,
    },
    Interrupted {
        by: InterruptedBy,
        result: ControlOutcome,
        outcome: TurnOutcome,
        text: String,
        text_parts: Vec<TurnTextPart>,
    },
}
impl PromptRun {
    pub fn text(&self) -> &str {
        match self {
            Self::Ended { text, .. } | Self::Interrupted { text, .. } => text,
            _ => "",
        }
    }
    pub fn outcome(&self) -> Option<&TurnOutcome> {
        match self {
            Self::Ended { outcome, .. } | Self::Interrupted { outcome, .. } => Some(outcome),
            _ => None,
        }
    }
    pub fn control(&self) -> &ControlOutcome {
        match self {
            Self::Handled { result, .. }
            | Self::Rejected { result, .. }
            | Self::Ended { result, .. }
            | Self::Interrupted { result, .. } => result,
        }
    }
}
#[derive(Default)]
struct TurnReader {
    after: i64,
    input_id: Option<String>,
    attempts: HashSet<String>,
    withdrawals: HashSet<String>,
    dispatches: HashSet<String>,
    admissions: HashSet<String>,
    waiting: bool,
    adapter: bool,
    superseded: bool,
    status: StatusState,
    conversation: ConversationState,
    text: String,
    parts: Vec<TurnTextPart>,
}
impl TurnReader {
    fn new(after: i64, input: Option<&str>, bound: Option<&str>) -> Self {
        Self {
            after,
            input_id: input.map(str::to_owned),
            attempts: bound.into_iter().map(str::to_owned).collect(),
            ..Default::default()
        }
    }
    fn bind<R: AsRef<RawEvent>>(
        records: &[R],
        after: i64,
        session: Option<&str>,
        input: Option<&str>,
    ) -> Self {
        let bound = input.and_then(|id| {
            let r = records.iter().map(AsRef::as_ref).rev().find(|r| {
                r.seq <= after
                    && r.agent_path.is_empty()
                    && session.is_none_or(|s| s == r.session_id)
                    && matches!(
                        r.record,
                        Record::Request {
                            direction: RequestDirection::ToRuntime,
                            ..
                        }
                    )
                    && r.request()
                        .and_then(RequestBody::input)
                        .and_then(|i| i.input_id.as_deref())
                        == Some(id)
            })?;
            if r.seq < after {
                let prefix: Vec<_> = records
                    .iter()
                    .map(AsRef::as_ref)
                    .take_while(|r| r.seq <= after)
                    .filter(|r| {
                        r.agent_path.is_empty() && session.is_none_or(|s| s == r.session_id)
                    })
                    .collect();
                let c = conversation_of(&prefix);
                if c.inputs
                    .values()
                    .find(|i| {
                        i.attempts
                            .iter()
                            .any(|a| a.request.request_id() == r.request_id())
                    })
                    .is_some_and(|i| {
                        i.disposition.is_some()
                            || matches!(
                                i.state,
                                DeliveryState::Dropped
                                    | DeliveryState::Withdrawn
                                    | DeliveryState::Rejected
                            )
                    })
                {
                    return None;
                }
            }
            r.request_id()
        });
        Self::new(after, input, bound)
    }
    fn delta(&mut self, text: &str, message_id: &Option<String>, phase: &Option<String>) {
        self.text.push_str(text);
        if message_id.is_some()
            && let Some(part) = self
                .parts
                .iter_mut()
                .rev()
                .find(|p| p.message_id == *message_id)
        {
            part.text.push_str(text);
            if phase.is_some() {
                part.phase = phase.clone()
            }
            return;
        }
        if text.is_empty() {
            return;
        }
        if message_id.is_none()
            && let Some(part) = self.parts.last_mut()
            && part.message_id.is_none()
            && part.phase == *phase
        {
            part.text.push_str(text);
            return;
        }
        self.parts.push(TurnTextPart {
            text: text.into(),
            message_id: message_id.clone(),
            phase: phase.clone(),
        })
    }
    fn observe(&mut self, r: &RawEvent, session: Option<&str>) -> Option<TurnEnd> {
        if !r.agent_path.is_empty() || session.is_some_and(|id| r.session_id != id) {
            return None;
        }
        let prior = self.status.value();
        self.status.observe(r, session);
        let after = r.seq > self.after;
        if prior.released == Some(true) {
            if after && let Some(ResponseBody::Exited { reason, .. }) = r.response() {
                return Some(TurnEnd::Outcome(TurnOutcome::failed(
                    FailureClass::RuntimeExited,
                    reason.as_deref().unwrap_or("runtime exited"),
                )));
            }
            return None;
        }
        if let Some(input) = self.input_id.as_ref() {
            // Project only input evidence. Tool payloads and text do not
            // contribute to dispatch ownership and can be very large.
            if !matches!(r.record, Record::Frame { .. })
                || r.events().iter().any(|e| {
                    matches!(
                        e,
                        EventBody::InputHandled { .. }
                            | EventBody::InputDropped { .. }
                            | EventBody::InputQueued { .. }
                            | EventBody::TurnActive { .. }
                            | EventBody::UserMessage { .. }
                    )
                })
            {
                self.conversation.observe(r, "");
            }
            match &r.record {
                Record::Request {
                    direction: RequestDirection::ToRuntime,
                    id,
                    body,
                } => {
                    if let RequestBody::Withdraw { input_id } = body
                        && input == input_id
                        && !self.superseded
                    {
                        self.withdrawals.insert(id.clone());
                    }
                    if let Some(i) = body.input() {
                        if self.attempts.is_empty()
                            && r.seq >= self.after
                            && i.input_id.as_ref() == Some(input)
                        {
                            self.attempts.insert(id.clone());
                        }
                        if !self.superseded
                            && matches!(body, RequestBody::Prompt(_))
                            && i.carries.iter().any(|v| {
                                (v == input || self.attempts.contains(v))
                                    && self
                                        .conversation
                                        .carry(&r.session_id, &r.agent_path, v, "")
                                        .is_some_and(|carried| {
                                            carried
                                                .attempts
                                                .iter()
                                                .any(|a| a.request.request_id() == Some(id))
                                        })
                            })
                        {
                            self.attempts.insert(id.clone());
                            self.dispatches.insert(id.clone());
                        }
                        if after
                            && i.input_id.as_ref() == Some(input)
                            && !self.attempts.contains(id)
                        {
                            self.superseded = true
                        }
                        if self.attempts.contains(id) && i.admission.is_some() {
                            self.admissions.insert(id.clone());
                        }
                    }
                }
                Record::Response { request_id, body } => {
                    let dispatched =
                        self.admissions.remove(request_id) || self.dispatches.contains(request_id);
                    if let ResponseBody::Accepted { queued, .. } = body {
                        if self.attempts.contains(request_id) {
                            if queued.is_some() {
                                self.waiting = true;
                                self.adapter = true
                            } else if self.adapter {
                                self.adapter = false;
                                self.waiting = false
                            }
                        }
                        if self.withdrawals.contains(request_id) {
                            self.waiting = false;
                            self.adapter = false;
                            if after {
                                return Some(TurnEnd::Outcome(TurnOutcome::Aborted));
                            }
                        }
                    }
                    if dispatched && let ResponseBody::Rejected { reason, .. } = body {
                        self.waiting = false;
                        self.adapter = false;
                        if after {
                            return Some(TurnEnd::Outcome(TurnOutcome::failed(
                                FailureClass::Unknown,
                                reason,
                            )));
                        }
                    }
                    if after && self.conversation.updates.iter().any(|u| {
                        matches!(u,ConversationUpdate::Input {input} if self.conversation.unsent_request(input)
                            .is_some_and(|id| self.attempts.contains(id)))
                    }) {
                        return Some(TurnEnd::Outcome(TurnOutcome::failed(
                            FailureClass::Unknown,
                            "the session ended before the adapter sent this queued input",
                        )));
                    }
                }
                Record::Frame { body } => {
                    for event in &body.events {
                        if matches!(event, EventBody::TurnActive { .. })
                            && let Some(id) = &body.response_to
                        {
                            self.admissions.remove(id);
                        }
                        match event {
                            EventBody::InputQueued { input_id } if input_id == input => {
                                self.waiting = true
                            }
                            EventBody::TurnActive { input_id: Some(id) } if id == input => {
                                self.waiting = false
                            }
                            EventBody::InputHandled {
                                request_id,
                                input_id,
                            } if after && self.attempts.contains(request_id) => {
                                return Some(TurnEnd::Handled(InputHandled {
                                    kind: "handled".into(),
                                    request_id: request_id.clone(),
                                    input_id: input_id.clone(),
                                    seq: r.seq,
                                }));
                            }
                            EventBody::InputDropped {
                                request_id,
                                input_id,
                                reason,
                                failure,
                                message,
                            } if request_id
                                .as_ref()
                                .map_or(input_id.as_ref() == Some(input), |id| {
                                    self.attempts.contains(id)
                                }) =>
                            {
                                self.waiting = false;
                                if let Some(id) = request_id {
                                    self.admissions.remove(id);
                                }
                                if after {
                                    return Some(TurnEnd::Outcome(drop_outcome(
                                        *reason,
                                        *failure,
                                        message.as_deref(),
                                    )));
                                }
                            }
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }
        if !after {
            return None;
        }
        if !self.waiting && self.admissions.is_empty() {
            for event in r.events() {
                match event {
                    EventBody::TextDelta {
                        text,
                        message_id,
                        phase,
                    } => self.delta(text, message_id, phase),
                    EventBody::TurnEnded { outcome, .. } => {
                        return Some(TurnEnd::Outcome(outcome.clone()));
                    }
                    _ => {}
                }
            }
        }
        stopped_turn(&prior, r.response()).map(TurnEnd::Outcome)
    }
    async fn wait(
        &mut self,
        session: &Session,
        rx: &mut UnboundedReceiver<RecordRef>,
    ) -> Result<TurnEnd> {
        while let Some(r) = rx.recv().await {
            if let Some(end) = self.observe(&r, Some(session.id())) {
                return Ok(end);
            }
        }
        Err(Error::protocol(
            "session stream closed without a terminal record",
        ))
    }
}
fn stopped_turn(previous: &AgentStatus, response: Option<&ResponseBody>) -> Option<TurnOutcome> {
    let stopped = previous
        .stop
        .as_ref()
        .or_else(|| previous.pending_prompt.as_ref()?.stop.as_ref())
        .is_some_and(|s| s.aborted_on_exit);
    match response? {
        ResponseBody::Exited { .. } | ResponseBody::Released { .. } if stopped => {
            Some(TurnOutcome::Aborted)
        }
        ResponseBody::Exited { reason, .. } => Some(TurnOutcome::failed(
            FailureClass::RuntimeExited,
            reason.as_deref().unwrap_or("runtime exited"),
        )),
        ResponseBody::Released { .. } => Some(TurnOutcome::failed(
            FailureClass::Unknown,
            "session released; native work may continue",
        )),
        _ => None,
    }
}
fn drop_outcome(
    reason: InputDrop,
    failure: Option<FailureClass>,
    message: Option<&str>,
) -> TurnOutcome {
    if reason == InputDrop::TurnInterrupted {
        TurnOutcome::Aborted
    } else {
        TurnOutcome::failed(
            failure.unwrap_or(FailureClass::Unknown),
            message.unwrap_or("runtime refused the input"),
        )
    }
}
pub fn turn_end_after<R: AsRef<RawEvent>>(
    records: &[R],
    after_seq: i64,
    session: Option<&str>,
    input_id: Option<&str>,
) -> Option<TurnEnd> {
    let mut reader = TurnReader::bind(records, after_seq, session, input_id);
    records
        .iter()
        .find_map(|r| reader.observe(r.as_ref(), session))
}
pub async fn await_turn_end(
    session: &Session,
    after_seq: i64,
    input_id: Option<&str>,
) -> Result<TurnEnd> {
    let mut rx = session.raw_events(Some(&session.start()))?;
    TurnReader::bind(&session.records(), after_seq, Some(session.id()), input_id)
        .wait(session, &mut rx)
        .await
}
pub async fn await_idle(session: &Session) -> Result<Option<TurnOutcome>> {
    let initial = session.status();
    if !initial.value.busy() {
        return Ok(None);
    }
    let mut state = StatusState::default();
    let mut rx = session.raw_events(Some(&session.start()))?;
    while let Some(r) = rx.recv().await {
        let previous = state.value();
        state.observe(&r, Some(session.id()));
        if r.seq <= initial.seq || !r.is_root(session.id()) || state.value().busy() {
            continue;
        }
        if let Some(outcome) = r.events().iter().find_map(|e| match e {
            EventBody::TurnEnded { outcome, .. } => Some(outcome.clone()),
            _ => None,
        }) {
            return Ok(Some(outcome));
        }
        for e in r.events() {
            if let EventBody::InputDropped {
                reason,
                failure,
                message,
                ..
            } = e
            {
                return Ok(Some(drop_outcome(*reason, *failure, message.as_deref())));
            }
        }
        return Ok(stopped_turn(&previous, r.response()));
    }
    Err(Error::protocol("session stream closed while busy"))
}
async fn limit(options: PromptRunOptions) -> InterruptedBy {
    async fn deadline(delay: Option<Duration>) {
        if let Some(d) = delay {
            tokio::time::sleep(d).await
        } else {
            std::future::pending::<()>().await
        }
    }
    let signal = options.signal.unwrap_or_default();
    tokio::select! {_=signal.cancelled()=>InterruptedBy::Signal,_=deadline(options.timeout)=>InterruptedBy::Timeout}
}
fn handled_attempt(session: &Session, id: &str) -> Option<InputHandled> {
    session
        .records()
        .iter()
        .filter(|r| r.is_root(session.id()))
        .find_map(|r| {
            r.events().iter().find_map(|e| match e {
                EventBody::InputHandled {
                    request_id,
                    input_id,
                } if request_id == id => Some(InputHandled {
                    kind: "handled".into(),
                    request_id: request_id.clone(),
                    input_id: input_id.clone(),
                    seq: r.seq,
                }),
                _ => None,
            })
        })
}
pub async fn prompt_and_wait(
    session: &Session,
    input: impl Into<Input>,
    options: PromptRunOptions,
) -> Result<PromptRun> {
    if options
        .timeout
        .is_some_and(|d| d.as_millis() > i32::MAX as u128)
    {
        return Err(Error::invalid("timeout exceeds timer range"));
    }
    let input = identify(input.into())?;
    let id = input.input_id.clone();
    let result = session.prompt(input).await?;
    if let Some(code) = result.code {
        return Ok(PromptRun::Rejected {
            code,
            reason: result.reason.clone().unwrap_or_default(),
            result,
        });
    }
    if let Some(disposition) = handled_attempt(session, &result.request_id) {
        return Ok(PromptRun::Handled {
            result,
            disposition,
        });
    }
    let mut reader = TurnReader::new(result.seq, id.as_deref(), Some(&result.request_id));
    let mut rx = session.raw_events(Some(&session.start()))?;
    let mut interrupted = None;
    let end = tokio::select! {
        biased;
        outcome=reader.wait(session,&mut rx)=>outcome?,
        by=limit(options)=>{
            if let Some(disposition) = handled_attempt(session, &result.request_id) {
                return Ok(PromptRun::Handled { result, disposition });
            }
            let abort=session.abort().await?;
            if abort.accepted(){interrupted=Some(by)}
            reader.wait(session,&mut rx).await?
        }
    };
    let text = reader.text;
    let text_parts = reader.parts;
    Ok(match (end, interrupted) {
        (TurnEnd::Handled(disposition), _) => PromptRun::Handled {
            disposition,
            result,
        },
        (TurnEnd::Outcome(outcome), None) => PromptRun::Ended {
            outcome,
            text,
            text_parts,
            result,
        },
        (TurnEnd::Outcome(outcome), Some(by)) => PromptRun::Interrupted {
            outcome,
            text,
            text_parts,
            result,
            by,
        },
    })
}
impl Session {
    pub async fn prompt_and_wait(&self, input: impl Into<Input>) -> Result<PromptRun> {
        prompt_and_wait(self, input, PromptRunOptions::default()).await
    }
    pub async fn run(
        &self,
        input: impl Into<Input>,
        options: PromptRunOptions,
    ) -> Result<PromptRun> {
        prompt_and_wait(self, input, options).await
    }
    pub async fn await_idle(&self) -> Result<Option<TurnOutcome>> {
        await_idle(self).await
    }
    pub async fn await_turn_end(&self, after_seq: i64, input_id: Option<&str>) -> Result<TurnEnd> {
        await_turn_end(self, after_seq, input_id).await
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CompactionOutcome {
    Completed {
        request: RecordRef,
        response: RecordRef,
        frame: RecordRef,
    },
    Aborted {
        request: RecordRef,
        response: RecordRef,
        frame: RecordRef,
    },
    Rejected {
        request: RecordRef,
        response: RecordRef,
        code: RejectionCode,
        reason: String,
    },
    Failed {
        request: RecordRef,
        response: RecordRef,
        code: String,
        reason: String,
        frame: Option<RecordRef>,
    },
    Unconfirmed {
        request: RecordRef,
        #[serde(skip_serializing_if = "Option::is_none")]
        response: Option<RecordRef>,
        code: String,
        reason: String,
    },
}
pub type CompactionOptions = PromptRunOptions;
#[derive(Debug, Clone)]
pub enum CompactionSettlement {
    Completed,
    CompletedAt(RecordRef),
    AbortedAt(RecordRef),
    Aborted,
    FailedAt(RecordRef, String, String),
    Rejected(RejectionCode, String),
    Failed(String, String),
    Unconfirmed(String, String),
}
pub type CompactionObserver = Box<dyn FnMut(&RecordRef) -> Option<CompactionSettlement> + Send>;
impl Session {
    pub async fn compact(&self, options: CompactionOptions) -> Result<CompactionOutcome> {
        self.0.kernel.sync_exit().await;
        if options
            .timeout
            .is_some_and(|d| d.as_millis() > i32::MAX as u128)
        {
            return Err(Error::invalid("timeout exceeds timer range"));
        }
        let body = RequestBody::Compact {
            settled_by: self
                .features()
                .compaction_by_response
                .then_some(SettledBy::NativeResponse),
        };
        let (request, before, blocked) = self.0.kernel.begin_session(body.clone(), self.features());
        let request_id = request.request_id().unwrap_or_default().to_owned();
        let blocked = blocked.or_else(|| {
            options
                .signal
                .as_ref()
                .is_some_and(CancellationToken::is_cancelled)
                .then(|| {
                    ResponseBody::rejected(
                        RejectionCode::Aborted,
                        "signal was cancelled before compaction",
                    )
                })
        });
        if let Some(ResponseBody::Rejected { code, reason, .. }) = &blocked {
            let response = self.0.kernel.respond(&request_id, blocked.clone().unwrap());
            return Ok(CompactionOutcome::Rejected {
                request,
                response,
                code: *code,
                reason: self.0.kernel.redactor().text(reason),
            });
        }
        // Start observation before native admission. A pending RPC can take
        // longer than the caller's timeout or report events before replying.
        // The operation keeps its reservation when the caller stops waiting.
        let mut rx = self.raw_events(Some(&Cursor {
            session_id: self.id().into(),
            after_seq: request.seq,
        }))?;
        let owner = self.clone();
        let sent = request.clone();
        tokio::spawn(async move {
            owner
                .resolve_control(sent, before, blocked, body, None)
                .await
        });
        let timer = limit(options);
        tokio::pin!(timer);
        let mut early = VecDeque::new();
        let response = loop {
            let next = tokio::select! {
                biased;
                frame=rx.recv()=>frame.ok_or("observation_failed"),
                by=&mut timer=>Err(match by{InterruptedBy::Timeout=>"timeout",InterruptedBy::Signal=>"signal"})
            };
            let event=match next{
                Ok(frame)=>frame,
                Err(code)=>return Ok(CompactionOutcome::Unconfirmed{request,response:None,code:code.into(),reason:"Stopped waiting before native confirmation. Later records remain observable.".into()})
            };
            if !event.is_root(self.id()) {
                continue;
            }
            let stopped = match &event.record {
                Record::Response {
                    body: ResponseBody::Exited { .. },
                    ..
                } => Some("runtime_exited"),
                Record::Response {
                    body: ResponseBody::Released { .. },
                    ..
                } => Some("session_released"),
                Record::Request {
                    body: RequestBody::Dispose,
                    ..
                } => Some("disposed"),
                Record::Response {
                    body: ResponseBody::Rejected { code, reason, .. },
                    request_id: id,
                } if id == &request_id => {
                    return Ok(CompactionOutcome::Rejected {
                        request,
                        response: event.clone(),
                        code: *code,
                        reason: reason.clone(),
                    });
                }
                Record::Response {
                    body: ResponseBody::Accepted { .. },
                    request_id: id,
                } if id == &request_id => break event,
                Record::Frame { .. } => {
                    early.push_back(event);
                    None
                }
                _ => None,
            };
            if let Some(code) = stopped {
                return Ok(CompactionOutcome::Unconfirmed {
                    request,
                    response: None,
                    code: code.into(),
                    reason: "Session became unavailable during compaction".into(),
                });
            }
        };
        let mut active_id = None;
        let mut started = false;
        let mut observer = self.0.driver.compaction_observer(&request_id);
        let code = loop {
            let frame = if let Some(frame) = early.pop_front() {
                frame
            } else {
                tokio::select! {
                    biased;
                    record=rx.recv()=>match record{Some(r)=>r,None=>break "observation_failed"},
                    by=&mut timer=>break match by{InterruptedBy::Timeout=>"timeout",InterruptedBy::Signal=>"signal"}
                }
            };
            if !frame.is_root(self.id()) {
                continue;
            }
            match &frame.record {
                Record::Response {
                    body: ResponseBody::Exited { .. },
                    ..
                } => break "runtime_exited",
                Record::Response {
                    body: ResponseBody::Released { .. },
                    ..
                } => break "session_released",
                Record::Request {
                    body: RequestBody::Dispose,
                    ..
                } => break "disposed",
                Record::Frame { body } => {
                    if let Some(span) = &response.span_id
                        && frame.span_id.as_ref() != Some(span)
                    {
                        continue;
                    }
                    let settlement = match &mut observer {
                        Some(observe) => match observe(&frame) {
                            None => continue,
                            s => s,
                        },
                        None if body.response_to.as_ref() == Some(&request_id) => {
                            self.0.driver.compaction_settlement(&frame)
                        }
                        None => None,
                    };
                    if let Some(settlement) = settlement {
                        let redactor = self.0.kernel.redactor();
                        return Ok(match settlement {
                            CompactionSettlement::CompletedAt(frame) => {
                                CompactionOutcome::Completed {
                                    request,
                                    response,
                                    frame,
                                }
                            }
                            CompactionSettlement::Completed => CompactionOutcome::Completed {
                                request,
                                response,
                                frame,
                            },
                            CompactionSettlement::AbortedAt(frame) => CompactionOutcome::Aborted {
                                request,
                                response,
                                frame,
                            },
                            CompactionSettlement::Aborted => CompactionOutcome::Aborted {
                                request,
                                response,
                                frame,
                            },
                            CompactionSettlement::Rejected(code, reason) => {
                                CompactionOutcome::Rejected {
                                    request,
                                    response,
                                    code,
                                    reason: redactor.text(&reason),
                                }
                            }
                            CompactionSettlement::FailedAt(frame, code, reason) => {
                                CompactionOutcome::Failed {
                                    request,
                                    response,
                                    code: redactor.text(&code),
                                    reason: redactor.text(&reason),
                                    frame: Some(frame),
                                }
                            }
                            CompactionSettlement::Failed(code, reason) => {
                                CompactionOutcome::Failed {
                                    request,
                                    response,
                                    code: redactor.text(&code),
                                    reason: redactor.text(&reason),
                                    frame: Some(frame),
                                }
                            }
                            CompactionSettlement::Unconfirmed(code, reason) => {
                                CompactionOutcome::Unconfirmed {
                                    request,
                                    response: Some(response),
                                    code: redactor.text(&code),
                                    reason: redactor.text(&reason),
                                }
                            }
                        });
                    }
                    if self.features().compaction_by_response
                        && body.response_to.as_ref() != Some(&request_id)
                    {
                        continue;
                    }
                    for e in &body.events {
                        if let EventBody::CompactionStarted {
                            compaction_id,
                            trigger,
                        } = e
                            && trigger.as_deref().is_none_or(|t| t == "manual")
                        {
                            started = true;
                            active_id = compaction_id.clone()
                        }
                        if let EventBody::CompactionEnded {
                            compaction_id,
                            trigger,
                            request_id: target,
                            outcome,
                            reason,
                        } = e
                        {
                            if trigger.as_deref().is_some_and(|t| t != "manual")
                                || target.as_ref().is_some_and(|t| t != &request_id)
                                || (active_id.is_some() && active_id != *compaction_id)
                            {
                                continue;
                            }
                            if !started
                                && target.is_none()
                                && body.response_to.as_ref() != Some(&request_id)
                                && response.span_id.is_none()
                            {
                                continue;
                            }
                            return Ok(match outcome {
                                CompactionResult::Completed => CompactionOutcome::Completed {
                                    request,
                                    response,
                                    frame: frame.clone(),
                                },
                                CompactionResult::Aborted => CompactionOutcome::Aborted {
                                    request,
                                    response,
                                    frame: frame.clone(),
                                },
                                CompactionResult::Failed => CompactionOutcome::Failed {
                                    request,
                                    response,
                                    frame: Some(frame.clone()),
                                    reason: reason
                                        .clone()
                                        .unwrap_or_else(|| "native compaction failed".into()),
                                    code: "native_failed".into(),
                                },
                            });
                        }
                    }
                    if body.response_to.as_ref() == Some(&request_id)
                        && self.features().compaction_by_response
                    {
                        return Ok(CompactionOutcome::Failed {
                            request,
                            response,
                            frame: Some(frame),
                            code: "not_compacted".into(),
                            reason: "runtime did not confirm compaction".into(),
                        });
                    }
                }
                _ => {}
            }
        };
        Ok(CompactionOutcome::Unconfirmed {
            request,
            response: Some(response),
            code: code.into(),
            reason: format!("compaction unconfirmed: {code}"),
        })
    }
}
