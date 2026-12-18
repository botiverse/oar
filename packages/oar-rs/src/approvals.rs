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
/// can grant lasting permissions. A rejection reason is never sent via ACP.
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

/// Read an ACP permission request without normalizing opaque option IDs.
/// Returns None for other kinds of host requests.
pub fn approval_of(ty: &str, body: &Value) -> Option<ApprovalPrompt> {
    if ty != PERMISSION_METHOD || !body["toolCall"].is_object() {
        return None;
    }
    fn text(value: &Value) -> Option<String> {
        value
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
    }
    let tool = &body["toolCall"];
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
    let options = crate::runtimes::list(&body["options"])
        .iter()
        .filter_map(|choice| {
            Some(ApprovalOption {
                option_id: text(&choice["optionId"])?,
                label: text(&choice["name"]),
                kind: text(&choice["kind"])?,
            })
        })
        .collect();
    Some(ApprovalPrompt { action, options })
}
