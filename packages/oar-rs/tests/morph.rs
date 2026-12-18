#![cfg(unix)]
mod common;
use common::*;
use oar::{runtimes::morph::*, *};
use serde_json::json;
#[tokio::test]
async fn shared_console_lifetime() {
    let d = tempfile::tempdir().unwrap();
    let i = fixture(
        d.path(),
        "../community/morph/fake-morph-console.mjs",
        "",
        "1.0.0",
    );
    let command = i.command().unwrap();
    let (one, two) = tokio::join!(acquire(command, d.path()), acquire(command, d.path()));
    let (one, two) = (one.unwrap(), two.unwrap());
    assert!(one.owned() && two.owned());
    assert_eq!(
        std::fs::read_to_string(d.path().join("starts.log")).unwrap(),
        "console serve --console-listen 127.0.0.1:0\n"
    );
    assert!(one.release().await.unwrap().is_none());
    assert!(matches!(
        two.release().await.unwrap(),
        Some(ResponseBody::Exited { code: Some(0), .. })
    ));
    assert!(!d.path().join("console/runtime.json").exists());
}
#[test]
fn snapshot_trace_delta_replay() {
    let mut p = MorphProjection::default();
    let trace = json!({"entries":[
        {"seq":1,"event":{"kind":"tool_start","model":"m1","tool_name":"bash","args":{"cmd":"pwd"}}},
        {"seq":2,"event":{"kind":"tool_done","tool_name":"bash","status":"done","text":"exit_code: 0\nstdout_truncated: false\nstderr_truncated: false\nstdout:\n/home/test\n\nstderr:\n"}},
        {"seq":3,"event":{"kind":"llm_retry","text":"Retry (1/2) in 1.5s"}}
    ]});
    let snap =
        json!({"task_id":"t","status":"running","trace":trace,"reasoning":"idea","text":"par"});
    let events = p.stream(&snap);
    assert!(matches!(
        &events[2],
        EventBody::ToolCallEnded {
            exit_code: Some(Some(0)),
            ..
        }
    ));
    assert!(matches!(&events[3],EventBody::Retry{delay_ms:Some(n),..} if *n==1500.));
    assert!(p.stream(&snap).is_empty());
    let events = p.task(
        &json!({"id":"t","status":"done","result":{"final":{"output":"partial"},"trace":trace}}),
    );
    assert!(
        matches!(&events[..],[EventBody::TextDelta{text,..},EventBody::TurnEnded{..}]if text=="tial")
    )
}
#[tokio::test]
async fn attach_to_existing_peer() {
    use axum::{
        Json, Router,
        routing::{get, post, put},
    };
    let d = tempfile::tempdir().unwrap();
    let dir = d.path();
    let app=Router::new().route("/health",get(||async{Json(json!({"mode":"console"}))}))
        .route("/llm/profiles",get(||async{Json(json!({"default":{"name":"main","model":"m1"},"items":[{"name":"main"}]}))}))
        .route("/topics",post(||async{Json(json!({"id":"topic"}))}))
        .route("/workspace",put(||async{Json(json!({}))}))
        .route("/tasks",post(||async{Json(json!({"id":"a"}))}))
        .route("/tasks/a",get(||async{Json(json!({"id":"a","status":"done","result":{"final":{"output":"settled test-private"}}}))}))
        .route("/topic/topic/metadata",get(||async{Json(json!({"context":{"available":true,"used_input_tokens":15,"usage_ratio":0.125}}))}));
    let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = server.local_addr().unwrap();
    std::fs::create_dir(dir.join("console")).unwrap();
    std::fs::write(
        dir.join("console/runtime.json"),
        json!({"url":format!("http://{addr}"),"token":"test-private"}).to_string(),
    )
    .unwrap();
    let task = tokio::spawn(async move { axum::serve(server, app).await.unwrap() });
    let i = Installation::executable(dir.join("unused"), None);
    assert_eq!(
        models(&i, dir).await.unwrap(),
        vec![json!({"id":"main","resolvedId":"m1"})]
    );
    let s = open_in(
        &i,
        SessionOptions::new(dir).model("main"),
        PlacementRequest::Auto,
        dir,
    )
    .await
    .unwrap();
    assert_eq!(prompt(&s, "go").await.text(), "settled [redacted]");
    let log = json!(s.records()).to_string();
    assert!(!log.contains("test-private"));
    assert_eq!(s.context_usage().value.unwrap().percent, Some(12.5));
    s.dispose().await.unwrap();
    assert_eq!(models(&i, dir).await.unwrap().len(), 1);
    task.abort()
}
