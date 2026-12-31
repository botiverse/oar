//! app-server v2 approval routing and native decision payloads.
use super::*;

pub(super) fn launch_sandbox(o: &SessionOptions) -> Option<String> {
    let configured = env_value(&o.env, "OAR_CODEX_SANDBOX");
    if o.approvals.is_some() {
        return Some(
            if configured.as_deref() == Some(std::ffi::OsStr::new("read-only")) {
                "read-only"
            } else {
                "workspace-write"
            }
            .into(),
        );
    }
    if o.native_permissions.is_some() {
        return None;
    }
    let mode = configured.unwrap_or_else(|| "danger-full-access".into());
    (mode != "inherit").then(|| mode.to_string_lossy().into_owned())
}

pub(super) fn apply(o: &SessionOptions, params: &mut Value) {
    if o.approvals.is_some() {
        params["approvalPolicy"] = "on-request".into();
        params["approvalsReviewer"] = "user".into();
    } else if o.native_permissions.is_none() {
        params["approvalPolicy"] = "never".into();
    }
    // Persisted rollout permissions take precedence over CLI config on resume.
    if o.resume.is_some()
        && !overrides_sandbox(&o.launch_args)
        && let Some(mode) = launch_sandbox(o)
        && matches!(
            mode.as_str(),
            "danger-full-access" | "workspace-write" | "read-only"
        )
    {
        params["sandbox"] = mode.into();
    }
}

pub(super) fn verify(o: &SessionOptions, method: &str, reply: &Value) -> Result<()> {
    if o.approvals.is_none()
        || !["approvalPolicy", "approvalsReviewer", "sandbox"]
            .iter()
            .any(|key| reply.get(*key).is_some())
    {
        // Older servers omit all three fields.
        return Ok(());
    }
    let unsafe_sandbox =
        reply["sandbox"]["type"] == "dangerFullAccess" && !overrides_sandbox(&o.launch_args);
    if reply["approvalPolicy"] != "on-request"
        || reply["approvalsReviewer"] != "user"
        || unsafe_sandbox
    {
        let detail = if unsafe_sandbox {
            " (sandbox dangerFullAccess)"
        } else {
            ""
        };
        return Err(Error::unsupported(
            "approvals",
            format!(
                "Codex {method} did not confirm approvalPolicy on-request with approvalsReviewer user{detail}"
            ),
        ));
    }
    Ok(())
}

pub(in crate::runtimes) fn response(
    kind: CodexApproval,
    params: &Value,
    decision: ApprovalDecision,
) -> Option<Value> {
    use ApprovalDecision::*;
    if kind == CodexApproval::Permissions {
        let mut permissions = json!({});
        match decision {
            AllowOnce => {
                for key in ["network", "fileSystem"] {
                    if !params["permissions"][key].is_null() {
                        permissions[key] = params["permissions"][key].clone();
                    }
                }
            }
            Reject { .. } | Cancel => {}
            Option { .. } => return None,
        }
        return Some(json!({"permissions":permissions,"scope":"turn"}));
    }
    // The app-server accepts decline even when only accept, cancel and a
    // structured amendment were advertised. Exact option IDs must be offered.
    let id = match &decision {
        Reject { .. } => return Some(json!({"decision":"decline"})),
        AllowOnce => "accept",
        Cancel => "cancel",
        Option { option_id } => option_id.as_str(),
    };
    kind.offered(params)
        .contains(id)
        .then(|| json!({"decision":id}))
}
