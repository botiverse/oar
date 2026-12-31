//! Structured app-server failures. Do not infer a class from arbitrary tool
//! output or user text echoed in an error.
use super::wire::NativeError;
use super::*;

fn instant(seconds: &Value) -> Option<String> {
    let ms = seconds.as_f64()? * 1000.;
    if !ms.is_finite() {
        return None;
    }
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms as i64)
        .map(|v| v.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

#[derive(Default)]
pub(super) struct QuotaWindow {
    shared: bool,
    turn: Option<String>,
    failed: bool,
    reset: Option<String>,
}
impl QuotaWindow {
    pub fn observe(&mut self, root: &str, method: &str, p: &Value) {
        if self.shared {
            return;
        }
        if p["threadId"]
            .as_str()
            .or_else(|| p["thread"]["id"].as_str())
            .is_some_and(|id| id != root)
            || matches!(
                key(&p["item"], "type"),
                "collabAgentToolCall" | "collabToolCall" | "subAgentActivity"
            )
        {
            *self = Self {
                shared: true,
                ..Default::default()
            };
            return;
        }
        match method {
            "turn/started" => {
                *self = Self {
                    turn: text(&p["turn"], "id"),
                    ..Default::default()
                }
            }
            "turn/completed" => *self = Self::default(),
            "item/started" if p["item"]["type"] == "contextCompaction" => self.reset = None,
            _ if self.failed || self.turn.is_none() => {}
            "account/rateLimits/updated" => {
                let limits = &p["rateLimits"];
                self.reset = None;
                if limits["limitId"] != "codex" {
                    return;
                }
                let mut exhausted = [&limits["primary"], &limits["secondary"]]
                    .into_iter()
                    .filter(|w| w["usedPercent"].as_f64().is_some_and(|n| n >= 100.))
                    .map(|w| instant(&w["resetsAt"]));
                if let Some(Some(first)) = exhausted.next()
                    && exhausted.all(|next| next.as_ref() == Some(&first))
                {
                    self.reset = Some(first)
                }
            }
            "error" if p["willRetry"] == false && p["turnId"].as_str() == self.turn.as_deref() => {
                self.failed = true
            }
            _ => {}
        }
    }
    pub fn failure(&self, root: bool, turn: &Value, reason: String) -> TurnOutcome {
        use FailureClass::*;
        let error = &turn["error"];
        let info = &error["codexErrorInfo"];
        let mut resets_at = None;
        let mut status = None;
        let failure = match info.as_str() {
            Some("unauthorized") => Auth,
            Some("modelNotFound") => ModelUnavailable,
            Some("usageLimitExceeded") => {
                if root && turn["id"].as_str() == self.turn.as_deref() {
                    resets_at = self.reset.clone()
                }
                Quota
            }
            Some("rateLimitExceeded") => RateLimited,
            Some("serverOverloaded") => Overloaded,
            Some("contextWindowExceeded") => InputTooLarge,
            Some("internalServerError") => Provider,
            Some("other") => {
                let message = key(error, "message");
                let body = message
                    .strip_prefix("Error running remote compact task: ")
                    .unwrap_or(message);
                let parsed = serde_json::from_str::<Value>(body).unwrap_or_default();
                let error = &parsed["error"];
                let kind = super::super::failure_from_error_body(body).unwrap_or(Unknown);
                if kind == Quota {
                    resets_at = instant(&error["resets_at"])
                }
                kind
            }
            None => {
                status = [
                    "httpConnectionFailed",
                    "responseStreamConnectionFailed",
                    "responseStreamDisconnected",
                    "responseTooManyFailedAttempts",
                ]
                .into_iter()
                .find_map(|k| u16::try_from(info[k]["httpStatusCode"].as_u64()?).ok());
                status.map(failure_from_status).unwrap_or(Unknown)
            }
            _ => Unknown,
        };
        TurnOutcome::Failed {
            failure,
            reason,
            status,
            credential: None,
            resets_at,
            rate_limit_type: None,
        }
    }
}

pub(super) fn control_error(method: &str, mut e: NativeError) -> ResponseBody {
    if method == "turn/steer" && !e.exited {
        e.message = format!("not_steerable: {}", e.message);
    }
    native_refusal(e)
}

pub(super) fn native_refusal(e: NativeError) -> ResponseBody {
    if e.exited {
        return e.refusal();
    }
    let n = &e.native;
    let code = n["code"].as_i64();
    let message = key(n, "message");
    let reason = e.message;
    let session_missing = code == Some(-32600) && message.starts_with("thread not found: ");
    let failure = match code {
        Some(-32602) if n["data"]["input_error_code"] == "input_too_large" => {
            Some(FailureClass::InputTooLarge)
        }
        Some(-32001) => Some(FailureClass::Overloaded),
        Some(-32600)
            if message.starts_with("failed to load configuration: ")
                || key(&n["data"], "type").starts_with("modelProvider") =>
        {
            Some(FailureClass::InvalidRequest)
        }
        _ => None,
    };
    let code = if session_missing {
        RejectionCode::SessionNotFound
    } else {
        RejectionCode::RuntimeRefused
    };
    ResponseBody::Rejected {
        code,
        reason,
        native: (!n.is_null()).then_some(e.native),
        failure,
    }
}
