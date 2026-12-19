//! Text envelope for handing reports back to another session.
use super::*;
use regex::Regex;
use std::sync::LazyLock;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ReportOutcome {
    Completed,
    Aborted,
    Failed { reason: String },
}
#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ParsedReport {
    pub id: String,
    pub name: Option<String>,
    pub runtime: String,
    pub turn: u64,
    pub outcome: ReportOutcome,
    pub session_id: String,
    pub body: String,
}
pub fn report_origin(report: &SubagentReport) -> InputOrigin {
    InputOrigin {
        kind: OriginKind::Notification,
        source: Some(format!("subagent:{}", report.id)),
    }
}
pub fn format_report(report: &SubagentReport) -> String {
    let outcome = match &report.outcome {
        TurnOutcome::Completed { .. } => "completed".into(),
        TurnOutcome::Aborted => "aborted".into(),
        TurnOutcome::Failed { reason, .. } => format!("failed: {reason}"),
    };
    let name = report
        .name
        .as_ref()
        .filter(|name| **name != report.id)
        .map(|name| format!(" ({name})"))
        .unwrap_or_default();
    format!(
        "[subagent {}{name} on {}, turn {}: {outcome}; session {}]\n{}",
        report.id, report.runtime, report.turn, report.session_id, report.text
    )
}
pub fn parse_report(text: &str) -> Option<ParsedReport> {
    static FIELDS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?s)^\[subagent (.+?) on ([^\s,]+), turn ([1-9][0-9]*): (.*?); session ([^\s\]]+)\]\n(.*)$").unwrap()
    });
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)^(.+?) \((.*)\)$").unwrap());
    let fields = FIELDS.captures(text)?;
    let turn = fields[3]
        .parse::<u64>()
        .ok()
        .filter(|t| *t <= 9_007_199_254_740_991)?;
    let outcome = match &fields[4] {
        "completed" => ReportOutcome::Completed,
        "aborted" => ReportOutcome::Aborted,
        value => ReportOutcome::Failed {
            reason: value.strip_prefix("failed: ")?.into(),
        },
    };
    let (id, name) = NAME.captures(&fields[1]).map_or_else(
        || (fields[1].to_owned(), None),
        |v| (v[1].to_owned(), Some(v[2].to_owned())),
    );
    Some(ParsedReport {
        id,
        name,
        runtime: fields[2].into(),
        turn,
        outcome,
        session_id: fields[5].into(),
        body: fields[6].into(),
    })
}
