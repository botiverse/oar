//! Explicit approval policies and host decisions for native requests.
use crate::RecordRef;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_with::skip_serializing_none;

/// Supplied per session, including when resuming. Omission retains the
/// adapter's usual unattended policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ApprovalPolicy {
    /// Leave permission requests pending for [Session::answer_approval](crate::Session::answer_approval).
    Host,
    /// Decline gated operations without persisting a denial.
    Decline,
}

#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalAction {
    pub title: Option<String>,
    pub kind: Option<String>,
    pub tool_call_id: Option<String>,
    pub tool_name: Option<String>,
    #[serde(default, deserialize_with = "crate::contracts::present")]
    pub input: Option<Value>,
}

/// The native choice and its original ID. Vendors can add new kinds.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalOption {
    pub option_id: String,
    pub label: Option<String>,
    pub kind: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApprovalPrompt {
    pub action: ApprovalAction,
    pub options: Vec<ApprovalOption>,
}

/// Use an exact option only when its native meaning is known. Such options
/// can grant lasting permissions. Only Muse choices accepting feedback can
/// receive a nonblank rejection reason.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ApprovalDecision {
    AllowOnce,
    Reject { reason: Option<String> },
    Cancel,
    Option { option_id: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnswerApprovalRejectionCode {
    UnknownRequest,
    AlreadyResolved,
    Unsupported,
    RuntimeExited,
    Disposed,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum AnswerApprovalOutcome {
    Answered {
        request_id: String,
        seq: i64,
        response: RecordRef,
    },
    Rejected {
        request_id: String,
        code: AnswerApprovalRejectionCode,
        reason: String,
    },
}
impl AnswerApprovalOutcome {
    pub(crate) fn rejected(
        id: &str,
        code: AnswerApprovalRejectionCode,
        reason: impl Into<String>,
    ) -> Self {
        Self::Rejected {
            request_id: id.into(),
            code,
            reason: reason.into(),
        }
    }
}

pub(crate) const PERMISSION_METHOD: &str = "session/request_permission";

pub(crate) const MUSE_APPROVAL: &str = "approval/request";

pub(crate) fn nonblank(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.trim().is_empty())
}

fn text(value: &Value) -> Option<String> {
    nonblank(value).map(str::to_owned)
}

pub(crate) fn safe_integer(value: &Value) -> Option<i64> {
    let n = value.as_f64()?;
    (n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0).then_some(n as i64)
}

/// Render the action the MSP asks the user to approve, without inventing a title.
pub(crate) fn approval_subject_text(subject: &Value) -> Option<String> {
    let get = |key: &str| text(&subject[key]);
    let join = |a: Option<String>, sep: &str, b: Option<String>| match (a, b) {
        (Some(a), Some(b)) => Some(format!("{a}{sep}{b}")),
        (a, b) => a.or(b),
    };
    match nonblank(&subject["kind"]).unwrap_or_default() {
        "shell" => get("command"),
        "fileAccess" => join(get("access"), " ", get("path")),
        "network" => {
            let port = safe_integer(&subject["port"])
                .map(|n| n.to_string())
                .or_else(|| get("port"));
            join(get("protocol"), "://", join(get("host"), ":", port))
        }
        "unixSocket" => get("path"),
        "process" => get("target"),
        _ => ["command", "path", "toolName", "itemId"]
            .into_iter()
            .find_map(get),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CodexApproval {
    Command,
    File,
    Permissions,
}

impl CodexApproval {
    pub(crate) fn parse(method: &str) -> Option<Self> {
        match method {
            "item/commandExecution/requestApproval" => Some(Self::Command),
            "item/fileChange/requestApproval" => Some(Self::File),
            "item/permissions/requestApproval" => Some(Self::Permissions),
            _ => None,
        }
    }

    // Keep the option list shown to a host identical to what a decision can select.
    // Structured policy amendments cannot be represented by a string option ID.
    pub(crate) fn offered(self, body: &Value) -> indexmap::IndexSet<&str> {
        match (self, body["availableDecisions"].as_array()) {
            (Self::Permissions, _) => Default::default(),
            (Self::Command, Some(values)) => values.iter().filter_map(nonblank).collect(),
            _ => ["accept", "acceptForSession", "decline", "cancel"]
                .into_iter()
                .collect(),
        }
    }

    fn prompt(self, body: &Value) -> ApprovalPrompt {
        let reason = || text(&body["reason"]);
        let item = text(&body["itemId"]);
        let (kind, title) = match self {
            Self::Command => (
                text(&body["kind"]).unwrap_or_else(|| "command".into()),
                text(&body["command"]).or_else(reason),
            ),
            Self::File => (
                "fileChange".into(),
                reason().or_else(|| text(&body["grantRoot"])),
            ),
            Self::Permissions => ("permissions".into(), reason()),
        };
        let input = if self == Self::Permissions && !body["permissions"].is_null() {
            &body["permissions"]
        } else {
            body
        };
        let action = ApprovalAction {
            title: title.or_else(|| item.clone()),
            kind: Some(kind),
            tool_call_id: item,
            tool_name: None,
            input: Some(input.clone()),
        };
        let options = self
            .offered(body)
            .into_iter()
            .map(|id| ApprovalOption {
                option_id: id.into(),
                kind: id.into(),
                label: None,
            })
            .collect();
        ApprovalPrompt { action, options }
    }
}

fn choices(values: &Value, id: &str, kind: &str, label: &str) -> Vec<ApprovalOption> {
    crate::runtimes::list(values)
        .iter()
        .filter_map(|choice| {
            Some(ApprovalOption {
                option_id: text(&choice[id])?,
                label: text(&choice[label]),
                kind: text(&choice[kind])?,
            })
        })
        .collect()
}

/// Read an ACP, stream-json, Muse MSP or Codex app-server approval request. Opaque IDs,
/// native option kinds and raw inputs are preserved. Unknown methods return None.
pub fn approval_of(ty: &str, body: &Value) -> Option<ApprovalPrompt> {
    if !body.is_object() {
        return None;
    }
    if ty == "can_use_tool" {
        let request = body["request"].as_object()?;
        if crate::user_question_of(ty, body).is_some() {
            return None;
        }
        let tool_name = request.get("tool_name").and_then(text);
        let action = ApprovalAction {
            title: request
                .get("description")
                .and_then(text)
                .or_else(|| tool_name.clone()),
            kind: Some("tool".into()),
            tool_call_id: request.get("tool_use_id").and_then(text),
            tool_name,
            input: request.get("input").cloned(),
        };
        let options = ["allow", "deny"]
            .into_iter()
            .map(|id| ApprovalOption {
                option_id: id.into(),
                kind: id.into(),
                label: None,
            })
            .collect();
        return Some(ApprovalPrompt { action, options });
    }
    if ty == MUSE_APPROVAL {
        let subject = &body["subject"];
        let action = ApprovalAction {
            title: approval_subject_text(subject)
                .or_else(|| text(&body["toolName"]))
                .or_else(|| text(&body["itemId"])),
            kind: text(&subject["kind"]),
            tool_call_id: text(&body["toolCallId"]).or_else(|| text(&body["itemId"])),
            tool_name: text(&body["toolName"]).or_else(|| text(&subject["toolName"])),
            input: body.get("rawArgs").cloned(),
        };
        let options = choices(&body["availableChoices"], "choiceId", "decision", "label");
        return Some(ApprovalPrompt { action, options });
    }
    if ty != PERMISSION_METHOD {
        return CodexApproval::parse(ty).map(|kind| kind.prompt(body));
    }
    let tool = &body["toolCall"];
    if !tool.is_object() {
        return None;
    }
    let meta = &tool["_meta"];
    let action = ApprovalAction {
        title: text(&tool["title"]),
        kind: text(&tool["kind"]),
        tool_call_id: text(&tool["toolCallId"]),
        tool_name: text(&tool["name"])
            .or_else(|| text(&tool["toolName"]))
            .or_else(|| text(&meta["codebuddy.ai/toolName"]))
            .or_else(|| text(&meta["toolName"])),
        input: tool.get("rawInput").cloned(),
    };
    let options = choices(&body["options"], "optionId", "kind", "name");
    Some(ApprovalPrompt { action, options })
}
