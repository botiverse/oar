//! Run the real app-server with no account. Only a loopback Responses API
//! is configured in the disposable home. Tool tests use the SDK's loopback echo.
#![cfg(unix)]
use axum::{
    Router, extract::State, http::header::CONTENT_TYPE, response::IntoResponse, routing::post,
};
use oar::*;
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{Arc, Mutex},
};
use tokio::net::TcpListener;

type Calls = Arc<Mutex<Vec<Value>>>;

async fn generate(State(calls): State<Calls>, body: axum::body::Bytes) -> impl IntoResponse {
    let request: Value = serde_json::from_slice(&body).expect("uncompressed Responses request");
    native::pace(&request).await;
    let echo = native::requests_echo(&request);
    let approval = request["input"].to_string().contains("oar-marker-approval")
        && request["input"]
            .as_array()
            .is_some_and(|inputs| !inputs.iter().any(|v| v["type"] == "function_call_output"));
    let n = {
        let mut calls = calls.lock().unwrap();
        calls.push(request);
        calls.len()
    };
    let response_id = format!("resp_oar_{n}");
    let item_id = format!("msg_oar_{n}");
    let text = format!("offline reply {n}");
    let content = json!({"type":"output_text","text":text,"annotations":[]});
    let item = json!({"type":"message","id":item_id,"role":"assistant","status":"completed","content":[content]});
    let mut out = String::new();
    let mut seq = 0;
    let mut event = |ty: &str, mut data: Value| {
        data["type"] = json!(ty);
        data["sequence_number"] = json!(seq);
        seq += 1;
        out.push_str(&format!("event: {ty}\ndata: {data}\n\n"));
    };
    event(
        "response.created",
        json!({"response":{"id":response_id,"object":"response","status":"in_progress","output":[]}}),
    );
    if echo || approval {
        let item = if approval {
            let args = json!({"cmd":"touch oar-approved-marker","sandbox_permissions":"require_escalated","justification":"create a test marker"});
            json!({"id":format!("fc_{n}"),"call_id":"call_approval","type":"function_call","name":"exec_command","arguments":args.to_string(),"status":"completed"})
        } else {
            json!({"id":format!("fc_{n}"),"call_id":"call_echo_oar","type":"function_call","namespace":"mcp__localoar","name":"echo","arguments":json!({"text":"rust-sdk"}).to_string(),"status":"completed"})
        };
        let mut start = item.clone();
        start["arguments"] = json!("");
        start["status"] = json!("in_progress");
        event(
            "response.output_item.added",
            json!({"output_index":0,"item":start}),
        );
        event(
            "response.function_call_arguments.delta",
            json!({"output_index":0,"item_id":item["id"],"delta":item["arguments"]}),
        );
        event(
            "response.function_call_arguments.done",
            json!({"output_index":0,"item_id":item["id"],"arguments":item["arguments"]}),
        );
        event(
            "response.output_item.done",
            json!({"output_index":0,"item":item}),
        );
        event(
            "response.completed",
            json!({"response":{"id":response_id,"object":"response","status":"completed","output":[item],"usage":{"input_tokens":50,"output_tokens":15,"total_tokens":65}}}),
        );
        return ([(CONTENT_TYPE, "text/event-stream")], out);
    }
    event(
        "response.output_item.added",
        json!({"output_index":0,"item":{
        "type":"message","id":item_id,"role":"assistant","status":"in_progress","content":[]}}),
    );
    event(
        "response.content_part.added",
        json!({"output_index":0,"item_id":item_id,"content_index":0,"part":{"type":"output_text","text":"","annotations":[]}}),
    );
    for delta in ["offline ", &format!("reply {n}")] {
        event(
            "response.output_text.delta",
            json!({"output_index":0,"item_id":item_id,"content_index":0,"delta":delta}),
        );
    }
    event(
        "response.output_text.done",
        json!({"output_index":0,"item_id":item_id,"content_index":0,"text":text}),
    );
    event(
        "response.content_part.done",
        json!({"output_index":0,"item_id":item_id,"content_index":0,"part":content}),
    );
    event(
        "response.output_item.done",
        json!({"output_index":0,"item":item}),
    );
    event(
        "response.completed",
        json!({"response":{"id":response_id,"object":"response","status":"completed","output":[item],
        "usage":{"input_tokens":100,"input_tokens_details":{"cached_tokens":12},"output_tokens":7,
            "output_tokens_details":{"reasoning_tokens":2},"total_tokens":107}}}),
    );
    ([(CONTENT_TYPE, "text/event-stream")], out)
}

#[path = "common/host.rs"]
mod host;
#[path = "common/native.rs"]
mod native;
async fn turn(dir: &Path, base: &str, prompt: &str, resume: Option<&str>) -> Voyage {
    let command = codex_command(dir, base);
    native::turn(command, dir, "codex", Some("gpt-5.4"), prompt, resume, &[]).await
}

async fn provider(dir: &Path) -> (String, Calls, tokio::task::JoinHandle<()>) {
    let home = dir.join("codex-home");
    std::fs::create_dir(&home).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/v1", listener.local_addr().unwrap());
    let calls = Calls::default();
    let app = Router::new()
        .route("/v1/responses", post(generate))
        .with_state(calls.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    std::fs::write(
        home.join("config.toml"),
        format!(
            r#"
model_provider = "oar_local"
check_for_update_on_startup = false
[analytics]
enabled = false
[model_providers.oar_local]
name = "Local test"
base_url = "{base}"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
"#
        ),
    )
    .unwrap();
    (base, calls, server)
}

#[tokio::test]
#[ignore = "set OAR_TEST_CODEX_BIN for an installed native Codex app-server"]
async fn native_codex_two_offline_turns_resume_and_replay() {
    let dir = tempfile::tempdir().unwrap();
    let (base, calls, server) = provider(dir.path()).await;
    let first = turn(dir.path(), &base, "one", None).await;
    let second = turn(dir.path(), &base, "two", Some(&first.header.session_id)).await;
    assert_eq!(first.header.session_id, second.header.session_id);
    check_history(dir.path(), &base, &second.header.session_id).await;
    for (i, run) in [first, second].into_iter().enumerate() {
        let text = native::reply(&run);
        assert_eq!(text, format!("offline reply {}", i + 1));
        assert!(
            usage_of(&run.records, Some(&run.header.session_id))
                .value
                .total
                .is_some()
        );
    }
    let provider = calls;
    let calls = provider.lock().unwrap().clone();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0]["model"], "gpt-5.4");
    assert!(calls[0]["input"].to_string().contains("data:image/"));
    assert!(calls[1]["input"].to_string().contains("offline reply 1"));
    native::controls(
        codex_command(dir.path(), &base),
        "codex",
        Some("gpt-5.4"),
        true,
    )
    .await;
    native::verify_echo(&provider.lock().unwrap());
    server.abort();
}

#[tokio::test]
#[ignore = "set OAR_TEST_CODEX_BIN for an installed native Codex app-server"]
async fn native_codex_configure_changes_the_next_request_on_the_same_thread() {
    use tokio::time::{Duration, timeout};
    let dir = tempfile::tempdir().unwrap();
    let (base, calls, server) = provider(dir.path()).await;
    let opts = native::isolated_options(&codex_command(dir.path(), &base)).model("gpt-5.4");
    let session = timeout(Duration::from_secs(40), codex_runtime().open(opts))
        .await
        .unwrap()
        .unwrap();
    assert!(session.features().configure);
    let id = session.id().to_owned();
    let change = SessionConfiguration::new();
    session
        .configure(change.clone().effort("high"))
        .await
        .unwrap()
        .ensure_accepted()
        .unwrap();
    assert_eq!(
        session
            .configure(change.clone().clear_effort())
            .await
            .unwrap()
            .code,
        Some(RejectionCode::Unsupported)
    );
    assert_eq!(session.effort().value.as_deref(), Some("high"));
    for i in 1..=2 {
        if i == 2 {
            let model = change.clone().model("gpt-5.1");
            let both = model.clone().effort("low");
            for settings in [both.clone(), both, model] {
                let result = timeout(Duration::from_secs(6), session.configure(settings))
                    .await
                    .unwrap()
                    .unwrap();
                result.ensure_accepted().unwrap();
            }
            assert_eq!(session.model().value.as_deref(), Some("gpt-5.1"));
            assert_eq!(session.effort().value.as_deref(), Some("low"));
        }
        let turn = timeout(
            Duration::from_secs(30),
            session.prompt_and_wait(format!("turn {i}")),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(
            turn.outcome().is_some_and(TurnOutcome::is_completed),
            "{turn:?}"
        );
        assert_eq!(turn.text(), format!("offline reply {i}"));
        assert_eq!(session.id(), id);
    }
    session.dispose().await.unwrap();
    server.abort();
    let calls = calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0]["model"], "gpt-5.4");
    assert_eq!(calls[0]["reasoning"]["effort"], "high");
    assert_eq!(calls[1]["model"], "gpt-5.1");
    assert_eq!(calls[1]["reasoning"]["effort"], "low");
    assert!(calls[1]["input"].to_string().contains("offline reply 1"));
}

fn codex_command(dir: &Path, base: &str) -> tokio::process::Command {
    let mut command = native::isolated_command(dir, "OAR_TEST_CODEX_BIN", "OAR_CODEX_BIN");
    command
        .env("CODEX_HOME", dir.join("codex-home"))
        .env("OAR_CODEX_SANDBOX", "read-only")
        .env("OPENAI_BASE_URL", base);
    command
}

async fn check_history(dir: &Path, base: &str, id: &str) {
    use oar::runtimes::codex::*;
    let opts = native::isolated_options(&codex_command(dir, base));
    let query = QueryOptions::from(&opts);
    let ins = Installation::executable(std::env::var_os("OAR_TEST_CODEX_BIN").unwrap(), None);
    let threads = experimental_codex_list_threads(
        &ins,
        &CodexThreadListOptions {
            query: query.clone(),
            model_providers: Some(Some(vec!["oar_local".into()])),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(
        matches!(&threads, CodexNativeQueryOutcome::Ok(page) if page.data.iter().any(|t|t.id==id)),
        "{threads:?}"
    );
    let read = experimental_codex_read_thread(
        &ins,
        &CodexThreadReadOptions {
            query: query.clone(),
            thread_id: id.into(),
            include_turns: Some(true),
        },
    )
    .await
    .unwrap();
    assert!(
        matches!(&read,CodexNativeQueryOutcome::Ok(r) if r.thread.id==id && r.thread.turns.as_ref().is_some_and(|v|v.len()>=2)),
        "{read:?}"
    );
    let turns = experimental_codex_list_thread_turns(
        &ins,
        &CodexThreadTurnListOptions {
            query: query.clone(),
            thread_id: id.into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(
        matches!(&turns,CodexNativeQueryOutcome::Ok(page) if !page.data.is_empty()),
        "{turns:?}"
    );
    let items = experimental_codex_list_thread_items(
        &ins,
        &CodexThreadItemListOptions {
            query,
            thread_id: id.into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(
        matches!(&items,CodexNativeQueryOutcome::Ok(page) if !page.data.is_empty()),
        "{items:?}"
    );
}
#[tokio::test]
#[ignore = "set OAR_TEST_CODEX_BIN for an installed native Codex app-server"]
async fn native_codex_host_and_decline_handle_exec_approvals() {
    use std::time::Duration;
    use tokio::time::timeout;
    for (decision, expected) in [
        (Some(ApprovalDecision::AllowOnce), "accept"),
        (Some(ApprovalDecision::Reject { reason: None }), "decline"),
        (None, "decline"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let (base, _, server) = provider(dir.path()).await;
        let cmd = codex_command(dir.path(), &base);
        let mut opts = native::isolated_options(&cmd)
            .env("OAR_CODEX_SANDBOX", "danger-full-access")
            .model("gpt-5.4");
        opts.native_permissions = Some("inherit".into());
        opts.approvals = Some(if decision.is_some() {
            ApprovalPolicy::Host
        } else {
            ApprovalPolicy::Decline
        });
        let session = timeout(Duration::from_secs(40), codex_runtime().open(opts))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(session.features().approvals, decision.is_some());
        assert!(session.records().iter().any(|r|matches!(&r.record, Record::Frame{body} if body.ty=="thread/start"
            && body.native["approvalPolicy"]=="on-request" && body.native["approvalsReviewer"]=="user"
            && body.native["sandbox"]["type"]=="workspaceWrite")));
        let marker = dir.path().join("oar-approved-marker");
        let prompt = session.prompt("oar-marker-approval").await.unwrap();
        prompt.ensure_accepted().unwrap();
        let (id, display) = host::approval(&session, prompt.request.seq).await;
        assert!(display.action.tool_call_id.is_some());
        assert!(!marker.exists());
        if let Some(decision) = decision {
            assert_eq!(
                view_of(&session.records(), "test", Some(session.id()))
                    .pending_requests
                    .len(),
                1
            );
            let answer = session.answer_approval(&id, decision).await;
            assert!(
                matches!(answer, AnswerApprovalOutcome::Answered { .. }),
                "{answer:?}"
            );
        }
        let turn = timeout(
            Duration::from_secs(40),
            session.await_turn_end(prompt.request.seq, None),
        )
        .await;
        session.dispose().await.unwrap();
        server.abort();
        assert_eq!(
            turn.unwrap().unwrap(),
            TurnEnd::Outcome(TurnOutcome::completed())
        );
        assert_eq!(marker.exists(), expected == "accept");
        assert!(session.records().iter().any(|r|r.request_id()==Some(id.as_str()) && matches!(r.response(),Some(ResponseBody::Answered{native}) if native["result"]["decision"]==expected)));
    }
}
