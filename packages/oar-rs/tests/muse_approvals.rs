//! MSP approval stages and notification ordering, using a standalone stdio peer.
#[path = "common/node_peer.rs"]
mod node_peer;
#[path = "common/approval_support.rs"]
mod support;
use oar::{AnswerApprovalOutcome as Answer, AnswerApprovalRejectionCode as Code, *};
use serde_json::{Value, json};
use std::fs;
use support::*;
use tokio::time::timeout;

const SECRET: &str = "oar-fake-msp-secret";
const HOST: Option<ApprovalPolicy> = Some(ApprovalPolicy::Host);
const DECLINE: Option<ApprovalPolicy> = Some(ApprovalPolicy::Decline);

struct Peer {
    dir: tempfile::TempDir,
    ins: Installation,
}
impl Peer {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let ins = node_peer::install(
            dir.path(),
            include_str!("fixtures/muse-approvals.mjs"),
            "1.5.1",
        );
        Self { dir, ins }
    }
    fn options(&self, policy: Option<ApprovalPolicy>, plan: Value) -> SessionOptions {
        SessionOptions {
            approvals: policy,
            ..SessionOptions::new(self.dir.path())
                .env("SCENARIO", plan.to_string())
                .env("OPENAI_API_KEY", SECRET)
        }
    }
    async fn open(&self, o: SessionOptions) -> Result<Session> {
        timeout(LIMIT, muse_runtime().session(&self.ins, o))
            .await
            .unwrap()
    }
    async fn run(&self, policy: Option<ApprovalPolicy>, plan: Value) -> Session {
        let s = self.open(self.options(policy, plan)).await.unwrap();
        assert_eq!(s.features().approvals, policy == HOST);
        timeout(LIMIT, s.prompt("exercise"))
            .await
            .unwrap()
            .unwrap()
            .ensure_accepted()
            .unwrap();
        wait(&s, |r| frame(r, "fixture/flushed")).await;
        s
    }
    async fn one(&self, p: Value, mode: &str) -> Session {
        self.run(HOST, json!({"mode":mode,"batch":[ask(p)]})).await
    }
    fn wire(&self) -> Vec<Value> {
        fs::read_to_string(self.dir.path().join("wire.jsonl"))
            .unwrap()
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect()
    }
    fn params(&self, method: &str) -> Vec<Value> {
        self.wire()
            .into_iter()
            .filter(|m| m["method"] == method)
            .map(|m| m["params"].clone())
            .collect()
    }
}
fn frame(r: &RawEvent, ty: &str) -> bool {
    matches!(&r.record,Record::Frame{body} if body.ty==ty)
}
fn choices() -> Value {
    json!([
        {"choiceId":"persistent","decision":"approved","scope":"session"},
        {"choiceId":"once","decision":"approved","scope":"once"},
        {"choiceId":"deny","decision":"denied","acceptsFeedback":true},
        {"choiceId":"abort","decision":"abort"},
        {"choiceId":"save","decision":"approvedPolicyAmendment"},
    ])
}
fn request(id: &str) -> Value {
    json!({"approvalId":id,"currentRequirementId":{"approvalId":id,"sourceIndex":0,"extra":"kept"},
        "subject":{"kind":"shell","command":"echo ok"},"availableChoices":choices(),"rawArgs":SECRET})
}
fn ask(params: Value) -> Value {
    json!({"kind":"ask","params":params})
}
fn deny(reason: &str) -> ApprovalDecision {
    ApprovalDecision::Reject {
        reason: Some(reason.into()),
    }
}
fn exact(id: &str) -> ApprovalDecision {
    ApprovalDecision::Option {
        option_id: id.into(),
    }
}
fn requests(s: &Session) -> Vec<RecordRef> {
    s.records()
        .into_iter()
        .filter(
            |r| matches!(r.request(),Some(RequestBody::Native{ty,..}) if ty=="approval/request"),
        )
        .collect()
}
async fn answer(s: &Session, id: &str, decision: ApprovalDecision) -> RecordRef {
    let result = timeout(LIMIT, s.answer_approval(id, decision))
        .await
        .unwrap();
    let Answer::Answered {
        response,
        request_id,
        seq,
    } = result
    else {
        panic!("approval failed: {result:?}")
    };
    assert_eq!(request_id, id);
    assert_eq!(seq, response.seq);
    response
}

#[tokio::test]
async fn policy_controls_launch_resume_and_fork_without_changing_omission_or_inherit() {
    for (policy, inherit, mode) in [
        (None, false, Some("allowAll")),
        (None, true, None),
        (HOST, true, Some("promptUnmatched")),
        (DECLINE, false, Some("denyUnmatched")),
    ] {
        for method in ["session/start", "session/resume", "session/fork"] {
            let peer = Peer::new();
            let session = if method == "session/start" {
                json!({})
            } else {
                json!({"approvalMode":{"mode":"saved"}})
            };
            let mut o = peer.options(policy, json!({"session":session}));
            if inherit {
                o.native_permissions = Some("inherit".into())
            }
            if method != "session/start" {
                o.resume = Some("saved".into())
            }
            if method == "session/fork" {
                o.fork = Some(SessionFork::default())
            }
            let s = peer.open(o).await.unwrap();
            s.dispose().await.unwrap();
            let wire = peer.wire();
            let args = wire[0]["args"].as_array().unwrap();
            let bypass = policy.is_none() && !inherit;
            for flag in ["--disable-sandbox", "--trust-workspace"] {
                assert_eq!(args.contains(&json!(flag)), bypass);
            }
            let open = &peer.params(method)[0];
            let fork = method == "session/fork";
            assert_eq!(open["approvalMode"].as_str(), mode.filter(|_| !fork));
            assert_eq!(
                open["permissionProfile"].as_str(),
                (policy.is_some() && !fork).then_some(":ask-me")
            );
            let update = peer.params("session/setApprovalMode");
            assert_eq!(
                update.first().and_then(|p| p["mode"].as_str()),
                mode.filter(|_| method != "session/start")
            );
            let profile = peer.params("session/setPermissionProfile");
            assert_eq!(
                profile.first().and_then(|p| p["profileId"].as_str()),
                (policy.is_some() && fork).then_some(":ask-me")
            );
            for p in update.iter().chain(&profile) {
                assert_eq!(p["sessionId"], s.id());
            }
        }
    }
}

#[tokio::test]
async fn matching_fork_settings_need_no_rpc_and_conflicting_policy_is_refused() {
    let peer = Peer::new();
    let mut o=peer.options(HOST,json!({"session":{"approvalMode":{"mode":"promptUnmatched"},"permissionState":{"profileId":":ask-me"}}})).resume("saved");
    o.fork = Some(SessionFork::default());
    peer.open(o).await.unwrap().dispose().await.unwrap();
    assert!(
        peer.params("session/setApprovalMode").is_empty()
            && peer.params("session/setPermissionProfile").is_empty()
    );
    for method in ["session/setApprovalMode", "session/setPermissionProfile"] {
        let peer = Peer::new();
        let mut o = peer
            .options(HOST, json!({"rejected":method}))
            .resume("saved");
        o.fork = Some(SessionFork::default());
        assert!(
            matches!(peer.open(o).await,Err(Error::UnsupportedOption{option,..}) if option=="approvals")
        );
    }
    for flag in ["--trust-workspace", "--disable-sandbox"] {
        let peer = Peer::new();
        let mut o = peer.options(HOST, json!({}));
        o.launch_args.push(flag.into());
        assert!(
            matches!(peer.open(o).await,Err(Error::UnsupportedOption{option,..}) if option=="launchArgs")
        );
        assert!(!peer.dir.path().join("wire.jsonl").exists());
    }
}

#[tokio::test]
async fn presentation_is_not_a_decision_and_only_accepted_commands_are_answered() {
    for (decision, choice, feedback) in [
        (ApprovalDecision::AllowOnce, "once", None),
        (ApprovalDecision::Cancel, "abort", None),
        (deny("no thanks"), "deny", Some("no thanks")),
        (deny("  "), "deny", None),
        (exact("persistent"), "persistent", None),
        (exact("save"), "save", None),
    ] {
        let peer = Peer::new();
        let mode = if choice == "once" {
            "reply-first"
        } else {
            "normal"
        };
        let s = peer.one(request("a"), mode).await;
        let held = pending(&s);
        let id = &held[0].request_id;
        assert_ne!(id, "1");
        rejected(&s, "1", ApprovalDecision::AllowOnce, Code::UnknownRequest).await;
        rejected(&s, id, exact("unknown"), Code::Unsupported).await;
        assert!(peer.params("approval/decide").is_empty());
        assert_eq!(pending(&s).len(), 1);
        let response = answer(&s, id, decision).await;
        let done = wait(&s, ended).await;
        assert!(response.seq < done.seq);
        assert!(!s.records().iter().any(|r| withdrawn(r, id)));
        assert!(pending(&s).is_empty());
        rejected(&s, id, ApprovalDecision::Cancel, Code::AlreadyResolved).await;
        let wire = peer.wire();
        let receipt = wire
            .iter()
            .position(|v| v["result"] == json!({}) && v["id"] == 1)
            .unwrap();
        let decide = wire
            .iter()
            .position(|v| v["method"] == "approval/decide")
            .unwrap();
        assert!(receipt < decide);
        let params = &wire[decide]["params"];
        assert_eq!(params["sessionId"], "root");
        assert_eq!(params["choiceId"], choice);
        assert_eq!(params["feedback"].as_str(), feedback);
        assert_eq!(
            params["requirementId"],
            request("a")["currentRequirementId"]
        );
        assert_eq!(
            uuid::Uuid::parse_str(params["commandId"].as_str().unwrap())
                .unwrap()
                .get_version_num(),
            7
        );
        assert!(
            matches!(response.response(),Some(ResponseBody::Answered{native}) if *native==json!({"method":"approval/decide","params":params}))
        );
        assert!(!json!(s.records()).to_string().contains(SECRET));
        s.dispose().await.unwrap();
    }
}
#[tokio::test]
async fn reject_uses_one_time_abort_when_needed_and_feedback_is_opt_in() {
    for feedback in [false, true] {
        let peer = Peer::new();
        let mut data = request("a");
        data["availableChoices"] = json!([
            {"choiceId":"persist","decision":"denied","scope":"session"},
            {"choiceId":"stop","decision":"abort","acceptsFeedback":feedback},
        ]);
        let s = peer.one(data, "").await;
        let id = &pending(&s)[0].request_id;
        rejected(&s, id, ApprovalDecision::AllowOnce, Code::Unsupported).await;
        answer(&s, id, deny("unsafe")).await;
        let p = &peer.params("approval/decide")[0];
        assert_eq!(p["choiceId"], "stop");
        assert_eq!(p["feedback"].as_str(), feedback.then_some("unsafe"));
        s.dispose().await.unwrap();
    }
}

#[tokio::test]
async fn ambiguous_choices_and_invalid_requirements_never_issue_a_decision() {
    for (key, bad) in [
        (
            "availableChoices",
            json!([{"decision":"approved","choiceId":"same"},{"decision":"denied","choiceId":"same"}]),
        ),
        (
            "availableChoices",
            json!([{"decision":"approved","choiceId":"1"},{"decision":"approved","choiceId":"2"}]),
        ),
        (
            "availableChoices",
            json!([{"decision":"approved","scope":"session","choiceId":"all"}]),
        ),
        (
            "availableChoices",
            json!([{"decision":"approved","choiceId":" "} ]),
        ),
        (
            "currentRequirementId",
            json!({"approvalId":"other","sourceIndex":0}),
        ),
        (
            "currentRequirementId",
            json!({"approvalId":"a","sourceIndex":-1}),
        ),
        (
            "currentRequirementId",
            json!({"approvalId":"a","sourceIndex":0.1}),
        ),
        (
            "currentRequirementId",
            json!({"approvalId":"a","sourceIndex":9007199254740992_u64}),
        ),
        ("currentRequirementId", Value::Null),
        ("approvalId", json!("  ")),
    ] {
        let peer = Peer::new();
        let mut p = request("a");
        p[key] = bad;
        let s = peer.one(p, "").await;
        let id = pending(&s)[0].request_id.clone();
        rejected(&s, &id, ApprovalDecision::AllowOnce, Code::Unsupported).await;
        rejected(&s, &id, exact("same"), Code::Unsupported).await;
        assert_eq!(pending(&s).len(), 1);
        assert!(peer.params("approval/decide").is_empty());
        s.abort().await.unwrap().ensure_accepted().unwrap();
        wait(&s, ended).await;
        assert!(pending(&s).is_empty());
        assert_eq!(s.records().iter().filter(|r| withdrawn(r, &id)).count(), 1);
        rejected(&s, &id, deny(""), Code::AlreadyResolved).await;
        s.dispose().await.unwrap();
    }
}

#[tokio::test]
async fn refusals_leave_the_stage_retryable_and_a_different_decider_withdraws_it() {
    for mode in ["retry", "external"] {
        let peer = Peer::new();
        let s = peer.one(request("a"), mode).await;
        let id = pending(&s)[0].request_id.clone();
        if mode == "retry" {
            for _ in 0..2 {
                let outcome = s.answer_approval(&id, ApprovalDecision::AllowOnce).await;
                assert!(matches!(
                    outcome,
                    Answer::Rejected {
                        code: Code::Error,
                        ..
                    }
                ));
                assert!(!format!("{outcome:?}").contains(SECRET));
                assert_eq!(pending(&s).len(), 1);
            }
            answer(&s, &id, ApprovalDecision::Cancel).await;
            assert_eq!(peer.params("approval/decide").len(), 3);
        } else {
            rejected(&s, &id, ApprovalDecision::AllowOnce, Code::AlreadyResolved).await;
            let r = wait(&s, |r| withdrawn(r, &id)).await;
            assert!(frame(&r, "approval/resolved"));
        }
        wait(&s, ended).await;
        let records = s.records();
        let replies = records
            .iter()
            .filter(|r| r.request_id() == Some(id.as_str()) && r.response().is_some())
            .count();
        assert_eq!(replies, usize::from(mode == "retry"));
        assert!(pending(&s).is_empty());
        s.dispose().await.unwrap();
    }
}

#[tokio::test]
async fn an_in_flight_decision_survives_a_cancelled_caller_and_cannot_be_duplicated() {
    let peer = Peer::new();
    let s = peer.one(request("a"), "busy").await;
    let id = pending(&s)[0].request_id.clone();
    let first = tokio::spawn({
        let s = s.clone();
        let id = id.clone();
        async move { s.answer_approval(&id, ApprovalDecision::AllowOnce).await }
    });
    wait(&s, |r| frame(r, "fixture/deciding")).await;
    first.abort();
    assert!(first.await.unwrap_err().is_cancelled());
    rejected(&s, &id, deny(""), Code::Error).await;
    assert_eq!(pending(&s).len(), 1);
    fs::write(peer.dir.path().join("release"), []).unwrap();
    let done = wait(&s, ended).await;
    let response = wait(&s, |r| {
        r.request_id() == Some(id.as_str()) && r.response().is_some()
    })
    .await;
    assert!(response.seq < done.seq);
    assert_eq!(peer.params("approval/decide").len(), 1);
    rejected(&s, &id, deny(""), Code::AlreadyResolved).await;
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn a_new_requirement_replaces_only_unanswered_stages() {
    for accepted in [true, false] {
        let peer = Peer::new();
        let first = request("shared");
        let mut next = first.clone();
        next["currentRequirementId"]["sourceIndex"] = 1.into();
        let plan = if accepted {
            json!({"batch":[ask(first)],"mode":"next","next":next})
        } else {
            json!({"batch":[ask(first),ask(next)]})
        };
        let s = peer.run(HOST, plan).await;
        let older = requests(&s)[0].clone();
        let id = older.request_id().unwrap();
        if accepted {
            answer(&s, id, ApprovalDecision::AllowOnce).await;
        }
        let newer=wait(&s,|r|matches!(r.request(),Some(RequestBody::Native{native,..}) if native["currentRequirementId"]["sourceIndex"]==1)).await;
        assert_eq!(s.records().iter().any(|r| withdrawn(r, id)), !accepted);
        if !accepted {
            let cancel = wait(&s, |r| withdrawn(r, id)).await;
            assert!(frame(&cancel, "oar/approval_withdrawn"));
            assert!(older.seq < cancel.seq && cancel.seq < newer.seq);
        }
        rejected(&s, id, deny(""), Code::AlreadyResolved).await;
        assert_eq!(pending(&s).len(), 1);
        answer(&s, newer.request_id().unwrap(), ApprovalDecision::Cancel).await;
        wait(&s, ended).await;
        assert_eq!(
            peer.params("approval/decide").last().unwrap()["requirementId"]["sourceIndex"],
            1
        );
        s.dispose().await.unwrap();
    }
}
#[tokio::test]
async fn a_child_turn_and_resolution_cannot_close_a_root_approval() {
    let peer = Peer::new();
    let origin = json!({"childSessionId":"child"});
    let mut child = request("child-a");
    child["subagentOrigin"] = origin.clone();
    let mut other = request("child-b");
    other["subagentOrigin"] = origin.clone();
    let s=peer.run(HOST,json!({"batch":[
        ask(request("root-a")),ask(child),ask(other),
        {"method":"approval/resolved","params":{"sessionId":"root","subagentOrigin":origin,"approvalId":"child-a"}},
        {"method":"turn/completed","params":{"sessionId":"root","subagentOrigin":origin,"terminal":"cancelled","turnId":"child-turn"}}
    ]})).await;
    let all = requests(&s);
    assert_eq!(all.len(), 3);
    assert_eq!(all[0].session_id, "root");
    for (r, ty) in [
        (&all[1], "approval/resolved"),
        (&all[2], "oar/approval_withdrawn"),
    ] {
        assert_eq!(r.session_id, "child");
        let id = r.request_id().unwrap();
        let cancel = wait(&s, |r| withdrawn(r, id)).await;
        assert!(frame(&cancel, ty));
        assert_eq!(cancel.session_id, "child");
        rejected(&s, id, ApprovalDecision::AllowOnce, Code::AlreadyResolved).await;
    }
    let graph = s.graph();
    assert_eq!(graph.edges.len(), 1);
    assert_eq!(graph.edges[0].parent, "root");
    assert_eq!(graph.edges[0].child, "child");
    assert_eq!(pending(&s).len(), 1);
    answer(&s, all[0].request_id().unwrap(), deny("")).await;
    wait(&s, |r| r.is_root("root") && ended(r)).await;
    assert!(pending(&s).is_empty());
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn child_receipts_and_responses_target_the_child_but_decisions_go_to_the_root() {
    for policy in [HOST, DECLINE] {
        let peer = Peer::new();
        let origin = json!({"childSessionId":"sub"});
        let mut child = request("id");
        child["subagentOrigin"] = origin.clone();
        let s = peer
            .run(
                policy,
                json!({"batch":[ask(child)],"resolution":{"subagentOrigin":origin}}),
            )
            .await;
        let request = requests(&s)[0].clone();
        let id = request.request_id().unwrap();
        assert_eq!(request.session_id, "sub");
        if policy == HOST {
            assert_eq!(pending(&s)[0].session_id, "sub");
            answer(&s, id, ApprovalDecision::AllowOnce).await;
        }
        wait(&s, ended).await;
        let response = wait(&s, |r| r.response().is_some() && r.request_id() == Some(id)).await;
        assert_eq!(response.session_id, "sub");
        assert_eq!(peer.params("approval/decide")[0]["sessionId"], "root");
        assert!(pending(&s).is_empty());
        assert_eq!(s.graph().edges.len(), 1);
        s.dispose().await.unwrap();
    }
}

#[tokio::test]
async fn automatic_decline_uses_once_or_interrupts_and_ignores_late_rpc_errors() {
    for (mode, invalid, interrupt) in [
        ("normal", false, false),
        ("refuse", false, true),
        ("late-error", false, false),
        ("normal", true, true),
    ] {
        let peer = Peer::new();
        let mut p = request("id");
        if invalid {
            p["currentRequirementId"] = Value::Null
        }
        let s = peer
            .run(DECLINE, json!({"mode":mode,"batch":[ask(p)]}))
            .await;
        wait(&s, ended).await;
        let id = requests(&s)[0].request_id().unwrap().to_owned();
        rejected(&s, &id, ApprovalDecision::AllowOnce, Code::Unsupported).await;
        assert!(pending(&s).is_empty());
        s.dispose().await.unwrap();
        let decisions = peer.params("approval/decide");
        if invalid {
            assert!(decisions.is_empty());
        } else {
            assert_eq!(decisions.len(), 1);
            assert_eq!(decisions[0]["choiceId"], "deny");
        }
        assert_eq!(peer.params("turn/interrupt").len(), usize::from(interrupt));
    }
}

#[tokio::test]
async fn exit_and_disposal_retire_held_and_in_flight_approvals() {
    for mode in ["exit", "exit-busy", "dispose"] {
        let peer = Peer::new();
        let s = peer.one(request("a"), mode).await;
        let id = requests(&s)[0].request_id().unwrap().to_owned();
        let expected = if mode == "dispose" {
            s.dispose().await.unwrap();
            Code::Disposed
        } else {
            if mode == "exit-busy" {
                rejected(&s, &id, ApprovalDecision::AllowOnce, Code::RuntimeExited).await;
            }
            Code::RuntimeExited
        };
        let exit = wait(&s, |r| {
            matches!(r.response(), Some(ResponseBody::Exited { .. }))
        })
        .await;
        let cancelled = wait(&s, |r| withdrawn(r, &id)).await;
        assert!(cancelled.seq < exit.seq);
        assert_eq!(s.records().iter().filter(|r| withdrawn(r, &id)).count(), 1);
        rejected(&s, &id, deny(""), expected).await;
        assert!(pending(&s).is_empty());
        assert_eq!(
            peer.params("approval/decide").len(),
            usize::from(mode == "exit-busy")
        );
        s.dispose().await.unwrap();
    }
}

#[tokio::test]
async fn explicit_start_rejects_conflicts_and_resume_repairs_only_reported_profiles() {
    for (policy, mode) in [(HOST, "promptUnmatched"), (DECLINE, "denyUnmatched")] {
        for session in [
            json!({"approvalMode":{"mode":"allowAll"}}),
            json!({"permissionState":{"profileId":":unrestricted"}}),
        ] {
            let peer = Peer::new();
            let o = peer.options(policy, json!({"session":session}));
            assert!(
                matches!(peer.open(o).await, Err(Error::UnsupportedOption { option, .. }) if option == "approvals")
            );
            assert!(peer.params("turn/start").is_empty());
        }
        for profile in [None, Some(":ask-me"), Some(":unrestricted")] {
            let peer = Peer::new();
            let session =
                json!({"approvalMode":{"mode":mode},"permissionState":{"profileId":profile}});
            let o = peer
                .options(policy, json!({"session":session}))
                .resume("saved");
            peer.open(o).await.unwrap().dispose().await.unwrap();
            assert!(peer.params("session/setApprovalMode").is_empty());
            let set = peer.params("session/setPermissionProfile");
            assert_eq!(set.len(), usize::from(profile == Some(":unrestricted")));
            if let Some(p) = set.first() {
                assert_eq!(p["sessionId"], "saved");
                assert_eq!(p["profileId"], ":ask-me");
            }
        }
    }
}

#[tokio::test]
async fn unattended_resume_reports_a_failed_allow_all_restore_as_a_protocol_error() {
    for plan in [
        json!({"rejected":"session/setApprovalMode"}),
        json!({"missingStatus":"session/setApprovalMode"}),
    ] {
        let peer = Peer::new();
        let opts = peer.options(None, plan).resume("saved");
        let error = peer.open(opts).await.err().unwrap();
        assert!(matches!(error, Error::Protocol(_)), "{error:?}");
        assert_eq!(
            peer.params("session/setApprovalMode")[0]["mode"],
            "allowAll"
        );
    }
}

#[tokio::test]
async fn missing_setter_status_cannot_confirm_a_policy() {
    for method in ["session/setApprovalMode", "session/setPermissionProfile"] {
        let peer = Peer::new();
        let mut o = peer
            .options(HOST, json!({"missingStatus":method}))
            .resume("saved");
        o.fork = Some(SessionFork::default());
        assert!(
            matches!(peer.open(o).await, Err(Error::UnsupportedOption { option, .. }) if option == "approvals")
        );
    }
}

#[test]
fn inherited_denials_must_be_one_time_even_when_a_saved_choice_is_offered_first() {
    use oar::runtimes::muse::approval_choice;
    let mut options = json!({"availableChoices":[
        {"choiceId":"session","decision":"denied","scope":"session"},
        {"choiceId":"permanent","decision":"abort","scope":"always"},
        {"choiceId":"grant","decision":"approvedForSession","scope":"session"}
    ]});
    assert_eq!(approval_choice(&options, true), None);
    assert_eq!(approval_choice(&options, false).as_deref(), Some("grant"));
    options["availableChoices"][2] = json!({"choiceId":"now","decision":"abort","scope":"once"});
    assert_eq!(approval_choice(&options, true).as_deref(), Some("now"));
}

#[tokio::test]
async fn a_refused_command_cannot_hide_the_following_resolution() {
    for mode in ["rejected-resolved", "error-resolved", "withdrawn-error"] {
        let peer = Peer::new();
        let s = peer.one(request("a"), mode).await;
        let id = pending(&s)[0].request_id.clone();
        let outcome = s.answer_approval(&id, ApprovalDecision::AllowOnce).await;
        if mode == "withdrawn-error" {
            assert!(matches!(
                outcome,
                Answer::Rejected {
                    code: Code::AlreadyResolved,
                    ..
                }
            ));
        } else {
            assert!(matches!(
                outcome,
                Answer::Rejected {
                    code: Code::AlreadyResolved | Code::Error,
                    ..
                }
            ));
        }
        wait(&s, |r| frame(r, "fixture/resolved")).await;
        assert!(s.records().iter().any(|r| withdrawn(r, &id)));
        assert!(pending(&s).is_empty());
        rejected(&s, &id, ApprovalDecision::Cancel, Code::AlreadyResolved).await;
        assert_eq!(peer.params("approval/decide").len(), 1);
        s.dispose().await.unwrap();
    }
}
