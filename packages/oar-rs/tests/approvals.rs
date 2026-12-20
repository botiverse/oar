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
async fn approval_admission_matches_every_capability_version_and_refuses_before_launch() {
    let nowhere = Installation::executable(
        std::env::temp_dir().join("oar-no-such-installation"),
        Some("2.191.3".into()),
    );
    for (id, info) in &catalog().runtimes {
        let rt = Runtime::builtin(id).unwrap();
        let refused = !matches!(
            id.as_str(),
            "claude" | "codebuddy" | "codex" | "grok" | "muse" | "qwen"
        );
        assert_eq!(
            info.refused_session_options.contains_key("approvals"),
            refused,
            "{id}"
        );
        for (caps, version) in std::iter::once((&info.capabilities, None)).chain(
            info.versions
                .iter()
                .map(|v| (&v.capabilities, Some(v.min.as_str()))),
        ) {
            let too_old = match id.as_str() {
                "claude" => !version_at_least(version, "2.1.274"),
                "qwen" => !version_at_least(version, "0.26.0"),
                _ => false,
            };
            assert_eq!(
                caps.refused_session_options.contains_key("approvals"),
                refused || too_old,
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
#[test]
fn codex_prompts_preserve_the_offered_vocabulary_and_requested_profile() {
    let command = "item/commandExecution/requestApproval";
    let body = json!({"command":" ", "reason":"read", "itemId":"id",
        "availableDecisions":["accept", {"acceptWithExecpolicyAmendment":{}}, "accept", " ", "custom"]});
    assert_eq!(app_request_text(command, &body).as_deref(), Some("read"));
    assert_eq!(
        json!(approval_of(command, &body)),
        json!({
            "action":{"title":"read","kind":"command","toolCallId":"id","input":body},
            "options":[{"optionId":"accept","kind":"accept"},{"optionId":"custom","kind":"custom"}]
        })
    );
    let file = "item/fileChange/requestApproval";
    let body = json!({"grantRoot":"/work","availableDecisions":[]});
    assert_eq!(app_request_text(file, &body).as_deref(), Some("/work"));
    let prompt = approval_of(file, &body).unwrap();
    assert_eq!(
        prompt
            .options
            .iter()
            .map(|o| o.kind.as_str())
            .collect::<Vec<_>>(),
        ["accept", "acceptForSession", "decline", "cancel"]
    );
    let perms = "item/permissions/requestApproval";
    assert_eq!(
        json!(approval_of(
            perms,
            &json!({"itemId":"req","permissions":{"network":true}})
        )),
        json!({"action":{"kind":"permissions","toolCallId":"req","title":"req","input":{"network":true}},"options":[]})
    );
    assert!(approval_of("execCommandApproval", &body).is_none());
    assert!(approval_of(command, &json!([])).is_none());
}

#[test]
fn muse_subjects_choices_and_absent_or_null_arguments_survive_projection() {
    let ty = "approval/request";
    assert_eq!(app_request_kind(ty, None), AppRequestKind::Approval);
    for (subject, title) in [
        (json!({"kind":"shell","command":"echo ok"}), "echo ok"),
        (
            json!({"kind":"fileAccess","access":"read","path":"/tmp/file"}),
            "read /tmp/file",
        ),
        (
            json!({"kind":"network","protocol":"https","host":"local","port":443}),
            "https://local:443",
        ),
        (
            json!({"kind":"network","host":"local","port":9007199254740992_u64}),
            "local",
        ),
        (json!({"kind":"network","host":"local","port":1.1}), "local"),
        (json!({"kind":"unixSocket","path":"/sock"}), "/sock"),
        (json!({"kind":"process","target":"worker"}), "worker"),
        (json!({"itemId":"fallback"}), "fallback"),
        (Value::Null, "run"),
    ] {
        let body = json!({"subject":subject,"toolName":"run","itemId":"id","rawArgs":null,
            "availableChoices":[{"choiceId":"choice","label":"Once","decision":"approved"},{"choiceId":"","decision":"denied"}]});
        let prompt = approval_of(ty, &body).unwrap();
        assert_eq!(prompt.action.title.as_deref(), Some(title));
        assert_eq!(app_request_text(ty, &body).as_deref(), Some(title));
        assert_eq!(prompt.action.tool_call_id.as_deref(), Some("id"));
        assert_eq!(prompt.action.input, Some(Value::Null));
        assert_eq!(
            json!(prompt.options),
            json!([{"optionId":"choice","kind":"approved","label":"Once"}])
        );
    }
    assert_eq!(approval_of(ty, &json!({})).unwrap().action.input, None);
    assert!(approval_of(ty, &Value::Null).is_none());
}
