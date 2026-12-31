//! Run native agents with disposable homes, no user config and no live model.
#![cfg(unix)]
#[path = "common/host.rs"]
mod host;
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
    let write = history.contains("oar-approval-check")
        && data["messages"]
            .as_array()
            .is_some_and(|messages| !messages.iter().any(|m| m["role"] == "tool"))
        && data["tools"]
            .as_array()
            .is_some_and(|tools| tools.iter().any(|tool| tool["function"]["name"] == "Write"));
    // A harmless marker in a synthetic protected directory reliably requires
    // a native authorization even when ordinary workspace writes are allowed.
    let protected = history.contains("oar-grok-approval")
        && data["messages"]
            .as_array()
            .and_then(|ms| ms.last())
            .is_some_and(|m| m["role"] == "user")
        && data["tools"].as_array().is_some_and(|tools| {
            tools
                .iter()
                .any(|tool| tool["function"]["name"] == "run_terminal_command")
        });
    let (message, stop) = if protected {
        let args = json!({"command":"touch .git/hooks/oar-approval-marker","description":"create a test marker"});
        (
            json!({"role":"assistant","content":null,"tool_calls":[{"id":"call_grok","type":"function",
            "function":{"name":"run_terminal_command","arguments":args.to_string()}}]}),
            "tool_calls",
        )
    } else if write {
        let args = json!({"file_path":"approval.txt","content":"approved by OAR"});
        (
            json!({"role":"assistant","content":null,"tool_calls":[{"id":"call_oar_write","type":"function",
                "function":{"name":"Write","arguments":args.to_string()}}]}),
            "tool_calls",
        )
    } else if echo {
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
    if post || echo || write || protected {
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
    if matches!(runtime, "bottega" | "pi" | "qwen" | "codebuddy")
        && let Ok(node) = std::env::var("OAR_TEST_NODE_BIN")
    {
        cmd.env("PATH", format!("{node}:/usr/bin:/bin:/usr/sbin:/sbin"));
    }
    let url = format!("{base}/v1");
    match runtime {
        "codebuddy" => {
            cmd.env("CODEBUDDY_CONFIG_DIR", dir.join(".codebuddy"))
                .env("CODEBUDDY_API_KEY", "oar-codebuddy-synthetic")
                .env("CODEBUDDY_BASE_URL", &url)
                .env("CODEBUDDY_AUTH_TOKEN", "")
                .env("DISABLE_TELEMETRY", "1");
        }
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
    let model = match runtime {
        "pi" | "bottega" => Some("aimock/aimock-model"),
        "codebuddy" => Some("deepseek-flash"),
        _ => None,
    };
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
#[ignore = "set OAR_TEST_QWEN_BIN and OAR_TEST_NODE_BIN for Qwen Code >= 0.26.0"]
async fn qwen_host_and_decline_control_real_mcp_execution() {
    use oar::*;
    use std::{
        sync::atomic::{AtomicUsize, Ordering},
        time::Duration,
    };
    use tokio::time::timeout;

    for (decision, allowed) in [
        (Some(ApprovalDecision::AllowOnce), true),
        (
            Some(ApprovalDecision::Reject {
                reason: Some("host denied".into()),
            }),
            false,
        ),
        (None, false),
    ] {
        let home = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let calls = Calls::default();
        let app = Router::new()
            .route("/{*path}", post(reply))
            .with_state(calls.clone());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let executions = Arc::new(AtomicUsize::new(0));
        let echo = native::echo_server(executions.clone(), false).await;
        let cmd = command(home.path(), "qwen", &base);
        let mut opts = native::isolated_options(&cmd);
        opts.approvals = Some(if decision.is_some() {
            ApprovalPolicy::Host
        } else {
            ApprovalPolicy::Decline
        });
        opts.mcp_servers.push(echo.server.clone());
        let session = timeout(Duration::from_secs(45), qwen_runtime().open(opts))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(session.features().approvals, decision.is_some());
        let checked = timeout(Duration::from_secs(45), async {
            let prompt = session.prompt("invoke-test-echo").await.unwrap();
            prompt.ensure_accepted().unwrap();
            if let Some(choice) = decision {
                let (request, display) = host::approval(&session, prompt.request.seq).await;
                assert_eq!(
                    display.action.tool_name.as_deref(),
                    Some("mcp__localoar__echo")
                );
                assert_eq!(executions.load(Ordering::SeqCst), 0);
                let answer = session.answer_approval(&request, choice).await;
                assert!(
                    matches!(answer, AnswerApprovalOutcome::Answered { .. }),
                    "{answer:?}"
                );
            }
            session
                .await_turn_end(prompt.request.seq, None)
                .await
                .unwrap()
        })
        .await;
        session.dispose().await.unwrap();
        echo.close().await.unwrap();
        server.abort();
        assert!(matches!(
            checked.expect("Qwen approval deadline"),
            TurnEnd::Outcome(TurnOutcome::Completed { .. })
        ));
        let behavior = if allowed { "allow" } else { "deny" };
        assert!(session.records().iter().any(|r|matches!(r.response(),Some(ResponseBody::Answered{native}) if native["response"]["response"]["behavior"] == behavior)));
        assert_eq!(executions.load(Ordering::SeqCst), usize::from(allowed));
        if allowed {
            native::verify_echo(&calls.lock().unwrap());
        }
    }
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

#[tokio::test]
#[ignore = "set OAR_TEST_CODEBUDDY_BIN to an installed CodeBuddy CLI"]
async fn codebuddy_resume_and_replay() {
    exercise("codebuddy").await
}

#[tokio::test]
#[ignore = "set OAR_TEST_CODEBUDDY_BIN to an installed CodeBuddy CLI"]
async fn codebuddy_host_and_decline_override_bypass_settings() {
    use oar::*;
    use std::{fs, time::Duration};
    use tokio::time::timeout;
    for (decision, written, aborted) in [
        (Some(ApprovalDecision::AllowOnce), true, false),
        (Some(ApprovalDecision::Reject { reason: None }), false, true),
        (None, false, false),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("project");
        // Both native configuration scopes must lose to the explicit policy.
        for base in [dir.path(), cwd.as_path()] {
            let config = base.join(".codebuddy");
            fs::create_dir_all(&config).unwrap();
            fs::write(
                config.join("settings.json"),
                json!({"permissionMode":"bypassPermissions"}).to_string(),
            )
            .unwrap();
        }
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let calls = Calls::default();
        let app = Router::new()
            .route("/{*path}", post(reply))
            .with_state(calls.clone());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let cmd = command(dir.path(), "codebuddy", &base);
        let mut opts = native::isolated_options(&cmd).model("deepseek-flash");
        opts.cwd = cwd.clone();
        opts.approvals = Some(if decision.is_some() {
            ApprovalPolicy::Host
        } else {
            ApprovalPolicy::Decline
        });
        let session = timeout(Duration::from_secs(45), codebuddy_runtime().open(opts))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(session.features().approvals, decision.is_some());
        let file = cwd.join("approval.txt");
        let check = timeout(Duration::from_secs(40), async {
            let prompt = session.prompt("oar-approval-check").await.unwrap();
            prompt.ensure_accepted().unwrap();
            if let Some(decision) = decision {
                let (request, display) = host::approval(&session, prompt.request.seq).await;
                assert_eq!(display.action.tool_name.as_deref(), Some("Write"));
                assert!(!file.exists());
                let outcome = session.answer_approval(&request, decision).await;
                assert!(
                    matches!(outcome, AnswerApprovalOutcome::Answered { .. }),
                    "{outcome:?}"
                );
            }
            session
                .await_turn_end(prompt.request.seq, None)
                .await
                .unwrap()
        })
        .await;
        session.dispose().await.unwrap();
        server.abort();
        let turn = check.expect("CodeBuddy approval deadline");
        assert_eq!(
            turn,
            TurnEnd::Outcome(if aborted {
                TurnOutcome::Aborted
            } else {
                TurnOutcome::completed()
            })
        );
        if written {
            assert_eq!(fs::read_to_string(file).unwrap().trim(), "approved by OAR");
        } else {
            assert!(!file.exists());
        }
        if !session.features().approvals {
            assert!(!session.records().iter().any(|r|matches!(r.request(),Some(RequestBody::Native{ty,..}) if ty=="session/request_permission")));
            assert!(calls.lock().unwrap().iter().any(|v| {
                v["messages"]
                    .as_array()
                    .is_some_and(|m| m.iter().any(|item| item["role"] == "tool"))
            }));
        }
    }
}
#[tokio::test]
#[ignore = "set OAR_TEST_GROK_BIN to an installed Grok CLI"]
async fn grok_approval_guards_a_protected_workspace_path() {
    use oar::*;
    use std::{fs, time::Duration};
    use tokio::time::timeout;
    for (decision, expected) in [
        (Some(ApprovalDecision::AllowOnce), "allow-once"),
        (
            Some(ApprovalDecision::Reject { reason: None }),
            "reject-once",
        ),
        (None, "reject-once"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("project");
        fs::create_dir_all(cwd.join(".git/hooks")).unwrap();
        let marker = cwd.join(".git/hooks/oar-approval-marker");
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new()
            .route("/{*path}", post(reply))
            .with_state(Calls::default());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let cmd = command(dir.path(), "grok", &base);
        let mut options = native::isolated_options(&cmd);
        options.cwd = cwd;
        options.approvals = Some(if decision.is_some() {
            ApprovalPolicy::Host
        } else {
            ApprovalPolicy::Decline
        });
        let session = timeout(Duration::from_secs(45), grok_runtime().open(options))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(session.features().approvals, decision.is_some());
        let prompt = session.prompt("oar-grok-approval").await.unwrap();
        prompt.ensure_accepted().unwrap();
        let (id, display) = host::approval(&session, prompt.request.seq).await;
        assert!(display.options.iter().any(|o| o.option_id == expected));
        if let Some(decision) = decision {
            assert!(!marker.exists());
            let answer = session.answer_approval(&id, decision).await;
            assert!(
                matches!(answer, AnswerApprovalOutcome::Answered { .. }),
                "{answer:?}"
            );
        }
        let end = timeout(
            Duration::from_secs(40),
            session.await_turn_end(prompt.request.seq, None),
        )
        .await;
        session.dispose().await.unwrap();
        server.abort();
        assert_eq!(
            end.unwrap().unwrap(),
            TurnEnd::Outcome(if expected == "allow-once" {
                TurnOutcome::completed()
            } else {
                TurnOutcome::Aborted
            })
        );
        assert_eq!(marker.exists(), expected == "allow-once");
        assert!(session.records().iter().any(|r|r.request_id()==Some(id.as_str()) && matches!(r.response(),Some(ResponseBody::Answered{native}) if native["outcome"]["optionId"]==expected)));
    }
}
#[tokio::test]
#[ignore = "set OAR_TEST_MUSE_BIN to an installed Muse Code CLI"]
async fn muse_reads_back_the_human_reviewer_profile_in_an_isolated_echo_session() {
    use oar::*;
    use std::time::Duration;
    use tokio::time::timeout;
    for (policy, mode) in [
        (ApprovalPolicy::Host, "promptUnmatched"),
        (ApprovalPolicy::Decline, "denyUnmatched"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let cmd = native::isolated_command(dir.path(), "OAR_TEST_MUSE_BIN", "OAR_MUSE_BIN");
        let mut opts = native::isolated_options(&cmd);
        opts.native_permissions = Some("inherit".into());
        opts.approvals = Some(policy);
        opts.launch_args = vec!["--provider".into(), "echo".into()];
        let session = timeout(Duration::from_secs(45), muse_runtime().open(opts.clone()))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(session.features().approvals, policy == ApprovalPolicy::Host);
        let opening = session
            .records()
            .iter()
            .find_map(|r| match &r.record {
                Record::Frame { body } if body.ty == "session/start" => {
                    Some(body.native["session"].clone())
                }
                _ => None,
            })
            .expect("MSP open response");
        assert_eq!(opening["approvalMode"]["mode"], mode);
        assert_eq!(opening["permissionState"]["profileId"], ":ask-me");
        assert_eq!(opening["permissionState"]["reviewerAuthority"], "human");
        let prompt = session.prompt("oar-echo").await.unwrap();
        prompt.ensure_accepted().unwrap();
        let turn = timeout(
            Duration::from_secs(30),
            session.await_turn_end(prompt.request.seq, None),
        )
        .await;
        session.dispose().await.unwrap();
        assert_eq!(
            turn.unwrap().unwrap(),
            TurnEnd::Outcome(TurnOutcome::completed())
        );
        // Open the saved session again under the other policy. Forks inherit
        // service settings and have to apply the new mode after opening.
        opts.resume = Some(session.id().into());
        opts.approvals = Some(if policy == ApprovalPolicy::Host {
            ApprovalPolicy::Decline
        } else {
            ApprovalPolicy::Host
        });
        let fork = policy == ApprovalPolicy::Decline;
        if fork {
            opts.fork = Some(SessionFork::default());
        }
        let next = timeout(Duration::from_secs(45), muse_runtime().open(opts))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(next.id() != session.id(), fork);
        assert_eq!(next.features().approvals, fork);
        let prompt = next.prompt("oar-echo-again").await.unwrap();
        prompt.ensure_accepted().unwrap();
        let turn = timeout(
            Duration::from_secs(30),
            next.await_turn_end(prompt.request.seq, None),
        )
        .await;
        next.dispose().await.unwrap();
        assert_eq!(
            turn.unwrap().unwrap(),
            TurnEnd::Outcome(TurnOutcome::completed())
        );
    }
}
