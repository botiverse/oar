#![cfg(unix)]
mod common;
#[path = "codex/configure.rs"]
mod configure;
use oar::*;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::time::{Duration, timeout};

struct Peer {
    dir: TempDir,
    installation: Installation,
}
impl Peer {
    fn new() -> Self {
        Self::with_version(Some("0.174.0"))
    }
    fn with_version(version: Option<&str>) -> Self {
        // Run the checked-in peer directly. Executing a freshly written
        // wrapper can race an inherited writable descriptor on Linux.
        let exe = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/codex-session.mjs");
        Self {
            dir: tempfile::tempdir().unwrap(),
            installation: Installation::executable(exe, version.map(str::to_owned)),
        }
    }
    fn options(&self, mode: &str) -> SessionOptions {
        SessionOptions::new(self.dir.path())
            .env("HOME", self.dir.path().to_string_lossy())
            .env("OAR_TEST_MODE", mode)
            .env("OAR_CODEX_SANDBOX", "workspace-write")
    }
    async fn open(&self, o: SessionOptions) -> Result<Session> {
        timeout(
            Duration::from_secs(10),
            codex_runtime().session(&self.installation, o),
        )
        .await
        .expect("open timed out")
    }
    fn transcript(&self) -> Vec<Value> {
        std::fs::read_to_string(self.dir.path().join("wire.jsonl"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }
    fn params(&self, name: &str) -> Value {
        self.transcript()
            .iter()
            .find(|m| m["method"] == name)
            .unwrap()["params"]
            .clone()
    }
}
async fn record(s: &Session, f: impl Fn(&RawEvent) -> bool) -> RecordRef {
    let mut rx = s.raw_events(Some(&s.start())).unwrap();
    timeout(Duration::from_secs(5), async {
        loop {
            let r = rx.recv().await.unwrap();
            if f(&r) {
                return r;
            }
        }
    })
    .await
    .unwrap()
}
fn kind(r: &RawEvent) -> &str {
    if let Record::Frame { body } = &r.record {
        &body.ty
    } else {
        ""
    }
}
async fn frame(s: &Session, ty: &str) -> RecordRef {
    record(s, |r| kind(r) == ty).await
}
fn compact_options() -> CompactionOptions {
    CompactionOptions {
        timeout: Some(Duration::from_secs(4)),
        signal: None,
    }
}

#[tokio::test]
async fn start_config_readback_prompt_native_path_and_preopen_order() {
    let peer = Peer::new();
    let mut o = peer
        .options("early")
        .model("test")
        .effort("high")
        .mcp(McpServer::stdio("extra", "local", vec!["arg".into()]))
        .mcp(McpServer::http("web", "http://localhost:8080/mcp"));
    o.name = Some("named".into());
    o.service_tier = Some("priority".into());
    o.system_prompt = Some("base".into());
    o.append_system_prompt = Some("extra".into());
    o.disallowed_tools = vec![
        "mcp__existing__deny".into(),
        "mcp__existing__old".into(),
        "mcp__extra__other".into(),
    ];
    o.output_schema = Some(json!({"type":"string"}));
    o.additional_directories = vec!["lib".into(), "lib".into()];
    let s = peer.open(o).await.unwrap();
    let p = peer.params("thread/start");
    assert_eq!(p["approvalPolicy"], "never");
    assert_eq!(p["baseInstructions"], "base");
    assert_eq!(p["developerInstructions"], "native\n\nextra");
    assert_eq!(
        p["runtimeWorkspaceRoots"],
        json!([peer.dir.path(), peer.dir.path().join("lib")])
    );
    let servers = &p["config"]["mcp_servers"];
    assert_eq!(
        servers["existing"]["disabled_tools"],
        json!(["old", "deny"])
    );
    assert_eq!(servers["extra"]["disabled_tools"], json!(["other"]));
    assert_eq!(servers["extra"]["command"], "local");
    assert_eq!(servers["web"]["url"], "http://localhost:8080/mcp");
    assert_eq!(peer.params("thread/name/set")["name"], "named");
    assert_eq!(s.model().value.as_deref(), Some("test"));
    assert_eq!(s.effort().value.as_deref(), Some("high"));
    assert_eq!(s.service_tier().value.as_deref(), Some("priority"));
    assert_eq!(
        s.native_session_file()
            .await
            .unwrap()
            .unwrap()
            .canonicalize()
            .unwrap(),
        peer.dir
            .path()
            .join("session.jsonl")
            .canonicalize()
            .unwrap()
    );
    assert_eq!(common::prompt(&s, "hello").await.text(), "pong");
    assert_eq!(
        peer.params("turn/start")["outputSchema"],
        json!({"type":"string"})
    );
    let records = s.records();
    let names = records
        .iter()
        .map(|r| kind(r))
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    assert_eq!(
        &names[..3],
        [
            "mcpServer/startupStatus/updated",
            "thread/start",
            "mcpServer/startupStatus/updated"
        ]
    );
    assert!(
        records
            .iter()
            .flat_map(|r| r.events())
            .any(|e| matches!(e,EventBody::TurnEnded{fork_anchor:Some(id),..} if id=="t1"))
    );
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn fork_resume_effort_permissions_and_tier_readback() {
    let peer = Peer::new();
    let mut o = peer.options("named").resume("saved").effort("high");
    o.name = Some("do not rename".into());
    o.native_permissions = Some("inherit".into());
    let s = peer.open(o).await.unwrap();
    assert_eq!(s.id(), "saved");
    assert_eq!(s.effort().value.as_deref(), Some("high"));
    assert_eq!(s.service_tier().value.as_deref(), Some("default"));
    let p = peer.params("thread/resume");
    assert!(p.get("approvalPolicy").is_none() && p.get("sandbox").is_none());
    assert!(!peer.transcript()[0].to_string().contains("sandbox_mode"));
    assert!(
        !peer
            .transcript()
            .iter()
            .any(|m| m["method"] == "thread/name/set")
    );
    s.dispose().await.unwrap();
    let mut o = peer.options("tier-default").resume("saved");
    o.fork = Some(SessionFork {
        through: Some("last".into()),
    });
    o.service_tier = Some("priority".into());
    o.service_tier_fallback = Some("default".into());
    let s = peer.open(o).await.unwrap();
    assert_eq!(s.id(), "forked");
    let p = peer.params("thread/fork");
    assert_eq!(p["lastTurnId"], "last");
    assert_eq!(p["sandbox"], "workspace-write");
    assert_eq!(p["excludeTurns"], true);
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn refuse_unconfirmed_options_and_open_failures() {
    let peer = Peer::new();
    assert!(matches!(
        peer.open(peer.options("missing").resume("gone")).await,
        Err(Error::SessionNotFound(id)) if id == "gone"
    ));
    assert!(matches!(
        peer.open(peer.options("other-model").model("one")).await,
        Err(Error::ModelConfirmation(details)) if details.requested == "one"
            && details.reported.as_deref() == Some("other") && details.catalog_selector_ids.is_none()
    ));
    assert!(
        peer.open(peer.options("bad-effort").resume("saved").effort("high"))
            .await
            .is_err()
    );
    for mode in ["old", "badconfig", "no-roots", "other-tier", "config"] {
        let mut o = peer.options(mode);
        match mode {
            "old" => o.ephemeral = Some(true),
            "badconfig" => o.append_system_prompt = Some("add".into()),
            "no-roots" => o.additional_directories = vec!["src".into()],
            "other-tier" => {
                o.service_tier = Some("priority".into());
                o.service_tier_fallback = Some("default".into())
            }
            _ => {}
        }
        let err = peer.open(o).await.unwrap_err();
        match mode {
            "config" => assert!(matches!(err, Error::RuntimeFailure {
                code: Some(RuntimeFailureCode::RuntimeConfigInvalid), cause: Some(d), ..
            } if d.method == "thread/start" && d.native["code"] == -32600)),
            "old" => assert!(matches!(
                err,
                Error::RuntimeFailure {
                    code: Some(RuntimeFailureCode::RuntimeOutdated),
                    ..
                }
            )),
            _ => assert!(
                matches!(err, Error::UnsupportedOption { .. } | Error::Protocol(_)),
                "{mode}: {err}"
            ),
        }
    }
}
#[tokio::test]
async fn controls_classify_refusals_without_leaving_a_phantom_turn() {
    let peer = Peer::new();
    let s = peer.open(peer.options("")).await.unwrap();
    assert_eq!(
        s.prompt("missing").await.unwrap().code,
        Some(RejectionCode::SessionNotFound)
    );
    assert_eq!(
        s.prompt("too-large").await.unwrap().failure,
        Some(FailureClass::InputTooLarge)
    );
    assert_eq!(
        s.prompt("overload").await.unwrap().failure,
        Some(FailureClass::Overloaded)
    );
    assert_eq!(common::prompt(&s, "approval").await.text(), "pong");
    let r = frame(&s, "approval/answered").await;
    assert!(
        matches!(&r.record,Record::Frame{body} if body.native["result"]["decision"]=="decline")
    );
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn exit_and_refusal_are_distinct_even_with_misleading_diagnostics() {
    let peer = Peer::new();
    let s = peer.open(peer.options("")).await.unwrap();
    let refusal = s.prompt("refuse").await.unwrap();
    assert_eq!(refusal.code, Some(RejectionCode::RuntimeRefused));
    let crash = timeout(Duration::from_secs(4), s.prompt("crash"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(crash.code, Some(RejectionCode::RuntimeExited));
    assert!(
        matches!(crash.response.response(), Some(ResponseBody::Rejected {reason, ..}) if reason == "worker terminated unexpectedly")
    );
    assert_eq!(
        s.prompt("again").await.unwrap().code,
        Some(RejectionCode::RuntimeExited)
    );
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn steer_interrupt_order_and_queue_pause() {
    let peer = Peer::new();
    let s = peer.open(peer.options("")).await.unwrap();
    assert!(s.prompt("hold").await.unwrap().accepted());
    assert!(s.steer("echo").await.unwrap().accepted());
    let race = Input::new("race").id(uuid::Uuid::new_v4().to_string());
    assert!(s.steer(race.clone()).await.unwrap().accepted());
    let r = frame(&s, "turn/completed").await;
    assert!(
        matches!(r.events(),[EventBody::InputDropped{input_id,reason:InputDrop::TurnInterrupted,..}, EventBody::TurnEnded{outcome:TurnOutcome::Aborted,..}] if *input_id==race.input_id)
    );
    assert_eq!(
        s.queue("later").await.unwrap().code,
        Some(RejectionCode::NoActiveTurn)
    );
    assert_eq!(common::prompt(&s, "again").await.text(), "pong");
    assert!(s.queue("later").await.unwrap().accepted());
    assert!(matches!(
        s.compact(compact_options()).await.unwrap(),
        CompactionOutcome::Rejected {
            code: RejectionCode::Busy,
            ..
        }
    ));
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn stop_task_requires_ownership_and_an_observed_turn() {
    let peer = Peer::new();
    let s = peer.open(peer.options("")).await.unwrap();
    assert!(s.prompt("tasks").await.unwrap().accepted());
    frame(&s, "children/started").await;
    for id in ["root", "not-known"] {
        assert_eq!(
            s.stop_task(id).await.unwrap().code,
            Some(RejectionCode::Unsupported)
        )
    }
    assert!(s.stop_task("nested").await.unwrap().accepted());
    record(&s, |r| {
        r.session_id == "nested" && kind(r) == "turn/completed"
    })
    .await;
    assert_eq!(
        s.stop_task("nested").await.unwrap().code,
        Some(RejectionCode::NoActiveTurn)
    );
    assert_eq!(
        peer.params("turn/interrupt"),
        json!({"threadId":"nested","turnId":"turn-nested"})
    );
    assert!(s.abort().await.unwrap().accepted());
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn goals_require_valid_confirmation_and_block_compaction() {
    let peer = Peer::new();
    let mut o = peer.options("");
    o.goals = Some(true);
    let s = peer.open(o.clone()).await.unwrap();
    let goal = GoalSetOptions {
        objective: "finish".into(),
        token_budget: Some(100),
        ..Default::default()
    };
    assert!(s.goal_set(goal.clone()).await.unwrap().accepted());
    assert!(s.goal_read().await.unwrap().accepted());
    assert_eq!(peer.params("thread/goal/set")["tokenBudget"], 100);
    configure::busy(&s).await;
    assert!(matches!(
        s.compact(compact_options()).await.unwrap(),
        CompactionOutcome::Rejected {
            code: RejectionCode::Busy,
            ..
        }
    ));
    assert!(s.goal_clear().await.unwrap().accepted());
    assert!(matches!(
        s.compact(compact_options()).await.unwrap(),
        CompactionOutcome::Completed { .. }
    ));
    s.dispose().await.unwrap();
    let s = peer
        .open(o.env("OAR_TEST_MODE", "empty-goal"))
        .await
        .unwrap();
    assert_eq!(
        s.goal_set(goal).await.unwrap().code,
        Some(RejectionCode::RuntimeRefused)
    );
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn manual_compaction_waits_for_matching_item_and_final_turn() {
    for mode in ["", "mismatch", "failed", "pause"] {
        let peer = Peer::new();
        let s = peer.open(peer.options(mode)).await.unwrap();
        let interrupt = async {
            if mode == "pause" {
                frame(&s, "item/started").await;
                configure::busy(&s).await;
                assert_eq!(
                    s.queue("later").await.unwrap().code,
                    Some(RejectionCode::Busy)
                );
                assert!(s.abort().await.unwrap().accepted());
            }
        };
        let (outcome, _) = tokio::join!(s.compact(compact_options()), interrupt);
        let outcome = outcome.unwrap();
        match (mode, &outcome) {
            ("", CompactionOutcome::Completed { frame, .. }) => {
                assert_eq!(kind(frame), "item/completed")
            }
            ("mismatch", CompactionOutcome::Failed { code, .. }) => {
                assert_eq!(code, "not_compacted")
            }
            ("failed", CompactionOutcome::Failed { code, .. }) => assert_eq!(code, "native_failed"),
            ("pause", CompactionOutcome::Aborted { .. }) => {}
            _ => panic!("{mode} {outcome:?}"),
        }
        s.dispose().await.unwrap();
    }
}
#[tokio::test]
async fn ephemeral_uses_withdrawable_adapter_queue_and_has_no_native_file() {
    let peer = Peer::new();
    let mut o = peer.options("");
    o.ephemeral = Some(true);
    let s = peer.open(o).await.unwrap();
    assert!(!s.capabilities().queue.durable && !s.features().native_session_file);
    assert!(s.prompt("hold").await.unwrap().accepted());
    let id = uuid::Uuid::new_v4().to_string();
    assert!(
        s.queue(Input::new("later").id(&id))
            .await
            .unwrap()
            .accepted()
    );
    configure::busy(&s).await;
    assert!(s.withdraw(id).await.unwrap().accepted());
    assert!(s.abort().await.unwrap().accepted());
    assert!(
        !peer
            .transcript()
            .iter()
            .any(|m| m["method"] == "thread/queue/add")
    );
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn answers_redact_secret_output_and_report_withdrawn_questions() {
    let peer = Peer::new();
    let mut o = peer.options("");
    o.user_questions = Some("host".into());
    let s = peer.open(o).await.unwrap();
    assert!(s.prompt("question").await.unwrap().accepted());
    record(&s, |r| r.request_id() == Some("88")).await;
    assert!(matches!(
        s.answer_question("77", UserQuestionAnswer::Declined { reason: None }).await,
        AnswerQuestionOutcome::Rejected { code, .. } if code == "already_resolved"
    ));
    for invalid in [
        json!({"unknown":{"text":"x"}}),
        json!({"c":{"selected":["Continue now","No"]}}),
        json!({"c":{"selected":["Maybe"]}}),
        json!({"c":{"text":"not an option"}}),
    ] {
        let answer = serde_json::from_value(json!({"kind":"answered","answers":invalid})).unwrap();
        assert!(matches!(s.answer_question("88", answer).await,
            AnswerQuestionOutcome::Rejected { code, .. } if code == "unsupported"));
    }
    let answer = serde_json::from_value(json!({"kind":"answered","answers":{
        "a":{"text":"dummy-secret-\\\"-value"},"b":{"text":"visible"},"c":{"selected":["Continue now"]}
    }}))
    .unwrap();
    assert!(matches!(
        s.answer_question("88", answer).await,
        AnswerQuestionOutcome::Answered { .. }
    ));
    frame(&s, "turn/completed").await;
    let log = json!(s.records()).to_string();
    assert!(log.contains("visible") && log.contains("app_request_cancelled"));
    assert!(!log.contains("dummy-secret") && !log.contains("unrecognized data"));
    let records = s.records();
    assert!(records.iter().any(
        |r| matches!(r.response(), Some(ResponseBody::Answered { native })
        if native["result"]["answers"]["c"]["answers"] == json!(["[redacted]"]))
    ));
    assert!(
        records
            .iter()
            .any(|r| matches!(&r.record, Record::Frame { body }
        if body.ty == "rawResponseItem/completed" && !body.native.to_string().contains("Continue now")))
    );
    assert!(
        records
            .iter()
            .any(|r| matches!(&r.record, Record::Frame { body }
        if body.ty == "public/label" && body.native["label"] == "Continue now"))
    );
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn interrupt_reaps_only_this_turns_detached_process_and_session_survives() {
    let peer = Peer::new();
    let mut o = peer.options("");
    o.end_turn_processes_on_abort = Some(true);
    let s = peer.open(o).await.unwrap();
    assert!(s.prompt("process").await.unwrap().accepted());
    frame(&s, "worker/ready").await;
    let abort = s.abort().await.unwrap();
    assert!(abort.accepted());
    let end = frame(&s, "turn/completed").await;
    let cleanup = record(&s, |r| {
        matches!(r.response(), Some(ResponseBody::Cleanup { .. }))
    })
    .await;
    assert!(cleanup.seq > end.seq);
    assert_eq!(cleanup.request_id(), Some(abort.request_id.as_str()));
    assert!(
        matches!(
            cleanup.response(),
            Some(ResponseBody::Cleanup {
                result: SessionCleanup::Completed {
                    signalled: Some(1),
                    ..
                }
            })
        ),
        "{cleanup:?}"
    );
    frame(&s, "worker/exited").await;
    assert_eq!(common::prompt(&s, "still alive").await.text(), "pong");
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn rejected_interrupt_releases_claim_and_does_not_kill_session() {
    let peer = Peer::new();
    let mut o = peer.options("refuse-interrupt");
    o.end_turn_processes_on_abort = Some(true);
    let s = peer.open(o).await.unwrap();
    assert!(s.prompt("hold").await.unwrap().accepted());
    assert_eq!(
        s.abort().await.unwrap().code,
        Some(RejectionCode::RuntimeRefused)
    );
    assert!(s.steer("echo").await.unwrap().accepted());
    s.dispose().await.unwrap();
    assert!(
        !s.records()
            .iter()
            .any(|r| matches!(r.response(), Some(ResponseBody::Cleanup { .. })))
    );
}
#[tokio::test]
async fn hung_interrupt_has_bounded_takeover() {
    let peer = Peer::new();
    let s = peer.open(peer.options("stuck-interrupt")).await.unwrap();
    assert!(s.prompt("hold").await.unwrap().accepted());
    let (steer, abort) = timeout(Duration::from_secs(16), async {
        tokio::join!(s.steer("concurrent"), s.abort())
    })
    .await
    .unwrap();
    assert!(abort.unwrap().accepted());
    assert_eq!(steer.unwrap().code, Some(RejectionCode::RuntimeExited));
    record(&s, |r| {
        matches!(r.response(), Some(ResponseBody::Exited { .. }))
    })
    .await;
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn native_session_preserves_reply_order_redaction_and_disposal() {
    use oar::runtimes::codex::experimental_codex_native;
    let peer = Peer::new();
    let secret = "synthetic-native-session-secret";
    let s = peer
        .open(peer.options("ok").env("OPENAI_API_KEY", secret))
        .await
        .unwrap();
    let native = experimental_codex_native(&s).unwrap();
    let before = s.records().len();
    assert!(native.request("  ", None).await.is_err());
    assert!(native.request("method", Value::Null).await.is_err());
    assert_eq!(s.records().len(), before);
    let reply = native
        .request("thread/loaded/list", json!({"limit":1}))
        .await
        .unwrap();
    let notice = frame(&s, "future/notice").await;
    assert!(reply.request.seq < reply.response.seq && reply.response.seq < notice.seq);
    assert!(
        matches!(reply.request.request(),Some(RequestBody::Native{ty,native})
        if ty=="thread/loaded/list" && native==&json!({"limit":1}))
    );
    assert!(
        matches!(reply.response.response(),Some(ResponseBody::Accepted{native:Some(data),..})
        if data["data"][0]["id"]==s.id())
    );
    let refusal = native
        .request("oar/test/nativeError", json!({"value":secret}))
        .await
        .unwrap();
    assert_eq!(refusal.code, Some(RejectionCode::RuntimeRefused));
    assert!(refusal.reason.as_ref().unwrap().contains("native refusal"));
    assert!(!json!(refusal).to_string().contains(secret));
    assert!(!json!(s.records()).to_string().contains(secret));
    s.dispose().await.unwrap();
    let blocked = native.request("thread/loaded/list", None).await.unwrap();
    assert_eq!(blocked.code, Some(RejectionCode::RuntimeExited));
    assert_eq!(
        peer.transcript()
            .iter()
            .filter(|v| v["method"] == "thread/loaded/list")
            .count(),
        1
    );
}

#[tokio::test]
async fn native_session_settles_connection_loss_and_is_codex_only() {
    use oar::runtimes::codex::experimental_codex_native;
    let other = scripted_runtime(|_| async { Ok(()) })
        .session(SessionOptions::default())
        .await
        .unwrap();
    assert!(experimental_codex_native(&other).is_none());
    other.dispose().await.unwrap();
    let peer = Peer::new();
    let s = peer.open(peer.options("ok")).await.unwrap();
    let native = experimental_codex_native(&s).unwrap();
    let reply = timeout(
        Duration::from_secs(5),
        native.request("oar/test/nativeExit", None),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(reply.code, Some(RejectionCode::RuntimeExited));
    assert_eq!(peer.params("oar/test/nativeExit"), json!({}));
    assert_eq!(
        s.records()
            .iter()
            .filter(|r| r.response().is_some() && r.request_id() == Some(reply.request_id.as_str()))
            .count(),
        1
    );
    s.dispose().await.unwrap();
}
