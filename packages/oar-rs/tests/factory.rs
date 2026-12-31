#![cfg(unix)]
mod common;
use common::*;
use oar::*;
use std::time::Duration;
use tokio::time::timeout;
const WAIT: Duration = Duration::from_secs(5);
fn engine(d: &tempfile::TempDir) -> Installation {
    fixture(d.path(), "fake-droid.mjs", "", "1.12.1")
}
fn options(d: &tempfile::TempDir, mode: &str, ms: u64) -> SessionOptions {
    SessionOptions::new(d.path())
        .env("FAKE_DROID_MODE", mode)
        .env("FAKE_DROID_TURN_MS", ms.to_string())
}
async fn open(d: &tempfile::TempDir, mode: &str, ms: u64) -> Session {
    timeout(
        WAIT,
        factory_runtime().session(&engine(d), options(d, mode, ms)),
    )
    .await
    .unwrap()
    .unwrap()
}
fn frames(s: &Session) -> Vec<FrameBody> {
    s.records()
        .iter()
        .filter_map(|r| match &r.record {
            Record::Frame { body } => Some(body.clone()),
            _ => None,
        })
        .collect()
}
#[tokio::test]
async fn droid_confirmation_and_resume() {
    let d = tempfile::tempdir().unwrap();
    let runtime = factory_runtime();
    let i = engine(&d);
    let o = options(&d, "noisy", 0);
    let s = runtime.session(&i, o.clone()).await.unwrap();
    assert_eq!(s.model().value.as_deref(), Some("gpt-6.1-sol"));
    let f = frames(&s);
    assert_eq!(f[0].ty, "stdout");
    assert_eq!(f[1].ty, "response");
    assert_eq!(
        f.last().unwrap().native["error"]["message"],
        "context unavailable"
    );
    let resumed = o.clone().resume(s.id()).model("new").effort("low");
    s.dispose().await.unwrap();
    let s = runtime.session(&i, resumed.clone()).await.unwrap();
    assert_eq!(s.model().value.as_deref(), Some("new"));
    assert_eq!(s.effort().value.as_deref(), Some("low"));
    s.dispose().await.unwrap();
    assert!(matches!(
        runtime
            .session(&i, resumed.env("FAKE_DROID_MODE", "other-cwd"))
            .await,
        Err(Error::ResumeCwd { .. })
    ));
    assert!(matches!(
        runtime.session(&i, o.clone().model("no-such-model")).await,
        Err(Error::ModelConfirmation(_))
    ));
    assert!(matches!(
        runtime.session(&i, o.effort("bad")).await,
        Err(Error::UnsupportedOption { .. })
    ));
}
#[tokio::test]
async fn droid_missed_steer_and_busy_queue() {
    let d = tempfile::tempdir().unwrap();
    for mode in [
        "missed-steer",
        "refuse-steer",
        "handback",
        "refuse-interrupt",
    ] {
        let s = open(&d, mode, 1500).await;
        let p = s.prompt("first").await.unwrap();
        p.ensure_accepted().unwrap();
        if mode == "handback" || mode == "refuse-interrupt" {
            if mode == "refuse-interrupt" {
                assert_eq!(
                    s.abort().await.unwrap().code,
                    Some(RejectionCode::RuntimeRefused)
                )
            }
            s.abort().await.unwrap().ensure_accepted().unwrap();
            assert_eq!(
                timeout(WAIT, s.await_turn_end(p.seq, p.input_id()))
                    .await
                    .unwrap()
                    .unwrap(),
                TurnEnd::Outcome(TurnOutcome::Aborted)
            );
        } else {
            let st = s.steer("steer").await.unwrap();
            if mode == "refuse-steer" {
                assert_eq!(st.code, Some(RejectionCode::RuntimeRefused))
            } else {
                st.ensure_accepted().unwrap();
                assert_eq!(
                    s.prompt("early").await.unwrap().code,
                    Some(RejectionCode::Busy)
                );
                let q = s.queue("late").await.unwrap();
                q.ensure_accepted().unwrap();
                assert_eq!(
                    timeout(WAIT, s.await_turn_end(q.seq, q.input_id()))
                        .await
                        .unwrap()
                        .unwrap(),
                    TurnEnd::Outcome(TurnOutcome::completed())
                );
            }
        }
        timeout(WAIT, s.await_idle())
            .await
            .unwrap_or_else(|_| panic!("{mode} still running {:?}", s.status()))
            .unwrap();
        assert!(frames(&s).iter().any(|f| f.ty == "droid.add_user_message"
            && f.response_to.as_ref() == Some(&p.request_id)
            && f.native["id"] == p.request_id));
        s.dispose().await.unwrap();
    }
}
#[tokio::test]
async fn droid_context_order_and_compaction_confirmation() {
    let d = tempfile::tempdir().unwrap();
    for mode in [
        "slow-context",
        "compact-context-notify",
        "compact-context-exit",
        "compact-zero",
        "compact-refusal",
    ] {
        let s = open(&d, mode, 0).await;
        if mode == "slow-context" {
            assert_eq!(prompt(&s, "hello").await.text(), "ok");
            assert_eq!(s.context_usage().value.unwrap().tokens, Some(50));
        } else {
            let c = timeout(WAIT, s.compact(Default::default()))
                .await
                .unwrap()
                .unwrap();
            match mode {
                "compact-zero" => {
                    assert!(matches!(c,CompactionOutcome::Failed{code,..}if code=="not_compacted"))
                }
                "compact-refusal" => assert!(matches!(
                    c,
                    CompactionOutcome::Rejected {
                        code: RejectionCode::RuntimeRefused,
                        ..
                    }
                )),
                _ => {
                    assert!(matches!(c, CompactionOutcome::Completed { .. }), "{c:?}");
                    if mode == "compact-context-notify" {
                        assert_eq!(s.context_usage().value.unwrap().tokens, Some(20))
                    }
                }
            }
        }
        s.dispose().await.unwrap();
        if mode == "compact-context-notify" {
            let f = frames(&s);
            let compact = f
                .iter()
                .position(|f| f.ty == "droid.compact_session")
                .unwrap();
            assert!(
                compact
                    < f.iter()
                        .position(
                            |f| f.native["params"]["notification"]["settings"]["modelId"]
                                == "after-compact"
                        )
                        .unwrap()
            )
        }
    }
}

#[tokio::test]
async fn handback_without_a_turn_end_drains_held_input() {
    let d = tempfile::tempdir().unwrap();
    let s = open(&d, "handback", 850).await;
    let first = s.prompt("initial").await.unwrap();
    first.ensure_accepted().unwrap();
    let held = s.queue("next").await.unwrap();
    held.ensure_accepted().unwrap();
    s.abort().await.unwrap().ensure_accepted().unwrap();
    assert_eq!(
        timeout(WAIT, s.await_turn_end(first.seq, first.input_id()))
            .await
            .unwrap()
            .unwrap(),
        TurnEnd::Outcome(TurnOutcome::Aborted)
    );
    assert_eq!(
        timeout(WAIT, s.await_turn_end(held.seq, held.input_id()))
            .await
            .unwrap()
            .unwrap(),
        TurnEnd::Outcome(TurnOutcome::completed())
    );
    let records = s.records();
    let returned =
        records
            .iter()
            .find(|r| {
                r.events().iter().any(|e| matches!(e,
        EventBody::InputDropped { request_id: Some(id), .. } if id == &first.request_id
    ))
            })
            .unwrap();
    assert!(records.iter().any(|r| r.seq > returned.seq
        && matches!(r.request(),
        Some(RequestBody::Prompt(p)) if p.input == "next" && !p.carries.is_empty())));
    timeout(WAIT, s.await_idle()).await.unwrap().unwrap();
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn a_late_cancelled_end_for_a_returned_steer_does_not_end_the_new_turn() {
    let d = tempfile::tempdir().unwrap();
    let s = open(&d, "missed-steer-handback", 2100).await;
    let first = s.prompt("initial").await.unwrap();
    let steer = s.steer("steer").await.unwrap();
    steer.ensure_accepted().unwrap();
    timeout(WAIT, s.await_turn_end(first.seq, first.input_id()))
        .await
        .unwrap()
        .unwrap();
    s.abort().await.unwrap().ensure_accepted().unwrap();
    timeout(WAIT, s.await_idle()).await.unwrap().unwrap();
    assert!(
        s.records()
            .iter()
            .any(|r| r.events().iter().any(|e| matches!(e,
                EventBody::InputDropped { request_id: Some(id), .. } if id == &steer.request_id
            )))
    );
    let next = s.prompt("next").await.unwrap();
    next.ensure_accepted().unwrap();
    assert_eq!(
        timeout(WAIT, s.await_turn_end(next.seq, next.input_id()))
            .await
            .unwrap()
            .unwrap(),
        TurnEnd::Outcome(TurnOutcome::completed())
    );
    assert!(frames(&s).iter().any(|f| {
        f.ty == "agent_turn_completed"
            && f.native["params"]["notification"]["reason"] == "cancelled"
            && !f
                .events
                .iter()
                .any(|e| matches!(e, EventBody::TurnEnded { .. }))
    }));
    s.dispose().await.unwrap();
}
