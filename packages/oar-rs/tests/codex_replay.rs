use oar::runtimes::{Packet, Projector, codex::CodexProjection};
use serde_json::{Value, json};
use std::path::Path;

fn check(name: &str, frames: Vec<Value>, expected: &Value) {
    let mut state = CodexProjection::new("thread-root", false);
    let mut failures = vec![];
    assert_eq!(frames.len(), expected.as_array().unwrap().len());
    for (idx, mut frame) in frames.into_iter().enumerate() {
        let method = frame
            .as_object_mut()
            .unwrap()
            .remove("method")
            .unwrap()
            .as_str()
            .unwrap()
            .to_owned();
        if method == "thread/resume" {
            state = CodexProjection::new("thread-root", true);
        }
        let mut packet = Packet::new(method, frame);
        let events = state.project(&mut packet);
        let actual = json!([packet.at.session_id, packet.at.span_id, events]);
        if actual != expected[idx] {
            failures.push(format!(
                "{name}:{} {} expected {} got {}",
                idx + 1,
                packet.method,
                expected[idx],
                actual
            ));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
fn oracle() -> Value {
    serde_json::from_str(include_str!("fixtures/codex-replay.json")).unwrap()
}
#[test]
fn recorded_notifications_match_upstream() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/replay/fixtures");
    for (name, expected) in oracle()["cases"].as_object().unwrap() {
        let raw = std::fs::read_to_string(root.join(name)).unwrap();
        check(
            name,
            raw.lines()
                .map(|s| serde_json::from_str(s).unwrap())
                .collect(),
            expected,
        );
    }
}
#[test]
fn quota_errors_tasks_reasoning_and_settings_match_upstream() {
    let data = oracle();
    check(
        "matrix",
        data["extras"].as_array().unwrap().clone(),
        &data["expected"],
    );
}
