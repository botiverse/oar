//! Exercise OpenCode ACP and Claude Code stream-json with real processes. This
//! server speaks Anthropic Messages over loopback, including title requests.
#![cfg(unix)]
#[path = "common/host.rs"]
mod host;
#[path = "common/native.rs"]
mod native;
use axum::{
    Json, Router,
    extract::State,
    http::header::CONTENT_TYPE,
    response::{IntoResponse, Response},
    routing::post,
};
use oar::*;
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{Arc, Mutex},
};
use tokio::net::TcpListener;

type Calls = Arc<Mutex<Vec<Value>>>;
const MODEL: &str = "aimock/aimock-model";

async fn generate(State(calls): State<Calls>, Json(body): Json<Value>) -> Response {
    native::pace(&body).await;
    let stream = body["stream"] == true;
    let echo = native::requests_echo(&body);
    let offers = |name: &str| {
        body["tools"]
            .as_array()
            .is_some_and(|tools| tools.iter().any(|t| t["name"] == name))
    };
    let history = body["messages"].to_string();
    let approval = history.contains("oar-claude-marker-approval")
        && !history.contains("call_echo_oar")
        && offers("Bash");
    let (tool, args) = if approval {
        (
            "Bash",
            json!({"command":"printf approved > oar-approved-marker"}),
        )
    } else if offers("localoar_echo") {
        ("localoar_echo", json!({"text":"rust-sdk"}))
    } else if offers("execute") {
        // OpenCode v2 exposes MCP servers through its Code Mode tool.
        (
            "execute",
            json!({"code":"return await tools.localoar.echo({text:'rust-sdk'});"}),
        )
    } else {
        ("mcp__localoar__echo", json!({"text":"rust-sdk"}))
    };
    let (id, text) = if body["tools"].as_array().is_some_and(|t| !t.is_empty()) {
        let mut calls = calls.lock().unwrap();
        calls.push(body);
        (
            format!("msg_oar_{}", calls.len()),
            format!("offline reply {}", calls.len()),
        )
    } else {
        ("msg_title".to_string(), "Offline title".to_string())
    };
    let mut message = json!({"id":id,"type":"message","role":"assistant","model":"aimock-model",
        "content":[],"stop_reason":null,"stop_sequence":null,
        "usage":{"input_tokens":100,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":1}});
    if !stream {
        message["stop_reason"] = json!("end_turn");
        message["content"] = json!([{"type":"text","text":text}]);
        message["usage"]["output_tokens"] = json!(7);
        return Json(message).into_response();
    }
    let mut out = String::new();
    let mut event = |ty: &str, mut data: Value| {
        data["type"] = json!(ty);
        out.push_str(&format!("event: {ty}\ndata: {data}\n\n"));
    };
    event("message_start", json!({"message":message}));
    if echo || approval {
        event(
            "content_block_start",
            json!({"index":0,"content_block":{"type":"tool_use","id":"call_echo_oar","name":tool,"input":{}}}),
        );
        event(
            "content_block_delta",
            json!({"index":0,"delta":{"type":"input_json_delta","partial_json":args.to_string()}}),
        );
        event("content_block_stop", json!({"index":0}));
        event(
            "message_delta",
            json!({"delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":12}}),
        );
        event("message_stop", json!({}));
        return ([(CONTENT_TYPE, "text/event-stream")], out).into_response();
    }
    event(
        "content_block_start",
        json!({"index":0,"content_block":{"type":"text","text":""}}),
    );
    for delta in text.split_inclusive(' ') {
        event(
            "content_block_delta",
            json!({"index":0,"delta":{"type":"text_delta","text":delta}}),
        );
    }
    event("content_block_stop", json!({"index":0}));
    event(
        "message_delta",
        json!({"delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":7}}),
    );
    event("message_stop", json!({}));
    ([(CONTENT_TYPE, "text/event-stream")], out).into_response()
}

fn command(dir: &Path, var: &str) -> tokio::process::Command {
    let mut command = native::isolated_command(dir, var, "OAR_OPENCODE_BIN");
    command
        .env("OPENCODE_DISABLE_MODELS_FETCH", "1")
        .env("OPENCODE_DISABLE_AUTOUPDATE", "1")
        .env("OPENCODE_DISABLE_LSP_DOWNLOAD", "1")
        .env("OPENCODE_DISABLE_DEFAULT_PLUGINS", "1")
        .env("OPENCODE_DISABLE_CLAUDE_CODE", "1")
        .env("OPENCODE_CONFIG_CONTENT", "{}");
    command
}

const SYSTEM: &str = "OAR local system instruction";
const APPEND: &str = "OAR appended test instruction";
async fn turn(dir: &Path, var: &str, prompt: &str, resume: Option<&str>) -> Voyage {
    native::turn(
        command(dir, var),
        dir,
        "opencode",
        Some(MODEL),
        prompt,
        resume,
        &["--system-prompt", SYSTEM, "--append-system-prompt", APPEND],
    )
    .await
}

async fn exercise(var: &str) {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path();
    let config = dir.join("config/opencode");
    std::fs::create_dir_all(&config).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/v1", listener.local_addr().unwrap());
    let calls = Calls::default();
    let app = Router::new()
        .route("/v1/messages", post(generate))
        .with_state(calls.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let config_json = json!({
        "model":MODEL,"small_model":MODEL,"autoupdate":false,"share":"disabled",
        "provider":{"aimock":{"npm":"@ai-sdk/anthropic","name":"aimock",
        "options":{"baseURL":base,"apiKey":"aimock"},
        "models":{"aimock-model":{"name":"aimock","tool_call":true,"reasoning":false,
            "modalities":{"input":["text","image"],"output":["text"]},
            "limit":{"context":200000,"output":8192}}}}}
    });
    std::fs::write(config.join("opencode.json"), config_json.to_string()).unwrap();
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(45),
        command(dir, var)
            .args(["models", "opencode", "--json"])
            .output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "{} {}",
        String::from_utf8_lossy(&output.stderr),
        String::from_utf8_lossy(&output.stdout)
    );
    let reports: Value = serde_json::from_slice(&output.stdout).unwrap();
    let report = &reports[0]["models"];
    assert_eq!(report["kind"], "ok", "{}", report);
    assert!(
        report["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["id"] == MODEL),
        "expected the local model in the OpenCode catalog"
    );
    let first = turn(dir, var, "one", None).await;
    use runtimes::opencode::{
        OpencodeSessionListOptions, OpencodeSessionListOutcome, experimental_opencode_list_sessions,
    };
    let ins = Installation::executable(std::env::var_os(var).unwrap(), None);
    let mut options = OpencodeSessionListOptions {
        // The CLI opens with current_dir(), which resolves macOS /var aliases.
        cwd: Some(dir.canonicalize().unwrap()),
        env: native::isolated_options(&command(dir, var)).env,
        ..Default::default()
    };
    let page = experimental_opencode_list_sessions(&ins, &options)
        .await
        .unwrap();
    let OpencodeSessionListOutcome::Ok(page) = page else {
        panic!("{var}: {page:?}")
    };
    let saved = page
        .sessions
        .iter()
        .find(|s| s.session_id == first.header.session_id)
        .unwrap_or_else(|| {
            panic!(
                "{var}: missing session {} in {page:?}",
                first.header.session_id
            )
        });
    assert_eq!(
        std::fs::canonicalize(&saved.cwd).unwrap(),
        dir.canonicalize().unwrap()
    );
    assert!(
        saved
            .title
            .as_ref()
            .and_then(Option::as_deref)
            .is_some_and(|s| !s.is_empty())
    );
    if let Some(Some(cursor)) = page.next_cursor {
        options.cursor = Some(cursor);
        let last = experimental_opencode_list_sessions(&ins, &options)
            .await
            .unwrap();
        assert!(matches!(last, OpencodeSessionListOutcome::Ok(p) if p.sessions.is_empty()));
    }
    let second = turn(dir, var, "two", Some(&saved.session_id)).await;
    assert_eq!(first.header.session_id, second.header.session_id);
    for (i, run) in [first, second].into_iter().enumerate() {
        if var == "OAR_TEST_OPENCODE_V2_BIN" {
            let usage = usage_of(&run.records, Some(&run.header.session_id)).value;
            assert!(usage.total.is_some(), "{usage:?}");
        }
        let text = native::reply(&run);
        assert_eq!(text, format!("offline reply {}", i + 1));
    }
    let provider = calls;
    let calls = provider.lock().unwrap().clone();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0]["model"], "aimock-model");
    for call in calls.iter() {
        assert!(call.to_string().contains(SYSTEM), "missing system prompt");
        assert!(
            call.to_string().contains(APPEND),
            "missing appended instructions"
        );
    }
    assert!(calls[0]["messages"].to_string().contains("image/png"));
    assert!(calls[1]["messages"].to_string().contains("offline reply 1"));
    native::controls(command(dir, var), "opencode", Some(MODEL), true).await;
    native::verify_echo(&provider.lock().unwrap());
    server.abort();
}

#[tokio::test]
#[ignore = "set OAR_TEST_OPENCODE_V1_BIN to the OpenCode 1.x executable"]
async fn opencode_v1_resume_and_replay() {
    exercise("OAR_TEST_OPENCODE_V1_BIN").await
}

#[tokio::test]
#[ignore = "set OAR_TEST_OPENCODE_V2_BIN to the OpenCode 2.x executable"]
async fn opencode_v2_resume_and_replay() {
    exercise("OAR_TEST_OPENCODE_V2_BIN").await
}

#[tokio::test]
#[ignore = "set OAR_TEST_CLAUDE_BIN to the native Claude Code binary"]
async fn claude_stream_resume_and_replay() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let calls = Calls::default();
    let app = Router::new()
        .route("/v1/messages", post(generate))
        .with_state(calls.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut previous = None;
    for (i, prompt) in ["one", "two"].into_iter().enumerate() {
        let cmd = claude_command(dir, &base);
        let voyage = native::turn(cmd, dir, "claude", None, prompt, previous.as_deref(), &[]).await;
        if let Some(id) = previous {
            assert_eq!(id, voyage.header.session_id);
        }
        previous = Some(voyage.header.session_id.clone());
        assert_eq!(native::reply(&voyage), format!("offline reply {}", i + 1));
        assert!(
            usage_of(&voyage.records, Some(&voyage.header.session_id))
                .value
                .total
                .is_some()
        );
    }
    let provider = calls;
    let calls = provider.lock().unwrap().clone();
    assert_eq!(calls.len(), 2);
    assert!(calls[0]["messages"].to_string().contains("image/png"));
    assert!(calls[1]["messages"].to_string().contains("offline reply 1"));
    native::controls(claude_command(dir, &base), "claude", None, true).await;
    native::verify_echo(&provider.lock().unwrap());
    server.abort();
}

fn claude_command(dir: &Path, base: &str) -> tokio::process::Command {
    let mut cmd = native::isolated_command(dir, "OAR_TEST_CLAUDE_BIN", "OAR_CLAUDE_BIN");
    cmd.env("CLAUDE_CONFIG_DIR", dir.join(".claude"))
        .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
        .env("DISABLE_AUTOUPDATER", "1")
        .env("DISABLE_TELEMETRY", "1")
        .env("ANTHROPIC_API_KEY", "aimock")
        .env("ANTHROPIC_BASE_URL", base);
    cmd
}

#[tokio::test]
#[ignore = "set OAR_TEST_CLAUDE_BIN to Claude Code >= 2.1.274"]
async fn claude_permission_callback_controls_a_real_tool_in_a_temporary_home() {
    use std::time::Duration;
    use tokio::time::timeout;
    for decision in [
        Some(ApprovalDecision::AllowOnce),
        Some(ApprovalDecision::Reject {
            reason: Some("denied for this test".into()),
        }),
        None,
    ] {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().canonicalize().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let calls = Calls::default();
        let app = Router::new()
            .route("/v1/messages", post(generate))
            .with_state(calls.clone());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut opts = native::isolated_options(&claude_command(&dir, &base)).model("sonnet");
        let allow = matches!(decision, Some(ApprovalDecision::AllowOnce));
        let host = decision.is_some();
        opts.approvals = Some(if host {
            ApprovalPolicy::Host
        } else {
            ApprovalPolicy::Decline
        });
        let session = timeout(Duration::from_secs(40), claude_runtime().open(opts))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(session.features().approvals, host);
        let marker = dir.join("oar-approved-marker");
        let prompt = session.prompt("oar-claude-marker-approval").await.unwrap();
        prompt.ensure_accepted().unwrap();
        if let Some(decision) = decision {
            let (id, display) = host::approval(&session, prompt.request.seq).await;
            assert_eq!(display.action.tool_name.as_deref(), Some("Bash"));
            assert!(!marker.exists());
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
        assert_eq!(marker.exists(), allow);
        if allow {
            assert_eq!(std::fs::read_to_string(&marker).unwrap(), "approved");
        }
        let mode = if host { "default" } else { "dontAsk" };
        assert!(session.records().iter().any(|r|matches!(&r.record,Record::Frame{body} if body.ty=="system/init" && body.native["permissionMode"]==mode)));
        assert!(
            calls
                .lock()
                .unwrap()
                .iter()
                .any(|body| body["messages"].to_string().contains("tool_result"))
        );
    }
}
