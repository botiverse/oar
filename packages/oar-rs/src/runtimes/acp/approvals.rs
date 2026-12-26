//! ACP reverse requests. The wire reader serializes request, answer and
//! withdrawal with the session log, including packets buffered during open.
use super::*;

fn exact<'a>(options: &'a [Value], id: &str) -> Option<&'a str> {
    let mut matches = options.iter().filter(|o| o["optionId"] == id);
    let value = matches.next()?["optionId"].as_str()?;
    (!value.trim().is_empty() && matches.next().is_none()).then_some(value)
}

fn unique<'a>(options: &'a [Value], kind: &str) -> Option<&'a str> {
    let mut ids = options
        .iter()
        .filter(|o| o["kind"] == kind)
        .filter_map(|o| o["optionId"].as_str())
        .filter(|id| !id.trim().is_empty());
    let id = ids.next()?;
    if ids.next().is_some() {
        return None;
    }
    // The ID must also be unique across kinds. A duplicate could mean a grant.
    exact(options, id)
}

fn selected(id: &str) -> Value {
    json!({"outcome":{"outcome":"selected","optionId":id}})
}
pub(in crate::runtimes) fn cancelled() -> Value {
    json!({"outcome":{"outcome":"cancelled"}})
}

pub(super) fn automatic(request: &Value, decline: bool) -> Value {
    let options = list(&request["options"]);
    let first = |kind: &str| {
        options
            .iter()
            .find(|o| o["kind"] == kind)
            .and_then(|o| o["optionId"].as_str())
    };
    let id = if decline {
        unique(options, "reject_once")
    } else {
        first("allow_always").or_else(|| first("allow_once"))
    };
    id.map(selected).unwrap_or_else(cancelled)
}

pub(in crate::runtimes) fn response(request: &Value, decision: ApprovalDecision) -> Option<Value> {
    let options = list(&request["options"]);
    match decision {
        ApprovalDecision::Cancel => Some(cancelled()),
        ApprovalDecision::AllowOnce => unique(options, "allow_once").map(selected),
        ApprovalDecision::Reject { .. } => unique(options, "reject_once").map(selected),
        ApprovalDecision::Option { option_id } => exact(options, &option_id).map(selected),
    }
}
