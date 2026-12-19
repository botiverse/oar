use oar::runtimes::pi::PiProjection;
use serde_json::{Value, json};

fn oracle() -> Value {
    serde_json::from_str(include_str!("fixtures/pi-replay.json")).unwrap()
}
fn compare(events: &[Value], expected: &Value) {
    let mut fold = PiProjection::default();
    assert_eq!(events.len(), expected.as_array().unwrap().len());
    for (idx, native) in events.iter().enumerate() {
        let frame = fold.fold(native.clone(), None);
        assert_eq!(&frame.native, native);
        assert_eq!(frame.ty, native["type"].as_str().unwrap());
        assert_eq!(
            json!(frame.events),
            expected[idx],
            "frame {idx} {}",
            frame.ty
        );
    }
}

#[test]
fn tools_billing_retries_and_settlement_match_reference() {
    let matrix = oracle();
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/replay/fixtures");
    for name in ["pi-tool-round", "pi-mcp-echo"] {
        let raw = std::fs::read_to_string(dir.join(format!("{name}.raw.jsonl"))).unwrap();
        let events: Vec<Value> = raw
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        compare(&events, &matrix[name]);
    }
    let lifecycle = &matrix["lifecycle"];
    compare(
        lifecycle["events"].as_array().unwrap(),
        &lifecycle["expected"],
    );
}

#[test]
fn provider_failures_and_overflow_match_pi_ai() {
    for case in oracle()["failures"].as_array().unwrap() {
        let mut fold = PiProjection::default();
        fold.prompted();
        let event = &case["event"];
        assert!(fold.fold(event.clone(), None).events.is_empty());
        assert_eq!(
            json!(fold.fold(json!({"type":"agent_settled"}), None).events),
            case["expected"],
            "{event}"
        );
        assert!(
            fold.fold(json!({"type":"agent_settled"}), None)
                .events
                .is_empty()
        );
    }
}
