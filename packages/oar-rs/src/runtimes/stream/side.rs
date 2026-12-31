use super::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Default)]
pub struct SideQuestionOptions {
    pub session_id: String,
    pub question: String,
    pub query: QueryOptions,
    pub model: Option<String>,
}
impl SideQuestionOptions {
    pub fn new(
        session_id: impl Into<String>,
        cwd: impl Into<std::path::PathBuf>,
        question: impl Into<String>,
    ) -> Self {
        Self {
            session_id: session_id.into(),
            question: question.into(),
            query: QueryOptions::new(cwd),
            model: None,
        }
    }
}
#[serde_with::skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SideQuestionResult {
    Ok {
        answer: String,
        usage: Option<TokenTotals>,
    },
    Failed {
        reason: String,
        usage: Option<TokenTotals>,
    },
}
impl Runtime {
    /// Ask once from a disposable fork. The answer and usage must both be
    /// attributed to that fork. No tools, MCP servers or hooks are enabled.
    pub async fn side_question(
        &self,
        ins: &Installation,
        o: &SideQuestionOptions,
    ) -> Result<SideQuestionResult> {
        if !self.supports("sideQuestion") {
            return Err(Error::unsupported(
                "sideQuestion",
                "The runtime does not support side questions",
            ));
        }
        if let Some(backend) = self.backend.as_deref() {
            let (tx, _) = tokio::sync::mpsc::unbounded_channel();
            let params = json!({
                "installation": ins,
                "sessionId": o.session_id,
                "model": o.model,
                "question": o.question
            });
            return o
                .query
                .run("side question", 60, async {
                    let answer = backend
                        .operation("sideQuestion", &o.query, params, tx)
                        .await?;
                    Ok(serde_json::from_value(answer)?)
                })
                .await;
        }
        if self.id != "claude"
            || ins.command().is_err()
            || !version_at_least(ins.version(), "2.1.326")
        {
            return Err(Error::unsupported(
                "sideQuestion",
                "Claude side questions require a verified executable from 2.1.326",
            ));
        }
        if o.session_id.len() != 36
            || !o.session_id.bytes().enumerate().all(|(i, b)| {
                if matches!(i, 8 | 13 | 18 | 23) {
                    b == b'-'
                } else {
                    b.is_ascii_hexdigit()
                }
            })
        {
            return Err(Error::invalid("A native Claude session UUID is required"));
        }
        if o.question.is_empty() {
            return Err(Error::invalid("A side question requires text"));
        }
        let fork = new_id();
        let session = o
            .query
            .session()
            .env("ENABLE_CLAUDEAI_MCP_SERVERS", "false");
        let mut launch = Launch::new(ins.command()?).with_options(&session).args([
            "--print",
            "--output-format",
            "json",
            "--resume",
            &o.session_id,
            "--fork-session",
            "--session-id",
            &fork,
            "--no-session-persistence",
            "--tools",
            "",
            "--strict-mcp-config",
            "--mcp-config",
            r#"{"mcpServers":{}}"#,
            "--settings",
            r#"{"disableAllHooks":true,"verbose":false}"#,
            "--disable-slash-commands",
        ]);
        launch.env = claude_env(&session);
        launch.redactor.remember_runtime(&self.id, &launch.env);
        if let Some(model) = &o.model {
            launch = launch.args(["--model", model])
        }
        let output = o
            .query
            .run(
                "Claude side question",
                60,
                launch.capture(
                    o.query.timeout.unwrap_or(Duration::from_secs(60)),
                    Some(o.question.as_bytes()),
                ),
            )
            .await?;
        let reply: Value = serde_json::from_str(&output.stdout).unwrap_or_default();
        let attributed = reply["type"] == "result" && reply["session_id"] == fork;
        let usage = if attributed {
            usage::main_loop(&reply["usage"])
        } else {
            None
        };
        if !output.success
            || reply["type"] != "result"
            || reply["subtype"] != "success"
            || reply["is_error"] != false
        {
            let note = output
                .code
                .map(|c| format!(" (exit code {c})"))
                .unwrap_or_default();
            return Ok(SideQuestionResult::Failed {
                reason: format!("Claude did not return a successful side answer{note}"),
                usage,
            });
        }
        if attributed && let Some(answer) = reply["result"].as_str() {
            return Ok(SideQuestionResult::Ok {
                answer: launch.redactor.text(answer),
                usage,
            });
        }
        Ok(SideQuestionResult::Failed {
            reason: "Claude returned no answer attributed to the requested fork".into(),
            usage,
        })
    }
}
