//! Runtime-aware tool actions, labels, host requests and recovery advice.
use crate::*;
use indexmap::{IndexMap, IndexSet};
use runtimes::{key, list};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::LazyLock;

#[derive(Clone, Debug, Copy, Hash, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolActionKind {
    RunCommand,
    ReadFile,
    EditFile,
    Search,
    Web,
    Fetch,
    Subagent,
    Mcp,
    Wait,
    Other,
}
#[derive(Clone, Debug, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolState {
    Writing,
    Running,
    Done,
    Failed,
}
#[serde_with::skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolAction {
    pub kind: ToolActionKind,
    pub detail: Option<String>,
    pub paths: Option<Vec<String>>,
    pub command: Option<String>,
    pub description: Option<String>,
    #[serde(serialize_with = "crate::contracts::optional_number")]
    pub duration_ms: Option<f64>,
}
#[derive(Deserialize)]
struct Labels {
    writing: String,
    running: String,
    done: String,
    failed: String,
    singular: String,
    plural: String,
}
#[derive(Deserialize)]
struct Table {
    tools: IndexMap<String, IndexMap<String, ToolActionKind>>,
    labels: IndexMap<ToolActionKind, Labels>,
}
static TOOLS: LazyLock<Table> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../assets/tool-actions.json"))
        .expect("bundled tool labels")
});
fn tool_kind(runtime: &str, tool: &str, input: &Value) -> ToolActionKind {
    if let Some(found) = TOOLS.tools.get(runtime).and_then(|row| row.get(tool)) {
        return *found;
    }
    if tool.starts_with("mcp__")
        || runtime == "antigravity"
            && tool.strip_prefix("mcp_").is_some_and(|s| {
                s.char_indices()
                    .any(|(i, c)| c == '_' && i > 0 && i + 1 < s.len())
            })
        || runtime == "factory"
            && !tool.starts_with("___")
            && !tool.ends_with("___")
            && tool.contains("___")
            && !tool.contains(['\n', '\r'])
        || runtime == "qwen" && tool == "tool_call" && key(input, "name").starts_with("mcp__")
    {
        return ToolActionKind::Mcp;
    }
    ToolActionKind::Other
}
fn nonempty(v: &Value) -> Option<String> {
    v.as_str().filter(|s| !s.is_empty()).map(String::from)
}
fn paths(runtime: &str, tool: &str, input: &Value) -> Option<Vec<String>> {
    let fields: &[&str] = match (runtime, tool) {
        ("codex", "fileChange") => {
            let paths: IndexSet<_> = list(input)
                .iter()
                .flat_map(|v| [&v["path"], &v["kind"]["move_path"]])
                .filter_map(nonempty)
                .collect();
            return (!paths.is_empty()).then(|| paths.into_iter().collect());
        }
        ("claude", "NotebookEdit") => &["notebook_path"],
        ("antigravity", "edit_file" | "read_file") => &["Path"],
        ("grok", "read_file") => &["target_file"],
        _ => &["path", "file_path", "filePath", "file"],
    };
    fields
        .iter()
        .find_map(|k| nonempty(&input[*k]))
        .map(|p| vec![p])
}
pub fn classify_tool(runtime: &str, tool: &str, raw: Option<&str>) -> ToolAction {
    use ToolActionKind::*;
    let runtime = runtime.strip_suffix("-aimock").unwrap_or(runtime);
    let input: Value = raw
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    let kind = tool_kind(runtime, tool, &input);
    let mut command = None;
    let mut description = None;
    let mut duration_ms = None;
    match (runtime, tool, kind) {
        ("codex", "commandExecution", _) => {
            command = raw
                .filter(|s| !s.is_empty() && !input.is_object())
                .map(String::from)
        }
        ("codex", "sleep", _) => duration_ms = input["durationMs"].as_f64().filter(|&n| n > 0.),
        ("antigravity", _, RunCommand) => {
            command = nonempty(&input["CommandLine"]);
            description = nonempty(&input["toolSummary"])
        }
        (_, _, RunCommand) => {
            command = nonempty(&input["command"]);
            if matches!(runtime, "claude" | "grok" | "dsh" | "factory") {
                description = nonempty(
                    &input[if runtime == "factory" {
                        "summary"
                    } else {
                        "description"
                    }],
                )
            }
        }
        ("claude" | "kimi" | "opencode", _, Subagent) => {
            description = nonempty(&input["description"])
        }
        _ => {}
    }
    let paths = if matches!(kind, ReadFile | EditFile) {
        paths(runtime, tool, &input)
    } else {
        None
    };
    let detail = paths
        .as_ref()
        .and_then(|p| p.first())
        .cloned()
        .or_else(|| {
            let first = if kind == Search {
                &["pattern", "query"][..]
            } else {
                &[]
            };
            first
                .iter()
                .copied()
                .chain([
                    "command",
                    "cmd",
                    "path",
                    "file_path",
                    "filePath",
                    "file",
                    "pattern",
                    "query",
                    "url",
                ])
                .find_map(|k| {
                    nonempty(&input[k]).or_else(|| list(&input[k]).last().and_then(nonempty))
                })
        })
        .or_else(|| command.clone())
        .or_else(|| match kind {
            Subagent => description.clone(),
            Other => Some(tool.to_string()),
            _ => None,
        });
    ToolAction {
        kind,
        detail,
        paths,
        command,
        description,
        duration_ms,
    }
}
pub fn tool_action_label(kind: ToolActionKind, state: ToolState) -> &'static str {
    let row = &TOOLS.labels[&kind];
    match state {
        ToolState::Writing => &row.writing,
        ToolState::Running => &row.running,
        ToolState::Done => &row.done,
        ToolState::Failed => &row.failed,
    }
}
pub fn phase_label(phase: &RunningPhase, runtime: Option<&str>) -> String {
    match phase {
        RunningPhase::WaitingModel => "Waiting for model".into(),
        RunningPhase::Thinking => "Thinking".into(),
        RunningPhase::Responding => "Responding".into(),
        RunningPhase::Compacting => "Compacting context".into(),
        RunningPhase::Tool { tool, writing, .. } => {
            let mut name = tool.as_str();
            let writing = *writing == Some(true);
            if let Some(runtime) = runtime {
                let kind = classify_tool(runtime, tool, None).kind;
                if !matches!(kind, ToolActionKind::Other | ToolActionKind::Mcp) {
                    return tool_action_label(
                        kind,
                        if writing {
                            ToolState::Writing
                        } else {
                            ToolState::Running
                        },
                    )
                    .into();
                }
                if let Some(s) = name.strip_prefix("mcp__")
                    && let Some((server, t)) = s.rsplit_once("__")
                    && !server.is_empty()
                {
                    name = t
                }
            }
            if writing {
                format!("Writing {name} arguments")
            } else {
                format!("Running {name}")
            }
        }
    }
}
pub fn task_status_label(status: TaskStatus) -> &'static str {
    match status {
        TaskStatus::Pending => "Pending",
        TaskStatus::Running => "Running",
        TaskStatus::Paused => "Paused",
        TaskStatus::Completed => "Completed",
        TaskStatus::Stopped => "Stopped",
        TaskStatus::Failed => "Failed",
    }
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AppRequestKind {
    Approval,
    Question,
    Service,
    Unknown,
}
fn claude_question<'a>(ty: &str, body: &'a Value) -> Option<&'a Value> {
    let r = &body["request"];
    (ty == "can_use_tool" && r["tool_name"] == "AskUserQuestion" && r["input"].is_object())
        .then_some(&r["input"])
}
pub fn app_request_kind(ty: &str, body: Option<&Value>) -> AppRequestKind {
    use AppRequestKind::*;
    if body.is_some_and(|v| claude_question(ty, v).is_some()) {
        return Question;
    }
    match ty {
        "can_use_tool"
        | "approval"
        | MUSE_APPROVAL
        | "session/request_permission"
        | "item/commandExecution/requestApproval"
        | "item/fileChange/requestApproval"
        | "item/permissions/requestApproval" => Approval,
        "elicitation/create"
        | "elicitation"
        | "item/tool/requestUserInput"
        | "mcpServer/elicitation/request" => Question,
        "terminal/create"
        | "terminal/output"
        | "terminal/wait_for_exit"
        | "terminal/kill"
        | "terminal/release"
        | "fs/read_text_file"
        | "fs/write_text_file" => Service,
        _ => Unknown,
    }
}
pub fn app_request_text(ty: &str, body: &Value) -> Option<String> {
    let questions = |v: &Value| {
        list(&v["questions"])
            .iter()
            .map(|q| key(q, "question"))
            .filter(|s| !s.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n")
    };
    if let Some(ask) = claude_question(ty, body) {
        let s = questions(ask);
        return Some(if s.is_empty() {
            "AskUserQuestion".to_owned()
        } else {
            s
        });
    }
    let s = match ty {
        "elicitation" => key(&body["request"], "message"),
        "can_use_tool" => key(&body["request"], "tool_name"),
        "mcpServer/elicitation/request" | "elicitation/create" => key(body, "message"),
        "item/tool/requestUserInput" => {
            let s = questions(body);
            return (!s.is_empty()).then_some(s);
        }
        "item/commandExecution/requestApproval" => {
            nonblank(&body["command"]).unwrap_or_else(|| key(body, "reason"))
        }
        "item/fileChange/requestApproval" => {
            nonblank(&body["reason"]).unwrap_or_else(|| key(body, "grantRoot"))
        }
        "item/permissions/requestApproval" => key(body, "reason"),
        MUSE_APPROVAL => {
            return approval_subject_text(&body["subject"])
                .or_else(|| nonblank(&body["toolName"]).map(str::to_owned));
        }
        "session/request_permission" => key(&body["toolCall"], "title"),
        _ => return None,
    };
    (!s.trim().is_empty()).then(|| s.to_owned())
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RetryTiming {
    Now,
    Later,
    No,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FailureAdvice {
    pub retry: RetryTiming,
    pub user_action: bool,
}
pub fn failure_advice(f: FailureClass) -> FailureAdvice {
    use FailureClass::*;
    FailureAdvice {
        retry: match f {
            RateLimited | Overloaded | Provider | RuntimeExited => RetryTiming::Now,
            Quota => RetryTiming::Later,
            _ => RetryTiming::No,
        },
        user_action: matches!(f, Auth | Billing | ModelUnavailable | InputTooLarge),
    }
}
pub fn failure_text(f: FailureClass, runtime: &str, issue: Option<CredentialProblem>) -> String {
    use FailureClass::*;
    let suffix = match f {
        Auth => match issue {
            Some(CredentialProblem::Missing) => " is not signed in.",
            Some(CredentialProblem::Rejected) => "'s credentials were rejected.",
            None => " could not authenticate.",
        },
        Quota => " reported that its usage limit was reached.",
        RateLimited => " was rate limited by its provider.",
        Billing => " reported a billing or credit problem.",
        ModelUnavailable => " cannot use the selected model.",
        InputTooLarge => return format!("The input is too large for {runtime}."),
        LimitReached => " stopped at the turn or budget limit set for it.",
        OutputSchema => " could not produce output matching the output schema.",
        ModelRefused => return format!("The model used by {runtime} declined to answer."),
        InvalidRequest => " rejected the request as invalid.",
        Overloaded => " reported that its provider is overloaded.",
        Provider => " reported a provider error.",
        RuntimeExited => " exited before the turn finished.",
        Unknown => return "The turn failed.".into(),
    };
    format!("{runtime}{suffix}")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolCount {
    pub kind: ToolActionKind,
    pub count: usize,
}
pub fn tool_group_summary(counts: &[ToolCount], running: bool) -> String {
    if counts.is_empty() {
        return if running {
            "Thinking…".into()
        } else {
            "Thought".into()
        };
    }
    let mut merged = IndexMap::new();
    for item in counts {
        let kind = if item.kind == ToolActionKind::Mcp {
            ToolActionKind::Other
        } else {
            item.kind
        };
        *merged.entry(kind).or_insert(0usize) += item.count
    }
    merged
        .into_iter()
        .enumerate()
        .map(|(pos, (kind, count))| {
            let l = &TOOLS.labels[&kind];
            let mut text = if count == 1 {
                l.singular.clone()
            } else {
                l.plural.replace("{}", &count.to_string())
            };
            if pos != 0
                && let Some(first) = text.get_mut(0..1)
            {
                first.make_ascii_lowercase()
            }
            text
        })
        .collect::<Vec<_>>()
        .join(", ")
}
