//! Opt-in differential test. See scripts/README.md for the isolated TS build.
use oar::*;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::PathBuf, process::Command};

#[derive(Deserialize)]
struct Trace {
    id: String,
    name: String,
    records: Vec<RawEvent>,
    expected: Value,
}

fn diff(path: &str, a: &Value, b: &Value) -> Option<String> {
    if a == b {
        return None;
    }
    match (a, b) {
        (Value::Object(a), Value::Object(b)) => {
            for (key, v) in b {
                let field = format!("{path}.{key}");
                let Some(u) = a.get(key) else {
                    return Some(format!("missing {field}"));
                };
                if let Some(issue) = diff(&field, u, v) {
                    return Some(issue);
                }
            }
            a.keys()
                .find(|k| !b.contains_key(*k))
                .map(|k| format!("extra {path}.{k}"))
        }
        (Value::Array(a), Value::Array(b)) => {
            for (i, (x, y)) in a.iter().zip(b).enumerate() {
                if let Some(issue) = diff(&format!("{path}[{i}]"), x, y) {
                    return Some(issue);
                }
            }
            Some(format!("{path} length {} expected {}", a.len(), b.len()))
        }
        _ => Some(format!("{path} got {a} expected {b}")),
    }
}

fn inspect(records: &[RawEvent], id: &str) -> Value {
    let mut conversation = initial_conversation();
    let mut changes = Vec::new();
    for r in records {
        conversation.observe(r, "");
        changes.push(json!(conversation.updates));
        // Persist between records to make loss of control correlation visible.
        if !conversation.inputs.is_empty()
            && !conversation.updates.is_empty()
            && conversation
                .updates
                .iter()
                .any(|u| matches!(u, ConversationUpdate::Input { .. }))
        {
            conversation =
                serde_json::from_slice(&serde_json::to_vec(&conversation).unwrap()).unwrap();
        }
    }
    let mut s = StatusState::default();
    let root = Some(id);
    let statuses: Vec<_> = records
        .iter()
        .map(|r| {
            s.observe(r, root);
            s.value()
        })
        .collect();
    let turns = records
        .iter()
        .filter_map(|record| {
            if !record.is_root(id) {
                return None;
            }
            let Record::Request {
                direction: RequestDirection::ToRuntime,
                body,
                ..
            } = &record.record
            else {
                return None;
            };
            let input = body.input()?;
            Some(turn_end_after(
                records,
                record.seq,
                root,
                input.input_id.as_deref(),
            ))
        })
        .collect::<Vec<_>>();
    let approvals: Vec<_> = records
        .iter()
        .filter_map(|r| match &r.record {
            Record::Request {
                direction: RequestDirection::ToApp,
                body: RequestBody::Native { ty, native },
                ..
            } => Some(approval_of(ty, native)),
            _ => None,
        })
        .collect();
    let host_requests: Vec<_> = records
        .iter()
        .filter_map(|r| match &r.record {
            Record::Request {
                direction: RequestDirection::ToApp,
                body: RequestBody::Native { ty, native },
                ..
            } => Some((
                app_request_kind(ty, Some(native)),
                app_request_text(ty, native),
            )),
            _ => None,
        })
        .collect();
    let mut view = json!(view_of(records, "test", None));
    for k in [
        "statusState",
        "conversation",
        "usageBySession",
        "usageByAgent",
        "rootProvided",
    ] {
        view.as_object_mut().unwrap().remove(k);
    }
    json!({
        "approvals":approvals, "hostRequests":host_requests,"statuses":statuses, "changes":changes, "turns":turns, "view":view, "inputs":conversation.inputs.into_values().collect::<Vec<_>>(),
        "tasks":tasks_of(records,root),"graph":graph_of(records),"usage":usage_of(records,root),
        "model":model_of(records,root),"effort":effort_of(records,root),"serviceTier":service_tier_of(records,root),
        "context":context_usage_of(records,root),"mcp":mcp_startup_of(records,id),
    })
}

#[test]
#[ignore = "build the matching TypeScript reference with node scripts/reference-build.mjs"]
fn compare_observers_with_this_checkout() {
    let node = std::env::var_os("OAR_TEST_NODE_BIN")
        .map(PathBuf::from)
        .unwrap_or_default()
        .join("node");
    let result = Command::new(node)
        .arg("scripts/compare-views.mjs")
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let data = String::from_utf8(result.stdout).unwrap();
    let mut issues: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut total = 0;
    for (line, raw) in data.lines().enumerate() {
        let trace: Trace =
            serde_json::from_str(raw).unwrap_or_else(|e| panic!("trace {}: {e}", line + 1));
        total += trace.records.len();
        let got = inspect(&trace.records, &trace.id);
        for (key, expected) in trace.expected.as_object().unwrap() {
            if let Some(problem) = diff(key, &got[key], expected) {
                issues.entry(problem).or_default().push(trace.name.clone());
            }
        }
    }
    eprintln!("{} streams and {total} records", data.lines().count());
    assert!(data.lines().count() >= 513);
    for (problem, traces) in &issues {
        eprintln!(
            "{problem} in {} stream(s), e.g. {}",
            traces.len(),
            traces[0]
        );
    }
    assert!(issues.is_empty(), "{} distinct mismatches", issues.len());
}
