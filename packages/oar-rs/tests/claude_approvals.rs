//! Match Claude's control protocol against a real stdio peer without a provider.
#[path = "common/node_peer.rs"]
mod node_peer;
#[path = "common/approval_support.rs"]
mod support;

use oar::{AnswerApprovalOutcome as Answer, AnswerApprovalRejectionCode as Code, *};
use serde_json::{Value, json};
use support::*;
use tokio::time::timeout;

struct Peer {
    dir: tempfile::TempDir,
    ins: Installation,
}

impl Peer {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let ins = node_peer::install(
            dir.path(),
            include_str!("fixtures/stream-approvals.mjs"),
            "2.1.274",
        );
        Self { dir, ins }
    }

    fn options(&self, policy: ApprovalPolicy, questions: bool, plan: Value) -> SessionOptions {
        SessionOptions {
            approvals: Some(policy),
            user_questions: questions.then(|| "host".into()),
            ..SessionOptions::new(self.dir.path()).env("SCENARIO", plan.to_string())
        }
    }

    async fn open(&self, policy: ApprovalPolicy, questions: bool, plan: Value) -> Session {
        let opts = self.options(policy, questions, plan);
        let s = timeout(LIMIT, claude_runtime().session(&self.ins, opts))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(s.features().approvals, policy == ApprovalPolicy::Host);
        assert_eq!(s.features().user_questions, questions);
        s
    }

    async fn run(&self, policy: ApprovalPolicy, questions: bool, plan: Value) -> Session {
        let s = self.open(policy, questions, plan).await;
        timeout(LIMIT, s.prompt("go"))
            .await
            .unwrap()
            .unwrap()
            .ensure_accepted()
            .unwrap();
        wait(
            &s,
            |r| matches!(&r.record, Record::Frame{body} if body.ty=="fixture_flushed"),
        )
        .await;
        let args = self.log()[0]["args"].as_array().unwrap().clone();
        let mode = if policy == ApprovalPolicy::Host || questions {
            "default"
        } else {
            "dontAsk"
        };
        assert!(
            args.windows(2)
                .any(|pair| pair == [json!("--permission-mode"), json!(mode)])
        );
        assert!(
            args.windows(2)
                .any(|pair| pair == [json!("--permission-prompt-tool"), json!("stdio")])
        );
        assert!(
            args.windows(3).any(|group| group
                == [
                    json!("--disallowed-tools"),
                    json!("EnterPlanMode"),
                    json!("ExitPlanMode")
                ]),
            "Claude stdio callbacks must disable interactive plan tools: {args:?}"
        );
        assert!(!args.contains(&json!("--dangerously-skip-permissions")));
        s
    }

    fn log(&self) -> Vec<Value> {
        std::fs::read_to_string(self.dir.path().join("wire.jsonl"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    fn replies(&self) -> Vec<Value> {
        self.log()
            .into_iter()
            .filter(|m| m["type"] == "control_response")
            .collect()
    }
}

fn ask(id: &str) -> Value {
    json!({"type":"control_request","request_id":id,"request":{
        "subtype":"can_use_tool","tool_name":"Bash","tool_use_id":"call",
        "input":{"command":"echo approval"},"permission_suggestions":[{"type":"addRules"}]
    }})
}

fn option(id: &str) -> ApprovalDecision {
    ApprovalDecision::Option {
        option_id: id.into(),
    }
}

fn reply(id: &str, body: Value) -> Value {
    json!({"type":"control_response","response":{"subtype":"success","request_id":id,"response":body}})
}

fn cancel(id: &str) -> Value {
    json!({"type":"control_cancel_request","request_id":id})
}

#[tokio::test]
async fn unattended_claude_declines_only_elicitation_and_records_other_requests() {
    let peer = Peer::new();
    let plan = json!({"batch":[
        ask("permission"),
        {"type":"control_request","request_id":"dialog","request":{"subtype":"request_user_dialog","message":"Choose"}},
        {"type":"control_request","request_id":"elicit","request":{"subtype":"elicitation","mode":"form"}}
    ],"replies":1});
    let opts = SessionOptions::new(peer.dir.path()).env("SCENARIO", plan.to_string());
    let s = timeout(LIMIT, claude_runtime().session(&peer.ins, opts))
        .await
        .unwrap()
        .unwrap();
    s.prompt("go").await.unwrap().ensure_accepted().unwrap();
    wait(&s, ended).await;
    let records = s.records();
    let to_app: Vec<_> = records
        .iter()
        .filter_map(|r| match &r.record {
            Record::Request {
                direction: RequestDirection::ToApp,
                id,
                ..
            } => Some(id.as_str()),
            _ => None,
        })
        .collect();
    let answered: Vec<_> = records
        .iter()
        .filter_map(|r| match r.response() {
            Some(ResponseBody::Answered { native }) => Some(native.clone()),
            _ => None,
        })
        .collect();
    s.dispose().await.unwrap();
    let expected = [reply("elicit", json!({"action":"decline"}))];
    assert_eq!(to_app, ["permission", "dialog", "elicit"]);
    assert_eq!(peer.replies(), expected);
    assert_eq!(answered, expected);
    let args = &peer.log()[0]["args"];
    for flag in ["--permission-prompt-tool", "EnterPlanMode", "ExitPlanMode"] {
        assert!(!args.as_array().unwrap().contains(&json!(flag)));
    }
}

#[tokio::test]
async fn one_time_choices_preserve_agent_path_input_and_exact_wire_response() {
    for (decision, input, expected) in [
        (
            ApprovalDecision::AllowOnce,
            Some(json!({"opaque":42})),
            json!({"behavior":"allow","updatedInput":{"opaque":42}}),
        ),
        (
            option("allow"),
            Some(json!("scalar")),
            json!({"behavior":"allow","updatedInput":{}}),
        ),
        (
            ApprovalDecision::AllowOnce,
            None,
            json!({"behavior":"allow","updatedInput":{}}),
        ),
        (
            ApprovalDecision::Reject {
                reason: Some("host denied".into()),
            },
            None,
            json!({"behavior":"deny","message":"host denied"}),
        ),
        (
            option("deny"),
            None,
            json!({"behavior":"deny","message":"The host rejected this permission request."}),
        ),
    ] {
        let peer = Peer::new();
        let mut request = ask("child");
        request["parent_tool_use_id"] = json!("agent");
        request["request"]["description"] = json!("Run the command");
        if let Some(input) = &input {
            request["request"]["input"] = input.clone();
        } else {
            request["request"].as_object_mut().unwrap().remove("input");
        }
        let prompt = approval_of("can_use_tool", &request).unwrap();
        assert_eq!(prompt.action.input, input);
        assert_eq!(prompt.action.title.as_deref(), Some("Run the command"));
        assert_eq!(prompt.action.tool_name.as_deref(), Some("Bash"));
        assert_eq!(prompt.action.tool_call_id.as_deref(), Some("call"));
        assert_eq!(
            json!(prompt.options),
            json!([{"optionId":"allow","kind":"allow"},{"optionId":"deny","kind":"deny"}])
        );

        let plan = json!({"batch":[request],"replies":1,"after":[cancel("child")]});
        let s = peer.run(ApprovalPolicy::Host, false, plan).await;
        assert_eq!(pending(&s)[0].agent_path, ["agent"]);
        rejected(&s, "other", option("allow"), Code::UnknownRequest).await;
        rejected(&s, "child", ApprovalDecision::Cancel, Code::Unsupported).await;
        rejected(&s, "child", option("allow_always"), Code::Unsupported).await;
        assert!(peer.replies().is_empty());
        let Answer::Answered { seq, response, .. } = s.answer_approval("child", decision).await
        else {
            panic!("not answered")
        };
        assert_eq!(seq, response.seq);
        assert_eq!(response.agent_path, ["agent"]);
        let expected = reply("child", expected);
        assert!(
            matches!(response.response(),Some(ResponseBody::Answered{native}) if native==&expected)
        );
        wait(&s, ended).await;
        assert_eq!(peer.replies(), [expected]);
        rejected(&s, "child", option("deny"), Code::AlreadyResolved).await;
        assert!(!s.records().iter().any(|r| withdrawn(r, "child")));
        assert!(pending(&s).is_empty());
        s.dispose().await.unwrap();
    }
}
#[tokio::test]
async fn subscriber_can_answer_immediately_but_concurrent_decisions_only_reply_once() {
    let peer = Peer::new();
    let plan = json!({"batch":[ask("now")],"replies":1});
    let s = peer.open(ApprovalPolicy::Host, false, plan).await;
    let mut rx = s.raw_events(None).unwrap();
    let observer = async {
        while let Some(r) = rx.recv().await {
            if matches!(&r.record,Record::Request{direction:RequestDirection::ToApp,id,..} if id=="now")
            {
                let (a, b) = tokio::join!(
                    s.answer_approval("now", option("deny")),
                    s.answer_approval("now", option("allow"))
                );
                assert!(matches!(
                    (a, b),
                    (
                        Answer::Answered { .. },
                        Answer::Rejected {
                            code: Code::AlreadyResolved,
                            ..
                        }
                    ) | (
                        Answer::Rejected {
                            code: Code::AlreadyResolved,
                            ..
                        },
                        Answer::Answered { .. }
                    )
                ));
                return;
            }
        }
        panic!("stream ended before the request");
    };
    let (out, ()) = tokio::join!(s.prompt("go"), async {
        timeout(LIMIT, observer).await.unwrap()
    });
    out.unwrap().ensure_accepted().unwrap();
    wait(&s, ended).await;
    s.dispose().await.unwrap();
    assert_eq!(peer.replies().len(), 1);
}

#[tokio::test]
async fn withdrawal_and_root_turn_completion_retire_only_unanswered_requests() {
    let peer = Peer::new();
    let plan = json!({"batch":[cancel("unseen"),ask("withdraw"),cancel("withdraw"),cancel("withdraw"),ask("turn")],"replies":0});
    let s = peer.run(ApprovalPolicy::Host, false, plan).await;
    wait(&s, ended).await;
    // Preserve each native cancellation just as offline projection does.
    // Only the remaining approval gets a synthetic withdrawal at turn end.
    let records = s.records();
    let withdrawn_ids: Vec<_> = records
        .iter()
        .flat_map(|r| r.events())
        .filter_map(|e| match e {
            EventBody::AppRequestCancelled { request_id } => Some(request_id.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(withdrawn_ids, ["unseen", "withdraw", "withdraw", "turn"]);
    for id in ["withdraw", "turn"] {
        rejected(&s, id, option("allow"), Code::AlreadyResolved).await;
    }
    assert!(pending(&s).is_empty());
    assert!(peer.replies().is_empty());
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn decline_is_automatic_and_questions_are_a_separate_channel() {
    for (policy, questions) in [
        (ApprovalPolicy::Decline, false),
        (ApprovalPolicy::Decline, true),
        (ApprovalPolicy::Host, true),
    ] {
        let peer = Peer::new();
        let mut batch = vec![ask("tool")];
        if questions {
            let mut q = ask("question");
            q["request"]["tool_name"] = json!("AskUserQuestion");
            q["request"]["input"] = json!({"questions":[{"question":"Which color?","header":"Color","options":[{"label":"Red","description":"r"}],"multiSelect":false}]});
            assert!(approval_of("can_use_tool", &q).is_none());
            batch.push(q);
        }
        let plan = json!({"batch":batch,"replies":batch.len(),"after":[cancel("tool"),cancel("question")]});
        let s = peer.run(policy, questions, plan).await;
        if policy == ApprovalPolicy::Host {
            assert!(matches!(
                s.answer_question("tool", UserQuestionAnswer::Declined { reason: None })
                    .await,
                AnswerQuestionOutcome::Rejected { code, .. } if code == "unknown_request"
            ));
            assert!(matches!(
                s.answer_approval("tool", option("deny")).await,
                Answer::Answered { .. }
            ));
        } else {
            rejected(&s, "tool", option("allow"), Code::Unsupported).await;
        }
        if questions {
            assert_eq!(pending(&s).len(), 1);
            assert_eq!(pending(&s)[0].request_id, "question");
            rejected(
                &s,
                "question",
                option("allow"),
                if policy == ApprovalPolicy::Host {
                    Code::UnknownRequest
                } else {
                    Code::Unsupported
                },
            )
            .await;
            assert!(matches!(
                s.answer_question(
                    "question",
                    UserQuestionAnswer::Declined {
                        reason: Some("Skip this choice".into())
                    }
                )
                .await,
                AnswerQuestionOutcome::Answered { .. }
            ));
        }
        wait(&s, ended).await;
        assert!(pending(&s).is_empty());
        assert!(!s.records().iter().any(|r| withdrawn(r, "tool")));
        assert_eq!(
            s.records().iter().any(|r| withdrawn(r, "question")),
            !questions
        );
        let replies = peer.replies();
        let tool = replies
            .iter()
            .find(|m| m["response"]["request_id"] == "tool")
            .unwrap();
        assert_eq!(tool["response"]["response"]["behavior"], "deny");
        if questions {
            assert!(
                replies
                    .iter()
                    .any(|r| r["response"]["request_id"] == "question"
                        && r["response"]["response"]["message"] == "Skip this choice")
            );
        }
        assert_eq!(replies.len(), batch.len());
        s.dispose().await.unwrap();
    }
}

#[tokio::test]
async fn exit_and_disposal_reject_late_approvals_without_writing() {
    for exit in [false, true] {
        let peer = Peer::new();
        let s = peer
            .run(
                ApprovalPolicy::Host,
                false,
                json!({"batch":[ask("lost")],"exit":exit}),
            )
            .await;
        let code = if exit {
            wait(&s, |r| {
                matches!(r.response(), Some(ResponseBody::Exited { .. }))
            })
            .await;
            Code::RuntimeExited
        } else {
            s.dispose().await.unwrap();
            Code::Disposed
        };
        rejected(&s, "lost", option("allow"), code).await;
        s.dispose().await.unwrap();
        assert!(peer.replies().is_empty());
    }
}

#[tokio::test]
async fn unverified_versions_and_managed_flag_overrides_fail_before_spawn() {
    let peer = Peer::new();
    for policy in [ApprovalPolicy::Host, ApprovalPolicy::Decline] {
        for version in [None, Some("2.1.273".to_string())] {
            let ins = Installation::executable(peer.ins.command().unwrap(), version);
            let opts = peer.options(policy, false, json!({}));
            let error = claude_runtime().session(&ins, opts).await.err().unwrap();
            assert!(
                matches!(&error,Error::UnsupportedOption{option,..} if option=="approvals"),
                "{error}"
            );
        }
        for flag in [
            "--dangerously-skip-permissions",
            "--permission-mode=acceptEdits",
            "--permission-prompts=none",
            "--permission-prompt-tool=other",
        ] {
            let mut opts = peer.options(policy, false, json!({}));
            opts.launch_args = vec![flag.to_string()];
            let result = claude_runtime().session(&peer.ins, opts).await;
            assert!(
                matches!(result, Err(Error::UnsupportedOption { .. })),
                "{flag}"
            );
        }
    }
    assert!(!peer.dir.path().join("wire.jsonl").exists());
}

#[tokio::test]
async fn stream_json_question_ids_must_be_strings() {
    let peer = Peer::new();
    let malformed = json!({"type":"control_request","request_id":42,"request":{
        "subtype":"can_use_tool","tool_name":"AskUserQuestion",
        "input":{"questions":[{"question":"Which color?","options":[{"label":"Red"}],"multiSelect":false}]}
    }});
    let s = peer
        .run(
            ApprovalPolicy::Host,
            true,
            json!({"batch":[malformed],"replies":0}),
        )
        .await;
    assert!(matches!(
        s.answer_question("42", UserQuestionAnswer::Declined { reason: None })
            .await,
        AnswerQuestionOutcome::Rejected { code, .. } if code == "unknown_request"
    ));
    wait(&s, ended).await;
    s.dispose().await.unwrap();
}
