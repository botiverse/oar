use oar::{
    runtimes::{Packet, Projector, acp::AcpProjection},
    *,
};
use serde_json::{Value, json};
fn fixture(name: &str) -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/replay/fixtures")
        .join(name);
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}
fn oracle() -> Value {
    serde_json::from_str(include_str!("fixtures/acp-replay.json")).unwrap()
}
#[test]
fn opencode_v2_child_and_mcp_match_upstream() {
    let expected = oracle();
    let mut failures = vec![];
    for mode in ["child", "mcp"] {
        let name = format!("opencode-acp-v2-{mode}.json");
        let mut fold = AcpProjection::new("opencode", "root");
        let data = fixture(&name);
        let records = data["notifications"].as_array().unwrap();
        assert_eq!(records.len(), expected[&name].as_array().unwrap().len());
        for (idx, native) in records.iter().enumerate() {
            let mut p = Packet::new("session/update", native.clone());
            let events = fold.project(&mut p);
            assert_eq!(&p.native, native);
            let got = json!([
                p.at.session_id.as_deref().unwrap_or("root"),
                p.method,
                events
            ]);
            if got != expected[&name][idx] {
                failures.push(format!(
                    "{mode} {idx} expected {} got {got}",
                    expected[&name][idx]
                ))
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
fn grok(native: Value) -> Value {
    let mut p = Packet::new("session/prompt", native);
    let mut fold = AcpProjection::new("grok", "root");
    let events = fold.project(&mut p);
    let event = events
        .iter()
        .find(|e| matches!(e, EventBody::TurnEnded { .. }))
        .unwrap();
    let replayed: EventBody = serde_json::from_value(json!(event)).unwrap();
    json!(replayed)["outcome"].clone()
}
#[test]
fn grok_native_output_keeps_missing_null_and_false_distinct() {
    for mode in ["valid", "invalid", "bad-schema"] {
        let name = format!("grok-structured-output-{mode}.raw.jsonl");
        assert_eq!(grok(fixture(&name)), oracle()[&name]);
    }
    for v in [Value::Null, json!(false), json!(0), json!("")] {
        let got = grok(json!({"stopReason":"end_turn","_meta":{"structuredOutput":v}}));
        assert_eq!(got, json!({"kind":"completed","structuredOutput":v}));
    }
    assert_eq!(
        grok(json!({"stopReason":"end_turn"})),
        json!({"kind":"completed"})
    );
    assert_eq!(
        grok(json!({"stopReason":"cancelled","_meta":{"structuredOutput":false}})),
        json!({"kind":"aborted"})
    );
}

#[test]
fn prompt_failure_and_refusal_matrix_matches_upstream() {
    let cases = &oracle()["failures"];
    let mut mismatches = vec![];
    for (i, case) in cases["cases"].as_array().unwrap().iter().enumerate() {
        let runtime = case["runtime"].as_str().unwrap();
        let mut fold = AcpProjection::new(runtime, "root");
        fold.project(&mut Packet::new("session/new", json!({"sessionId":"root"})));
        for frame in case["frames"].as_array().unwrap() {
            let ty = frame["type"].as_str().unwrap();
            let mut packet = Packet::new(
                if ty.starts_with('_') {
                    ty
                } else {
                    "session/update"
                },
                frame["native"].clone(),
            );
            packet.at.received_at = cases["at"].as_i64();
            fold.project(&mut packet);
        }
        let mut packet = Packet::new("session/prompt", case["native"].clone());
        packet.error = case["error"].as_bool().unwrap();
        packet.at.received_at = cases["at"].as_i64();
        let events = fold.project(&mut packet);
        let got = events
            .iter()
            .find_map(|e| match e {
                EventBody::TurnEnded { outcome, .. } => Some(json!(outcome)),
                _ => None,
            })
            .unwrap();
        if case["expected"] != got {
            mismatches.push(format!(
                "case {i} {runtime} expected {} got {got}",
                case["expected"]
            ));
        }
    }
    assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
}

#[test]
fn shared_content_model_effort_and_versioned_updates_match_upstream() {
    let expected = oracle();
    for pair in expected["content"].as_array().unwrap() {
        assert_eq!(json!(tool_content(&pair[0])), pair[1]);
    }
    for case in expected["updates"].as_array().unwrap() {
        let runtime = case["runtime"].as_str().unwrap();
        let version = case["version"].as_str().unwrap();
        let mut projection = AcpProjection::new(runtime, "root").with_opencode_version(version);
        for pair in case["frames"].as_array().unwrap() {
            let mut p = Packet::new(
                "session/update",
                json!({"sessionId":"root","update":pair[0]}),
            );
            p.at.received_at = case["at"].as_i64();
            let events = projection.project(&mut p);
            assert_eq!(json!(events), pair[1], "{runtime} {version} {}", pair[0]);
        }
    }
}

#[test]
fn opencode_uses_major_and_measured_floor_for_child_attribution() {
    let mut extension = Packet::new(
        "opencode/session/child_update",
        json!({"parentSessionId":"root","childSessionId":"child","type":"status","status":"created"}),
    );
    for (version, attributed, background) in [
        ("opencode v1.19.5", false, false),
        ("2.0.0-beta.1", true, false),
        ("2.3.0-beta.3", true, false),
        ("opencode   v2.3.0", true, true),
        ("2.3.2+build", true, true),
        ("v3.0.0", false, false),
    ] {
        let mut fold = AcpProjection::new("opencode", "root").with_opencode_version(version);
        let mut p = Packet::new(
            "session/update",
            json!({"sessionId":"root","_meta":{"opencode/child-session":{"id":"child","parentID":"root"}},"update":{"sessionUpdate":"agent_message_chunk","content":{"text":"token"}}}),
        );
        let events = fold.project(&mut p);
        assert_eq!(
            p.at.session_id.as_deref(),
            attributed.then_some("child"),
            "{version}"
        );
        assert_eq!(
            events
                .iter()
                .any(|e| matches!(e, EventBody::SessionLinked { .. })),
            attributed
        );
        assert_eq!(
            fold.project(&mut extension)
                .iter()
                .any(|e| matches!(e, EventBody::TaskStarted { .. })),
            background
        );
    }
}

#[test]
fn acp_tool_truncation_uses_utf16_and_keeps_valid_text() {
    let mut fold = AcpProjection::new("grok", "root");
    let mut p = Packet::new(
        "session/update",
        json!({"sessionId":"root","update":{"sessionUpdate":"tool_call","toolCallId":"t","status":"completed","rawOutput":"🚣".repeat(5001)}}),
    );
    let events = fold.project(&mut p);
    let shown = json!(events)[1]["content"][0]["text"].clone();
    assert_eq!(shown, format!("{}…", "🚣".repeat(5000)));
}
