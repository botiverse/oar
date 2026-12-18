#![cfg(unix)]
mod common;
use common::*;
use oar::*;
use std::time::Duration;
use tokio::time::timeout;
const WAIT: Duration = Duration::from_secs(5);
fn engine(d: &tempfile::TempDir) -> Installation {
    fixture(d.path(), "fake-kimi-kap.mjs", "", "2.7.3")
}
fn options(d: &tempfile::TempDir, scenario: &str) -> SessionOptions {
    SessionOptions::new(d.path())
        .env("FAKE_KIMI_LOG", d.path().join("log").display().to_string())
        .env("FAKE_KIMI_SCENARIO", scenario)
}
fn log(d: &tempfile::TempDir) -> String {
    std::fs::read_to_string(d.path().join("log")).unwrap()
}
#[tokio::test]
async fn kap_controls_and_first_snapshot() {
    let d = tempfile::tempdir().unwrap();
    let i = engine(&d);
    let mut o = options(&d, "delayed_initial_turns")
        .model("k2")
        .effort("high");
    o.append_system_prompt = Some("existing rules".into());
    let s = kimi_runtime().session(&i, o).await.unwrap();
    assert_eq!(s.model().value.as_deref(), Some("k2"));
    assert_eq!(s.effort().value.as_deref(), Some("high"));
    for text in ["hello", "RACE_WS_FIRST", "CHILD_END_BEFORE_START"] {
        assert_eq!(prompt(&s, text).await.text(), format!("reply:{text}"));
    }
    assert_eq!(prompt(&s, "INTERACT").await.text(), "after-interaction");
    s.stop_task("task-155")
        .await
        .unwrap()
        .ensure_accepted()
        .unwrap();
    let compacted = timeout(WAIT, s.compact(Default::default()))
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(compacted, CompactionOutcome::Completed { .. }),
        "{compacted:?}"
    );
    s.dispose().await.unwrap();
    let trace = log(&d);
    assert!(
        trace.contains("task-155")
            && trace.contains("existing rules")
            && trace.contains(r#""shutdownWsOpen":false"#),
        "{trace}"
    );
}
#[tokio::test]
async fn kap_history_and_disconnect() {
    let d = tempfile::tempdir().unwrap();
    let i = engine(&d);
    let s = kimi_runtime()
        .session(&i, options(&d, "resume_history").resume("kap-sess-1"))
        .await
        .unwrap();
    assert!(!s.records().iter().any(|r| {
        r.events()
            .iter()
            .any(|e| matches!(e, EventBody::TextDelta { .. } | EventBody::TurnEnded { .. }))
    }));
    let run = prompt(&s, "DROP_WS_MID_TURN").await;
    assert!(matches!(
        run.outcome(),
        Some(TurnOutcome::Failed {
            failure: FailureClass::RuntimeExited,
            ..
        })
    ));
    s.dispose().await.unwrap()
}
#[tokio::test]
async fn kap_steer_gap_and_abort() {
    let d = tempfile::tempdir().unwrap();
    let i = engine(&d);
    let s = kimi_runtime()
        .session(&i, options(&d, "delayed_cancel_after_start"))
        .await
        .unwrap();
    s.prompt("HOLD_FOR_CONTROLS")
        .await
        .unwrap()
        .ensure_accepted()
        .unwrap();
    s.steer("NO_STEER_USER_MSG")
        .await
        .unwrap()
        .ensure_accepted()
        .unwrap();
    let q = s.queue("after").await.unwrap();
    timeout(WAIT, s.await_turn_end(q.seq, q.input_id()))
        .await
        .unwrap()
        .unwrap();
    let texts = s
        .records()
        .iter()
        .flat_map(|r| {
            r.events().iter().filter_map(|e| match e {
                EventBody::TextDelta { text, .. } => Some(text.clone()),
                _ => None,
            })
        })
        .collect::<Vec<_>>();
    assert_eq!(texts, ["reply:NO_STEER_USER_MSG", "reply:after"]);
    let p = s.prompt("DELAYED_START_ABORT").await.unwrap();
    p.ensure_accepted().unwrap();
    s.abort().await.unwrap().ensure_accepted().unwrap();
    s.steer("STAY_ON_PARENT")
        .await
        .unwrap()
        .ensure_accepted()
        .unwrap();
    assert_eq!(
        timeout(WAIT, s.await_turn_end(p.seq, p.input_id()))
            .await
            .unwrap()
            .unwrap(),
        TurnEnd::Outcome(TurnOutcome::Aborted)
    );
    assert_eq!(prompt(&s, "after abort").await.text(), "reply:after abort");
    s.dispose().await.unwrap()
}
#[tokio::test]
async fn kap_open_errors_and_fallback() {
    let d = tempfile::tempdir().unwrap();
    let i = engine(&d);
    let r = kimi_runtime();
    for scenario in ["unknown_json_flag", "missing_cap"] {
        let s = r.session(&i, options(&d, scenario)).await.unwrap();
        assert_eq!(s.id(), "acp-fallback-session-1");
        s.dispose().await.unwrap();
    }
    assert_eq!(r.capabilities_for(Some("2.7.2")).steer, Some(false));
    for scenario in [
        "resume_archived",
        "resume_in_use",
        "resume_other_cwd",
        "resume_not_found",
        "auth_missing",
        "wrong_model",
        "omit_effort",
        "turns_failed_on_open",
    ] {
        let err = r
            .session(
                &i,
                options(&d, scenario)
                    .resume("kap-sess-1")
                    .model("k2")
                    .effort("high"),
            )
            .await
            .unwrap_err();
        assert!(!err.to_string().contains("secret-kap-bearer"));
        assert!(
            match scenario {
                "resume_archived" | "resume_in_use" =>
                    matches!(err, Error::SessionUnavailable { .. }),
                "resume_other_cwd" => matches!(err, Error::ResumeCwd { .. }),
                "resume_not_found" => matches!(err, Error::SessionNotFound(_)),
                "auth_missing" => matches!(
                    err,
                    Error::RuntimeFailure {
                        failure: FailureClass::Auth,
                        credential: Some(CredentialProblem::Missing),
                        ..
                    }
                ),
                "wrong_model" => matches!(err, Error::ModelConfirmation(_)),
                "omit_effort" => matches!(err, Error::UnsupportedOption { .. }),
                _ => matches!(err, Error::Protocol(_)),
            },
            "{scenario} {err}"
        );
    }
}

async fn exit_fixture(d: &tempfile::TempDir, scenario: &str) -> Session {
    let ins = local_fixture(d.path(), "kimi-exit.mjs", "2.7.3");
    kimi_runtime()
        .session(&ins, options(d, scenario))
        .await
        .unwrap()
}

#[tokio::test]
async fn kap_mid_request_loss_settles_each_control_once() {
    for scenario in [
        "/prompts",
        "/steer",
        ":cancel",
        ":compact",
        "task.stop",
        "ws-first",
    ] {
        let dir = tempfile::tempdir().unwrap();
        let s = exit_fixture(&dir, scenario).await;
        if matches!(scenario, "/steer" | ":cancel") {
            s.prompt("hold").await.unwrap().ensure_accepted().unwrap();
        }
        let mut events = s.raw_events(None).unwrap();
        let reply = timeout(WAIT, async {
            match scenario {
                "/steer" => {
                    s.steer("steer").await.unwrap();
                }
                ":cancel" => {
                    s.abort().await.unwrap();
                }
                ":compact" => {
                    s.compact(Default::default()).await.unwrap();
                }
                "task.stop" => {
                    s.stop_task("running").await.unwrap();
                }
                _ => {
                    s.prompt("start").await.unwrap();
                }
            }
            while let Some(event) = events.recv().await {
                if event.response().is_some() && event.request_id().is_some_and(|s| !s.is_empty()) {
                    return event;
                }
            }
            panic!("no response")
        })
        .await
        .unwrap_or_else(|_| panic!("hung during {scenario}"));
        assert!(
            matches!(
                reply.response(),
                Some(ResponseBody::Rejected {
                    code: RejectionCode::RuntimeExited,
                    ..
                })
            ),
            "{scenario} {reply:?}"
        );
        s.dispose().await.unwrap();
        assert_eq!(
            s.records()
                .iter()
                .filter(|r| r.response().is_some() && r.request_id() == reply.request_id())
                .count(),
            1
        );
    }
}

#[tokio::test]
async fn kap_an_http_failure_alone_does_not_end_the_session() {
    let dir = tempfile::tempdir().unwrap();
    let s = exit_fixture(&dir, "http-only").await;
    assert_eq!(
        s.prompt("hi").await.unwrap().code,
        Some(RejectionCode::Error)
    );
    s.stop_task("still-connected")
        .await
        .unwrap()
        .ensure_accepted()
        .unwrap();
    s.dispose().await.unwrap();
}
