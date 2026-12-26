use oar::*;
use serde_json::json;
use std::time::Duration;
use tokio::time::timeout;
const DEATH: Duration = Duration::from_secs(3);

async fn script(steer: bool) -> Session {
    scripted_runtime(|t| async move {
        match t.input.as_str() {
            "hold" => {
                t.say("waiting");
                t.signal.cancelled().await
            }
            "exit" => t.exit(Some(7)),
            "tool" => {
                t.think("thought");
                t.tool("example", "{}", || async { Ok(json!("output")) })
                    .await?;
                t.say("ok")
            }
            "error" => return Err(Error::invalid("boom")),
            _ => {
                t.say("echo:");
                t.say(&t.input)
            }
        }
        Ok(())
    })
    .with_steer(steer)
    .session(Default::default())
    .await
    .unwrap()
}
#[tokio::test]
async fn prompt_observation_and_shutdown() {
    let s = script(true).await;
    assert_eq!(s.placement(), Some(SessionPlacement::InProcess));
    assert_eq!(s.model().value.as_deref(), Some("scripted-1"));
    let run = s.prompt_and_wait("hello").await.unwrap();
    assert_eq!(run.text(), "echo:hello");
    assert!(run.outcome().unwrap().is_completed());
    assert_eq!(s.usage().value.total.unwrap().input, 2);
    let tool = s.prompt_and_wait("tool").await.unwrap();
    assert_eq!(tool.text(), "ok");
    let mut events = s
        .events(Some(&s.start()))
        .unwrap()
        .coalesce(Duration::from_millis(10));
    let mut text = vec![];
    while let Some(event) = timeout(DEATH, events.recv()).await.unwrap() {
        if let EventBody::TextDelta { text: delta, .. } = &event.body {
            text.push(delta.clone())
        }
        if event.seq == s.cursor().after_seq && matches!(event.body, EventBody::TurnEnded { .. }) {
            break;
        }
    }
    assert_eq!(text, ["echo:hello", "ok"]);
    assert_eq!(
        s.abort().await.unwrap().code,
        Some(RejectionCode::NoActiveTurn)
    );
    let (a, b) = tokio::join!(s.dispose(), s.dispose());
    a.unwrap();
    b.unwrap();
    s.dispose().await.unwrap();
    assert_eq!(
        s.records()
            .iter()
            .filter(|r| matches!(r.request(), Some(RequestBody::Dispose)))
            .count(),
        1
    );
    assert_eq!(
        s.prompt("later").await.unwrap().code,
        Some(RejectionCode::RuntimeExited)
    );
}
#[tokio::test]
async fn busy_queue_withdraw_and_drain() {
    let s = script(true).await;
    let held = s.prompt("hold").await.unwrap();
    assert_eq!(
        s.prompt("busy").await.unwrap().code,
        Some(RejectionCode::Busy)
    );
    assert_eq!(
        s.deliver("steer", DeliverWhen::Now).await.unwrap().landed,
        Landed::Steered
    );
    let q = s.queue("a").await.unwrap();
    let q2 = s.queue("b").await.unwrap();
    assert!(s.withdraw(q.input_id().unwrap()).await.unwrap().accepted());
    assert_eq!(
        s.withdraw(q.input_id().unwrap()).await.unwrap().code,
        Some(RejectionCode::NotQueued)
    );
    assert!(s.abort().await.unwrap().accepted());
    assert_eq!(
        s.await_turn_end(held.seq, held.input_id()).await.unwrap(),
        TurnEnd::Outcome(TurnOutcome::Aborted)
    );
    assert_eq!(
        timeout(DEATH, s.await_turn_end(q2.seq, q2.input_id()))
            .await
            .unwrap()
            .unwrap(),
        TurnEnd::Outcome(TurnOutcome::completed())
    );
    timeout(DEATH, s.await_idle()).await.unwrap().unwrap();
    assert!(!s.status().value.busy());
    assert_eq!(
        s.conversation()
            .get(s.id(), &[], q.input_id().unwrap())
            .unwrap()
            .state,
        DeliveryState::Withdrawn
    );
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn interrupted_and_runtime_exit() {
    let s = script(true).await;
    let r = timeout(
        DEATH,
        s.run(
            "hold",
            PromptRunOptions {
                timeout: Some(Duration::from_millis(15)),
                ..Default::default()
            },
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(matches!(
        r,
        PromptRun::Interrupted {
            by: InterruptedBy::Timeout,
            outcome: TurnOutcome::Aborted,
            ..
        }
    ));
    assert!(matches!(
        s.prompt_and_wait("error").await.unwrap().outcome(),
        Some(TurnOutcome::Failed {
            failure: FailureClass::Unknown,
            ..
        })
    ));
    assert!(matches!(
        s.prompt_and_wait("exit").await.unwrap().outcome(),
        Some(TurnOutcome::Failed {
            failure: FailureClass::RuntimeExited,
            ..
        })
    ));
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn held_interrupt_merge() {
    let s = script(false).await;
    s.prompt("hold").await.unwrap();
    let earlier = s.queue("old").await.unwrap();
    let r = timeout(DEATH, s.deliver("new", DeliverWhen::Interrupt))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(r.landed, Landed::Prompted, "{r:?}");
    assert_eq!(
        r.merged_input_ids.as_ref().unwrap()[0],
        earlier.input_id().unwrap()
    );
    assert_eq!(
        r.result
            .unwrap()
            .request
            .request()
            .unwrap()
            .input()
            .unwrap()
            .input,
        "old\n\nnew"
    );
    timeout(DEATH, s.await_idle()).await.unwrap().unwrap();
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn honest_refusals() {
    let s = script(false).await;
    assert!(s.prompt(Input::new("x").id("not uuid")).await.is_err());
    assert_eq!(
        s.prompt("").await.unwrap().code,
        Some(RejectionCode::Unsupported)
    );
    assert_eq!(
        s.prompt(Input::new("x").image("wrong.tiff"))
            .await
            .unwrap()
            .code,
        Some(RejectionCode::Unsupported)
    );
    assert_eq!(
        s.prompt(Input::new("x").image("missing.png"))
            .await
            .unwrap()
            .code,
        Some(RejectionCode::Error)
    );
    assert_eq!(
        s.goal_read().await.unwrap().code,
        Some(RejectionCode::Unsupported)
    );
    assert_eq!(
        s.steer("x").await.unwrap().code,
        Some(RejectionCode::Unsupported)
    );
    assert!(!s.status().value.busy());
    s.dispose().await.unwrap();
}
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_prompt_exclusion() {
    let s = script(true).await;
    let mut tasks = tokio::task::JoinSet::new();
    for _ in 0..40 {
        let s = s.clone();
        tasks.spawn(async move { s.prompt("hold").await.unwrap().accepted() });
    }
    let mut accepted = 0;
    while let Some(outcome) = tasks.join_next().await {
        accepted += usize::from(outcome.unwrap())
    }
    assert_eq!(accepted, 1);
    s.dispose().await.unwrap();
    assert!(!s.status().value.busy());
}
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn queued_images_and_concurrent_ordering() {
    let s = script(true).await;
    s.prompt("hold").await.unwrap();
    let d = tempfile::tempdir().unwrap();
    let file = d.path().join("queued.png");
    std::fs::write(&file, b"test image").unwrap();
    s.queue(Input::new("saved").image(&file))
        .await
        .unwrap()
        .ensure_accepted()
        .unwrap();
    std::fs::remove_file(file).unwrap();
    let mut tasks = tokio::task::JoinSet::new();
    for n in 0..32 {
        let s = s.clone();
        tasks.spawn(async move {
            s.queue(format!("item{n}"))
                .await
                .unwrap()
                .ensure_accepted()
                .unwrap();
        });
    }
    while let Some(r) = tasks.join_next().await {
        r.unwrap()
    }
    s.abort().await.unwrap().ensure_accepted().unwrap();
    timeout(DEATH, s.await_idle()).await.unwrap().unwrap();
    let mut queued = vec![];
    let mut drained = vec![];
    for record in s.records() {
        assert!(
            !record
                .events()
                .iter()
                .any(|e| matches!(e, EventBody::InputDropped { .. }))
        );
        match record.request() {
            Some(RequestBody::Queue(input)) => queued.push(input.input.clone()),
            Some(RequestBody::Prompt(input)) if !input.carries.is_empty() => {
                drained.push(input.input.clone())
            }
            _ => {}
        }
    }
    assert_eq!(drained, queued);
    assert_eq!(drained.len(), 33);
    s.dispose().await.unwrap();
}

struct DeferredControl {
    kernel: SessionKernel,
    ready: std::sync::Arc<tokio::sync::Notify>,
    release: std::sync::Arc<tokio::sync::Notify>,
}
#[async_trait::async_trait]
impl SessionAdapter for DeferredControl {
    fn features(&self) -> SessionFeatures {
        SessionFeatures {
            compact: true,
            configure: true,
            ..Default::default()
        }
    }
    async fn dispatch(
        &self,
        _: &RawEvent,
        body: &RequestBody,
        _: &[LoadedImage],
    ) -> Result<ResponseBody> {
        if matches!(body, RequestBody::Prompt(_)) {
            return Ok(ResponseBody::accepted());
        }
        self.ready.notify_one();
        self.release.notified().await;
        if matches!(body, RequestBody::Configure { .. }) {
            return Ok(ResponseBody::rejected(
                RejectionCode::RuntimeRefused,
                "not available",
            ));
        }
        assert!(matches!(body, RequestBody::Compact { .. }));
        self.kernel.frame(FrameBody::new(
            "start",
            json!({}),
            vec![EventBody::CompactionStarted {
                compaction_id: None,
                trigger: Some("manual".into()),
            }],
        ));
        self.kernel.frame(FrameBody::new(
            "end",
            json!({}),
            vec![EventBody::CompactionEnded {
                compaction_id: None,
                trigger: Some("manual".into()),
                request_id: None,
                outcome: CompactionResult::Completed,
                reason: None,
            }],
        ));
        Ok(ResponseBody::accepted())
    }
}
fn deferred() -> (
    Session,
    std::sync::Arc<tokio::sync::Notify>,
    std::sync::Arc<tokio::sync::Notify>,
) {
    let k = create_session_kernel(Default::default()).unwrap();
    let driver = DeferredControl {
        kernel: k.clone(),
        ready: Default::default(),
        release: Default::default(),
    };
    let (ready, release) = (driver.ready.clone(), driver.release.clone());
    (
        seal_session(k, SessionCapabilities::default(), driver),
        ready,
        release,
    )
}
#[tokio::test]
async fn dropping_a_configure_caller_preserves_the_reservation_until_the_recorded_reply() {
    let (s, ready, release) = deferred();
    let mut records = s.raw_events(None).unwrap();
    let owner = s.clone();
    let waiting = tokio::spawn(async move {
        owner
            .configure(SessionConfiguration::new().model("new"))
            .await
    });
    timeout(DEATH, ready.notified()).await.unwrap();
    waiting.abort();
    assert!(waiting.await.unwrap_err().is_cancelled());
    let request = records.recv().await.unwrap();
    assert!(matches!(
        request.request(),
        Some(RequestBody::Configure { .. })
    ));
    let queued = s.queue("after").await.unwrap();
    queued.ensure_accepted().unwrap();
    assert_eq!(
        s.configure(SessionConfiguration::new().effort("low"))
            .await
            .unwrap()
            .code,
        Some(RejectionCode::Busy)
    );
    release.notify_one();
    timeout(DEATH, async {
        let mut rejected = false;
        while let Some(r) = records.recv().await {
            if r.request_id() == request.request_id() {
                assert!(!rejected);
                assert!(matches!(
                    r.response(),
                    Some(ResponseBody::Rejected {
                        code: RejectionCode::RuntimeRefused,
                        ..
                    })
                ));
                rejected = true;
            }
            if let Some(RequestBody::Prompt(input)) = r.request() {
                assert!(rejected);
                assert_eq!(input.input, "after");
                break;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(s.model().value, None);
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn timeout_includes_native_admission_and_does_not_release_the_gate() {
    let (s, _ready, release) = deferred();
    let result = timeout(
        DEATH,
        s.compact(CompactionOptions {
            timeout: Some(Duration::from_millis(20)),
            signal: None,
        }),
    )
    .await
    .unwrap()
    .unwrap();
    let CompactionOutcome::Unconfirmed {
        request,
        response: None,
        code,
        ..
    } = result
    else {
        panic!("{result:?}")
    };
    assert_eq!(code, "timeout");
    assert_eq!(
        s.prompt("cannot start yet").await.unwrap().code,
        Some(RejectionCode::Busy)
    );
    assert!(matches!(
        s.compact(Default::default()).await.unwrap(),
        CompactionOutcome::Rejected {
            code: RejectionCode::Busy,
            ..
        }
    ));
    let mut rx = s.raw_events(None).unwrap();
    release.notify_one();
    timeout(DEATH, async {
        loop {
            let r = rx.recv().await.unwrap();
            if r.request_id() == request.request_id() && r.response().is_some() {
                break;
            }
        }
    })
    .await
    .unwrap();
    assert!(!s.status().value.busy());
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn compaction_signal_before_during_and_after_dispatch() {
    use tokio_util::sync::CancellationToken;
    let (s, ready, release) = deferred();
    let stop = CancellationToken::new();
    stop.cancel();
    let opts = |s| CompactionOptions {
        signal: Some(s),
        timeout: None,
    };
    assert!(matches!(
        s.compact(opts(stop)).await.unwrap(),
        CompactionOutcome::Rejected {
            code: RejectionCode::Aborted,
            ..
        }
    ));
    assert!(
        timeout(Duration::from_millis(30), ready.notified())
            .await
            .is_err()
    );
    let signal = CancellationToken::new();
    let (result, _) = timeout(DEATH, async {
        tokio::join!(s.compact(opts(signal.clone())), async {
            ready.notified().await;
            signal.cancel()
        })
    })
    .await
    .unwrap();
    assert!(matches!(result.unwrap(),CompactionOutcome::Unconfirmed{code,..}if code=="signal"));
    release.notify_one();
    timeout(DEATH, s.await_idle()).await.unwrap().unwrap();
    release.notify_one();
    let result = timeout(DEATH, s.compact(Default::default()))
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(result, CompactionOutcome::Completed { .. }),
        "{result:?}"
    );
    s.dispose().await.unwrap();
}

struct BoundaryAdapter;
#[async_trait::async_trait]
impl SessionAdapter for BoundaryAdapter {
    fn features(&self) -> SessionFeatures {
        SessionFeatures {
            steer: true,
            configure: true,
            ..Default::default()
        }
    }
    async fn dispatch(
        &self,
        _: &RawEvent,
        _: &RequestBody,
        _: &[LoadedImage],
    ) -> Result<ResponseBody> {
        Ok(ResponseBody::accepted())
    }
}
#[tokio::test]
async fn pending_queue_admission_blocks_configuration_before_a_turn_exists() {
    let k = SessionKernel::new("root");
    let session = seal_session(k.clone(), SessionCapabilities::default(), BoundaryAdapter);
    let change = SessionConfiguration::new().effort("medium");
    let (queue, _, _) = k.begin(RequestBody::Queue(Input::new("pending")));
    assert!(!session.status().value.busy());
    assert_eq!(
        session.configure(change.clone()).await.unwrap().code,
        Some(RejectionCode::Busy)
    );
    k.finish(
        queue,
        ResponseBody::rejected(RejectionCode::Unsupported, "image"),
    );
    session
        .configure(change)
        .await
        .unwrap()
        .ensure_accepted()
        .unwrap();
    assert_eq!(session.effort().value, None);
    session.dispose().await.unwrap();
}

#[tokio::test]
async fn controls_do_not_cross_a_reentrant_turn_boundary() {
    let k = SessionKernel::new("root");
    let session = seal_session(k.clone(), SessionCapabilities::default(), BoundaryAdapter);
    assert!(session.prompt("before").await.unwrap().accepted());
    let adapter = k.clone();
    let observer = k
        .subscribe(None, move |r| {
            if matches!(
                r.request(),
                Some(RequestBody::Steer(_) | RequestBody::Abort)
            ) {
                adapter.frame(FrameBody::new(
                    "next",
                    json!(null),
                    vec![
                        EventBody::end(TurnOutcome::completed()),
                        EventBody::TurnActive { input_id: None },
                    ],
                ));
            }
        })
        .unwrap();
    assert_eq!(
        session.steer("late").await.unwrap().code,
        Some(RejectionCode::NoActiveTurn)
    );
    assert_eq!(
        session.abort().await.unwrap().code,
        Some(RejectionCode::NoActiveTurn)
    );
    assert!(session.status().value.is_running());
    drop(observer);
    assert!(session.steer("current").await.unwrap().accepted());
    assert!(session.abort().await.unwrap().accepted());
    session.dispose().await.unwrap();
}

#[test]
fn turn_wait_distinguishes_an_unsent_queue_from_an_unanswered_dispatch() {
    for dispatch in [true, false] {
        let k = SessionKernel::new("root");
        let q = k.request(RequestBody::Queue(Input::new("queued").id("id")));
        k.finish(q.clone(), ResponseBody::queued());
        if dispatch {
            let mut sent = Input::new("dispatch").id("next");
            sent.carries.push("id".into());
            k.request(RequestBody::Prompt(sent));
        }
        k.process_exited(Some(7), Some("terminated".into()));
        let outcome = turn_end_after(&k.records(), q.seq, Some("root"), Some("id"));
        let expected = if dispatch {
            TurnOutcome::failed(FailureClass::RuntimeExited, "terminated")
        } else {
            TurnOutcome::failed(
                FailureClass::Unknown,
                "the session ended before the adapter sent this queued input",
            )
        };
        assert_eq!(outcome, Some(TurnEnd::Outcome(expected)));
    }
}

#[test]
fn a_refused_invalid_carry_does_not_settle_the_original_queue() {
    let k = SessionKernel::new("root");
    let q = k.request(RequestBody::Queue(Input::new("queued").id("id")));
    k.finish(q.clone(), ResponseBody::queued());
    let mut invalid = Input::new("invalid").id("aggregate");
    invalid.carries = vec!["id".into(), "unknown".into()];
    let (req, _, blocked) = k.begin(RequestBody::Prompt(invalid));
    k.finish(req, blocked.unwrap());
    assert_eq!(
        turn_end_after(&k.records(), q.seq, Some("root"), Some("id")),
        None
    );
    let d = k.request(RequestBody::Dispose);
    k.finish(d, ResponseBody::accepted());
    assert!(
        matches!(turn_end_after(&k.records(),q.seq,Some("root"),Some("id")),
        Some(TurnEnd::Outcome(TurnOutcome::Failed{reason,..})) if reason.contains("before the adapter sent"))
    );
}

struct SynchronousExtension(SessionKernel);
#[async_trait::async_trait]
impl SessionAdapter for SynchronousExtension {
    async fn dispatch(
        &self,
        r: &RawEvent,
        _: &RequestBody,
        _: &[LoadedImage],
    ) -> Result<ResponseBody> {
        self.0.frame(FrameBody::new(
            "native",
            json!(null),
            vec![EventBody::end(TurnOutcome::completed())],
        ));
        self.0.frame(FrameBody::new(
            "extension",
            json!(null),
            vec![EventBody::InputHandled {
                request_id: r.request_id().unwrap().to_string(),
                input_id: None,
            }],
        ));
        Ok(ResponseBody::accepted())
    }
}
#[tokio::test]
async fn prompt_wait_prefers_a_handled_receipt_already_observed_at_acceptance() {
    let k = SessionKernel::new("root");
    let s = seal_session(
        k.clone(),
        SessionCapabilities::default(),
        SynchronousExtension(k),
    );
    assert!(matches!(
        s.prompt_and_wait("extension").await.unwrap(),
        PromptRun::Handled { .. }
    ));
    s.dispose().await.unwrap();
}

#[derive(Clone, Copy)]
enum FirstClose {
    Error,
    Panic,
    Rejected,
}
struct RetryClose {
    calls: std::sync::atomic::AtomicUsize,
    first: FirstClose,
}
#[async_trait::async_trait]
impl SessionAdapter for RetryClose {
    async fn dispatch(
        &self,
        _: &RawEvent,
        _: &RequestBody,
        _: &[LoadedImage],
    ) -> Result<ResponseBody> {
        panic!("session is already disposed")
    }
    async fn close(&self) -> Result<Option<ResponseBody>> {
        if self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
            return match self.first {
                FirstClose::Panic => panic!("close panic"),
                FirstClose::Error => Err(Error::protocol("first close failed")),
                FirstClose::Rejected => Ok(Some(ResponseBody::rejected(
                    RejectionCode::RuntimeRefused,
                    "retry cleanup",
                ))),
            };
        }
        Ok(Some(ResponseBody::Exited {
            code: Some(0),
            reason: None,
        }))
    }
}

#[tokio::test]
async fn concurrent_dispose_shares_one_attempt_and_retries_failures() {
    for outcome in [FirstClose::Error, FirstClose::Panic, FirstClose::Rejected] {
        let kernel = SessionKernel::default();
        let adapter = std::sync::Arc::new(RetryClose {
            first: outcome,
            calls: Default::default(),
        });
        let s = Session::from_adapter(kernel.clone(), Default::default(), adapter.clone());
        let (first, second) = tokio::join!(s.dispose(), s.dispose());
        assert_eq!(
            first.unwrap_err().to_string(),
            second.unwrap_err().to_string()
        );
        assert_eq!(
            s.prompt("forbidden").await.unwrap().code,
            Some(RejectionCode::Disposed)
        );
        if matches!(outcome, FirstClose::Rejected) {
            let expected = ResponseBody::rejected(RejectionCode::RuntimeRefused, "retry cleanup");
            assert!(s.records().iter().any(|r| r.response() == Some(&expected)));
        }
        if matches!(outcome, FirstClose::Panic) {
            // An exit after the failed attempt must be unsolicited.
            kernel.process_exited(Some(9), None);
            assert!(
                matches!(&s.records().last().unwrap().record, Record::Response {request_id, body: ResponseBody::Exited {..}} if request_id.is_empty())
            );
        }
        s.dispose().await.unwrap();
        s.dispose().await.unwrap();
        assert_eq!(adapter.calls.load(std::sync::atomic::Ordering::SeqCst), 2);
        let records = s.records();
        let mut requests = 0;
        for r in &records {
            if matches!(r.request(), Some(RequestBody::Dispose)) {
                requests += 1;
                assert_eq!(
                    records
                        .iter()
                        .filter(|reply| reply.response().is_some()
                            && reply.request_id() == r.request_id())
                        .count(),
                    1
                );
            }
        }
        assert_eq!(requests, 2);
    }
}

#[tokio::test]
async fn disposal_after_process_exit_reports_cleanup_failure_before_retry() {
    for first in [FirstClose::Error, FirstClose::Panic, FirstClose::Rejected] {
        let k = SessionKernel::default();
        let driver = std::sync::Arc::new(RetryClose {
            calls: Default::default(),
            first,
        });
        let s = Session::from_adapter(k.clone(), Default::default(), driver);
        k.process_exited(Some(9), None);
        s.dispose().await.unwrap_err();
        let records = s.records();
        assert!(matches!(
            records.last().unwrap().response(),
            Some(ResponseBody::Rejected { .. })
        ));
        s.dispose().await.unwrap();
        let records = s.records();
        let replies: Vec<_> = records.iter().filter_map(|r| r.response()).collect();
        assert!(
            matches!(
                replies.as_slice(),
                [
                    ResponseBody::Exited { code: Some(9), .. },
                    ResponseBody::Rejected { .. },
                    ResponseBody::Accepted { .. },
                ]
            ),
            "{replies:?}"
        );
    }
}
