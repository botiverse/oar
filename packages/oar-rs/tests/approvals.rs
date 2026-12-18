use oar::*;
use serde_json::{Value, json};

#[test]
fn policy_and_decisions_round_trip_without_a_silent_fallback() {
    assert!(json!(SessionOptions::default()).get("approvals").is_none());
    for (policy, name) in [
        (ApprovalPolicy::Host, "host"),
        (ApprovalPolicy::Decline, "decline"),
    ] {
        let options: SessionOptions = serde_json::from_value(json!({"approvals": name})).unwrap();
        assert_eq!(options.approvals, Some(policy));
        assert_eq!(json!(options)["approvals"], name);
    }
    for invalid in [json!("allow"), json!(""), json!(null), json!(true)] {
        assert!(serde_json::from_value::<SessionOptions>(json!({"approvals":invalid})).is_err());
    }
    for value in [
        json!({"kind":"allow_once"}),
        json!({"kind":"reject","reason":"no"}),
        json!({"kind":"reject"}),
        json!({"kind":"option","optionId":"custom"}),
        json!({"kind":"cancel"}),
    ] {
        let decision: ApprovalDecision = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(json!(decision), value);
    }
}

#[test]
fn projection_preserves_open_option_kinds_input_and_vendor_tool_names() {
    let ty = "session/request_permission";
    let body = json!({
        "toolCall":{"toolCallId":"call","title":"run","kind":"execute","rawInput":{"command":"echo ok"},
            "_meta":{"codebuddy.ai/toolName":"Write","toolName":"ignored"}},
        "options":[{"optionId":"a","name":"Allow once","kind":"allow_once"},
            {"optionId":"custom","kind":"future_kind","name":" "},{"optionId":"","kind":"allow_once"},
            {"optionId":"invalid","kind":" "}, 123]
    });
    assert!(approval_of("other", &body).is_none());
    assert!(approval_of(ty, &json!({"toolCall":[]})).is_none());
    assert_eq!(
        json!(approval_of(ty, &body).unwrap()),
        json!({
            "action":{"toolCallId":"call","title":"run","kind":"execute","input":{"command":"echo ok"},"toolName":"Write"},
            "options":[{"optionId":"a","label":"Allow once","kind":"allow_once"},{"optionId":"custom","kind":"future_kind"}]
        })
    );
    for (tool, name) in [
        (json!({"name":"Bash","toolName":"other"}), "Bash"),
        (
            json!({"name":" ","toolName":"Read","_meta":{"toolName":"other"}}),
            "Read",
        ),
        (
            json!({"title":" ","kind":"","_meta":{"toolName":"Edit"}}),
            "Edit",
        ),
    ] {
        let p = approval_of(ty, &json!({"toolCall":tool})).unwrap();
        assert_eq!(json!(p), json!({"action":{"toolName":name},"options":[]}));
    }
    let p = approval_of(ty, &json!({"toolCall":{"rawInput":null}})).unwrap();
    assert_eq!(p.action.input, Some(Value::Null));
    assert_eq!(json!(p)["action"], json!({"input":null}));
}

#[tokio::test]
async fn only_codebuddy_admits_approvals_and_other_runtimes_refuse_before_launch() {
    let nowhere = Installation::executable(
        std::env::temp_dir().join("oar-no-such-installation"),
        Some("2.191.3".into()),
    );
    for (id, info) in &catalog().runtimes {
        let rt = Runtime::builtin(id).unwrap();
        let refused = id != "codebuddy";
        assert_eq!(
            info.refused_session_options.contains_key("approvals"),
            refused,
            "{id}"
        );
        for caps in
            std::iter::once(&info.capabilities).chain(info.versions.iter().map(|v| &v.capabilities))
        {
            assert_eq!(
                caps.refused_session_options.contains_key("approvals"),
                refused,
                "{id}"
            );
        }
        if refused {
            for policy in [ApprovalPolicy::Host, ApprovalPolicy::Decline] {
                let o = SessionOptions {
                    approvals: Some(policy),
                    ..Default::default()
                };
                let error = rt.session(&nowhere, o).await.err().unwrap();
                assert!(
                    matches!(&error,Error::UnsupportedOption{option, reason} if option=="approvals" && reason==&info.refused_session_options["approvals"]),
                    "{id}: {error:?}"
                );
            }
        }
    }
    let scripted = scripted_runtime(|_| async { Ok(()) });
    let o = SessionOptions {
        approvals: Some(ApprovalPolicy::Host),
        ..Default::default()
    };
    assert!(
        matches!(scripted.session(o.clone()).await,Err(Error::UnsupportedOption{option,..}) if option=="approvals")
    );
    // The public adapters are also callable without Runtime::open. Reject
    // before running OpenCode version discovery or loading the DSH bridge.
    for result in [
        runtimes::acp::open("opencode", &nowhere, o.clone(), PlacementRequest::Auto).await,
        runtimes::dsh::open(&nowhere, o.clone(), PlacementRequest::Auto).await,
    ] {
        assert!(matches!(result, Err(Error::UnsupportedOption{option,..}) if option=="approvals"));
    }
    let rt: Runtime = scripted.into();
    assert!(rt.refused_session_options.contains_key("approvals"));
    assert!(
        matches!(rt.open(o).await,Err(Error::UnsupportedOption{option,..}) if option=="approvals")
    );
    let s = rt.open(SessionOptions::default()).await.unwrap();
    assert!(!s.features().approvals);
    assert!(matches!(
        s.answer_approval("unknown", ApprovalDecision::Cancel).await,
        AnswerApprovalOutcome::Rejected {
            code: AnswerApprovalRejectionCode::Unsupported,
            ..
        }
    ));
    s.dispose().await.unwrap();
}
