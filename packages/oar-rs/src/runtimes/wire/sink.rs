//! One projector owns the FIFO from bind through exit. A synchronous listener
//! can issue another control while the projector is delivering a record.
use super::super::host_requests;
use super::*;
use parking_lot::MutexGuard;
use std::collections::VecDeque;

pub(super) enum Ingress {
    Packet(Packet, Option<Vec<EventBody>>),
    Request(String, String, Value, RecordAt, Option<Box<Question>>),
    Answer(String, Value, RecordAt),
    Cancelled(FrameBody, RecordAt),
    OutputClosed,
    Exit(process::Exit),
}

// A missing request can be an unseen or repeated native withdrawal. Only a
// successful reply suppresses a subsequent cancellation for the same ID.
enum StreamRequest {
    Pending(Vec<String>),
    Answered,
}

#[derive(Default)]
struct State {
    exited: bool,
    output_closed: bool,
    kernel: Option<SessionKernel>,
    projector: Option<Box<dyn Projector>>,
    pending: VecDeque<Ingress>,
    writing: usize,
    approvals: Option<Box<Approvals>>,
    // Entries are created on publication. None means answered, in flight or
    // withdrawn, as distinct from an ID that has never been a question.
    questions: HashMap<String, Option<Arc<Question>>>,
    // Stream-json has no thread ID on control callbacks. Keep the projected
    // path until the matching answer or withdrawal, including pre-bind frames.
    stream_requests: Option<HashMap<String, StreamRequest>>,
}

pub(super) struct Sink(Mutex<State>);

enum Rollback {
    Approval(host_requests::Pending),
    Question(Arc<Question>),
}

pub(super) struct Writing<'a> {
    sink: &'a Sink,
    kernel: SessionKernel,
    id: &'a str,
    path: Option<Vec<String>>,
    rollback: Option<Rollback>,
}
impl Writing<'_> {
    pub(super) fn commit(mut self, native: Value, mut at: RecordAt) -> Result<RecordRef> {
        // The peer has the reply. Never make this ID writable again, even
        // if disposal won the race to the session log.
        self.rollback = None;
        if let Some(path) = self.path.take() {
            at.agent_path = path;
            self.sink
                .0
                .lock()
                .stream_requests
                .as_mut()
                .unwrap()
                .insert(self.id.to_owned(), StreamRequest::Answered);
        }
        self.kernel.answer_at(self.id, native, at)
    }
}
impl Drop for Writing<'_> {
    fn drop(&mut self) {
        let mut state = self.sink.0.lock();
        match self.rollback.take() {
            Some(Rollback::Approval(request)) => {
                state.approvals.as_mut().unwrap().restore(self.id, request)
            }
            Some(Rollback::Question(request)) => {
                state.questions.insert(self.id.into(), Some(request));
            }
            None => {}
        }
        if let Some(path) = self.path.take() {
            state
                .stream_requests
                .as_mut()
                .unwrap()
                .insert(self.id.to_owned(), StreamRequest::Pending(path));
        }
        state.writing -= 1;
        self.sink.drain(state);
    }
}

impl Sink {
    pub(super) fn new(options: &WireOptions) -> Self {
        Self(Mutex::new(State {
            approvals: options.host_approvals.then(Box::<Approvals>::default),
            stream_requests: (options.codec == Codec::Stream).then(HashMap::new),
            ..Default::default()
        }))
    }

    pub(super) fn bind(&self, kernel: SessionKernel, projector: impl Projector) {
        let mut state = self.0.lock();
        state.kernel = Some(kernel);
        state.projector = Some(Box::new(projector));
        self.drain(state);
    }

    pub(super) fn publish(&self, entry: Ingress) {
        let mut state = self.0.lock();
        if !state.exited {
            state.pending.push_back(entry);
            self.drain(state);
        }
    }

    // Taking the projector elects a single drainer. Concurrent and reentrant
    // producers only append. Returning it and checking for an empty queue
    // happen under the same lock so a final enqueue can never be stranded.
    fn drain<'a>(&'a self, mut state: MutexGuard<'a, State>) {
        if state.writing != 0 {
            return;
        }
        let Some(mut projector) = state.projector.take() else {
            return;
        };
        let kernel = state.kernel.clone().expect("bound projector");
        while state.writing == 0
            && let Some(entry) = state.pending.pop_front()
        {
            self.deliver(state, &kernel, projector.as_mut(), entry);
            state = self.0.lock();
            if state.exited {
                state.pending.clear();
                return;
            }
        }
        state.projector = Some(projector);
    }

    fn deliver<'a>(
        &'a self,
        mut state: MutexGuard<'a, State>,
        kernel: &SessionKernel,
        projector: &mut dyn Projector,
        entry: Ingress,
    ) {
        match entry {
            Ingress::Packet(mut p, projected) => {
                let mut events = if let Some(events) = projected {
                    events
                } else {
                    drop(state);
                    let events = projector.project(&mut p);
                    state = self.0.lock();
                    // Projection can run user code. A reply may have claimed
                    // the request meanwhile. Resume at observation, never
                    // project the same packet twice.
                    if state.writing != 0 {
                        state.pending.push_front(Ingress::Packet(p, Some(events)));
                        return;
                    }
                    events
                };
                if let Some(request_id) = p.cancelled_request.take() {
                    events.push(EventBody::AppRequestCancelled { request_id })
                }
                let cancelled = state.observe(kernel.id(), &p, &mut events);
                drop(state);
                for (frame, at) in cancelled {
                    kernel.frame_at(frame, at);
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
            Ingress::Request(id, ty, native, mut at, question) => {
                if let Some(approvals) = &mut state.approvals {
                    approvals.publish(&id);
                }
                if let Some(StreamRequest::Pending(path)) = state
                    .stream_requests
                    .as_ref()
                    .and_then(|requests| requests.get(&id))
                {
                    at.agent_path.clone_from(path);
                }
                if let Some(mut question) = question {
                    question.at = RecordAt {
                        received_at: None,
                        ..at.clone()
                    };
                    state
                        .questions
                        .insert(id.clone(), Some(Arc::from(question)));
                }
                drop(state);
                projector.on_request(&at);
                kernel.request_at(
                    id,
                    RequestDirection::ToApp,
                    RequestBody::Native { ty, native },
                    at,
                );
            }
            Ingress::Answer(id, native, mut at) => {
                drop(state);
                if let Some(path) = self.answered(&id) {
                    at.agent_path = path;
                }
                kernel.respond_at(id, ResponseBody::Answered { native }, at);
            }
            Ingress::Cancelled(frame, at) => {
                drop(state);
                kernel.frame_at(frame, at);
            }
            Ingress::OutputClosed => {
                state.output_closed = true;
                let cancelled = state.cancel_all();
                drop(state);
                kernel.output_closed();
                for (frame, at) in cancelled {
                    kernel.frame_at(frame, at);
                }
            }
            Ingress::Exit(exit) => {
                state.exited = true;
                state.questions.clear();
                let cancelled = state.cancel_all();
                drop(state);
                for (frame, at) in cancelled {
                    kernel.frame_at(frame, at);
                }
                projector.on_exit(kernel);
                kernel.process_exited(exit.code, exit.reason)
            }
        }
    }

    pub(super) fn hold(
        &self,
        wire: &Arc<Wire>,
        id: Value,
        route: Route,
        method: String,
        params: Value,
    ) -> bool {
        let key = identifier(&id);
        let at = RecordAt {
            received_at: Some(now_ms()),
            ..route.at(&params)
        };
        let mut state = self.0.lock();
        if state.exited
            || !state
                .approvals
                .as_mut()
                .is_some_and(|a| a.hold(&key, route, &params, id, wire))
        {
            return false;
        }
        state
            .pending
            .push_back(Ingress::Request(key, method, params, at, None));
        self.drain(state);
        true
    }

    pub(super) fn withdraw_acp(&self, id: &str) {
        let mut state = self.0.lock();
        if let Some((frame, at)) = state.approvals.as_mut().and_then(|a| a.withdraw_acp(id)) {
            state.pending.push_back(Ingress::Cancelled(frame, at));
            self.drain(state);
        }
    }

    pub(super) fn clear_approvals(&self) {
        let mut state = self.0.lock();
        for (frame, at) in state.cancel_all() {
            state.pending.push_back(Ingress::Cancelled(frame, at));
        }
        self.drain(state);
    }

    pub(super) fn answered(&self, id: &str) -> Option<Vec<String>> {
        let mut state = self.0.lock();
        let request = state.stream_requests.as_mut()?.get_mut(id)?;
        match std::mem::replace(request, StreamRequest::Answered) {
            StreamRequest::Pending(path) => Some(path),
            StreamRequest::Answered => None,
        }
    }

    pub(super) fn claim<'a>(
        &'a self,
        id: &'a str,
        decision: ApprovalDecision,
    ) -> std::result::Result<(ApprovalReply, Writing<'a>), AnswerApprovalOutcome> {
        use AnswerApprovalRejectionCode as Code;
        let mut state = self.0.lock();
        if state.exited || state.output_closed {
            return Err(AnswerApprovalOutcome::rejected(
                id,
                Code::RuntimeExited,
                "runtime exited",
            ));
        }
        let State {
            kernel: Some(k),
            approvals: Some(approvals),
            ..
        } = &mut *state
        else {
            return Err(AnswerApprovalOutcome::rejected(
                id,
                Code::Unsupported,
                "host approvals are unavailable",
            ));
        };
        let (reply, request) = approvals.claim(id, decision)?;
        let kernel = k.clone();
        Ok((
            reply,
            self.writing(&mut state, kernel, id, Rollback::Approval(request)),
        ))
    }

    pub(super) fn claim_question<'a>(
        &'a self,
        id: &'a str,
    ) -> std::result::Result<(Arc<Question>, Writing<'a>), AnswerQuestionOutcome> {
        let mut state = self.0.lock();
        let reject = |code, reason: &str| AnswerQuestionOutcome::rejected(id, code, reason);
        if state.exited || state.output_closed {
            return Err(reject("runtime_exited", "runtime exited"));
        }
        let Some(slot) = state.questions.get_mut(id) else {
            return Err(reject(
                "unknown_request",
                "no question with this request id",
            ));
        };
        let Some(request) = slot.take() else {
            return Err(reject(
                "already_resolved",
                "question already answered or withdrawn",
            ));
        };
        let kernel = state.kernel.clone().expect("published question");
        let writing = self.writing(&mut state, kernel, id, Rollback::Question(request.clone()));
        Ok((request, writing))
    }

    fn writing<'a>(
        &'a self,
        state: &mut State,
        kernel: SessionKernel,
        id: &'a str,
        rollback: Rollback,
    ) -> Writing<'a> {
        // A fast child can resolve the call or end the turn in the same
        // scheduler tick as the write. Hold those frames until its outcome.
        state.writing += 1;
        Writing {
            sink: self,
            kernel,
            id,
            path: state.take_path(id),
            rollback: Some(rollback),
        }
    }
}

impl State {
    fn take_path(&mut self, id: &str) -> Option<Vec<String>> {
        match self.stream_requests.as_mut()?.remove(id)? {
            StreamRequest::Pending(path) => Some(path),
            StreamRequest::Answered => None,
        }
    }
    fn cancel_all(&mut self) -> Vec<(FrameBody, RecordAt)> {
        self.approvals.as_mut().map_or_else(Vec::new, |a| a.clear())
    }

    fn observe(
        &mut self,
        root: &str,
        p: &Packet,
        events: &mut Vec<EventBody>,
    ) -> Vec<(FrameBody, RecordAt)> {
        // Withdrawal and claiming use the same lock, even if projection
        // ran concurrently with the host. A successful write owns its ID.
        let withdrawn = match p.method.as_str() {
            "serverRequest/resolved"
                if p.native["requestId"].is_string() || p.native["requestId"].is_number() =>
            {
                Some(identifier(&p.native["requestId"]))
            }
            "userInput/settled" if p.at.session_id.as_deref().is_none_or(|id| id == root) => {
                self.questions.iter().find_map(|(id, slot)| {
                    (slot.as_ref()?.native_id == p.native["userInputId"]).then(|| id.clone())
                })
            }
            _ => None,
        };
        if let Some(id) = withdrawn
            && self.questions.get_mut(&id).and_then(Option::take).is_some()
        {
            events.push(EventBody::AppRequestCancelled { request_id: id });
        }
        for event in events.iter() {
            if let EventBody::AppRequestCancelled { request_id } = event
                && let Some(slot) = self.questions.get_mut(request_id)
            {
                *slot = None;
            }
        }
        let cancelled = self
            .approvals
            .as_mut()
            .map_or_else(Vec::new, |a| a.observe(root, p, events));
        if let Some(requests) = &mut self.stream_requests {
            if p.native["type"] == "control_request"
                && let Some(id) = p.native["request_id"].as_str()
            {
                requests.insert(
                    id.to_owned(),
                    StreamRequest::Pending(p.at.agent_path.clone()),
                );
            }
            events.retain(|event| match event {
                EventBody::AppRequestCancelled { request_id } => {
                    if matches!(requests.get(request_id), Some(StreamRequest::Answered)) {
                        return false;
                    }
                    requests.remove(request_id);
                    true
                }
                _ => true,
            });
        }
        cancelled
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    struct Pass;
    #[cfg(unix)]
    impl Projector for Pass {
        fn project(&mut self, _: &mut Packet) -> Vec<EventBody> {
            vec![]
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn eof_follows_a_deferred_qwen_result_and_its_withdrawal() {
        struct Qwen;
        impl Projector for Qwen {
            fn project(&mut self, p: &mut Packet) -> Vec<EventBody> {
                if p.method == "result" {
                    vec![EventBody::end(TurnOutcome::completed())]
                } else {
                    vec![]
                }
            }
        }
        let launch = Launch::new("/bin/sh").args([
            "-c",
            r#"
                echo '{"type":"control_request","request_id":"q","request":{"subtype":"can_use_tool","tool_name":"Read","input":{}}}'
                echo '{"type":"result","subtype":"success"}'
                read -r context
                exec 1>&-
                read -r done || exit 0
            "#,
        ]);
        let mut opts = WireOptions::new(Codec::Stream);
        opts.host_approvals = true;
        opts.sync_exit = true;
        opts.before = Some(Arc::new(|wire, p| {
            if p.method != "result" {
                return None;
            }
            let wire = wire.clone();
            Some(Box::pin(async move {
                assert!(
                    wire.call("get_context_usage", json!({}))
                        .await
                        .unwrap_err()
                        .exited
                );
            }))
        }));
        let wire = Wire::open(launch, opts).unwrap();
        let k = SessionKernel::new("s");
        let mut rx = k.raw_events(None).unwrap();
        wire.bind(k, Qwen);
        let end = timeout(Duration::from_secs(3), async {
            loop {
                let r = rx.recv().await.unwrap();
                if r.events()
                    .iter()
                    .any(|e| matches!(e, EventBody::TurnEnded { .. }))
                {
                    break r;
                }
            }
        })
        .await
        .unwrap();
        assert!(end.events().iter().any(|e| matches!(e,
            EventBody::AppRequestCancelled{request_id} if request_id == "q")));
        wire.close().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn claim_during_projection_orders_withdrawal_and_preserves_the_path() {
        use std::sync::mpsc;
        struct Boundary(mpsc::Sender<()>, mpsc::Receiver<()>);
        impl Projector for Boundary {
            fn project(&mut self, p: &mut Packet) -> Vec<EventBody> {
                if p.method == "control_request" {
                    p.at.agent_path.push("child".into());
                    return vec![];
                }
                self.0.send(()).unwrap();
                self.1.recv_timeout(Duration::from_secs(3)).unwrap();
                vec![
                    EventBody::AppRequestCancelled {
                        request_id: "a".into(),
                    },
                    EventBody::end(TurnOutcome::Aborted),
                ]
            }
        }
        for (question, sent) in [(false, true), (false, false), (true, true), (true, false)] {
            let mut opts = WireOptions::new(Codec::Stream);
            opts.host_approvals = true;
            opts.host_questions = true;
            let wire = Wire::open(Launch::new("/bin/cat"), opts).unwrap();
            let k = SessionKernel::new("s");
            let (entered, start) = mpsc::channel();
            let (resume, wait) = mpsc::channel();
            wire.bind(k.clone(), Boundary(entered, wait));
            let tool = if question { "AskUserQuestion" } else { "Read" };
            wire.receive(json!({"type":"control_request","request_id":"a","request":{
                "subtype":"can_use_tool","tool_name":tool,"input":{"questions":[{"question":"Continue?"}]}
            }}))
            .await;
            let mut rx = k.raw_events(None).unwrap();
            let writing = std::thread::scope(|scope| {
                let reader = scope.spawn(|| wire.frame(Packet::new("end", Value::Null)));
                start.recv_timeout(Duration::from_secs(3)).unwrap();
                let held = if question {
                    wire.sink.claim_question("a").unwrap().1
                } else {
                    wire.sink.claim("a", ApprovalDecision::AllowOnce).unwrap().1
                };
                resume.send(()).unwrap();
                reader.join().unwrap();
                held
            });
            wire.sink.publish(Ingress::Exit(process::Exit {
                code: Some(0),
                reason: None,
            }));
            assert!(rx.try_recv().is_err());
            if sent {
                let record = writing.commit(json!({}), RecordAt::default()).unwrap();
                assert_eq!(record.agent_path, ["child"]);
                assert_eq!(rx.try_recv().unwrap().seq, record.seq);
            } else {
                drop(writing);
            }
            let end = rx.try_recv().unwrap();
            assert!(
                end.events()
                    .iter()
                    .any(|e| matches!(e, EventBody::TurnEnded { .. }))
            );
            assert_eq!(
                end.events()
                    .iter()
                    .filter(|e| matches!(e, EventBody::AppRequestCancelled { .. }))
                    .count(),
                usize::from(!sent)
            );
            assert!(matches!(
                rx.try_recv().unwrap().response(),
                Some(ResponseBody::Exited { .. })
            ));
            assert!(matches!(
                k.answer_at("a", Value::Null, RecordAt::default()),
                Err(Error::Rejected {
                    code: RejectionCode::RuntimeExited,
                    ..
                })
            ));
            wire.close().await.unwrap();
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dropping_a_blocked_answer_preserves_the_write_and_record_order() {
        use futures_util::FutureExt;
        let dir = tempfile::tempdir().unwrap();
        let launch = Launch::new("/bin/sh").cwd(dir.path()).args([
            "-c",
            "while [ ! -e read ]; do /bin/sleep 0.01; done; exec /bin/cat > received",
        ]);
        let mut opts = WireOptions::new(Codec::Stream);
        opts.host_approvals = true;
        let wire = Wire::open(launch, opts).unwrap();
        let k = SessionKernel::new("s");
        wire.bind(k.clone(), Pass);
        wire.receive(json!({"type":"control_request","request_id":"a","request":{
            "subtype":"can_use_tool","tool_name":"Read","input":{}
        }}))
        .await;
        let mut rx = k.raw_events(None).unwrap();
        // Force a partial write by exceeding the capacity of the unread pipe.
        let reason = "x".repeat(2 * 1024 * 1024);
        let deny = ApprovalDecision::Reject {
            reason: Some(reason.clone()),
        };
        assert!(wire.answer_approval("a", deny).now_or_never().is_none());
        assert!(matches!(
            wire.answer_approval("a", ApprovalDecision::AllowOnce).await,
            AnswerApprovalOutcome::Rejected {
                code: AnswerApprovalRejectionCode::AlreadyResolved,
                ..
            }
        ));
        wire.frame(Packet::new("next", Value::Null));
        assert!(rx.try_recv().is_err());
        std::fs::write(dir.path().join("read"), "").unwrap();
        timeout(Duration::from_secs(8), async {
            let response = rx.recv().await.unwrap();
            assert!(matches!(
                response.response(),
                Some(ResponseBody::Answered { .. })
            ));
            assert!(
                matches!(&rx.recv().await.unwrap().record, Record::Frame{body} if body.ty == "next")
            );
        })
        .await
        .unwrap();
        wire.close().await.unwrap();
        let reply: Value =
            serde_json::from_slice(&std::fs::read(dir.path().join("received")).unwrap()).unwrap();
        assert_eq!(reply["response"]["response"]["message"], reason);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn closed_stdin_never_records_a_successful_approval() {
        for (codec, request) in [
            (
                Codec::Codex,
                json!({"id":17,"method":"item/commandExecution/requestApproval","params":{}}),
            ),
            (
                Codec::Rpc,
                json!({"id":17,"method":"session/request_permission","params":{
                    "sessionId":"s","options":[{"kind":"allow_once","optionId":"yes"}]
                }}),
            ),
            (
                Codec::Stream,
                json!({"type":"control_request","request_id":"17","request":{
                    "subtype":"can_use_tool","tool_name":"Read","input":{}
                }}),
            ),
        ] {
            // The request can only reach the reader after fd 0 is closed.
            // Keep stdout and the process alive until the attempted reply.
            let launch = Launch::new("/bin/sh").args([
                "-c",
                r#"exec 0<&-; printf '%s\n' "$1"; exec /bin/sleep 8"#,
                "peer",
                &request.to_string(),
            ]);
            let mut opts = WireOptions::new(codec);
            opts.host_approvals = true;
            let wire = Wire::open(launch, opts).unwrap();
            let k = SessionKernel::new("s");
            let mut rx = k.raw_events(None).unwrap();
            wire.bind(k.clone(), Pass);
            timeout(Duration::from_secs(3), async {
                while rx.recv().await.unwrap().request_id() != Some("17") {}
            })
            .await
            .unwrap();
            assert!(!wire.process.exited());
            let outcome = wire
                .answer_approval("17", ApprovalDecision::AllowOnce)
                .await;
            wire.close().await.unwrap();
            assert!(
                matches!(
                    outcome,
                    AnswerApprovalOutcome::Rejected {
                        code: AnswerApprovalRejectionCode::RuntimeExited,
                        ..
                    }
                ),
                "{codec:?}: {outcome:?}"
            );
            assert!(
                !k.records()
                    .iter()
                    .any(|r| matches!(r.response(), Some(ResponseBody::Answered { .. })))
            );
        }
    }

    // Approvals are registered on receipt, even if an earlier frame is
    // waiting for the projector or the previous answer is still being written.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_queued_turn_end_only_retires_requests_that_precede_it() {
        struct Boundary;
        impl Projector for Boundary {
            fn project(&mut self, p: &mut Packet) -> Vec<EventBody> {
                if p.method == "end" {
                    vec![EventBody::end(TurnOutcome::Aborted)]
                } else {
                    vec![]
                }
            }
        }
        for codec in [Codec::Stream, Codec::Rpc] {
            let mut opts = WireOptions::new(codec);
            opts.host_approvals = true;
            let wire = Wire::open(Launch::new("/bin/cat"), opts).unwrap();
            let ask = |id: &str| match codec {
                Codec::Stream => json!({"type":"control_request","request_id":id,
                    "request":{"subtype":"can_use_tool","tool_name":"Read","input":{}}}),
                _ => json!({"id":id,"method":"session/request_permission","params":{
                    "sessionId":"s","options":[{"kind":"allow_once","optionId":"yes"}]}}),
            };
            wire.receive(ask("old")).await;
            wire.frame(Packet::new("end", Value::Null));
            wire.receive(ask("new")).await;
            let k = SessionKernel::new("s");
            wire.bind(k.clone(), Boundary);
            let withdrawn: Vec<_> = k
                .records()
                .iter()
                .flat_map(|r| r.events())
                .filter_map(|event| match event {
                    EventBody::AppRequestCancelled { request_id } => Some(request_id.clone()),
                    _ => None,
                })
                .collect();
            assert_eq!(withdrawn, ["old"], "{codec:?}");
            let reply = wire
                .answer_approval("new", ApprovalDecision::AllowOnce)
                .await;
            assert!(
                matches!(reply, AnswerApprovalOutcome::Answered { .. }),
                "{reply:?}"
            );
            wire.close().await.unwrap();
        }
    }

    struct Nested(Arc<Sink>);
    impl Projector for Nested {
        fn project(&mut self, _: &mut Packet) -> Vec<EventBody> {
            vec![]
        }

        fn after(&mut self, _: &SessionKernel, p: &Packet) {
            if p.method == "first" {
                self.0.publish(packet("after"));
            }
        }

        fn on_exit(&mut self, _: &SessionKernel) {
            self.0.publish(packet("too late"));
        }
    }

    fn packet(ty: &str) -> Ingress {
        Ingress::Packet(Packet::new(ty, Value::Null), None)
    }

    #[test]
    fn nested_publications_follow_pre_bind_frames_and_stop_at_exit() {
        let sink = Arc::new(Sink::new(&WireOptions::new(Codec::Rpc)));
        let k = SessionKernel::new("test");
        let callback = sink.clone();
        let _sub = k
            .subscribe(None, move |r| {
                if matches!(&r.record, Record::Frame { body } if body.ty == "first") {
                    callback.publish(packet("listener"));
                }
            })
            .unwrap();
        sink.publish(packet("first"));
        sink.publish(packet("second"));
        sink.bind(k.clone(), Nested(sink.clone()));
        sink.publish(Ingress::Exit(process::Exit {
            code: Some(0),
            reason: None,
        }));
        sink.publish(packet("closed"));
        let records = k.records();
        let frames: Vec<_> = records
            .iter()
            .filter_map(|r| match &r.record {
                Record::Frame { body } => Some(&*body.ty),
                _ => None,
            })
            .collect();
        assert_eq!(frames, ["first", "second", "listener", "after"]);
        assert!(matches!(
            records.last().unwrap().response(),
            Some(ResponseBody::Exited { .. })
        ));
    }
}
