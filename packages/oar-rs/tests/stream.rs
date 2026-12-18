use oar::runtimes::stream::*;
#[cfg(unix)]
use oar::*;
use serde_json::{Value, json};
#[test]
fn upstream_claude_every_frame() {
    let dir =
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/replay/fixtures");
    let mut files = 0;
    let mut count = 0;
    let mut errors = vec![];
    for item in dir.read_dir().unwrap() {
        let path = item.unwrap().path();
        let name = path.file_name().unwrap().to_str().unwrap();
        if !name.starts_with("claude-") || !name.ends_with(".raw.jsonl") {
            continue;
        }
        let mut projector = StreamProjection::new("claude", false);
        projector.prompted("external");
        let raw = std::fs::read_to_string(&path).unwrap();
        let expected =
            std::fs::read_to_string(dir.join(name.replace(".raw.jsonl", ".stream-json.jsonl")))
                .unwrap();
        assert_eq!(raw.lines().count(), expected.lines().count());
        files += 1;
        for (index, (line, oracle)) in raw.lines().zip(expected.lines()).enumerate() {
            let native: Value = serde_json::from_str(line).unwrap();
            let baseline: Value = serde_json::from_str(oracle).unwrap();
            let mut actual = json!(projector.fold(native.clone()));
            for command in actual.as_array_mut().unwrap() {
                let target = if command["kind"] == "toApp" {
                    &mut command["native"]
                } else {
                    &mut command["body"]["native"]
                };
                assert_eq!(*target, native);
                *target = json!("<original frame>");
            }
            if actual != baseline {
                errors.push(format!(
                    "{name}:{}\nexpected={baseline}\nactual={actual}",
                    index + 1
                ))
            }
            count += 1;
        }
    }
    assert!(files >= 26);
    eprintln!("compared {count} frames in {files} traces");
    assert!(
        errors.is_empty(),
        "{} mismatches\n{}",
        errors.len(),
        errors
            .iter()
            .take(6)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    );
}
#[test]
fn context_split_and_readback() {
    let result=context_breakdown(&json!({"totalTokens":12,"maxTokens":40,"categories":[{"name":"MCP tools","tokens":4,"kind":"used"},{"name":"MCP tools (deferred)","tokens":1,"kind":"deferred"},{"name":"buffer","tokens":3,"kind":"buffer"}],"mcpTools":[{"name":"foo","tokens":4,"isLoaded":true},{"name":"bar","tokens":1,"isLoaded":false}]})).unwrap();
    assert_eq!(result["categories"][1]["items"][0]["name"], "bar");
    assert_eq!(result["categories"][2]["kind"], "reserved");
}
#[cfg(unix)]
mod common;
#[cfg(unix)]
fn runtime_fixture(dir: &std::path::Path, version: &str) -> Installation {
    let path =
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/stream.mjs");
    let worker = common::executable(
        dir,
        "stream",
        &format!("exec node '{}' \"$@\"", path.display()),
    );
    Installation::executable(worker, Some(version.into()))
}
#[cfg(unix)]
#[tokio::test]
async fn isolated_workers_control_and_readback() {
    for (name, version) in [
        ("claude", "2.1.350"),
        ("qwen", "0.26.0"),
        ("qoder", "1.1.79"),
        ("qoder", "1.1.82"),
    ] {
        let d = tempfile::tempdir().unwrap();
        let i = runtime_fixture(d.path(), version);
        let mut o = SessionOptions::new(d.path())
            .env("TEST_OAR_ENGINE", name)
            .env("HOME", d.path().to_string_lossy())
            .effort("high");
        if name == "claude" {
            o.model_requests = Some("latest".into());
            o.user_questions = Some("host".into());
            o = o.resume(new_id());
        }
        if name == "qwen" {
            o.native_memory_default = Some("off".into());
        }
        o = o.mcp(McpServer::stdio("demo", "no-execution", vec![]));
        let s = runtime(name).unwrap().session(&i, o).await.unwrap();
        assert_eq!(s.effort().value.as_deref(), Some("high"));
        assert!(
            !json!(s.records())
                .to_string()
                .contains("must-never-publish")
        );
        let result = common::prompt(&s, "test").await;
        assert_eq!(result.text(), "echo test", "{name}");
        if name == "qwen" {
            assert_eq!(s.context_usage().value.unwrap().tokens, Some(11));
            assert_eq!(s.capabilities().native_memory, Some(NativeMemory::Off));
        }
        if name == "claude" {
            assert_eq!(s.context_breakdown().await.unwrap().unwrap()["tokens"], 11);
            assert_eq!(
                s.last_model_request().await.unwrap().unwrap()["provider"],
                "offline"
            );
            let mut events = s.raw_events(None).unwrap();
            let turn = s.prompt("ask").await.unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(3), async {
                while let Some(e) = events.recv().await {
                    if e.request_id() == Some("question") {
                        break;
                    }
                }
            })
            .await
            .unwrap();
            let ans = UserQuestionAnswer::Answered {
                answers: std::collections::BTreeMap::from([(
                    "Pick a color".into(),
                    QuestionResponse {
                        text: Some("blue".into()),
                        selected: None,
                    },
                )]),
            };
            assert!(matches!(
                s.answer_question("question", ans).await,
                AnswerQuestionOutcome::Answered { .. }
            ));
            assert_eq!(
                s.await_turn_end(turn.seq, turn.input_id()).await.unwrap(),
                TurnEnd::Outcome(TurnOutcome::completed())
            );
        }
        let hold = s.prompt("hold").await.unwrap();
        assert!(s.abort().await.unwrap().accepted(), "{name}");
        assert_eq!(
            s.await_turn_end(hold.seq, hold.input_id()).await.unwrap(),
            TurnEnd::Outcome(TurnOutcome::Aborted)
        );
        if name != "qwen" {
            let result = s
                .compact(CompactionOptions {
                    timeout: Some(std::time::Duration::from_secs(3)),
                    ..Default::default()
                })
                .await
                .unwrap();
            assert!(
                matches!(result, CompactionOutcome::Completed { .. }),
                "{result:?}"
            );
        }
        s.dispose().await.unwrap();
        if name != "qwen" {
            let path = std::fs::read_to_string(d.path().join("seen-path")).unwrap();
            assert!(!std::path::Path::new(&path).exists());
        }
    }
}

#[cfg(unix)]
#[tokio::test]
async fn side_answer_requires_the_requested_fork_and_charges_only_that_fork() {
    let d = tempfile::tempdir().unwrap();
    let exe = common::executable(d.path(), "side", r#"exec node ask.cjs "$@""#);
    std::fs::write(d.path().join("ask.cjs"),r#"
const a=process.argv.slice(2),val=k=>a[a.indexOf(k)+1];
const question=require('node:fs').readFileSync(0,"utf8");
if(question!=="what?"||!a.includes("--fork-session")||!a.includes("--no-session-persistence")||
  !a.includes("--strict-mcp-config")||!a.includes("--disable-slash-commands")||
  val("--model")!=="demo"||val("--tools")!==""||val("--session-id")===val("--resume")||
  process.env.ENABLE_CLAUDEAI_MCP_SERVERS!=="false"||JSON.parse(val("--settings")).disableAllHooks!==true)process.exit(3);
const mode=process.env.MODE;
console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,
  session_id:val(mode==="parent"?"--resume":"--session-id"),
  result:"Answer: "+process.env.ANTHROPIC_API_KEY,
  usage:{input_tokens:3,cache_read_input_tokens:100,cache_creation_input_tokens:20,output_tokens:7},
  modelUsage:{other:{inputTokens:9000,outputTokens:900}}}));
if(mode==="fail")process.exitCode=1;
"#).unwrap();
    let r = claude_runtime();
    let ins = Installation::executable(exe, Some("2.1.326".into()));
    let mut o = SideQuestionOptions::new(new_id(), d.path(), "what?");
    o.model = Some("demo".into());
    o.query = o
        .query
        .env("HOME", d.path().to_str().unwrap())
        .env("ANTHROPIC_API_KEY", "never-print-this");
    let expected = TokenTotals {
        input: 123,
        output: 7,
        cache_read: Some(100),
        cache_write: Some(20),
        reasoning: None,
    };
    assert_eq!(
        r.side_question(&ins, &o).await.unwrap(),
        SideQuestionResult::Ok {
            answer: "Answer: [redacted]".into(),
            usage: Some(expected)
        }
    );
    o.query = o.query.env("MODE", "fail");
    assert!(
        matches!(r.side_question(&ins,&o).await.unwrap(),SideQuestionResult::Failed{usage:Some(tokens),..}if tokens==expected)
    );
    o.query = o.query.env("MODE", "parent");
    assert!(matches!(
        r.side_question(&ins, &o).await.unwrap(),
        SideQuestionResult::Failed { usage: None, .. }
    ));
    o.query.timeout = Some(std::time::Duration::from_millis(1));
    assert!(matches!(
        r.side_question(&ins, &o).await,
        Err(Error::Timeout(_))
    ));
    o.session_id = "not-native".into();
    assert!(matches!(
        r.side_question(&ins, &o).await,
        Err(Error::Invalid(_))
    ));
    assert!(r.side_question(&Installation::bundled(), &o).await.is_err())
}

#[cfg(unix)]
#[tokio::test]
async fn early_exit_only_exposes_complete_redacted_diagnostic_lines() {
    use std::time::Duration;
    let dir = tempfile::tempdir().unwrap();
    let bin = common::executable(
        dir.path(),
        "early",
        r#"
if [ "$MODE" = handshake ]; then read -r request; fi
printf '%09000dopaque-leading-stdout\nInvalid API key: %s sk-diagnostic-only-1234567890\n' 0 "$FIXTURE_TOKEN"
printf '%09000dopaque-leading-stderr\nstartup refused: %s eyJexample.test.signature\n' 0 "$FIXTURE_TOKEN" >&2
exit 1
"#,
    );
    let ins = Installation::executable(bin, Some("2.1.352".into()));
    let opts = SessionOptions::new(dir.path())
        .env("HOME", dir.path().to_string_lossy())
        .env("MODE", "normal")
        .env("FIXTURE_TOKEN", "diagnostic-dummy-value");
    let stdout = "stdout (tail):\nInvalid API key: [redacted] [redacted]";
    let stderr = "stderr (tail):\nstartup refused: [redacted] [redacted]";
    let s = claude_runtime().session(&ins, opts.clone()).await.unwrap();
    let mut stream = s.raw_events(Some(&s.start())).unwrap();
    let reason = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(r) = stream.recv().await {
            if let Some(ResponseBody::Exited {
                code: Some(1),
                reason,
            }) = r.response()
            {
                return reason.clone();
            }
        }
        None
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(reason, format!("{stdout}; {stderr}"));
    assert!(!json!(s.records()).to_string().contains("opaque-leading"));
    s.dispose().await.unwrap();
    let err = claude_runtime()
        .session(&ins, opts.env("MODE", "handshake").effort("low"))
        .await
        .unwrap_err()
        .to_string();
    assert!(err.contains(stdout) && err.contains(stderr), "{err}");
    for fragment in [
        "diagnostic-dummy-value",
        "opaque-leading",
        "sk-diagnostic",
        "eyJexample",
    ] {
        assert!(!err.contains(fragment));
    }
}
