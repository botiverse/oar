#![cfg(unix)]
mod common;
use common::*;
use oar::*;
use std::time::Duration;
use tokio::time::timeout;
const WAIT: Duration = Duration::from_secs(5);
fn engine(d: &tempfile::TempDir) -> Installation {
    fixture(d.path(), "../muse/fake-muse-serve.mjs", "", "1.4.25")
}
#[tokio::test]
async fn msp_prompt_fork_and_evidence() {
    let d = tempfile::tempdir().unwrap();
    let i = engine(&d);
    let runtime = muse_runtime();
    let opts = SessionOptions::new(d.path()).env("FAKE_MUSE_TRACE", "1");
    let s = runtime.session(&i, opts.clone()).await.unwrap();
    let run = prompt(&s, "tool subagent").await;
    assert_eq!(run.text(), "echo: tool subagent");
    assert_eq!(
        run.control().input_id(),
        s.records()
            .iter()
            .find_map(|r| r.events().iter().find_map(|e| match e {
                EventBody::TurnEnded { input_id, .. } => input_id.clone(),
                _ => None,
            }))
            .as_deref()
    );
    assert_eq!(s.context_usage().value.unwrap().tokens, Some(150));
    assert!(s.native_session_file().await.unwrap().is_some());
    assert_eq!(s.graph().edges.len(), 1);
    assert!(
        matches!(prompt(&s,"quota").await.outcome(),Some(TurnOutcome::Failed{failure:FailureClass::Quota,rate_limit_type:Some(t),resets_at:Some(_),..})if t=="weekly")
    );
    s.dispose().await.unwrap();
    let mut fork = opts
        .clone()
        .resume(s.id())
        .model("muse-code-fast")
        .effort("high");
    fork.fork = Some(SessionFork {
        through: Some("turn-1".into()),
    });
    let new = runtime.session(&i, fork.clone()).await.unwrap();
    assert_ne!(s.id(), new.id());
    assert_eq!(new.model().value.as_deref(), Some("muse-code-fast"));
    assert_eq!(new.effort().value.as_deref(), Some("high"));
    new.dispose().await.unwrap();
    fork.append_system_prompt = Some("extra".into());
    assert!(matches!(
        runtime.session(&i, fork).await,
        Err(Error::UnsupportedOption { .. })
    ));
    assert!(matches!(
        runtime.session(&i, opts.resume("missing")).await,
        Err(Error::SessionNotFound(_))
    ));
    for line in std::fs::read_to_string(d.path().join("wire.jsonl"))
        .unwrap()
        .lines()
    {
        let v: serde_json::Value = serde_json::from_str(line).unwrap();
        if let Some(command) = v["params"]["commandId"].as_str() {
            assert_eq!(uuid::Uuid::parse_str(command).unwrap().get_version_num(), 7)
        }
    }
}
#[tokio::test]
async fn msp_native_queue_and_compaction() {
    let d = tempfile::tempdir().unwrap();
    let i = engine(&d);
    let s = muse_runtime()
        .session(&i, SessionOptions::new(d.path()))
        .await
        .unwrap();
    let p = s.prompt("hold").await.unwrap();
    let q = s.queue("queued").await.unwrap();
    s.withdraw(q.input_id().unwrap())
        .await
        .unwrap()
        .ensure_accepted()
        .unwrap();
    assert_eq!(
        s.withdraw(q.input_id().unwrap()).await.unwrap().code,
        Some(RejectionCode::NotQueued)
    );
    s.steer("release").await.unwrap().ensure_accepted().unwrap();
    assert_eq!(
        timeout(WAIT, s.await_turn_end(p.seq, p.input_id()))
            .await
            .unwrap()
            .unwrap(),
        TurnEnd::Outcome(TurnOutcome::completed())
    );
    timeout(WAIT, s.await_idle()).await.unwrap().unwrap();
    s.stop_task("agent-1")
        .await
        .unwrap()
        .ensure_accepted()
        .unwrap();
    let c = timeout(WAIT, s.compact(Default::default()))
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(c, CompactionOutcome::Completed { .. }), "{c:?}");
    s.prompt("hold").await.unwrap().ensure_accepted().unwrap();
    s.abort().await.unwrap().ensure_accepted().unwrap();
    timeout(WAIT, s.await_idle()).await.unwrap().unwrap();
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn msp_host_and_approval() {
    let d = tempfile::tempdir().unwrap();
    let i = engine(&d);
    let mut o = SessionOptions::new(d.path());
    o.user_questions = Some("host".into());
    let s = muse_runtime().session(&i, o).await.unwrap();
    let mut rx = s.raw_events(None).unwrap();
    s.prompt("question").await.unwrap();
    let rid = timeout(WAIT, async {
        loop {
            let r = rx.recv().await.unwrap();
            if let Some(RequestBody::Native { ty, native }) = r.request()
                && let Some(q) = user_question_of(ty, native)
            {
                assert_eq!(q.questions[0].id, "q1");
                break r.request_id().unwrap().to_owned();
            }
        }
    })
    .await
    .unwrap();
    let invalid = serde_json::from_value(serde_json::json!({
        "kind":"answered","answers":{"q1":{"selected":["Blue","Red"]}}
    }))
    .unwrap();
    assert!(matches!(s.answer_question(&rid, invalid).await,
        AnswerQuestionOutcome::Rejected { code, .. } if code == "unsupported"));
    let result = s
        .answer_question(
            &rid,
            UserQuestionAnswer::Answered {
                answers: [(
                    "q1".into(),
                    QuestionResponse {
                        selected: Some(vec!["Blue".into()]),
                        text: None,
                    },
                )]
                .into(),
            },
        )
        .await;
    let AnswerQuestionOutcome::Answered { seq, .. } = result else {
        panic!("{result:?}")
    };
    timeout(WAIT, s.await_idle()).await.unwrap().unwrap();
    let records = s.records();
    let settled = records
        .iter()
        .find(|r| matches!(&r.record, Record::Frame {body} if body.ty == "userInput/settled"))
        .unwrap();
    assert!(seq < settled.seq);
    assert!(
        !records.iter().any(|r| r.events().iter().any(|e| matches!(e,
        EventBody::AppRequestCancelled { request_id } if request_id == &rid)))
    );
    assert!(matches!(
        s.answer_question(&rid, UserQuestionAnswer::Declined { reason: None }).await,
        AnswerQuestionOutcome::Rejected { code, .. } if code == "already_resolved"
    ));
    assert!(
        prompt(&s, "approval")
            .await
            .outcome()
            .unwrap()
            .is_completed()
    );
    assert!(s.records().iter().any(|r|matches!(r.response(),Some(ResponseBody::Answered{native}) if native["params"]["choiceId"]=="allow-once")));
    s.dispose().await.unwrap()
}
