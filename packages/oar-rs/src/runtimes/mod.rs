//! Native transport adapters and stateful frame projectors.
use crate::*;
use serde_json::{Value, json};

mod abort;
mod host_requests;
mod questions;
pub(crate) mod wire;
pub use questions::*;
pub use wire::{Packet, Projector};
pub mod codex;

pub(crate) fn text(v: &Value, key: &str) -> Option<String> {
    v.get(key)?.as_str().map(str::to_owned)
}
pub(crate) fn key<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}
pub(crate) fn identifier(id: &Value) -> String {
    if let Some(s) = id.as_str() {
        s.into()
    } else {
        id.to_string()
    }
}
pub(crate) fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
pub(crate) fn read_text(v: &Value) -> String {
    v.as_str().map(str::to_owned).unwrap_or_else(|| {
        list(v)
            .iter()
            .filter(|b| {
                matches!(
                    key(b, "type"),
                    "text" | "input_text" | "output_text" | "outputText" | "inputText"
                )
            })
            .filter_map(|b| b["text"].as_str())
            .collect()
    })
}
pub(crate) fn set(v: &mut Value, key: &str, value: Option<impl serde::Serialize>) {
    if let Some(x) = value {
        v[key] = json!(x)
    }
}
fn is_context_overflow(lowercase: &str) -> bool {
    static OVERFLOW: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"^(?:this model's maximum context length is [0-9,]+ tokens\. however, (?:your messages resulted in|you requested) [0-9,]+ tokens\b|your input exceeds the context window of this model(?:\.|$)|prompt (?:is )?too long(?:$|[.:]|\s+·))"
        ).unwrap()
    });
    OVERFLOW.is_match(
        lowercase
            .strip_prefix("internal error: ")
            .unwrap_or(lowercase),
    )
}

fn anthropic_limit(lowercase: &str) -> Option<FailureClass> {
    if lowercase.contains("credit balance is too low") {
        Some(FailureClass::Billing)
    } else if lowercase.contains("reached your specified api usage limits") {
        Some(FailureClass::Quota)
    } else {
        None
    }
}

/// Shared last-resort classifier. Prefer a provider's structured error fields.
/// Order matters when an error contains both an HTTP status and free text.
pub fn classify_failure(reason: &str) -> FailureClass {
    use FailureClass::*;
    static PATTERNS: std::sync::LazyLock<Vec<(FailureClass, regex::Regex)>> =
        std::sync::LazyLock::new(|| {
            [
            (Auth, r"\b401\b|authenticat(?:e|ed|ion)|\boauth\b|unauthorized|invalid (?:user )?(?:x-)?api[- ]?key|x-api-key|log(?:ged)? ?in"),
            (RateLimited, r"\b429\b|rate.?limit"),
            (Quota, r"quota|usage limit"),
            (Billing, r"billing"),
            (InvalidRequest, r"\b400\b|invalid_request|issue with the selected model|model .* (?:does not|doesn't|may not) exist|unknown model|invalid model"),
            (Overloaded, r"\b529\b|\b503\b|overloaded"),
            (Provider, r"\b[0-9]{3}\b|error"),
        ].into_iter().map(|(class, pattern)| (class, regex::Regex::new(pattern).unwrap())).collect()
        });
    let lower = reason.to_ascii_lowercase();
    if is_context_overflow(&lower) {
        return InputTooLarge;
    }
    for (class, pattern) in PATTERNS.iter() {
        if *class == RateLimited
            && let Some(limit) = anthropic_limit(&lower)
        {
            return limit;
        }
        if pattern.is_match(&lower) {
            return *class;
        }
    }
    Unknown
}
pub(crate) fn failure(reason: impl Into<String>) -> TurnOutcome {
    let reason = reason.into();
    TurnOutcome::failed(classify_failure(&reason), reason)
}
pub(crate) fn context(tokens: Option<i64>, window: Option<i64>) -> ContextUsage {
    let percent = tokens
        .zip(window.filter(|w| *w > 0))
        .map(|(n, w)| (n as f64 / w as f64 * 100.).round());
    ContextUsage {
        tokens,
        context_window: window,
        percent,
    }
}
pub(crate) fn selection(v: &Value, events: &mut Vec<EventBody>) {
    if let Some(model) = text(v, "model")
        .or_else(|| text(v, "modelId"))
        .filter(|m| !m.is_empty())
    {
        events.push(EventBody::Model { model })
    }
    if let Some(effort) = v.get("effort").or_else(|| v.get("reasoningEffort"))
        && (effort.is_string() || effort.is_null())
    {
        events.push(EventBody::Effort {
            effort: effort.as_str().map(str::to_owned),
        })
    }
    if let Some(tier) = text(v, "serviceTier") {
        events.push(EventBody::ServiceTier { service_tier: tier })
    }
}
pub mod acp;
pub mod bottega;
pub mod pi;
pub mod stream;

pub(crate) fn first_string(v: &Value, names: &[&str]) -> Option<String> {
    names
        .iter()
        .find_map(|k| text(v, k).filter(|s| !s.is_empty()))
}
pub(crate) fn number(v: &Value, names: &[&str]) -> Option<i64> {
    names.iter().find_map(|k| v[*k].as_i64())
}
pub(crate) fn detail(v: &Value) -> Option<String> {
    match v {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        _ => Some(v.to_string()),
    }
}
pub(crate) fn reasoning(value: Option<String>, message_id: Option<String>) -> EventBody {
    EventBody::Reasoning {
        message_id,
        content: match value {
            Some(s) if s.is_empty() => ReasoningContent::Empty,
            Some(text) => ReasoningContent::Text { text },
            None => ReasoningContent::Redacted,
        },
    }
}
pub(crate) fn compact_end(outcome: CompactionResult, request_id: Option<String>) -> EventBody {
    EventBody::CompactionEnded {
        compaction_id: None,
        outcome,
        trigger: None,
        reason: None,
        request_id,
    }
}
pub(crate) fn task_end(task_id: String, status: TaskEndStatus) -> EventBody {
    EventBody::TaskEnded {
        task_id,
        status,
        output: None,
        summary: None,
        output_file: None,
    }
}
pub(crate) fn task_status(s: &str) -> Option<TaskEndStatus> {
    Some(match s {
        "completed" | "done" | "success" | "succeeded" => TaskEndStatus::Completed,
        "failed" | "error" => TaskEndStatus::Failed,
        "stopped" | "killed" | "aborted" | "interrupted" | "canceled" | "cancelled" => {
            TaskEndStatus::Stopped
        }
        _ => return None,
    })
}
pub(crate) fn prompt_files(
    args: &mut Vec<String>,
    o: &SessionOptions,
) -> Result<Vec<tempfile::NamedTempFile>> {
    use std::io::Write;
    let mut files = vec![];
    for (flag, body) in [
        ("--system-prompt-file", &o.system_prompt),
        ("--append-system-prompt-file", &o.append_system_prompt),
    ] {
        if let Some(body) = body {
            let mut file = tempfile::Builder::new()
                .prefix("oar-prompt-")
                .suffix(".txt")
                .tempfile()?;
            file.write_all(body.as_bytes())?;
            args.extend([flag.into(), file.path().to_string_lossy().into_owned()]);
            files.push(file);
        }
    }
    Ok(files)
}
pub mod factory;

// Some ACP agents report a URI path ("/D:/work") instead of a Windows
// filename. A leading slash is significant on POSIX, even for this spelling.
fn drive_path(path: &str, windows: bool) -> &str {
    if windows
        && matches!(
            path.as_bytes(),
            [b'/', b'A'..=b'Z' | b'a'..=b'z', b':', b'/', ..]
        )
    {
        &path[1..]
    } else {
        path
    }
}
pub(crate) fn verify_cwd(id: &str, requested: &std::path::Path, saved: &str) -> Result<()> {
    use std::path::Path;
    let actual = Path::new(drive_path(saved, cfg!(windows)));
    let expected = requested
        .to_str()
        .map(|s| Path::new(drive_path(s, cfg!(windows))))
        .unwrap_or(requested);
    if expected == actual
        || expected
            .canonicalize()
            .is_ok_and(|p| actual.canonicalize().is_ok_and(|q| p == q))
    {
        return Ok(());
    }
    Err(Error::ResumeCwd {
        session_id: id.into(),
        requested_cwd: requested.display().to_string(),
        reason: ResumeCwdReason::OtherCwd,
        saved_cwd: Some(saved.to_owned()),
    })
}

#[test]
fn uri_drives_are_specific_to_windows() {
    assert_eq!(drive_path("/D:/work", true), "D:/work");
    assert_eq!(drive_path("/d:/work", true), "d:/work");
    for path in ["/D:", "//server/share", "/9:/work", "/C:relative", "/"] {
        assert_eq!(drive_path(path, true), path);
    }
    assert_eq!(drive_path("/D:/work", false), "/D:/work");
    assert_eq!(
        verify_cwd("session", std::path::Path::new("D:/work"), "/D:/work").is_ok(),
        cfg!(windows)
    );
}
// CodeBuddy and Qwen accept camelCase aliases. Normalize only the name
// for conflict checks and keep the original arguments for the child.
fn normalized_launch_flags(args: &[String]) -> Vec<String> {
    args.iter()
        .map(|arg| {
            let flag = arg.split('=').next().unwrap_or_default();
            if !flag.starts_with("--") {
                return flag.to_owned();
            }
            let mut name = String::with_capacity(flag.len());
            for c in flag.chars() {
                if c.is_ascii_uppercase() {
                    name.push('-');
                }
                name.push(c.to_ascii_lowercase());
            }
            name
        })
        .collect()
}

pub(crate) fn managed_args(args: &[String], owned: &[&str]) -> Result<()> {
    for arg in args {
        let mut name = arg.split('=').next().unwrap_or_default();
        if name.starts_with('-') && !name.starts_with("--") {
            name = name.get(..2).unwrap_or(name)
        }
        if owned.contains(&name) {
            return Err(Error::unsupported(
                "launchArgs",
                format!("{name} is managed by OAR"),
            ));
        }
    }
    Ok(())
}
pub mod dsh;
pub fn failure_from_status(status: u16) -> FailureClass {
    use FailureClass::*;
    match status {
        400 => InvalidRequest,
        401 => Auth,
        402 => Billing,
        404 => ModelUnavailable,
        429 => RateLimited,
        503 | 529 => Overloaded,
        500..=599 => Provider,
        _ => Unknown,
    }
}
pub fn failure_from_error_code(code: &str) -> Option<FailureClass> {
    use FailureClass::*;
    Some(match code {
        "invalid_api_key" | "authentication_error" => Auth,
        "model_not_found" | "not_found_error" => ModelUnavailable,
        "rate_limit_exceeded" | "rate_limit_error" => RateLimited,
        "insufficient_quota"
        | "organization_usage_limit_exceeded"
        | "usage_limit_reached"
        | "usage_not_included" => Quota,
        "credit_balance_exhausted" | "billing_error" => Billing,
        "context_length_exceeded" => InputTooLarge,
        "server_is_overloaded" | "overloaded_error" => Overloaded,
        "api_error" | "server_error" => Provider,
        "invalid_request_error" => InvalidRequest,
        _ => return None,
    })
}
pub mod kimi;
pub mod muse;
pub(crate) fn segment(s: &str) -> String {
    const SET: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'~')
        .remove(b'.');
    percent_encoding::utf8_percent_encode(s, SET).to_string()
}
pub mod cursor;
pub mod cybion;
pub mod discovery;
pub mod durable;
mod inventories;
pub mod morph;
pub mod opencode;

pub fn failure_from_error_body(body: &str) -> Option<FailureClass> {
    let parsed = serde_json::from_str::<Value>(body).ok()?;
    let error = &parsed["error"];
    if let Some(kind) = failure_from_error_code(key(error, "code")) {
        return Some(kind);
    }
    if error["type"] == "invalid_request_error" {
        let message = key(error, "message").to_ascii_lowercase();
        return Some(if is_context_overflow(&message) {
            FailureClass::InputTooLarge
        } else {
            anthropic_limit(&message).unwrap_or(FailureClass::InvalidRequest)
        });
    }
    failure_from_error_code(key(error, "type"))
}
