//! Provider error mapping and the Pi 1.9.0 context-overflow predicate.
//! Adapted from @earendil-works/pi-ai (MIT, see NOTICE).
use super::*;
use regex::Regex;
use std::sync::LazyLock;

fn overflow(msg: &Value) -> bool {
    if msg["stopReason"] != "error" {
        return false;
    }
    let message = key(msg, "errorMessage");
    static EXCLUDED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:Throttling error|Service unavailable):|rate limit|too many requests")
            .unwrap()
    });
    if EXCLUDED.is_match(message) {
        return false;
    }
    static OVERFLOW: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(&format!("(?i){}",[
        r"prompt (?:is )?too long",
        r"prompt exceeds max length",
        r"(?-u:\b)request_too_large(?-u:\b)",
        r"decoded body exceeds [0-9]+ bytes",
        r"input is too long for requested model",
        r"exceeds the context window",
        r"exceeds (?:the )?(?:model'?s )?maximum context length(?: of [0-9,]+ tokens?|\s*\([0-9,]+\))",
        r"context window exceeded",
        r"input token count.*exceeds the maximum",
        r"maximum prompt length is [0-9]+",
        r"reduce the length of the messages",
        r"maximum context length is [0-9]+ tokens",
        r"exceeds (?:the )?maximum allowed input length of [0-9,]+ tokens?",
        r"input \([0-9]+ tokens\) is longer than the model'?s context length \([0-9]+ tokens\)",
        r"exceeds the limit of [0-9]+",
        r"exceeds the available context size",
        r"greater than the context length",
        r"context window exceeds limit",
        r"exceeded model token limit",
        r"too large for model with [0-9]+ maximum context length",
        r"prompt has [0-9,]+ tokens?, but the configured context size is [0-9,]+ tokens?",
        r"model_context_window_exceeded",
        r"range of input length should be",
        r"context[_ ]length[_ ]exceeded|too many tokens|token limit exceeded",
        r"^(?:[a-z0-9_ -]+ API error \(413\):|413(?:\s|:|$))",
    ].join("|"))).unwrap()
    });
    static CEREBRAS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^4(?:00|13)\s*(?:status code)?\s*\(no body\)").unwrap());
    OVERFLOW.is_match(message) || msg["provider"] == "cerebras" && CEREBRAS.is_match(message)
}
const ULTRA_EXPIRED: &str = "OAuth refresh failed for google-ai-ultra: Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again.";

pub(super) fn provider_failure(msg: &Value, fallback: &str) -> TurnOutcome {
    let reason = msg["errorMessage"].as_str().unwrap_or(fallback);
    let prefixed = reason
        .split_once(' ')
        .filter(|(s, _)| s.len() == 3 && s.bytes().all(|c| c.is_ascii_digit()));
    let status = prefixed.and_then(|(s, _)| s.parse().ok());
    let body = prefixed.map_or(reason, |(_, body)| body);
    let failure = if reason == ULTRA_EXPIRED {
        FailureClass::Auth
    } else if overflow(msg) {
        FailureClass::InputTooLarge
    } else {
        failure_from_error_body(body)
            .or_else(|| status.map(failure_from_status))
            .unwrap_or(FailureClass::Unknown)
    };
    TurnOutcome::Failed {
        failure,
        reason: reason.to_owned(),
        status,
        resets_at: None,
        rate_limit_type: None,
        credential: (reason == ULTRA_EXPIRED).then_some(CredentialProblem::Rejected),
    }
}
