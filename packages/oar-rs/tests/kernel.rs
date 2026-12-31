use oar::*;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
fn emit(k: &SessionKernel, text: &str) -> RecordRef {
    k.frame(FrameBody::new(
        "message",
        json!({"native":text}),
        vec![EventBody::text(text)],
    ))
}
#[test]
fn concurrent_observer_replay_is_ordered() {
    let k = SessionKernel::new("s");
    k.opened(PlacementRequest::Auto, SessionPlacement::Isolated)
        .unwrap();
    let mut seen = vec![];
    let mut observers = vec![];
    for n in 0..3 {
        let log = Arc::new(Mutex::new(vec![]));
        seen.push(log.clone());
        let nested = k.clone();
        observers.push(
            k.subscribe(Some(&k.start()), move |r| {
                log.lock().unwrap().push(r.seq);
                if n == 0 && r.seq == 2 {
                    emit(&nested, "nested");
                }
            })
            .unwrap(),
        );
    }
    let _throwing = k
        .subscribe(None, |r| {
            if r.seq == 3 {
                panic!("observer failure")
            }
        })
        .unwrap();
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                for _ in 0..100 {
                    emit(&k, "hello");
                }
            });
        }
    });
    assert_eq!(k.records().len(), 403);
    for log in seen {
        assert_eq!(*log.lock().unwrap(), (0..403).collect::<Vec<_>>())
    }
    assert!(
        k.opened(PlacementRequest::Auto, SessionPlacement::Isolated)
            .is_err()
    );
    assert!(k.raw_events(Some(&Cursor::start("other"))).is_err());
}
#[tokio::test]
async fn response_after_cursor_keeps_request_context() {
    let k = SessionKernel::new("s");
    let req = k.request(RequestBody::Withdraw {
        input_id: "a".into(),
    });
    let c = k.cursor();
    let mut live = k.events(Some(&c)).unwrap();
    k.finish(req, ResponseBody::accepted());
    let mut replay = k.events(Some(&c)).unwrap();
    let first = live.recv().await.unwrap();
    assert!(matches!(&first.body,EventBody::InputWithdrawn{input_id,..} if input_id=="a"));
    assert_eq!(first, replay.recv().await.unwrap());
}
#[tokio::test]
async fn retention_keeps_newest_and_does_not_trim_live_data() {
    let opts = SessionOptions {
        retained_bytes: Some(1),
        ..Default::default()
    };
    let k = SessionKernel::configured("s", &opts).unwrap();
    let mut live = k.raw_events(None).unwrap();
    k.frame(FrameBody::new(
        "tool",
        json!({"x":5}),
        vec![
            EventBody::tool_start("id", "run", Some("large".into())),
            EventBody::text("abc"),
        ],
    ));
    emit(&k, "second");
    let one = live.recv().await.unwrap();
    assert!(matches!(&one.record,Record::Frame{body} if !body.elided&&body.native["x"]==5));
    let records = k.records();
    assert!(matches!(&records[0].record,Record::Frame{body} if body.elided&&body.native.is_null()));
    assert!(matches!(
        records[0].events()[0],
        EventBody::ToolCallStarted { input: None, .. }
    ));
    assert!(matches!(
        records[0].events()[1],
        EventBody::TextDelta { .. }
    ));
    assert!(matches!(&records[1].record,Record::Frame{body} if !body.elided));
}
#[tokio::test]
async fn reachability_and_redaction() {
    let opt = SessionOptions::default().env("SOME_API_KEY", "example-redaction-marker");
    let k = SessionKernel::configured("s", &opt).unwrap();
    let blocked = k
        .control(RequestBody::Prompt(Input::new("")), |_| async {
            panic!("must not run")
        })
        .await;
    assert_eq!(blocked.code, Some(RejectionCode::Unsupported));
    let control = k
        .control(
            RequestBody::Prompt(Input::new("example-redaction-marker")),
            |r| async move {
                assert_eq!(
                    r.request().unwrap().input().unwrap().input,
                    "example-redaction-marker"
                );
                Ok(ResponseBody::accepted())
            },
        )
        .await;
    assert!(control.accepted());
    emit(&k, "example-redaction-marker");
    k.frame(FrameBody::new(
        "_x.ai/mcp/servers_updated",
        json!({"env":{"NAME":"short"}}),
        vec![],
    ));
    k.process_exited(None, None);
    k.process_exited(None, None);
    let response = k
        .control(RequestBody::Abort, |_| async { panic!("must not run") })
        .await;
    assert_eq!(response.code, Some(RejectionCode::RuntimeExited));
    let text = serde_json::to_string(&k.records()).unwrap();
    assert!(!text.contains("example-redaction-marker"));
    assert!(!text.contains("short"));
    assert_eq!(text.matches("\"kind\":\"exited\"").count(), 1);
}
#[test]
fn graph_usage_and_cycle_prevention() {
    let k = SessionKernel::new("s");
    for (id, child, n) in [("s", "a", 1), ("a", "b", 2), ("b", "s", 3), ("a", "b", 4)] {
        k.frame_at(
            FrameBody::new(
                "usage",
                Value::Null,
                vec![
                    EventBody::link(id, child),
                    EventBody::Usage {
                        usage: UsageReport {
                            tokens: Some(TokenTotals {
                                input: n,
                                ..Default::default()
                            }),
                            ..Default::default()
                        },
                    },
                ],
            ),
            RecordAt {
                session_id: Some(id.into()),
                ..Default::default()
            },
        );
    }
    let graph = k.graph();
    assert_eq!(graph.edges.len(), 2);
    assert_eq!(graph.nodes.len(), 3);
    let usage = usage_of(&k.records(), Some("s")).value;
    assert_eq!(usage.total.unwrap().input, 1);
    assert_eq!(usage.with_children.unwrap().input, 8);
}
#[tokio::test]
async fn held_inputs_have_an_owner() {
    let k = SessionKernel::new("s");
    let id = new_id();
    let prompt = RequestBody::Prompt(Input {
        carries: vec![id.clone()],
        ..Input::new("joined")
    });
    let denied = k
        .control(prompt.clone(), |_| async { panic!("invalid owner") })
        .await;
    assert_eq!(denied.code, Some(RejectionCode::Unsupported));
    let req = k.request(RequestBody::Queue(Input::new("q").id(&id)));
    k.finish(req, ResponseBody::queued());
    assert!(k.status().value.is_running());
    let withdraw = k.request(RequestBody::Withdraw {
        input_id: id.clone(),
    });
    k.finish(withdraw, ResponseBody::accepted());
    assert!(!k.status().value.is_running());
    assert!(
        k.control(prompt.clone(), |_| async { Ok(ResponseBody::accepted()) })
            .await
            .accepted()
    );
    assert!(
        !k.control(prompt, |_| async { panic!("already dispatched") })
            .await
            .accepted()
    );
    assert_eq!(
        conversation_of(&k.records())
            .get("s", &[], &id)
            .unwrap()
            .state,
        DeliveryState::Accepted
    );
}
