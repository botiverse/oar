//! Real stdio, synthetic app-server messages and no external credentials.
#[path = "common/node_peer.rs"]
mod node_peer;
#[path = "common/approval_support.rs"]
mod support;
use oar::{AnswerApprovalOutcome as Answer, AnswerApprovalRejectionCode as Code, *};
use serde_json::{Value, json};
use std::fs;
use support::*;
use tokio::time::timeout;

const COMMAND: &str = "item/commandExecution/requestApproval";
const FILE: &str = "item/fileChange/requestApproval";
const PERMISSIONS: &str = "item/permissions/requestApproval";
const SECRET: &str = "oar-codex-synthetic-key";

struct Peer {
    dir: tempfile::TempDir,
    ins: Installation,
}
impl Peer {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let ins = node_peer::install(
            dir.path(),
            include_str!("fixtures/codex-approvals.mjs"),
            "0.177.4",
        );
        Self { dir, ins }
    }
    fn options(&self, policy: Option<ApprovalPolicy>) -> SessionOptions {
        SessionOptions {
            approvals: policy,
            ..SessionOptions::new(self.dir.path())
                .env("OPENAI_API_KEY", SECRET)
                .env("OAR_CODEX_SANDBOX", "danger-full-access")
                .env("READBACK", "{}")
                .env("SCENARIO", "{}")
        }
    }
    async fn open(&self, options: SessionOptions) -> Result<Session> {
        timeout(LIMIT, codex_runtime().session(&self.ins, options))
            .await
            .unwrap()
    }
    async fn run(&self, policy: Option<ApprovalPolicy>, plan: Value) -> Session {
        let mut opts = self.options(policy).env("SCENARIO", plan.to_string());
        opts.user_questions = Some("host".into());
        let session = self.open(opts).await.unwrap();
        assert_eq!(
            session.features().approvals,
            policy == Some(ApprovalPolicy::Host)
        );
        timeout(LIMIT, session.prompt("check"))
            .await
            .unwrap()
            .unwrap()
            .ensure_accepted()
            .unwrap();
        wait(
            &session,
            |r| matches!(&r.record,Record::Frame{body} if body.ty=="fixture/flushed"),
        )
        .await;
        session
    }
    async fn host(&self, batch: Value, replies: usize) -> Session {
        self.run(
            Some(ApprovalPolicy::Host),
            json!({"batch":batch,"replies":replies}),
        )
        .await
    }
    fn wire(&self) -> Vec<Value> {
        fs::read_to_string(self.dir.path().join("wire.jsonl"))
            .unwrap()
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect()
    }
    fn replies(&self) -> Vec<Value> {
        self.wire()
            .into_iter()
            .filter(|m| m.get("result").is_some() || m.get("error").is_some())
            .collect()
    }
}

fn ask(id: impl Into<Value>, method: &str, params: Value) -> Value {
    json!({"id":id.into(),"method":method,"params":params})
}
fn option(id: &str) -> ApprovalDecision {
    ApprovalDecision::Option {
        option_id: id.into(),
    }
}
fn deny() -> ApprovalDecision {
    ApprovalDecision::Reject {
        reason: Some("do not forward".into()),
    }
}

#[tokio::test]
async fn explicit_policy_takes_precedence_on_start_resume_and_fork() {
    for policy in [ApprovalPolicy::Host, ApprovalPolicy::Decline] {
        for method in ["thread/start", "thread/resume", "thread/fork"] {
            for (env, mode) in [
                ("read-only", "read-only"),
                ("danger-full-access", "workspace-write"),
                ("inherit", "workspace-write"),
            ] {
                let peer = Peer::new();
                let mut opts = peer.options(Some(policy)).env("OAR_CODEX_SANDBOX", env);
                opts.native_permissions = Some("inherit".into());
                if method != "thread/start" {
                    opts.resume = Some("saved".into())
                }
                if method == "thread/fork" {
                    opts.fork = Some(SessionFork::default())
                }
                let s = peer.open(opts).await.unwrap();
                let wire = peer.wire();
                let managed = json!(format!("sandbox_mode={}", json!(mode)));
                assert!(wire[0]["args"].as_array().unwrap().contains(&managed));
                let params = &wire.iter().find(|m| m["method"] == method).unwrap()["params"];
                assert_eq!(params["approvalPolicy"], "on-request");
                assert_eq!(params["approvalsReviewer"], "user");
                if method == "thread/start" {
                    assert!(params.get("sandbox").is_none())
                } else {
                    assert_eq!(params["sandbox"], mode)
                }
                assert_eq!(s.features().approvals, policy == ApprovalPolicy::Host);
                s.dispose().await.unwrap();
            }
        }
    }
}

#[tokio::test]
async fn partial_or_conflicting_readback_refuses_open_unless_the_host_set_the_sandbox() {
    let ok = json!({"approvalPolicy":"on-request","approvalsReviewer":"user","sandbox":{"type":"workspaceWrite"}});
    let danger = json!({"approvalPolicy":"on-request","approvalsReviewer":"user","sandbox":{"type":"dangerFullAccess"}});
    for (body, allowed, custom) in [
        (ok, true, false),
        (json!({"approvalPolicy":"on-request"}), false, false),
        (json!({"approvalsReviewer":"user"}), false, false),
        (
            json!({"approvalPolicy":"on-request","approvalsReviewer":"auto_review"}),
            false,
            false,
        ),
        (
            json!({"approvalPolicy":"never","approvalsReviewer":"user"}),
            false,
            false,
        ),
        (json!({"sandbox":null}), false, false),
        (danger.clone(), false, false),
        (danger, true, true),
    ] {
        let peer = Peer::new();
        let mut opts = peer
            .options(Some(ApprovalPolicy::Host))
            .resume("saved")
            .env("READBACK", body.to_string());
        if custom {
            opts.launch_args = vec!["-c".into(), r#"sandbox_mode="danger-full-access""#.into()]
        }
        let result = peer.open(opts).await;
        if allowed {
            result.unwrap().dispose().await.unwrap();
            let wire = peer.wire();
            let params = &wire
                .iter()
                .find(|m| m["method"] == "thread/resume")
                .unwrap()["params"];
            assert_eq!(params.get("sandbox").is_none(), custom);
        } else {
            assert!(
                matches!(result, Err(Error::UnsupportedOption{option,reason}) if option=="approvals" && reason.contains("did not confirm"))
            );
        }
    }
}

#[tokio::test]
async fn invalid_choices_stay_pending_and_success_records_one_native_reply() {
    let cases = [
        (
            COMMAND,
            json!({}),
            ApprovalDecision::AllowOnce,
            json!({"decision":"accept"}),
        ),
        (
            COMMAND,
            json!({"availableDecisions":["accept","cancel"]}),
            deny(),
            json!({"decision":"decline"}),
        ),
        (
            COMMAND,
            json!({"availableDecisions":["custom",{},"custom"]}),
            option("custom"),
            json!({"decision":"custom"}),
        ),
        (
            FILE,
            json!({}),
            ApprovalDecision::Cancel,
            json!({"decision":"cancel"}),
        ),
        (
            FILE,
            json!({"availableDecisions":[]}),
            option("acceptForSession"),
            json!({"decision":"acceptForSession"}),
        ),
        (
            PERMISSIONS,
            json!({"permissions":{"network":{"enabled":true},"fileSystem":{"read":["/work"]},"unexpected":true}}),
            ApprovalDecision::AllowOnce,
            json!({"permissions":{"network":{"enabled":true},"fileSystem":{"read":["/work"]}},"scope":"turn"}),
        ),
        (
            PERMISSIONS,
            json!({"permissions":{"network":null}}),
            ApprovalDecision::AllowOnce,
            json!({"permissions":{},"scope":"turn"}),
        ),
        (
            PERMISSIONS,
            json!({"permissions":{"network":true}}),
            deny(),
            json!({"permissions":{},"scope":"turn"}),
        ),
        (
            PERMISSIONS,
            json!({}),
            ApprovalDecision::Cancel,
            json!({"permissions":{},"scope":"turn"}),
        ),
    ];
    for (method, mut params, decision, result) in cases {
        let peer = Peer::new();
        params["threadId"] = "child".into();
        params["turnId"] = "child-turn".into();
        params["reason"] = SECRET.into();
        let s = peer.host(json!([ask(0, method, params)]), 1).await;
        let request = wait(&s, |r| r.request_id() == Some("0")).await;
        assert_eq!(request.session_id, "child");
        assert_eq!(request.span_id.as_deref(), Some("child-turn"));
        assert!(!json!(request).to_string().contains(SECRET));
        rejected(&s, "bad", ApprovalDecision::Cancel, Code::UnknownRequest).await;
        rejected(&s, "0", option("unavailable"), Code::Unsupported).await;
        rejected(&s, "0", option(" "), Code::Unsupported).await;
        assert_eq!(pending(&s)[0].session_id, "child");
        assert!(peer.replies().is_empty());
        let Answer::Answered {
            request_id,
            seq,
            response,
        } = s.answer_approval("0", decision).await
        else {
            panic!("request not answered")
        };
        assert_eq!(request_id, "0");
        assert_eq!(seq, response.seq);
        assert_eq!(response.session_id, "child");
        assert!(response.span_id.is_none());
        assert!(
            matches!(response.response(),Some(ResponseBody::Answered{native}) if *native==json!({"result":result}))
        );
        let end = wait(&s, ended).await;
        assert!(request.seq < seq && seq < end.seq);
        assert_eq!(peer.replies(), [json!({"id":0,"result":result})]);
        assert!(!s.records().iter().any(|r| withdrawn(r, "0")));
        assert!(pending(&s).is_empty());
        rejected(&s, "0", ApprovalDecision::AllowOnce, Code::AlreadyResolved).await;
        s.dispose().await.unwrap();
    }
}
#[tokio::test]
async fn unoffered_grants_cannot_be_selected_and_a_race_settles_once() {
    let peer = Peer::new();
    let s = peer
        .host(
            json!([ask(
                "07",
                COMMAND,
                json!({"availableDecisions":[{"amendment":{}},"decline"]})
            )]),
            1,
        )
        .await;
    for decision in [
        ApprovalDecision::AllowOnce,
        ApprovalDecision::Cancel,
        option("acceptForSession"),
        option("accept"),
    ] {
        rejected(&s, "07", decision, Code::Unsupported).await;
    }
    assert!(peer.replies().is_empty());
    let (a, b) = tokio::join!(
        s.answer_approval("07", deny()),
        s.answer_approval("07", option("decline"))
    );
    let answers = [a, b];
    assert_eq!(
        answers
            .iter()
            .filter(|v| matches!(v, Answer::Answered { .. }))
            .count(),
        1
    );
    assert_eq!(
        answers
            .iter()
            .filter(|v| matches!(
                v,
                Answer::Rejected {
                    code: Code::AlreadyResolved,
                    ..
                }
            ))
            .count(),
        1
    );
    wait(&s, ended).await;
    s.dispose().await.unwrap();
    assert_eq!(
        peer.replies(),
        [json!({"id":"07","result":{"decision":"decline"}})]
    );
}

#[tokio::test]
async fn turn_end_and_server_resolution_cancel_only_their_own_pending_requests() {
    let peer = Peer::new();
    let batch = json!([
        ask(1,COMMAND,json!({"threadId":"root","turnId":"t"})),
        ask(2,FILE,json!({"threadId":"child","turnId":"t"})),
        ask(3,PERMISSIONS,json!({"threadId":"child","turnId":"other"})),
        ask("four",FILE,json!({"turnId":"t"})),
        ask(5,COMMAND,json!({"threadId":"child"})),
        {"method":"turn/completed","params":{"threadId":"child","turnId":"other","turn":{"id":"t","status":"interrupted"}}},
        {"method":"serverRequest/resolved","params":{"requestId":2}},
        {"method":"serverRequest/resolved","params":{"requestId":"four"}},
        {"method":"serverRequest/resolved","params":{"requestId":"four"}},
        {"method":"turn/completed","params":{"threadId":"child","turnId":"other"}},
        {"method":"turn/completed","params":{"threadId":"child"}},
        {"method":"serverRequest/resolved","params":{"requestId":false}},
    ]);
    let s = peer.host(batch, 2).await;
    for (id, ty) in [
        ("2", "turn/completed"),
        ("3", "turn/completed"),
        ("four", "serverRequest/resolved"),
    ] {
        let records = s.records();
        let cancels: Vec<_> = records.iter().filter(|r| withdrawn(r, id)).collect();
        assert_eq!(cancels.len(), 1);
        assert!(matches!(&cancels[0].record,Record::Frame{body} if body.ty==ty));
        rejected(&s, id, ApprovalDecision::Cancel, Code::AlreadyResolved).await;
    }
    assert!(peer.replies().is_empty());
    assert_eq!(
        pending(&s)
            .iter()
            .map(|p| p.request_id.as_str())
            .collect::<Vec<_>>(),
        ["1", "5"]
    );
    for id in ["1", "5"] {
        assert!(matches!(
            s.answer_approval(id, deny()).await,
            Answer::Answered { .. }
        ));
    }
    wait(&s, |r| r.is_root(s.id()) && ended(r)).await;
    assert!(pending(&s).is_empty());
    s.dispose().await.unwrap();
    assert_eq!(peer.replies().len(), 2);
}

#[tokio::test]
async fn unattended_replies_and_legacy_refusals_have_no_host_control() {
    for policy in [None, Some(ApprovalPolicy::Decline)] {
        let peer = Peer::new();
        let s=peer.run(policy,json!({"batch":[ask(1,COMMAND,json!({})),ask("2",FILE,json!({})),ask(3,PERMISSIONS,json!({})),ask(4,"applyPatchApproval",json!({}))],"replies":4})).await;
        wait(&s, ended).await;
        assert_eq!(
            peer.replies(),
            [
                json!({"id":1,"result":{"decision":"decline"}}),
                json!({"id":"2","result":{"decision":"decline"}}),
                json!({"id":3,"result":{"permissions":{}}}),
                json!({"id":4,"result":{"decision":"denied"}})
            ]
        );
        if policy.is_none() {
            let wire = peer.wire();
            assert!(wire[0].to_string().contains("danger-full-access"));
            assert!(
                wire.iter()
                    .any(|m| m["method"] == "thread/start"
                        && m["params"]["approvalPolicy"] == "never")
            );
        }
        rejected(&s, "1", ApprovalDecision::AllowOnce, Code::Unsupported).await;
        assert!(pending(&s).is_empty());
        s.dispose().await.unwrap();
    }
}

#[tokio::test]
async fn questions_and_legacy_requests_cannot_consume_a_v2_approval() {
    let peer = Peer::new();
    let s = peer
        .host(
            json!([
                ask(1, COMMAND, json!({})),
                ask(
                    2,
                    "item/tool/requestUserInput",
                    json!({"questions":[{"id":"q","question":"Which?"}]})
                ),
                ask(3, "execCommandApproval", json!({}))
            ]),
            3,
        )
        .await;
    assert_eq!(pending(&s).len(), 2);
    rejected(&s, "2", ApprovalDecision::AllowOnce, Code::UnknownRequest).await;
    assert!(matches!(
        s.answer_question("1", UserQuestionAnswer::Declined { reason: None }).await,
        AnswerQuestionOutcome::Rejected { code, .. } if code == "unknown_request"
    ));
    assert!(matches!(
        s.answer_question("2", UserQuestionAnswer::Declined { reason: None })
            .await,
        AnswerQuestionOutcome::Answered { .. }
    ));
    assert_eq!(pending(&s)[0].request_id, "1");
    assert!(matches!(
        s.answer_approval("1", ApprovalDecision::Cancel).await,
        Answer::Answered { .. }
    ));
    wait(&s, ended).await;
    assert_eq!(
        peer.replies()[0],
        json!({"id":3,"result":{"decision":"denied"}})
    );
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn disconnect_and_dispose_do_not_send_an_approval() {
    for exit in [false, true] {
        let peer = Peer::new();
        let s = peer
            .run(
                Some(ApprovalPolicy::Host),
                json!({"batch":[ask(1,COMMAND,json!({}))],"exit":exit}),
            )
            .await;
        let code = if exit {
            wait(&s, |r| {
                matches!(r.response(), Some(ResponseBody::Exited { .. }))
            })
            .await;
            Code::RuntimeExited
        } else {
            let closing = s.clone();
            let task = tokio::spawn(async move { closing.dispose().await });
            wait(&s, |r| matches!(r.request(), Some(RequestBody::Dispose))).await;
            rejected(&s, "1", ApprovalDecision::AllowOnce, Code::Disposed).await;
            task.await.unwrap().unwrap();
            Code::Disposed
        };
        rejected(&s, "1", deny(), code).await;
        assert!(peer.replies().is_empty());
        s.dispose().await.unwrap();
    }
}

async fn interactive(peer: &Peer) -> Session {
    let plan = json!({"replies":2,"batch":[
        ask(7, COMMAND, json!({})),
        ask("ask", "item/tool/requestUserInput", json!({"questions":[{"id":"q","question":"Which?"}]}))
    ]});
    let mut opts = peer
        .options(Some(ApprovalPolicy::Host))
        .env("SCENARIO", plan.to_string());
    opts.user_questions = Some("host".into());
    peer.open(opts).await.unwrap()
}

/// A host reading from the live stream can answer before the next frame.
/// Both requests must already be registered when the reader sees them.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_observer_can_answer_approvals_and_questions_immediately() {
    let peer = Peer::new();
    let s = interactive(&peer).await;
    let mut events = s.raw_events(None).unwrap();
    let observer = async {
        let mut answers = 0;
        while let Some(r) = events.recv().await {
            if ended(&r) {
                return answers;
            }
            if !matches!(r.request(), Some(RequestBody::Native { .. })) {
                continue;
            }
            let id = r.request_id().unwrap();
            match id {
                "7" => assert!(matches!(
                    s.answer_approval(id, ApprovalDecision::Cancel).await,
                    Answer::Answered { .. }
                )),
                "ask" => assert!(matches!(
                    s.answer_question(id, UserQuestionAnswer::Declined { reason: None })
                        .await,
                    AnswerQuestionOutcome::Answered { .. }
                )),
                _ => panic!("unexpected request {id}"),
            }
            answers += 1;
        }
        panic!("runtime exited before completing the turn");
    };
    let (prompt, count) = timeout(LIMIT, async { tokio::join!(s.prompt("check"), observer) })
        .await
        .unwrap();
    prompt.unwrap().ensure_accepted().unwrap();
    assert_eq!(count, 2);
    assert_eq!(peer.replies().len(), 2);
    assert!(pending(&s).is_empty());
    let records = s.records();
    let answered = records
        .iter()
        .find(|r| {
            r.request_id() == Some("ask")
                && matches!(r.response(), Some(ResponseBody::Answered { .. }))
        })
        .unwrap();
    let resolved = records
        .iter()
        .find(|r| {
            matches!(&r.record, Record::Frame { body }
        if body.ty == "serverRequest/resolved" && body.native["requestId"] == "ask")
        })
        .unwrap();
    assert!(answered.seq < resolved.seq);
    assert!(!records.iter().any(|r| withdrawn(r, "ask")));
    assert!(matches!(
        s.answer_question("ask", UserQuestionAnswer::Declined { reason: None }).await,
        AnswerQuestionOutcome::Rejected { code, .. } if code == "already_resolved"
    ));
    s.dispose().await.unwrap();
}

// The callback runs on the publisher's stack. A channel consumer or a spawned
// task would miss a non-reentrant lock held by the publisher.
#[test]
fn synchronous_subscriber_can_answer_approvals_and_questions_in_place() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let peer = Peer::new();
    let s = runtime.block_on(interactive(&peer));
    let host = s.clone();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let _sub = s
        .subscribe(None, move |r| {
            if !matches!(r.request(), Some(RequestBody::Native { .. })) {
                return;
            }
            let id = r.request_id().unwrap();
            let accepted = tokio::task::block_in_place(|| {
                tokio::runtime::Handle::current().block_on(async {
                    match id {
                        "7" => matches!(
                            host.answer_approval(id, ApprovalDecision::Cancel).await,
                            Answer::Answered { .. }
                        ),
                        "ask" => matches!(
                            host.answer_question(id, UserQuestionAnswer::Declined { reason: None })
                                .await,
                            AnswerQuestionOutcome::Answered { .. }
                        ),
                        _ => false,
                    }
                })
            });
            let _ = tx.send((id.to_owned(), accepted));
        })
        .unwrap();
    let answers = runtime.block_on(async {
        timeout(LIMIT, async {
            s.prompt("check").await.unwrap().ensure_accepted().unwrap();
            [rx.recv().await, rx.recv().await]
        })
        .await
    });
    if answers.is_err() {
        // A deadlocked blocking callback cannot be joined during runtime drop.
        runtime.shutdown_background();
        panic!("synchronous subscriber blocked while answering a live request");
    }
    assert_eq!(
        answers.unwrap(),
        [Some(("7".into(), true)), Some(("ask".into(), true))]
    );
    runtime.block_on(wait(&s, ended));
    assert_eq!(peer.replies().len(), 2);
    assert!(pending(&s).is_empty());
    runtime.block_on(s.dispose()).unwrap();
}
