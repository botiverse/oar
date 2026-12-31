#![cfg(unix)]
mod common;
use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    routing::get,
};
use common::prompt;
use oar::*;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::time::timeout;

#[test]
fn history_projection() {
    use oar::runtimes::cybion::history_frame;
    let record = |kind: &str, payload: Value| {
        history_frame(json!({"id":25,"kind":kind,"payload":payload}))
            .unwrap()
            .events
    };
    assert!(matches!(
        &record("response_output", json!({"type":"reasoning","summary":[]}))[0],
        EventBody::Reasoning {
            content: ReasoningContent::Empty,
            ..
        }
    ));
    assert!(
        matches!(&record("response_output",json!({"type":"function_call","call_id":"c","name":"x","arguments":{"x":1}}))[0],EventBody::ToolCallStarted{input:Some(s),..} if s==r#"{"x":1}"#)
    );
    assert!(
        matches!(&record("tool_output",json!({"call_id":"c","output":[1,2]}))[0],EventBody::ToolCallEnded{content:Some(c),..}if matches!(c[0],ToolOutputPart::Other{..}))
    )
}
#[derive(Default)]
struct Server {
    history: Vec<Value>,
    running: bool,
    stopped: bool,
}
type Shared = Arc<Mutex<Server>>;
async fn serve(
    State(s): State<Shared>,
    headers: HeaderMap,
    uri: axum::http::Uri,
    v: Option<Json<Value>>,
) -> (StatusCode, Json<Value>) {
    assert_eq!(
        headers.get("authorization").unwrap(),
        "Bearer example-ephemeral-key"
    );
    let mut s = s.lock();
    let body = match uri.path() {
        "/v1/threads/t/history" => json!(s.history),
        "/v1/threads/t/inputs" => {
            let body = v.unwrap().0;
            if body["input"] == "limit" {
                return (
                    StatusCode::TOO_MANY_REQUESTS,
                    Json(json!({"error":"example-ephemeral-key rate limit"})),
                );
            }
            let id = s.history.len() + 1;
            s.history
                .push(json!({"id":id,"kind":"input","payload":{"content":body["input"]}}));
            s.stopped = false;
            s.running = body["input"] == "hold";
            if !s.running {
                s.history.push(json!({"id":id+1,"kind":"response_output","payload":{"type":"message","content":[{"type":"output_text","text":format!("answer:{}",body["input"].as_str().unwrap())}]}}))
            }
            json!({"record_idx":id})
        }
        "/api/threads/t/cancel" => {
            s.running = false;
            s.stopped = true;
            json!({"display_status":"stopped"})
        }
        "/v1/threads/t" | "/v1/threads" => {
            json!({"id":"t","model":"test","reasoning_effort":"high","status":if s.running{"running"}else{"idle"},"display_status":if s.stopped{"stopped"}else{"ready"},"usage":{"input_tokens":70+s.history.len(),"output_tokens":5+s.history.len()},"context_tokens":999+s.history.len()})
        }
        _ => return (StatusCode::NOT_FOUND, Json(json!({"error":"missing"}))),
    };
    (StatusCode::OK, Json(body))
}
#[tokio::test]
async fn thread_history_and_controls() {
    let d = tempfile::tempdir().unwrap();
    let app = Router::new()
        .route("/{*path}", get(serve).post(serve))
        .with_state(Shared::default());
    let net = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let r = create_cybion_runtime(CybionOptions::new(
        format!("http://{}", net.local_addr().unwrap()),
        "example-ephemeral-key",
    ))
    .unwrap();
    let task = tokio::spawn(async move { axum::serve(net, app).await.unwrap() });
    let o = SessionOptions::new(d.path()).model("test").effort("high");
    assert!(matches!(
        r.open(o.clone().env("EXAMPLE_TOKEN", "fake-env-credential")).await,
        Err(Error::UnsupportedOption { option, .. }) if option=="env"
    ));
    let s = r.open(o.clone()).await.unwrap();
    assert_eq!(prompt(&s, "first").await.text(), "answer:first");
    assert_eq!(s.usage().value.total.unwrap().input, 2);
    let run = prompt(&s, "test example-ephemeral-key").await;
    assert_eq!(run.text(), "answer:test [redacted]");
    assert!(
        !json!(s.records())
            .to_string()
            .contains("example-ephemeral-key")
    );
    s.dispose().await.unwrap();
    let s = r.open(o.clone().resume("t")).await.unwrap();
    assert_eq!(prompt(&s, "second").await.text(), "answer:second");
    assert_eq!(s.usage().value.total.unwrap().input, 2);
    let run = prompt(&s, "limit").await;
    assert!(
        matches!(run.control().response.response(),Some(ResponseBody::Rejected{failure:Some(FailureClass::RateLimited),reason,..})if !reason.contains("example-ephemeral-key"))
    );
    let p = s.prompt("hold").await.unwrap();
    p.ensure_accepted().unwrap();
    let q = s.queue("queued").await.unwrap();
    s.abort().await.unwrap().ensure_accepted().unwrap();
    let wait = Duration::from_secs(8);
    assert_eq!(
        timeout(wait, s.await_turn_end(p.seq, p.input_id()))
            .await
            .unwrap()
            .unwrap(),
        TurnEnd::Outcome(TurnOutcome::Aborted)
    );
    assert_eq!(
        timeout(wait, s.await_turn_end(q.seq, q.input_id()))
            .await
            .unwrap()
            .unwrap(),
        TurnEnd::Outcome(TurnOutcome::completed())
    );
    let p = s.prompt("hold").await.unwrap();
    s.steer("finish").await.unwrap().ensure_accepted().unwrap();
    assert_eq!(
        timeout(wait, s.await_turn_end(p.seq, p.input_id()))
            .await
            .unwrap()
            .unwrap(),
        TurnEnd::Outcome(TurnOutcome::completed())
    );
    s.dispose().await.unwrap();
    assert!(matches!(
        r.open(o.resume("gone")).await,
        Err(Error::SessionNotFound(_))
    ));
    task.abort()
}
