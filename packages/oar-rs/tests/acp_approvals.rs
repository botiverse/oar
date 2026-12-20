//! A real stdio connection with a deterministic ACP peer, including on Windows.
use oar::{AnswerApprovalOutcome as Answer, AnswerApprovalRejectionCode as Code, *};
use serde_json::{Value, json};
use std::{fs, path::Path, time::Duration};
use tokio::time::timeout;

const LIMIT: Duration = Duration::from_secs(10);
const SECRET: &str = "oar-synthetic-key-for-redaction";

#[path = "common/node_peer.rs"]
mod node_peer;

fn installation(dir: &Path) -> Installation {
    node_peer::install(dir, include_str!("fixtures/acp-approvals.mjs"), "2.191.3")
}

async fn open(dir: &Path, policy: Option<ApprovalPolicy>, early: &str) -> Session {
    let mut opts = SessionOptions::new(dir)
        .env("CODEBUDDY_API_KEY", SECRET)
        .env("EARLY", early);
    opts.approvals = policy;
    let session = timeout(LIMIT, codebuddy_runtime().session(&installation(dir), opts))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        session.features().approvals,
        policy == Some(ApprovalPolicy::Host)
    );
    let args: Value = serde_json::from_slice(&fs::read(dir.join("args.json")).unwrap()).unwrap();
    let mode = match policy {
        Some(ApprovalPolicy::Host) => "default",
        Some(ApprovalPolicy::Decline) => "dontAsk",
        None => "bypassPermissions",
    };
    assert_eq!(args, json!(["--acp", "--permission-mode", mode]));
    session
}

async fn wait(s: &Session, matches: impl Fn(&RawEvent) -> bool) -> RecordRef {
    let mut rx = s.raw_events(Some(&s.start())).unwrap();
    timeout(LIMIT, async {
        while let Some(record) = rx.recv().await {
            if matches(&record) {
                return record;
            }
        }
        panic!("session ended before expected record")
    })
    .await
    .expect("missing record")
}
fn pending(s: &Session) -> Vec<PendingRequest> {
    view_of(&s.records(), "test", Some(s.id())).pending_requests
}
fn withdrawn(r: &RawEvent, id: &str) -> bool {
    r.events()
        .iter()
        .any(|e| matches!(e,EventBody::AppRequestCancelled{request_id} if request_id==id))
}
fn ended(r: &RawEvent) -> bool {
    r.events()
        .iter()
        .any(|e| matches!(e, EventBody::TurnEnded { .. }))
}
async fn start(s: &Session, scenario: &str) -> RecordRef {
    let control = timeout(LIMIT, s.prompt(scenario)).await.unwrap().unwrap();
    control.ensure_accepted().unwrap();
    wait(s, |r| {
        r.seq > control.request.seq
            && matches!(&r.record,
        Record::Request{direction:RequestDirection::ToApp,body:RequestBody::Native{ty,..},..}
        if ty=="session/request_permission")
    })
    .await
}
async fn rejected(s: &Session, id: &str, decision: ApprovalDecision, expected: Code) {
    let answer = s.answer_approval(id, decision).await;
    assert!(
        matches!(&answer,Answer::Rejected{request_id,code,..} if request_id==id && *code==expected),
        "{answer:?}"
    );
}

#[tokio::test]
async fn omitted_and_decline_run_unattended_and_never_guess_a_denial() {
    for (policy, scenarios) in [
        (None, vec![("normal", "always")]),
        (
            Some(ApprovalPolicy::Decline),
            vec![
                ("normal", "no"),
                ("duplicate", "cancelled"),
                ("two-denials", "cancelled"),
                ("no-denial", "cancelled"),
            ],
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let s = open(dir.path(), policy, "").await;
        for (scenario, expected) in scenarios {
            let run = timeout(LIMIT, s.prompt_and_wait(scenario))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(run.text(), expected, "{scenario}");
            assert!(pending(&s).is_empty());
        }
        rejected(&s, "1", ApprovalDecision::Cancel, Code::Unsupported).await;
        s.dispose().await.unwrap();
    }
}

#[tokio::test]
async fn decisions_keep_native_ids_order_child_envelopes_and_redaction() {
    let dir = tempfile::tempdir().unwrap();
    let s = open(dir.path(), Some(ApprovalPolicy::Host), "").await;
    rejected(
        &s,
        "missing",
        ApprovalDecision::Cancel,
        Code::UnknownRequest,
    )
    .await;
    for (i, (scenario, decision, expected)) in [
        ("normal", ApprovalDecision::AllowOnce, Some("once")),
        (
            "normal",
            ApprovalDecision::Reject {
                reason: Some("private reason".into()),
            },
            Some("no"),
        ),
        ("normal", ApprovalDecision::Cancel, None),
        (
            "child",
            ApprovalDecision::Option {
                option_id: "always".into(),
            },
            Some("always"),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let req = start(&s, scenario).await;
        let id = req.request_id().unwrap();
        assert_eq!(id, (i + 1).to_string());
        assert_eq!(
            req.session_id,
            if scenario == "child" { "sub" } else { "root" }
        );
        let Some(RequestBody::Native { ty, native }) = req.request() else {
            panic!()
        };
        let display = approval_of(ty, native).unwrap();
        assert_eq!(display.action.tool_name.as_deref(), Some("Write"));
        assert!(!json!(display).to_string().contains(SECRET));
        assert!(
            !s.records()
                .iter()
                .any(|r| r.request_id() == Some(id) && r.response().is_some())
        );
        assert_eq!(pending(&s).len(), 1);
        let Answer::Answered {
            response,
            request_id,
            seq,
        } = s.answer_approval(id, decision).await
        else {
            panic!()
        };
        assert_eq!(request_id, id);
        assert_eq!(response.seq, seq);
        assert_eq!(response.session_id, req.session_id);
        let outcome = expected
            .map(|v| json!({"outcome":"selected","optionId":v}))
            .unwrap_or(json!({"outcome":"cancelled"}));
        assert!(
            matches!(response.response(),Some(ResponseBody::Answered{native}) if *native==json!({"outcome":outcome}))
        );
        let next = wait(&s, |r| {
            r.seq > req.seq
                && r.events()
                    .iter()
                    .any(|e| matches!(e, EventBody::TextDelta { .. }))
        })
        .await;
        assert!(next.seq > seq);
        wait(&s, |r| r.seq > next.seq && ended(r)).await;
        rejected(&s, id, ApprovalDecision::Cancel, Code::AlreadyResolved).await;
        assert!(pending(&s).is_empty());
        let answers = fs::read_to_string(dir.path().join("answers.jsonl")).unwrap();
        let reply: Value = serde_json::from_str(answers.lines().last().unwrap()).unwrap();
        assert_eq!(
            reply,
            json!({"id":i+1,"result":{"outcome":outcome},"jsonrpc":"2.0"})
        );
    }
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn ambiguous_decisions_send_nothing_and_leave_room_for_a_valid_answer() {
    let dir = tempfile::tempdir().unwrap();
    let s = open(dir.path(), Some(ApprovalPolicy::Host), "").await;
    for (scenario, decision) in [
        ("ambiguous", ApprovalDecision::AllowOnce),
        ("duplicate", ApprovalDecision::Reject { reason: None }),
        (
            "duplicate",
            ApprovalDecision::Option {
                option_id: "no".into(),
            },
        ),
        (
            "normal",
            ApprovalDecision::Option {
                option_id: "unknown".into(),
            },
        ),
        (
            "normal",
            ApprovalDecision::Option {
                option_id: " ".into(),
            },
        ),
    ] {
        let req = start(&s, scenario).await;
        let id = req.request_id().unwrap();
        rejected(&s, id, decision, Code::Unsupported).await;
        assert_eq!(pending(&s)[0].request_id, id);
        let (a, b) = tokio::join!(
            s.answer_approval(id, ApprovalDecision::Cancel),
            s.answer_approval(
                id,
                ApprovalDecision::Option {
                    option_id: "once".into()
                }
            )
        );
        let pair = [a, b];
        assert_eq!(
            pair.iter()
                .filter(|a| matches!(a, Answer::Answered { .. }))
                .count(),
            1
        );
        assert_eq!(
            pair.iter()
                .filter(|a| matches!(
                    a,
                    Answer::Rejected {
                        code: Code::AlreadyResolved,
                        ..
                    }
                ))
                .count(),
            1
        );
        wait(&s, |r| r.seq > req.seq && ended(r)).await;
        assert_eq!(
            s.records()
                .iter()
                .filter(|r| r.request_id() == Some(id) && r.response().is_some())
                .count(),
            1
        );
    }
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn native_withdrawal_turn_end_and_abort_retire_each_request_once() {
    for scenario in ["withdraw", "end", "error", "abort"] {
        let dir = tempfile::tempdir().unwrap();
        let s = open(dir.path(), Some(ApprovalPolicy::Host), "").await;
        let req = start(&s, scenario).await;
        let id = req.request_id().unwrap();
        if scenario == "abort" {
            let abort = timeout(LIMIT, s.abort()).await.unwrap().unwrap();
            abort.ensure_accepted().unwrap();
        }
        let end = wait(&s, ended).await;
        let cancel = wait(&s, |r| withdrawn(r, id)).await;
        assert!(req.seq < cancel.seq && cancel.seq < end.seq, "{scenario}");
        let Record::Frame { body } = &cancel.record else {
            panic!()
        };
        assert_eq!(body.ty, "$/cancel_request");
        assert_eq!(body.native["toolCall"]["toolCallId"], "call-1");
        assert_eq!(s.records().iter().filter(|r| withdrawn(r, id)).count(), 1);
        assert!(
            !s.records()
                .iter()
                .any(|r| r.request_id() == Some(id) && r.response().is_some())
        );
        assert!(!json!(s.records()).to_string().contains(SECRET));
        rejected(&s, id, ApprovalDecision::AllowOnce, Code::AlreadyResolved).await;
        assert!(pending(&s).is_empty());
        if scenario == "withdraw" {
            let answers = fs::read_to_string(dir.path().join("answers.jsonl")).unwrap();
            let reply: Value = serde_json::from_str(answers.trim()).unwrap();
            assert_eq!(reply["result"], json!({"outcome":{"outcome":"cancelled"}}));
        }
        s.dispose().await.unwrap();
    }
}

#[tokio::test]
async fn early_requests_and_cancellations_survive_binding_the_session_log() {
    for scenario in ["withdraw", "hold"] {
        let dir = tempfile::tempdir().unwrap();
        let s = open(dir.path(), Some(ApprovalPolicy::Host), scenario).await;
        let req = wait(&s, |r| {
            r.request().is_some() && r.request_id() == Some("early")
        })
        .await;
        if scenario == "hold" {
            assert_eq!(pending(&s)[0].request_id, "early");
            assert!(matches!(
                s.answer_approval("early", ApprovalDecision::Cancel).await,
                Answer::Answered { .. }
            ));
        } else {
            let cancel = wait(&s, |r| withdrawn(r, "early")).await;
            assert!(req.seq < cancel.seq);
        }
        rejected(
            &s,
            "early",
            ApprovalDecision::AllowOnce,
            Code::AlreadyResolved,
        )
        .await;
        assert!(pending(&s).is_empty());
        s.dispose().await.unwrap();
    }
}

#[tokio::test]
async fn a_child_withdrawal_does_not_consume_the_root_approval() {
    let dir = tempfile::tempdir().unwrap();
    let s = open(dir.path(), Some(ApprovalPolicy::Host), "").await;
    let req = start(&s, "many").await;
    let cancelled = wait(&s, |r| withdrawn(r, "child")).await;
    assert_eq!(cancelled.session_id, "sub");
    rejected(&s, "child", ApprovalDecision::Cancel, Code::AlreadyResolved).await;
    let held = pending(&s);
    assert_eq!(held.len(), 1);
    assert_eq!(held[0].request_id, req.request_id().unwrap());
    assert!(matches!(
        s.answer_approval(&held[0].request_id, ApprovalDecision::AllowOnce)
            .await,
        Answer::Answered { .. }
    ));
    wait(&s, ended).await;
    assert!(pending(&s).is_empty());
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn exit_and_disposal_withdraw_before_publishing_exit() {
    for (scenario, code) in [("exit", Code::RuntimeExited), ("dispose", Code::Disposed)] {
        let dir = tempfile::tempdir().unwrap();
        let s = open(dir.path(), Some(ApprovalPolicy::Host), "").await;
        let request = start(&s, scenario).await;
        if scenario == "dispose" {
            timeout(LIMIT, s.dispose()).await.unwrap().unwrap();
        }
        let exit = wait(&s, |r| {
            matches!(r.response(), Some(ResponseBody::Exited { .. }))
        })
        .await;
        let cancel = wait(&s, |r| withdrawn(r, "1")).await;
        assert!(request.seq < cancel.seq && cancel.seq < exit.seq);
        assert!(pending(&s).is_empty());
        rejected(&s, "1", ApprovalDecision::AllowOnce, code).await;
        s.dispose().await.unwrap();
    }
}

#[tokio::test]
async fn codebuddy_managed_policy_cannot_be_overridden_with_launch_args() {
    let dir = tempfile::tempdir().unwrap();
    let ins = installation(dir.path());
    for policy in [ApprovalPolicy::Host, ApprovalPolicy::Decline] {
        for arg in [
            "--permission-mode=bypassPermissions",
            "--permissionMode=bypassPermissions",
            "--permission-mode-before-plan",
            "--permissionModeBeforePlan=bypassPermissions",
            "--dangerously-skip-permissions",
            "--dangerouslySkipPermissions",
            "-y",
            "--subagentPermissionMode=bypassPermissions",
            "--allowedTools=Write",
            "--acpTransport=stdio",
            "--sessionId",
            "--appendSystemPromptFile",
            "-pinline",
            "-rresume",
            "--",
        ] {
            let opts = SessionOptions {
                approvals: Some(policy),
                launch_args: vec![arg.to_owned()],
                ..SessionOptions::new(dir.path())
            };
            let result = codebuddy_runtime().session(&ins, opts).await;
            if let Ok(session) = &result {
                session.dispose().await.unwrap();
            }
            assert!(
                matches!(result, Err(Error::UnsupportedOption{option,..}) if option=="launchArgs"),
                "{policy:?} {arg}"
            );
        }
    }
    assert!(!dir.path().join("args.json").exists());
}

#[tokio::test]
async fn resume_uses_the_new_policy_and_never_replays_the_previous_grant() {
    let dir = tempfile::tempdir().unwrap();
    let host = open(dir.path(), Some(ApprovalPolicy::Host), "").await;
    let req = start(&host, "normal").await;
    let answer = host
        .answer_approval(req.request_id().unwrap(), ApprovalDecision::AllowOnce)
        .await;
    assert!(matches!(answer, Answer::Answered { .. }));
    wait(&host, ended).await;
    let resume = host.id().to_owned();
    host.dispose().await.unwrap();

    let options = SessionOptions {
        approvals: Some(ApprovalPolicy::Decline),
        resume: Some(resume.clone()),
        ..SessionOptions::new(dir.path())
    };
    let resumed = timeout(
        LIMIT,
        codebuddy_runtime().session(&installation(dir.path()), options),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(resumed.id(), resume);
    assert!(!resumed.features().approvals);
    let run = timeout(LIMIT, resumed.prompt_and_wait("normal"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(run.text(), "no");
    resumed.dispose().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn racing_answers_produce_one_wire_response_and_one_record() {
    use std::sync::Arc;
    use tokio::sync::Barrier;
    let dir = tempfile::tempdir().unwrap();
    let s = open(dir.path(), Some(ApprovalPolicy::Host), "").await;
    let request = start(&s, "normal").await;
    let barrier = Arc::new(Barrier::new(8));
    let mut tasks = tokio::task::JoinSet::new();
    for i in 0..8 {
        let s = s.clone();
        let barrier = barrier.clone();
        let id = request.request_id().unwrap().to_owned();
        tasks.spawn(async move {
            barrier.wait().await;
            let decision = if i % 2 == 0 {
                ApprovalDecision::AllowOnce
            } else {
                ApprovalDecision::Cancel
            };
            s.answer_approval(&id, decision).await
        });
    }
    let mut answers = 0;
    while let Some(task) = tasks.join_next().await {
        match task.unwrap() {
            Answer::Answered { .. } => answers += 1,
            Answer::Rejected {
                code: Code::AlreadyResolved,
                ..
            } => {}
            other => panic!("unexpected reply: {other:?}"),
        }
    }
    assert_eq!(answers, 1);
    wait(&s, ended).await;
    s.dispose().await.unwrap();
    assert_eq!(
        fs::read_to_string(dir.path().join("answers.jsonl"))
            .unwrap()
            .lines()
            .count(),
        1
    );
    assert_eq!(
        s.records()
            .iter()
            .filter(|r| r.request_id() == request.request_id() && r.response().is_some())
            .count(),
        1
    );
}
#[tokio::test]
async fn grok_modes_and_session_metadata_do_not_bypass_explicit_approvals() {
    for (policy, mode, expected) in [
        (None, None, "always"),
        (Some(ApprovalPolicy::Host), Some("default"), "once"),
        (Some(ApprovalPolicy::Decline), Some("dontAsk"), "no"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let ins = node_peer::install(
            dir.path(),
            include_str!("fixtures/acp-approvals.mjs"),
            "1.0.100",
        );
        let opts = SessionOptions {
            approvals: policy,
            launch_args: vec!["--flag".into(), "value".into()],
            ..SessionOptions::new(dir.path())
        };
        let session = timeout(LIMIT, grok_runtime().session(&ins, opts))
            .await
            .unwrap()
            .unwrap();
        let read = |name: &str| {
            serde_json::from_slice::<Value>(&fs::read(dir.path().join(name)).unwrap()).unwrap()
        };
        let args = read("args.json");
        let meta = read("open.json")["_meta"].clone();
        if let Some(mode) = mode {
            assert_eq!(
                args,
                json!([
                    "--permission-mode",
                    mode,
                    "agent",
                    "--no-leader",
                    "--flag",
                    "value",
                    "stdio"
                ])
            );
            assert!(meta.get("yoloMode").is_none());
        } else {
            assert_eq!(
                args,
                json!([
                    "agent",
                    "--always-approve",
                    "--no-leader",
                    "--flag",
                    "value",
                    "stdio"
                ])
            );
            assert_eq!(meta["yoloMode"], true);
        }
        assert_eq!(
            session.features().approvals,
            policy == Some(ApprovalPolicy::Host)
        );
        let request = start(&session, "normal").await;
        if session.features().approvals {
            assert_eq!(pending(&session).len(), 1);
            assert!(matches!(
                session
                    .answer_approval(request.request_id().unwrap(), ApprovalDecision::AllowOnce)
                    .await,
                Answer::Answered { .. }
            ));
        }
        wait(&session, ended).await;
        let reply = read("answers.jsonl");
        assert_eq!(reply["result"]["outcome"]["optionId"], expected);
        assert!(pending(&session).is_empty());
        session.dispose().await.unwrap();
    }
}

#[tokio::test]
async fn grok_rejects_conflicting_launch_args_before_starting() {
    let dir = tempfile::tempdir().unwrap();
    let ins = Installation::executable(dir.path().join("must-not-spawn"), Some("1.0.100".into()));
    for policy in [ApprovalPolicy::Host, ApprovalPolicy::Decline] {
        for arg in [
            "--always-approve",
            "--yolo",
            "--permission-mode=bypassPermissions",
        ] {
            let o = SessionOptions {
                approvals: Some(policy),
                launch_args: vec![arg.into()],
                ..SessionOptions::new(dir.path())
            };
            assert!(
                matches!(grok_runtime().session(&ins,o).await,Err(Error::UnsupportedOption{option,..}) if option=="launchArgs")
            );
        }
    }
}

#[tokio::test]
async fn closed_stdout_withdraws_before_exit_and_blocks_answers_and_queued_controls() {
    let dir = tempfile::tempdir().unwrap();
    let s = open(dir.path(), Some(ApprovalPolicy::Host), "").await;
    let request = start(&s, "eof").await;
    let id = request.request_id().unwrap();
    let cancel = wait(&s, |r| withdrawn(r, id)).await;
    assert!(
        !s.records()
            .iter()
            .any(|r| matches!(r.response(), Some(ResponseBody::Exited { .. })))
    );
    let ((), queued) = timeout(LIMIT, async {
        tokio::join!(
            rejected(&s, id, ApprovalDecision::AllowOnce, Code::RuntimeExited),
            s.queue("after stdout EOF")
        )
    })
    .await
    .unwrap();
    let exit = wait(&s, |r| {
        matches!(r.response(), Some(ResponseBody::Exited { .. }))
    })
    .await;
    let queued = queued.unwrap();
    assert_eq!(queued.code, Some(RejectionCode::RuntimeExited));
    assert!(cancel.seq < exit.seq && exit.seq < queued.response.seq);
    assert_eq!(s.records().iter().filter(|r| withdrawn(r, id)).count(), 1);
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn prompt_and_compaction_results_keep_their_position_between_updates_in_one_write() {
    for compact in [false, true] {
        for mode in ["ok", "error"] {
            let dir = tempfile::tempdir().unwrap();
            let ins = node_peer::install(
                dir.path(),
                include_str!("fixtures/acp-approvals.mjs"),
                "2.4.6",
            );
            let options = SessionOptions::new(dir.path()).env("ORDER", mode);
            let s = opencode_runtime().session(&ins, options).await.unwrap();
            if compact {
                let out = s
                    .compact(CompactionOptions {
                        timeout: Some(LIMIT),
                        ..Default::default()
                    })
                    .await
                    .unwrap();
                match (mode, out) {
                    ("ok", CompactionOutcome::Unconfirmed { code, .. }) => {
                        assert_eq!(code, "observation_failed")
                    }
                    ("error", CompactionOutcome::Failed { code, .. }) => {
                        assert_eq!(code, "native_failed")
                    }
                    (_, other) => panic!("unexpected settlement: {other:?}"),
                }
            } else {
                s.prompt(format!("order-{mode}"))
                    .await
                    .unwrap()
                    .ensure_accepted()
                    .unwrap();
            }
            wait(&s, |r| matches!(&r.record, Record::Frame{body} if body.native["update"]["content"]["text"]=="after")).await;
            let frames: Vec<_> = s
                .records()
                .iter()
                .filter_map(|r| match &r.record {
                    Record::Frame { body } if body.ty == "agent_message_chunk" => Some(
                        body.native["update"]["content"]["text"]
                            .as_str()
                            .unwrap()
                            .to_owned(),
                    ),
                    Record::Frame { body } if body.ty.starts_with("session/prompt") => {
                        assert_eq!(ended(r), !compact);
                        assert_eq!(body.response_to.is_some(), compact);
                        Some(body.ty.clone())
                    }
                    _ => None,
                })
                .collect();
            let ty = if mode == "ok" {
                "session/prompt"
            } else {
                "session/prompt/error"
            };
            assert_eq!(frames, ["before", ty, "after"]);
            s.dispose().await.unwrap();
        }
    }
}
