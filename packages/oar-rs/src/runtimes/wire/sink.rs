//! One projector owns the FIFO from bind through exit. A synchronous listener
//! can issue another control while the projector is delivering a record.
use super::*;
use parking_lot::MutexGuard;
use std::collections::VecDeque;

pub(super) enum Ingress {
    Packet(Packet),
    Request(String, String, Value, RecordAt),
    Answer(String, Value, RecordAt),
    Cancelled(FrameBody, RecordAt),
    OutputClosed(watch::Receiver<bool>),
    Exit(process::Exit),
}

#[derive(Default)]
struct State {
    exited: bool,
    kernel: Option<SessionKernel>,
    projector: Option<Box<dyn Projector>>,
    pending: VecDeque<Ingress>,
    approvals: Option<Box<Approvals>>,
    // Stream-json has no thread ID on control callbacks. Keep the projected
    // path until the matching answer or withdrawal, including pre-bind frames.
    stream_paths: Option<HashMap<String, Vec<String>>>,
}

pub(super) struct Sink(Mutex<State>);

impl Sink {
    pub(super) fn new(options: &WireOptions) -> Self {
        Self(Mutex::new(State {
            approvals: options.host_approvals.then(Box::<Approvals>::default),
            stream_paths: (options.codec == Codec::Stream).then(HashMap::new),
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
        let Some(mut projector) = state.projector.take() else {
            return;
        };
        let kernel = state.kernel.clone().expect("bound projector");
        while let Some(entry) = state.pending.pop_front() {
            drop(state);
            self.deliver(&kernel, projector.as_mut(), entry);
            state = self.0.lock();
            if state.exited {
                state.pending.clear();
                return;
            }
        }
        state.projector = Some(projector);
    }

    fn deliver(&self, kernel: &SessionKernel, projector: &mut dyn Projector, entry: Ingress) {
        match entry {
            Ingress::Packet(mut p) => {
                let mut events = projector.project(&mut p);
                if let Some(request_id) = p.cancelled_request.take() {
                    events.push(EventBody::AppRequestCancelled { request_id })
                }
                let cancelled = self.0.lock().observe(kernel.id(), &p, &mut events);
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
            Ingress::Request(id, ty, native, mut at) => {
                if let Some(path) = self
                    .0
                    .lock()
                    .stream_paths
                    .as_ref()
                    .and_then(|paths| paths.get(&id))
                {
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
                if let Some(path) = self.answered(&id) {
                    at.agent_path = path;
                }
                kernel.respond_at(id, ResponseBody::Answered { native }, at);
            }
            Ingress::Cancelled(frame, at) => {
                kernel.frame_at(frame, at);
            }
            Ingress::OutputClosed(finished) => {
                kernel.output_closed(finished);
                self.finish_approvals(kernel, false);
            }
            Ingress::Exit(exit) => {
                self.finish_approvals(kernel, true);
                projector.on_exit(kernel);
                kernel.process_exited(exit.code, exit.reason)
            }
        }
    }

    fn finish_approvals(&self, kernel: &SessionKernel, exited: bool) {
        let cancelled = {
            let mut state = self.0.lock();
            state.exited = exited;
            state.cancel_all()
        };
        for (frame, at) in cancelled {
            kernel.frame_at(frame, at);
        }
    }

    pub(super) fn hold(
        &self,
        key: String,
        route: Route,
        method: String,
        params: Value,
        at: RecordAt,
        reply: oneshot::Sender<Value>,
    ) -> bool {
        let mut state = self.0.lock();
        if state.exited
            || !state
                .approvals
                .as_mut()
                .is_some_and(|a| a.hold(&key, route, &params, reply))
        {
            return false;
        }
        state
            .pending
            .push_back(Ingress::Request(key, method, params, at));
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
        self.0.lock().stream_paths.as_mut()?.remove(id)
    }

    pub(super) fn answer_approval(
        &self,
        id: &str,
        decision: ApprovalDecision,
    ) -> AnswerApprovalOutcome {
        use AnswerApprovalRejectionCode as Code;
        let (kernel, native, at) = {
            let mut state = self.0.lock();
            if state.exited {
                return AnswerApprovalOutcome::rejected(id, Code::RuntimeExited, "runtime exited");
            }
            let State {
                kernel: Some(k),
                approvals: Some(approvals),
                stream_paths,
                ..
            } = &mut *state
            else {
                return AnswerApprovalOutcome::rejected(
                    id,
                    Code::Unsupported,
                    "host approvals are unavailable",
                );
            };
            let (native, mut at) = match approvals.answer(id, decision) {
                Ok(answer) => answer,
                Err(rejected) => return rejected,
            };
            if let Some(path) = stream_paths.as_mut().and_then(|paths| paths.remove(id)) {
                at.agent_path = path;
            }
            (k.clone(), native, at)
        };
        let response = kernel.respond_at(id, ResponseBody::Answered { native }, at);
        AnswerApprovalOutcome::Answered {
            request_id: id.into(),
            seq: response.seq,
            response,
        }
    }
}

impl State {
    fn cancel_all(&mut self) -> Vec<(FrameBody, RecordAt)> {
        self.approvals.as_mut().map_or_else(Vec::new, |a| a.clear())
    }

    fn observe(
        &mut self,
        root: &str,
        p: &Packet,
        events: &mut Vec<EventBody>,
    ) -> Vec<(FrameBody, RecordAt)> {
        let cancelled = self
            .approvals
            .as_mut()
            .map_or_else(Vec::new, |a| a.observe(root, p, events));
        if let Some(paths) = &mut self.stream_paths {
            if p.native["type"] == "control_request"
                && let Some(id) = p.native["request_id"].as_str()
            {
                paths.insert(id.to_owned(), p.at.agent_path.clone());
            }
            // A late cancellation cannot turn an answered call back into a withdrawn one.
            events.retain(|event| match event {
                EventBody::AppRequestCancelled { request_id } => paths.remove(request_id).is_some(),
                _ => true,
            });
        }
        cancelled
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        Ingress::Packet(Packet::new(ty, Value::Null))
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
