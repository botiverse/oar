//! Observe the ordered kernel log. Terminal creation and cancellation are
//! independent RPCs: either answer can arrive after the turn's final frame.
use super::*;
use indexmap::IndexMap;
use tokio::task::JoinHandle;

#[derive(Default)]
struct Turn {
    prompt: Option<String>,
    creating: HashSet<String>,
    terminals: HashSet<String>,
    aborts: IndexMap<String, bool>,
    aborted: Option<bool>,
}

#[derive(Default)]
struct State {
    current: Option<Turn>,
    closing: Vec<Turn>,
}

fn report(kernel: &SessionKernel, ids: Vec<String>, result: SessionCleanup) {
    for id in ids {
        kernel.respond(
            id,
            ResponseBody::Cleanup {
                result: result.clone(),
            },
        );
    }
}

impl State {
    fn observe(&mut self, record: &RawEvent) {
        match &record.record {
            Record::Request {
                id,
                direction: RequestDirection::ToRuntime,
                body,
            } => match body {
                RequestBody::Prompt(_) if self.current.is_none() => {
                    self.current = Some(Turn {
                        prompt: Some(id.clone()),
                        ..Default::default()
                    });
                }
                RequestBody::Abort => {
                    if let Some(turn) = &mut self.current {
                        turn.aborts.insert(id.clone(), false);
                    }
                }
                _ => {}
            },
            Record::Request {
                id,
                direction: RequestDirection::ToApp,
                body: RequestBody::Native { ty, .. },
            } if ty == "terminal/create" => {
                if let Some(turn) = &mut self.current {
                    turn.creating.insert(id.clone());
                }
            }
            Record::Response { request_id, body } => {
                if matches!(body, ResponseBody::Rejected { .. })
                    && self.current.as_ref().and_then(|t| t.prompt.as_ref()) == Some(request_id)
                {
                    self.current = None;
                }
                for turn in self.current.iter_mut().chain(self.closing.iter_mut()) {
                    match body {
                        ResponseBody::Answered { native } if turn.creating.remove(request_id) => {
                            if let Some(id) = text(native, "terminalId") {
                                turn.terminals.insert(id);
                            }
                        }
                        ResponseBody::Accepted { .. } => {
                            if let Some(accepted) = turn.aborts.get_mut(request_id) {
                                *accepted = true;
                            }
                        }
                        ResponseBody::Rejected { .. } => {
                            turn.aborts.shift_remove(request_id);
                        }
                        _ => {}
                    }
                }
            }
            Record::Frame { body } => {
                for event in &body.events {
                    match event {
                        EventBody::TurnActive { .. } => {
                            self.current.get_or_insert_with(Turn::default);
                        }
                        EventBody::TurnEnded { outcome, .. } => {
                            if let Some(mut turn) = self.current.take()
                                && !turn.aborts.is_empty()
                            {
                                turn.aborted = Some(matches!(outcome, TurnOutcome::Aborted));
                                self.closing.push(turn);
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }

    fn ready(&mut self) -> Vec<Turn> {
        self.closing
            .extract_if(.., |turn| {
                turn.aborts.is_empty()
                    || (turn.aborts.values().all(|v| *v)
                        && (turn.aborted != Some(true) || turn.creating.is_empty()))
            })
            .collect()
    }
}

/// Held by the session adapter so disposal also joins cleanup already in flight.
pub(super) struct Tracker {
    _subscription: Subscription,
    pending: Arc<Mutex<Vec<JoinHandle<()>>>>,
}

impl Tracker {
    pub fn new(kernel: &SessionKernel, host: Arc<Terminals>, enabled: bool) -> Result<Self> {
        let state = Mutex::new(State::default());
        let pending = Arc::new(Mutex::new(Vec::<JoinHandle<()>>::new()));
        let tasks = pending.clone();
        let k = kernel.clone();
        let listener = kernel.subscribe(None, move |record| {
            if !record.is_root(k.id()) {
                return;
            }
            if matches!(
                record.response(),
                Some(ResponseBody::Exited { .. } | ResponseBody::Released { .. })
            ) {
                host.stop();
                let mut turns = std::mem::take(&mut *state.lock());
                let ids = turns
                    .current
                    .take()
                    .into_iter()
                    .chain(turns.closing)
                    .flat_map(|turn| turn.aborts)
                    .filter_map(|(id, accepted)| accepted.then_some(id))
                    .collect();
                report(
                    &k,
                    ids,
                    SessionCleanup::Failed {
                        reason: "Session became unavailable before turn cleanup was confirmed"
                            .into(),
                        signalled: None,
                        foreign: None,
                    },
                );
                return;
            }
            if !enabled {
                return;
            }
            let ready = {
                let mut state = state.lock();
                state.observe(&record);
                state.ready()
            };
            for turn in ready {
                if turn.aborts.is_empty() {
                    continue;
                }
                let requests = turn.aborts.into_keys().collect();
                if turn.aborted != Some(true) {
                    report(
                        &k,
                        requests,
                        SessionCleanup::Completed {
                            signalled: Some(0),
                            foreign: None,
                        },
                    );
                    continue;
                }
                let (host, k) = (host.clone(), k.clone());
                let mut tasks = tasks.lock();
                tasks.retain(|t| !t.is_finished());
                tasks.push(tokio::spawn(async move {
                    let result = match host.end(k.id(), &turn.terminals).await {
                        Ok(count) => SessionCleanup::Completed {
                            signalled: Some(count),
                            foreign: None,
                        },
                        Err(e) => SessionCleanup::Failed {
                            reason: format!("stopping the aborted turn's terminals failed: {e}"),
                            signalled: None,
                            foreign: None,
                        },
                    };
                    report(&k, requests, result);
                }));
            }
        })?;
        Ok(Self {
            _subscription: listener,
            pending,
        })
    }
    pub async fn settled(&self) {
        let pending = std::mem::take(&mut *self.pending.lock());
        for task in pending {
            let _ = task.await;
        }
    }
}
