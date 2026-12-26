//! Qwen Code's stream-json transport shares one-time decisions with Claude.
#[path = "common/node_peer.rs"]
mod node_peer;
#[path = "common/approval_support.rs"]
mod support;

use oar::{AnswerApprovalOutcome as Answer, AnswerApprovalRejectionCode as Code, *};
use serde_json::{Value, json};
use support::*;
use tokio::time::timeout;

struct Peer(tempfile::TempDir);

impl Peer {
    async fn start(
        policy: Option<ApprovalPolicy>,
        batch: Value,
        replies: usize,
    ) -> (Self, Session) {
        let dir = tempfile::tempdir().unwrap();
        let ins = node_peer::install(
            dir.path(),
            include_str!("fixtures/stream-approvals.mjs"),
            "0.26.0",
        );
        let scenario = json!({"batch":batch,"replies":replies});
        let mut options = SessionOptions::new(dir.path())
            .env("QWEN_HOME", dir.path().to_string_lossy())
            .env(
                "QWEN_CODE_SYSTEM_SETTINGS_PATH",
                dir.path().join("managed.json").to_string_lossy(),
            )
            .env(
                "QWEN_CODE_SYSTEM_DEFAULTS_PATH",
                dir.path().join("defaults.json").to_string_lossy(),
            )
            .env("SCENARIO", scenario.to_string());
        options.approvals = policy;
        if policy.is_none() {
            options
                .launch_args
                .push("--allowedTools=mcp__echo__echo".into());
        }
        let s = timeout(LIMIT, qwen_runtime().session(&ins, options))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(s.features().approvals, policy == Some(ApprovalPolicy::Host));
        assert!(!s.features().user_questions);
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
        let peer = Self(dir);
        let log = peer.log();
        let args = log[0]["args"].as_array().unwrap();
        let mode = if policy.is_some() { "default" } else { "yolo" };
        assert!(
            args.windows(2)
                .any(|pair| pair == [json!("--approval-mode"), json!(mode)])
        );
        assert_eq!(
            args.contains(&json!("--allowedTools=mcp__echo__echo")),
            policy.is_none()
        );
        assert!(!args.contains(&json!("--permission-prompt-tool")));
        assert!(!args.contains(&json!("EnterPlanMode")));
        assert!(!args.contains(&json!("ExitPlanMode")));
        (peer, s)
    }

    fn log(&self) -> Vec<Value> {
        std::fs::read_to_string(self.0.path().join("wire.jsonl"))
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

fn ask(id: &str, input: Option<Value>) -> Value {
    let mut request =
        json!({"subtype":"can_use_tool","tool_name":"mcp__echo__echo","tool_use_id":"native-id"});
    if let Some(value) = input {
        request["input"] = value;
    }
    json!({"type":"control_request","request_id":id,"request":request})
}
fn reply(id: &str, body: Value) -> Value {
    json!({"type":"control_response","response":{"subtype":"success","request_id":id,"response":body}})
}

#[tokio::test]
async fn host_holds_and_answers_once_with_native_object_input_or_denial() {
    let batch = json!([
        ask("allow", Some(json!({"text":"native-probe"}))),
        ask("scalar", Some(json!("ignored"))),
        ask("missing", None),
        ask("reject", None),
    ]);
    let (peer, s) = Peer::start(Some(ApprovalPolicy::Host), batch, 4).await;
    assert_eq!(pending(&s).len(), 4);
    rejected(&s, "reject", ApprovalDecision::Cancel, Code::Unsupported).await;
    rejected(
        &s,
        "allow",
        ApprovalDecision::Option {
            option_id: "always".into(),
        },
        Code::Unsupported,
    )
    .await;
    assert!(peer.replies().is_empty());

    let mut expected = vec![];
    for (id, choice, body) in [
        (
            "allow",
            ApprovalDecision::AllowOnce,
            json!({"behavior":"allow","updatedInput":{"text":"native-probe"}}),
        ),
        (
            "scalar",
            ApprovalDecision::Option {
                option_id: "allow".into(),
            },
            json!({"behavior":"allow","updatedInput":{}}),
        ),
        (
            "missing",
            ApprovalDecision::AllowOnce,
            json!({"behavior":"allow","updatedInput":{}}),
        ),
        (
            "reject",
            ApprovalDecision::Reject {
                reason: Some("host denied".into()),
            },
            json!({"behavior":"deny","message":"host denied"}),
        ),
    ] {
        let Answer::Answered { response, .. } = s.answer_approval(id, choice).await else {
            panic!("unanswered {id}")
        };
        let actual = reply(id, body);
        assert!(
            matches!(response.response(), Some(ResponseBody::Answered{native}) if native == &actual)
        );
        expected.push(actual);
        rejected(&s, id, ApprovalDecision::AllowOnce, Code::AlreadyResolved).await;
    }
    wait(&s, ended).await;
    assert!(pending(&s).is_empty());
    s.dispose().await.unwrap();
    let replies = peer.replies();
    assert_eq!(replies.len(), expected.len());
    assert!(expected.iter().all(|m| replies.contains(m)), "{replies:?}");
}

#[tokio::test]
async fn host_never_auto_allows_an_unroutable_permission_request() {
    let mut malformed = ask("id", Some(json!({"text":"test"})));
    malformed["request_id"] = json!(42);
    let (peer, s) = Peer::start(Some(ApprovalPolicy::Host), json!([malformed]), 1).await;
    wait(&s, ended).await;
    s.dispose().await.unwrap();
    let replies = peer.replies();
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0]["response"]["request_id"], 42);
    assert_eq!(replies[0]["response"]["response"]["behavior"], "deny");
}

#[tokio::test]
async fn withdrawal_and_root_result_retire_unanswered_permissions() {
    let plan = json!([ask("withdraw",None), {"type":"control_cancel_request","request_id":"withdraw"},ask("turn",None)]);
    let (peer, s) = Peer::start(Some(ApprovalPolicy::Host), plan, 0).await;
    wait(&s, ended).await;
    for id in ["withdraw", "turn"] {
        assert_eq!(s.records().iter().filter(|r| withdrawn(r, id)).count(), 1);
        rejected(&s, id, ApprovalDecision::AllowOnce, Code::AlreadyResolved).await;
    }
    assert!(pending(&s).is_empty());
    s.dispose().await.unwrap();
    assert!(peer.replies().is_empty());
}

#[tokio::test]
async fn decline_denies_and_omission_keeps_automatic_allow() {
    for policy in [Some(ApprovalPolicy::Decline), None] {
        let batch = json!([
            ask("object", Some(json!({"text":"kept"}))),
            ask("empty", None)
        ]);
        let (peer, s) = Peer::start(policy, batch, 2).await;
        wait(&s, ended).await;
        rejected(&s, "object", ApprovalDecision::AllowOnce, Code::Unsupported).await;
        assert!(pending(&s).is_empty());
        s.dispose().await.unwrap();
        let expected = |input: Value| {
            if policy.is_some() {
                json!({"behavior":"deny","message":"OAR has no host approval for this Qwen session."})
            } else {
                json!({"behavior":"allow","updatedInput":input})
            }
        };
        assert_eq!(
            peer.replies(),
            vec![
                reply("object", expected(json!({"text":"kept"}))),
                reply("empty", expected(json!({})))
            ]
        );
    }
}

#[tokio::test]
async fn approvals_require_a_verified_version_and_own_permission_flags_before_spawn() {
    let rt = qwen_runtime();
    let dir = tempfile::tempdir().unwrap();
    let executable = dir.path().join("never-run");
    for policy in [ApprovalPolicy::Host, ApprovalPolicy::Decline] {
        let mut opts = SessionOptions::new(dir.path());
        opts.approvals = Some(policy);
        for version in [None, Some("0.25.9"), Some("0.26.0-beta.1"), Some("unknown")] {
            let ins = Installation::executable(&executable, version.map(str::to_owned));
            assert!(
                rt.session_capabilities(&ins).refused_session_options["approvals"]
                    .contains("0.26.0")
            );
            let error = rt.session(&ins, opts.clone()).await.err().unwrap();
            assert!(
                matches!(&error,Error::UnsupportedOption{option,..} if option=="approvals"),
                "{error:?}"
            );
        }
        let ins = Installation::executable(&executable, Some("0.26.0".into()));
        assert!(
            !rt.session_capabilities(&ins)
                .refused_session_options
                .contains_key("approvals")
        );
        for arg in [
            "--allowed-tools",
            "--allowed-tools=echo",
            "--allowedTools=echo",
            "--yolo",
            "-y",
            "--approvalMode=yolo",
            "--approval-mode=yolo",
            "--inputFormat=json",
            "-mfoo",
            "--",
        ] {
            opts.launch_args = vec![arg.to_owned()];
            let error = rt.session(&ins, opts.clone()).await.err().unwrap();
            assert!(
                matches!(&error,Error::UnsupportedOption{option,..} if option=="launchArgs"),
                "{arg}: {error:?}"
            );
        }
    }
}
