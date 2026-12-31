//! ACP carries failures on both JSON-RPC errors and successful prompt replies.
//! Only inspect vendor fields in the corresponding profile.
use super::*;
use crate::EventBody as Event;
use FailureClass::*;
use regex::Regex;
use std::sync::LazyLock;

fn reason(v: &Value) -> String {
    let mut reason = text(v, "message")
        .or_else(|| text(v, "error"))
        .or_else(|| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| "ACP prompt failed".into());
    if let Some(data) = v["data"].as_str().filter(|v| !v.is_empty()) {
        reason.push_str(": ");
        reason.push_str(data);
    }
    reason
}
fn failed(failure: FailureClass, reason: String, status: Option<u16>) -> TurnOutcome {
    TurnOutcome::Failed {
        failure,
        reason,
        status,
        credential: None,
        resets_at: None,
        rate_limit_type: None,
    }
}
fn devin_auth(v: &Value) -> bool {
    let lower = key(v, "message").to_ascii_lowercase();
    v["code"].is_number()
        && [
            "authentication required",
            "invalid api key",
            "not logged in",
        ]
        .iter()
        .any(|s| lower.contains(s))
}
fn worker_exited(v: &Value) -> bool {
    static EXITED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"^(?:Failed to start a Antigravity process(?: for the session)?: initialize: worker exited \(code -32603\)|The Antigravity process serving this session exited unexpectedly\b)"
    ).unwrap()
    });
    EXITED.is_match(key(v, "message"))
}
fn bounded(mut reason: String, limit: usize) -> String {
    let mut remaining = limit;
    for (i, ch) in reason.char_indices() {
        if ch.len_utf16() > remaining {
            reason.truncate(i);
            reason.push('…');
            break;
        }
        remaining -= ch.len_utf16();
    }
    reason
}
pub(super) fn missing_session(runtime: &str, v: &Value) -> bool {
    match runtime {
        "grok" => v["data"]["code"] == "FS_NOT_FOUND",
        "devin" => {
            v["code"] == -32016 && v["data"]["cognition.ai/errorKind"] == "session_not_found"
        }
        "dim" | "oi" => v["code"] == -32002,
        "vibe" => {
            v["code"] == -32602
                && (v["data"]["session_id"].is_string()
                    || key(v, "message").starts_with("Session not found:"))
        }
        "fx" => v["code"] == -32602 && v["message"] == "Session not found",
        _ => false,
    }
}

pub(super) fn open_error(runtime: &str, method: &str, e: wire::NativeError) -> Error {
    let v = &e.native;
    let Some(code) = v["code"].as_i64() else {
        return Error::protocol(e.message);
    };
    let mut reason = reason(v);
    let model = matches!(method, "session/set_model" | "session/set_config_option");
    let failure = match code {
        -32000 => Auth,
        -32602 if model => ModelUnavailable,
        -31001 if runtime == "vibe" => RateLimited,
        _ if runtime == "devin" && devin_auth(v) => Auth,
        _ if runtime == "bub"
            && model
            && key(&v["data"], "details")
                .starts_with("invalid value for ACP config option model: ") =>
        {
            reason = key(&v["data"], "details").into();
            ModelUnavailable
        }
        -32603
            if runtime == "antigravity"
                && matches!(method, "session/new" | "session/resume" | "session/list")
                && worker_exited(v) =>
        {
            reason = bounded(reason, 1024);
            RuntimeExited
        }
        _ => return Error::protocol(reason),
    };
    Error::runtime_failure(failure, reason).with_diagnostic(method, e.native)
}

fn antigravity_quota(reason: &str, at: i64, standalone: bool) -> Option<TurnOutcome> {
    static QUOTA: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"Individual quota reached\. Please upgrade your subscription to increase your limits\. Resets in (?:([0-9]+)h)?(?:([0-9]+)m)?(?:([0-9]+)s)?\."
    ).unwrap()
    });
    let captures = QUOTA
        .captures_iter(reason)
        .find(|m| m.iter().skip(1).any(|v| v.is_some()))?;
    if standalone && reason != format!("\n⚠ {}\n", &captures[0]) {
        return None;
    }
    let mut seconds = 0i64;
    for (index, factor) in [(1, 3600), (2, 60), (3, 1)] {
        if let Some(n) = captures.get(index) {
            seconds = seconds.checked_add(n.as_str().parse::<i64>().ok()?.checked_mul(factor)?)?;
        }
    }
    let resets_at = utc_instant_from_millis(at.checked_add(seconds.checked_mul(1000)?)?)?;
    Some(TurnOutcome::Failed {
        failure: Quota,
        reason: reason.to_owned(),
        resets_at: Some(resets_at),
        credential: None,
        status: None,
        rate_limit_type: None,
    })
}

fn grok_limit(reason: &str) -> FailureClass {
    static NAME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"API error \(status [^)]*\): ([a-zA-Z0-9_.-]+):").unwrap());
    if reason.contains("subscription:free-usage-exhausted") {
        return Quota;
    }
    NAME.captures(reason)
        .and_then(|c| failure_from_error_code(&c[1]))
        .filter(|f| matches!(f, Quota | Billing))
        .unwrap_or(RateLimited)
}

fn status(v: &Value) -> Option<u16> {
    v.as_u64()?.try_into().ok()
}
fn nonempty(v: &Value, name: &str) -> Option<String> {
    text(v, name).filter(|v| !v.trim().is_empty())
}
fn codebuddy(data: &Value, base: String, require_signal: bool) -> Option<TurnOutcome> {
    let status = status(&data["statusCode"]);
    let code = ["code", "type"]
        .iter()
        .find_map(|name| failure_from_error_code(key(data, name)));
    let failure = match key(data, "category") {
        "cancelled" => return Some(TurnOutcome::Aborted),
        "quota" => code
            .filter(|c| matches!(c, RateLimited | Quota | Billing))
            .unwrap_or(Quota),
        "auth" | "custom_model_auth" => Auth,
        "context_overflow" => InputTooLarge,
        "network" => Unknown,
        "model_service" | "empty_model_response" => Provider,
        cat if require_signal && cat != "internal" && status.is_none() && code.is_none() => {
            return None;
        }
        _ => code
            .or_else(|| status.map(failure_from_status))
            .unwrap_or(Unknown),
    };
    let reason = match base.trim() {
        "" | "Internal error" => nonempty(data, "details")
            .or_else(|| nonempty(data, "message"))
            .unwrap_or_else(|| {
                if base.trim().is_empty() {
                    "CodeBuddy ACP prompt failed".into()
                } else {
                    base.trim().into()
                }
            }),
        _ => base,
    };
    Some(failed(failure, reason, status))
}
fn codebuddy_reply(v: &Value) -> Option<TurnOutcome> {
    let meta = &v["_meta"];
    let outcome = meta["codebuddy.ai/outcome"].as_str();
    let raw = meta.get("codebuddy.ai/errorMessage");
    if !outcome.is_some_and(|v| v.starts_with("FAILED"))
        && (v["stopReason"] != "refusal" || raw.is_none())
    {
        return None;
    }
    let raw = raw.and_then(Value::as_str);
    let parsed = raw
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .filter(Value::is_object)
        .unwrap_or_default();
    let error = &parsed["error"];
    let data = parsed
        .get("data")
        .filter(|d| d.is_object())
        .unwrap_or(&error["data"]);
    let message = nonempty(&parsed, "message")
        .or_else(|| nonempty(error, "message"))
        .unwrap_or_else(|| {
            raw.filter(|s| !s.is_empty() && parsed.is_null())
                .or(outcome)
                .unwrap_or_else(|| key(v, "stopReason"))
                .into()
        });
    codebuddy(data, message, false)
}
fn provider_error(runtime: &str, reason: &str) -> Option<TurnOutcome> {
    let rest = reason.strip_prefix(if runtime == "bub" {
        "Provider returned HTTP "
    } else {
        "HTTP "
    })?;
    let (digits, body) = match rest.split_once(": ") {
        Some(pair) => pair,
        None if runtime == "fx" => (rest, ""),
        _ => return None,
    };
    if digits.len() != 3 || !digits.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let status = digits.parse().ok()?;
    let failure = if status == 401 {
        Auth
    } else if runtime == "oi" {
        match classify_failure(body) {
            named @ (InputTooLarge | Quota | Billing) => named,
            _ => failure_from_status(status),
        }
    } else {
        failure_from_error_body(body).unwrap_or_else(|| failure_from_status(status))
    };
    Some(failed(failure, reason.to_owned(), Some(status)))
}

/// State required by profiles that encode a rejection as an ordinary message
/// or in a retry notification. It is scoped to a single root turn.
#[derive(Default)]
pub(super) struct TurnEvidence {
    retry: Option<FailureClass>,
    message: String,
    message_id: Option<String>,
    after_tool: bool,
    pub(super) blocked: bool,
    at: i64,
}
impl TurnEvidence {
    pub fn observe(&mut self, runtime: &str, p: &Packet, events: &[Event]) {
        let u = &p.native["update"];
        let kind = p.method.as_str();
        match runtime {
            "grok"
                if kind == "_x.ai/session_notification"
                    && u["sessionUpdate"] == "retry_state"
                    && matches!(key(u, "type"), "failed" | "exhausted") =>
            {
                self.retry = match key(u, "error_type") {
                    "auth" => Some(Auth),
                    "rate_limited" => Some(RateLimited),
                    "context_length" => Some(InputTooLarge),
                    "api" => Some(Provider),
                    _ => None,
                };
            }
            "fx" => match kind {
                "tool_call" | "tool_call_update" | "agent_thought_chunk" => *self = Self::default(),
                "agent_message_chunk" => {
                    let id = text(u, "messageId");
                    if self.message_id != id {
                        self.message_id = id;
                        self.message.clear();
                    }
                    for event in events {
                        if let Event::TextDelta { text, .. } = event {
                            self.message.push_str(text)
                        }
                    }
                }
                _ => {}
            },
            "antigravity" => match kind {
                "tool_call" | "tool_call_update" => {
                    *self = Self {
                        after_tool: true,
                        ..Default::default()
                    }
                }
                "session_info_update"
                | "config_option_update"
                | "available_commands_update"
                | "current_mode_update" => {}
                "usage_update" => self.blocked |= !self.message.is_empty(),
                "agent_message_chunk" => {
                    let Some(text) = events.iter().find_map(|e| {
                        if let Event::TextDelta { text, .. } = e {
                            Some(text)
                        } else {
                            None
                        }
                    }) else {
                        self.blocked = true;
                        return;
                    };
                    if self.message.encode_utf16().count() + text.encode_utf16().take(257).count()
                        > 256
                    {
                        self.blocked = true;
                        return;
                    }
                    self.message.push_str(text);
                    self.at = p.at.received_at.unwrap_or_else(now_ms);
                }
                _ => self.blocked = true,
            },
            _ => {}
        }
    }
    fn error(&self, runtime: &str, p: &Packet) -> TurnOutcome {
        let v = &p.native;
        let reason = reason(v);
        let code = v["code"].as_i64();
        if code == Some(-32000) {
            return TurnOutcome::failed(Auth, reason);
        }
        let data = &v["data"];
        match runtime {
            "opencode" if code == Some(-32603) => {
                let class = match key(data, "errorName") {
                    "provider.free-limit"
                    | "provider.go-limit"
                    | "provider.budget-limit"
                    | "provider.model-budget-limit"
                    | "provider.quota" => Quota,
                    "provider.rate-limit" => RateLimited,
                    _ => return failure(reason),
                };
                return TurnOutcome::failed(class, reason);
            }
            "grok" => {
                if code == Some(-32003) {
                    return failed(grok_limit(&reason), reason, Some(429));
                }
                let status = status(&data["http_status"]);
                let by_status = status.map(failure_from_status).filter(|c| *c != Unknown);
                if let Some(f) = self
                    .retry
                    .filter(|f| *f != Provider)
                    .or(by_status)
                    .or(self.retry)
                {
                    return failed(f, reason, status);
                }
            }
            "codebuddy" => {
                if let Some(outcome) = codebuddy(data, reason.clone(), true) {
                    return outcome;
                }
            }
            "antigravity" if code.is_some() => {
                if let Some(outcome) =
                    antigravity_quota(&reason, p.at.received_at.unwrap_or_else(now_ms), false)
                {
                    return outcome;
                }
            }
            "dim" => {
                let credential = if reason.starts_with("Missing credential environment variable: ")
                {
                    CredentialProblem::Missing
                } else if reason.starts_with("The provider rejected the credentials: ") {
                    CredentialProblem::Rejected
                } else {
                    return failure(reason);
                };
                return TurnOutcome::Failed {
                    failure: Auth,
                    reason,
                    credential: Some(credential),
                    status: None,
                    resets_at: None,
                    rate_limit_type: None,
                };
            }
            "devin" if devin_auth(v) => return TurnOutcome::failed(Auth, reason),
            "vibe" if code == Some(-31001) => return TurnOutcome::failed(RateLimited, reason),
            "bub" => {
                if let Some(details) = first_string(data, &["details"]) {
                    return provider_error(runtime, &details).unwrap_or_else(|| failure(details));
                }
            }
            "oi" if code == Some(-32603) => {
                if let Some(outcome) = provider_error(runtime, &reason) {
                    return outcome;
                }
            }
            _ => {}
        }
        failure(reason)
    }
    pub fn outcome(&self, runtime: &str, p: &Packet, aborting: bool) -> TurnOutcome {
        if p.error {
            return if aborting {
                TurnOutcome::Aborted
            } else {
                self.error(runtime, p)
            };
        }
        let v = &p.native;
        let stop = key(v, "stopReason");
        if stop == "cancelled" {
            return TurnOutcome::Aborted;
        }
        match runtime {
            "codebuddy" => {
                if let Some(outcome) = codebuddy_reply(v) {
                    return outcome;
                }
            }
            "antigravity"
                if stop == "end_turn"
                    && !self.blocked
                    && (self.after_tool || v.get("usage").is_none()) =>
            {
                if let Some(outcome) = antigravity_quota(&self.message, self.at, true) {
                    return outcome;
                }
            }
            "fx" if stop == "refusal" => {
                let reason = self.message.trim();
                if reason.is_empty() {
                    return TurnOutcome::failed(
                        Unknown,
                        "fx ended the turn as failed and left it out of the session history",
                    );
                }
                if reason == "Blocked by the content filter. Change your request and send it again."
                {
                    return TurnOutcome::failed(ModelRefused, reason);
                }
                return provider_error(runtime, reason).unwrap_or_else(|| failure(reason));
            }
            _ => {}
        }
        if stop == "refusal" {
            return TurnOutcome::failed(ModelRefused, "refusal");
        }
        if runtime == "grok" {
            let meta = &v["_meta"];
            if let Some(reason) = text(meta, "structuredOutputError") {
                return TurnOutcome::failed(OutputSchema, reason);
            }
            return TurnOutcome::Completed {
                structured_output: meta.get("structuredOutput").cloned(),
            };
        }
        TurnOutcome::completed()
    }
}
