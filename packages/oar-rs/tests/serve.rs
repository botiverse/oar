#![cfg(unix)]
mod common;
use common::*;
use oar::*;
use serde_json::{Value, json};
#[tokio::test]
async fn bottega_serve() {
    let d = tempfile::tempdir().unwrap();
    let i = fixture(d.path(), "../bottega/fake-bottega-serve.mjs", "", "0.3.0");
    let runtime = bottega_runtime();
    let opts = SessionOptions::new(d.path())
        .model("provider/org/test")
        .effort("medium");
    let s = runtime.session(&i, opts.clone()).await.unwrap();
    assert_eq!(s.model().value.as_deref(), Some("provider/org/test"));
    assert_eq!(prompt(&s, "hi").await.text(), "echo:hi");
    assert_eq!(s.context_usage().value.unwrap().tokens, Some(145));
    assert!(matches!(
        prompt(&s, "cap").await.outcome(),
        Some(TurnOutcome::Failed {
            failure: FailureClass::LimitReached,
            ..
        })
    ));
    let p = s.prompt("hold").await.unwrap();
    let q = s.queue("drain").await.unwrap();
    let mut records = s.raw_events(Some(&p.request.cursor())).unwrap();
    while let Some(r) = records.recv().await {
        if r.events()
            .iter()
            .any(|e| matches!(e, EventBody::TurnActive { .. }))
        {
            break;
        }
    }
    s.steer("release").await.unwrap().ensure_accepted().unwrap();
    assert_eq!(
        s.await_turn_end(q.seq, q.input_id()).await.unwrap(),
        TurnEnd::Outcome(TurnOutcome::completed())
    );
    s.dispose().await.unwrap();
    assert!(matches!(
        runtime.session(&i, opts.clone().resume("missing")).await,
        Err(Error::SessionNotFound(_))
    ));
    assert!(
        runtime
            .session(&i, opts.env("FAKE_BOTTEGA_PROTOCOL", "4"))
            .await
            .is_err()
    );
}
#[test]
fn recorded_pi_events() {
    for test in ["pi-tool-round", "pi-mcp-echo"] {
        let dir =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/replay/fixtures");
        let trace = std::fs::read_to_string(dir.join(format!("{test}.raw.jsonl"))).unwrap();
        let expected = std::fs::read_to_string(dir.join(format!("{test}.projected.txt"))).unwrap();
        let mut pi = runtimes::pi::PiProjection::default();
        let mut events = vec![];
        for line in trace.lines() {
            let native: Value = serde_json::from_str(line).unwrap();
            let frame = pi.fold(native.clone(), None);
            assert_eq!(native, frame.native);
            for e in frame.events {
                events.push(json!(e)["kind"].as_str().unwrap().to_owned())
            }
        }
        let expected: Vec<_> = expected
            .lines()
            .filter_map(|s| {
                s.split_once("→ ")
                    .and_then(|(_, r)| r.split_whitespace().next())
            })
            .collect();
        assert_eq!(events, expected);
    }
}
#[tokio::test]
async fn bottega_retries_busy_only_after_the_next_native_turn() {
    let d = tempfile::tempdir().unwrap();
    let ins = local_fixture(d.path(), "bottega-queue-race.mjs", "0.3.1");
    let s = bottega_runtime()
        .session(&ins, SessionOptions::new(d.path()))
        .await
        .unwrap();
    let mut events = s.events(None).unwrap();
    s.prompt("turn-1").await.unwrap().ensure_accepted().unwrap();
    let test = async {
        while let Some(e) = events.recv().await {
            if matches!(e.body, EventBody::TurnActive { .. }) {
                break;
            }
        }
        s.steer("steer-note")
            .await
            .unwrap()
            .ensure_accepted()
            .unwrap();
        let q = s.queue("queued-after-steer").await.unwrap();
        s.abort().await.unwrap().ensure_accepted().unwrap();
        let mut count = 0;
        while let Some(e) = events.recv().await {
            if let EventBody::TurnEnded { input_ids, .. } = e.body {
                count += 1;
                if count == 3 {
                    assert_eq!(input_ids.unwrap(), [q.input_id().unwrap()]);
                    break;
                }
            }
        }
        s.await_idle().await.unwrap();
    };
    tokio::time::timeout(std::time::Duration::from_secs(5), test)
        .await
        .unwrap();
    assert_eq!(s.records().iter().filter(|r|matches!(r.request(),Some(RequestBody::Prompt(input)) if input.input=="queued-after-steer")).count(),2);
    assert!(
        !s.records()
            .iter()
            .flat_map(|r| r.events())
            .any(|e| matches!(e, EventBody::InputDropped { .. }))
    );
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn bottega_attributes_in_flight_control_loss_to_runtime_exit() {
    for method in ["prompt", "steer", "cancel"] {
        let d = tempfile::tempdir().unwrap();
        let ins = local_fixture(d.path(), "bottega-queue-race.mjs", "0.3.1");
        let s = bottega_runtime()
            .session(
                &ins,
                SessionOptions::new(d.path()).env("OAR_FIXTURE_EXIT_ON", method),
            )
            .await
            .unwrap();
        let attempt = async {
            if method == "prompt" {
                return s.prompt("exit").await.unwrap();
            }
            let mut events = s.events(None).unwrap();
            s.prompt("hold").await.unwrap().ensure_accepted().unwrap();
            while let Some(event) = events.recv().await {
                if matches!(event.body, EventBody::TurnActive { .. }) {
                    break;
                }
            }
            if method == "cancel" {
                s.abort().await.unwrap()
            } else {
                s.steer("exit").await.unwrap()
            }
        };
        let reply = tokio::time::timeout(std::time::Duration::from_secs(5), attempt)
            .await
            .unwrap();
        assert_eq!(reply.code, Some(RejectionCode::RuntimeExited), "{method}");
        s.dispose().await.unwrap();
    }
}
