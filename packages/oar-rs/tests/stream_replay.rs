use oar::runtimes::stream::StreamProjection;
use serde_json::{Value, json};

#[test]
fn qwen_and_qoder_protocol_sequences_match_upstream() {
    let mut failures = vec![];
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("fixtures/stream-replay.json")).unwrap();
    for case in cases {
        let runtime = case["runtime"].as_str().unwrap();
        let scenario = case["scenario"].as_str().unwrap();
        let frames = if let Some(path) = case["file"].as_str() {
            let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../..")
                .join(path);
            let mut loaded: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
            if let Some(field) = case["field"].as_str() {
                loaded[field].take()
            } else {
                loaded
            }
        } else {
            case["frames"].clone()
        };
        let mut projector = StreamProjection::new(runtime, case["resume"].as_bool().unwrap());
        if case["expose"] == false {
            projector.hide_token_usage();
        }
        assert_eq!(
            frames.as_array().unwrap().len(),
            case["expected"].as_array().unwrap().len()
        );
        for (i, frame) in frames.as_array().unwrap().iter().enumerate() {
            if case["at"] == i
                && let Some(id) = case["prompt"].as_str()
            {
                projector.prompted(id);
            }
            let mut actual = json!(projector.fold(frame.clone()));
            for command in actual.as_array_mut().unwrap() {
                let owner = if command["kind"] == "toApp" {
                    command
                } else {
                    &mut command["body"]
                };
                assert_eq!(
                    owner.as_object_mut().unwrap().remove("native").as_ref(),
                    Some(frame)
                );
            }
            let expected = &case["expected"][i];
            if actual != *expected {
                failures.push(format!(
                    "{runtime} {scenario} {i} expected {expected} got {actual}"
                ))
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} mismatches\n{}",
        failures.len(),
        failures.join("\n")
    );
}
