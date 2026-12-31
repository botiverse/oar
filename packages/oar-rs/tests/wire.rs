use oar::*;
use serde_json::{Value, json};

fn records() -> Vec<RawEvent> {
    include_str!("fixtures/codex.records.jsonl")
        .lines()
        .enumerate()
        .map(|(i, line)| {
            let raw: Value = serde_json::from_str(line).unwrap();
            let record: RawEvent =
                serde_json::from_value(raw.clone()).unwrap_or_else(|e| panic!("record {i}: {e}"));
            assert_eq!(serde_json::to_value(&record).unwrap(), raw, "record {i}");
            record
        })
        .collect()
}
#[test]
fn upstream_roundtrip_and_folds() {
    let r = records();
    let id = Some(r[0].session_id.as_str());
    let expected: Value =
        serde_json::from_str(include_str!("fixtures/codex.expected.json")).unwrap();
    assert_eq!(json!(graph_of(&r)), expected["graph"]);
    assert_eq!(json!(context_usage_of(&r, id)), expected["context"]);
    assert_eq!(json!(usage_of(&r, id)), expected["usage"]);
}
#[test]
fn nullable_fields_survive() {
    for v in [
        json!({"kind":"effort","effort":null}),
        json!({"kind":"goal_changed","goal":null}),
        json!({"kind":"tool_call_ended","callId":"a","exitCode":null}),
        json!({"kind":"turn_ended","outcome":{"kind":"completed","structuredOutput":null}}),
        json!({"kind":"exited","code":null}),
    ] {
        let e: EventBody = serde_json::from_value(v.clone()).unwrap();
        assert_eq!(json!(e), v)
    }
}
#[test]
fn upstream_incremental_status() {
    let r = records();
    let id = Some(r[0].session_id.as_str());
    let expected: Value =
        serde_json::from_str(include_str!("fixtures/codex.expected.json")).unwrap();
    let mut state = StatusState::default();
    for (i, record) in r.iter().enumerate() {
        state.observe(record, id);
        assert_eq!(
            json!(state.query()),
            expected["status"][i],
            "seq {}",
            record.seq
        );
        assert_eq!(state.query(), status_of(&r[..=i], id));
    }
}
