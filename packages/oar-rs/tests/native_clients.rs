//! Run native agents with disposable homes, no user config and no live model.
#![cfg(unix)]
#[path = "common/native.rs"]
mod native;

use axum::{
    Json, Router,
    extract::State,
    http::{Uri, header::CONTENT_TYPE},
    response::{IntoResponse, Response},
    routing::post,
};
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{Arc, Mutex},
};
use tokio::{net::TcpListener, process::Command};

type Calls = Arc<Mutex<Vec<Value>>>;

async fn reply(State(calls): State<Calls>, uri: Uri, Json(data): Json<Value>) -> Response {
    native::pace(&data).await;
    let number = {
        let mut log = calls.lock().unwrap();
        log.push(data.clone());
        log.len()
    };
    // The agents can also request summaries and session titles. Determine
    // the answer from the conversation instead of ordering parallel requests.
    let history = data
        .get("messages")
        .or_else(|| data.get("contents"))
        .unwrap_or(&Value::Null)
        .to_string();
    let answer = if history.contains("offline reply one") {
        "offline reply two"
    } else {
        "offline reply one"
    };
    if uri.path().contains("GenerateContent") || uri.path().contains("generateContent") {
        let response = json!({"candidates":[{"content":{"parts":[{"text":answer}],"role":"model"},"finishReason":"STOP","index":0}],
        "usageMetadata":{"promptTokenCount":40,"candidatesTokenCount":3,"totalTokenCount":43}});
        if uri.path().contains("streamGenerateContent") {
            return (
                [(CONTENT_TYPE, "text/event-stream")],
                format!("data: {response}\n\n"),
            )
                .into_response();
        }
        return Json(response).into_response();
    }
    // Bottega writes replies to the temporary session's local conversation
    // file through chat_post. A step with text alone ends its turn as unsent.
    let post = number % 2 == 1
        && data["tools"].as_array().is_some_and(|tools| {
            tools
                .iter()
                .any(|tool| tool["function"]["name"] == "chat_post")
        });
    let echo = native::requests_echo(&data);
    let (message, stop) = if echo {
        let grok = data["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["function"]["name"] == "use_tool");
        let (name, args) = if grok {
            (
                "use_tool",
                json!({"tool_name":"localoar__echo","tool_input":{"text":"rust-sdk"}}),
            )
        } else {
            ("mcp__localoar__echo", json!({"text":"rust-sdk"}))
        };
        (
            json!({"role":"assistant","content":null,"tool_calls":[{"id":"call_echo_oar","type":"function",
            "function":{"name":name,"arguments":args.to_string()}}]}),
            "tool_calls",
        )
    } else if post {
        let args = json!({"text":answer}).to_string();
        (
            json!({"role":"assistant","content":null,"tool_calls":[{"id":format!("call_{number}"),"type":"function",
            "function":{"name":"chat_post","arguments":args}}]}),
            "tool_calls",
        )
    } else {
        (json!({"role":"assistant","content":answer}), "stop")
    };
    let mut response = json!({"id":format!("chatcmpl_{number}"),"created":1700000000_i64,"model":data["model"],
        "object":"chat.completion","choices":[{"index":0,"message":message,"finish_reason":stop}],
        "usage":{"prompt_tokens":40,"completion_tokens":3,"total_tokens":43}});
    if data["stream"] != true {
        return Json(response).into_response();
    }
    response["object"] = json!("chat.completion.chunk");
    let usage = response.as_object_mut().unwrap().remove("usage").unwrap();
    let mut delta = message;
    if post || echo {
        delta["tool_calls"][0]["index"] = json!(0);
    }
    response["choices"] = json!([{"index":0,"delta":delta,"finish_reason":null}]);
    let mut out = format!("data: {response}\n\n");
    response["choices"] = json!([{"index":0,"delta":{},"finish_reason":stop}]);
    response["usage"] = usage;
    out.push_str(&format!("data: {response}\n\ndata: [DONE]\n\n"));
    ([(CONTENT_TYPE, "text/event-stream")], out).into_response()
}

fn command(dir: &Path, runtime: &str, base: &str) -> Command {
    let id = runtime.to_ascii_uppercase();
    let mut cmd =
        native::isolated_command(dir, &format!("OAR_TEST_{id}_BIN"), &format!("OAR_{id}_BIN"));
    // Optional PATH for vendor executables distributed as scripts.
    if matches!(runtime, "bottega" | "pi" | "qwen")
        && let Ok(node) = std::env::var("OAR_TEST_NODE_BIN")
    {
        cmd.env("PATH", format!("{node}:/usr/bin:/bin:/usr/sbin:/sbin"));
    }
    let url = format!("{base}/v1");
    match runtime {
        "grok" => {
            let home = dir.join(".grok");
            std::fs::create_dir_all(&home).unwrap();
            std::fs::write(
                home.join("config.toml"),
                format!(
                    r#"
[cli]
auto_update = false
use_leader = false
[features]
remote_fetch = false
telemetry = false
[telemetry]
trace_upload = false
[models]
default = "aimock-model"
[model.aimock-model]
model = "aimock-model"
base_url = "{url}"
api_key = "aimock"
api_backend = "chat_completions"
context_window = 128000
max_completion_tokens = 1000
"#
                ),
            )
            .unwrap();
            cmd.env("GROK_HOME", home)
                .env("GROK_DISABLE_AUTOUPDATER", "1")
                .env("XAI_API_KEY", "aimock");
        }
        "antigravity" => {
            let home = dir.join(".gemini");
            std::fs::create_dir_all(home.join("antigravity-cli")).unwrap();
            std::fs::create_dir_all(home.join("config")).unwrap();
            std::fs::write(
                home.join("antigravity-cli/settings.json"),
                json!({"modelProvider":"gemini","setupComplete":true,"onboardingComplete":true})
                    .to_string(),
            )
            .unwrap();
            cmd.env("GEMINI_HOME", home)
                .env("GEMINI_API_KEY", "aimock")
                .env("GOOGLE_GEMINI_BASE_URL", base)
                .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true");
        }
        "kimi" => {
            let home = dir.join("kimi");
            std::fs::create_dir_all(&home).unwrap();
            cmd.env("KIMI_CODE_HOME", home)
                .env("KIMI_DISABLE_TELEMETRY", "1")
                .env("KIMI_MODEL_NAME", "aimock-model")
                .env("KIMI_MODEL_API_KEY", "aimock")
                .env("KIMI_MODEL_BASE_URL", &url)
                .env("KIMI_MODEL_PROVIDER_TYPE", "openai")
                .env("KIMI_MODEL_CAPABILITIES", "")
                .env("KIMI_CODE_MODEL_CATALOG_REFRESH_ON_START", "0");
        }
        "bottega" => {
            let home = dir.join("bottega-home");
            let codex = dir.join("codex-home");
            std::fs::create_dir_all(&home).unwrap();
            std::fs::create_dir_all(&codex).unwrap();
            let settings = json!({
                "endpoints":[{"id":"aimock","name":"aimock","api":"openai-completions","baseUrl":url,
                    "models":[{"id":"aimock-model","context":128000,"maxTokens":4096,"reasoning":true}]}],
                "services":{},"defaults":{"provider":"aimock","model":"aimock-model"}
            });
            std::fs::write(home.join("settings.json"), settings.to_string()).unwrap();
            cmd.env("BOTTEGA_HOME", home)
                .env("CODEX_HOME", codex)
                .env("BOTTEGA_KEY_AIMOCK", "aimock-bottega-synthetic");
        }
        "pi" => {
            let home = dir.join("pi-agent");
            std::fs::create_dir_all(&home).unwrap();
            let models = json!({"providers":{"aimock":{
                "baseUrl":url,"api":"openai-completions","name":"Local test","apiKey":"aimock",
                "models":[{"id":"aimock-model","name":"Local model"}]
            }}});
            let settings = json!({"defaultProvider":"aimock","defaultModel":"aimock-model","retry":{"enabled":false}});
            std::fs::write(home.join("models.json"), models.to_string()).unwrap();
            std::fs::write(home.join("settings.json"), settings.to_string()).unwrap();
            cmd.env("OAR_PI_AGENT_DIR", home)
                .env("PI_SKIP_VERSION_CHECK", "1");
        }
        "qwen" => {
            let home = dir.join(".qwen");
            std::fs::create_dir_all(&home).unwrap();
            std::fs::write(home.join("settings.json"),json!({
                "modelProviders":{"openai":[{"id":"gpt-5.1","name":"Local test","baseUrl":url,"envKey":"OPENAI_API_KEY"}]},
                "security":{"auth":{"selectedType":"openai"}},"model":{"name":"gpt-5.1"}
            }).to_string()).unwrap();
            cmd.env("OPENAI_API_KEY", "aimock")
                .env("OPENAI_BASE_URL", &url)
                .env("OPENAI_MODEL", "gpt-5.1")
                .env("QWEN_CODE_SUPPRESS_YOLO_WARNING", "1");
        }
        _ => unreachable!(),
    }
    cmd
}

async fn exercise(runtime: &str) {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let calls = Calls::default();
    let app = Router::new()
        .route("/{*path}", post(reply))
        .with_state(calls.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let model = matches!(runtime, "pi" | "bottega").then_some("aimock/aimock-model");
    let mut session_id = None;
    for prompt in ["one", "two"] {
        let voyage = native::turn(
            command(dir, runtime, &base),
            dir,
            runtime,
            model,
            prompt,
            session_id.as_deref(),
            &[],
        )
        .await;
        if let Some(id) = session_id {
            assert_eq!(id, voyage.header.session_id);
        }
        let text = native::reply(&voyage);
        assert_eq!(text, format!("offline reply {prompt}"), "{runtime}");
        session_id = Some(voyage.header.session_id.clone());
    }
    let provider = calls;
    let calls = provider.lock().unwrap().clone();
    assert!(calls.len() >= 2);
    if matches!(runtime, "grok" | "antigravity") {
        assert!(
            calls.iter().any(|c| c.to_string().contains("image/")),
            "missing {runtime} image content"
        );
    }
    assert!(
        calls
            .iter()
            .any(|call| call.to_string().contains("offline reply one"))
    );
    let mcp = matches!(runtime, "grok" | "kimi" | "qwen");
    native::controls(command(dir, runtime, &base), runtime, model, mcp).await;
    if mcp {
        native::verify_echo(&provider.lock().unwrap());
    }
    server.abort();
}

#[tokio::test]
#[ignore = "set OAR_TEST_GROK_BIN to an installed Grok executable"]
async fn grok_resume_and_replay() {
    exercise("grok").await
}

#[tokio::test]
#[ignore = "set OAR_TEST_ANTIGRAVITY_BIN to an installed agy CLI"]
async fn antigravity_resume_and_replay() {
    exercise("antigravity").await
}

#[tokio::test]
#[ignore = "set OAR_TEST_KIMI_BIN to an installed Kimi Code 2.x executable"]
async fn kimi_resume_and_replay() {
    exercise("kimi").await
}

#[tokio::test]
#[ignore = "set OAR_TEST_QWEN_BIN and OAR_TEST_NODE_BIN for Qwen Code"]
async fn qwen_resume_and_replay() {
    exercise("qwen").await
}

#[tokio::test]
#[ignore = "set OAR_TEST_BOTTEGA_BIN to the Bottega executable"]
async fn bottega_resume_and_replay() {
    exercise("bottega").await
}

#[tokio::test]
#[ignore = "set OAR_TEST_PI_BIN to the Pi executable"]
async fn pi_cli_resume_and_replay() {
    exercise("pi").await
}
