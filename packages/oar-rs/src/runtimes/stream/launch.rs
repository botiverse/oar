use super::*;
use crate::installation::{env_value, home};
use std::{
    io::Write,
    path::{Path, PathBuf},
};
pub(super) struct Prepared {
    pub launch: Launch,
    pub files: Vec<tempfile::NamedTempFile>,
    pub daemon: Option<Vec<String>>,
    pub memory: Option<NativeMemory>,
    pub requests: Option<tempfile::TempDir>,
}
pub fn mcp_config(servers: &[McpServer], qwen: bool) -> Value {
    let mut data = json!({});
    for s in servers {
        let mut entry = match s {
            McpServer::Stdio { command, args, .. } => json!({"command":command,"args":args}),
            McpServer::Http { url, .. } if qwen => json!({"httpUrl":url}),
            McpServer::Http { url, .. } => json!({"url":url}),
        };
        if !qwen {
            entry["type"] = json!(s.transport())
        }
        if !s.credentials().is_empty() {
            entry[if s.transport() == "http" {
                "headers"
            } else {
                "env"
            }] = json!(s.credentials())
        }
        data[s.name()] = entry;
    }
    data
}
fn flag(args: &mut Vec<String>, name: &str, opt: Option<&String>) {
    if let Some(v) = opt {
        args.extend([name.into(), v.clone()])
    }
}
fn save_config(data: &Value, files: &mut Vec<tempfile::NamedTempFile>) -> Result<String> {
    let mut file = tempfile::Builder::new()
        .prefix("oar-config-")
        .suffix(".json")
        .tempfile()?;
    file.write_all(&serde_json::to_vec(data)?)?;
    let path = file.path().to_string_lossy().into_owned();
    files.push(file);
    Ok(path)
}
pub(crate) fn claude_env(o: &SessionOptions) -> Environment {
    let mut env = o.env.clone();
    for k in [
        "CLAUDE_CODE_SESSION_ID",
        "CLAUDE_CODE_CHILD_SESSION",
        "CLAUDE_CODE_SESSION_ATTENDED",
        "CLAUDE_CODE_CHROME_MCP_ORG_DENIED",
        "CLAUDE_CODE_EVAL_INTERVIEW_SESSION",
        "CLAUDE_CODE_BRIDGE_SESSION_ID",
        "CLAUDE_CODE_HOST_WORKTREE",
        "CLAUDE_CODE_HOST_WORKTREE_FENCE",
        "CLAUDE_CODE_ENTRYPOINT",
        "CLAUDE_CODE_MESSAGING_SOCKET",
        "CLAUDE_CODE_MESSAGING_TOKEN",
    ] {
        env.entry(k.into()).or_insert(None);
    }
    env.insert("CLAUDECODE".into(), None);
    if o.effort.is_some() {
        env.entry("CLAUDE_CODE_EFFORT_LEVEL".into()).or_insert(None);
    }
    env
}
fn claude_options(o: &SessionOptions, p: &mut Prepared) -> Result<()> {
    let launch = &mut p.launch;
    launch.env = claude_env(o);
    let mut settings = json!({});
    if let Some(tier) = &o.service_tier {
        if !matches!(tier.as_str(), "default" | "fast") {
            return Err(Error::unsupported(
                "serviceTier",
                "Claude supports default or fast",
            ));
        }
        settings["fastMode"] = json!(tier == "fast")
    }
    let excludes = |cat: ConfigurationCategory| match &o.user_configuration {
        Some(UserConfiguration::Exclude) => true,
        Some(UserConfiguration::Partial { exclude }) => exclude.contains(&cat),
        _ => false,
    };
    let args = &mut launch.args;
    if excludes(ConfigurationCategory::Settings) {
        args.extend(["--setting-sources".into(), "project,local".into()])
    }
    if excludes(ConfigurationCategory::Mcp) {
        args.push("--strict-mcp-config".into());
        launch
            .env
            .insert("ENABLE_CLAUDEAI_MCP_SERVERS".into(), Some("false".into()));
    }
    if excludes(ConfigurationCategory::Instructions) {
        let home = home(&o.env)?;
        let cfg = env_value(&o.env, "CLAUDE_CONFIG_DIR")
            .filter(|p| !p.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".claude"));
        let mut paths = vec![
            home.join(".claude/**"),
            cfg.join("**"),
            home.join("CLAUDE.md"),
            home.join("CLAUDE.local.md"),
        ];
        paths.dedup();
        settings["claudeMdExcludes"] = json!(paths);
        launch
            .env
            .insert("CLAUDE_CODE_DISABLE_AUTO_MEMORY".into(), Some("1".into()));
    }
    if o.model_requests.is_some() {
        let tmp = tempfile::Builder::new().prefix("oar-requests-").tempdir()?;
        settings["env"]["OTEL_LOG_RAW_API_BODIES"] =
            json!(format!("file:{}", tmp.path().display()));
        p.requests = Some(tmp);
    }
    let host = o.user_questions.is_some() || o.approvals.is_some();
    let mut mode = false;
    for (index, a) in o.launch_args.iter().enumerate() {
        let arg = a.split('=').next().unwrap_or_default();
        if (arg == "--settings" && settings != json!({}))
            || matches!(arg, "--strict-mcp-config" | "--setting-sources")
                && args.iter().any(|given| given == arg)
        {
            return Err(Error::unsupported(
                "launchArgs",
                "cannot override managed settings",
            ));
        }
        if o.approvals.is_some()
            && matches!(
                arg,
                "--permission-mode" | "--permission-prompts" | "--dangerously-skip-permissions"
            )
        {
            return Err(Error::unsupported(
                "approvals",
                "Claude approval policies manage native permission flags",
            ));
        }
        if arg == "--permission-mode" {
            mode = true;
            let selected = a
                .split_once('=')
                .map(|(_, v)| v)
                .or_else(|| o.launch_args.get(index + 1).map(String::as_str));
            if !matches!(
                selected,
                Some("default" | "dontAsk" | "acceptEdits" | "plan")
            ) || host && selected == Some("dontAsk")
            {
                return Err(Error::unsupported(
                    "launchArgs",
                    "unsupported Claude permission mode",
                ));
            }
        }
        if arg == "--permission-prompts" {
            return Err(Error::unsupported(
                "launchArgs",
                "OAR manages Claude permission prompts",
            ));
        }
    }
    if settings != json!({}) {
        args.extend(["--settings".into(), settings.to_string()])
    }
    if let Some(policy) = o.approvals {
        // dontAsk also blocks AskUserQuestion inside Claude. With a host
        // question channel, let stdio deny all non-question callbacks instead.
        let mode = if policy == ApprovalPolicy::Host || o.user_questions.is_some() {
            "default"
        } else {
            "dontAsk"
        };
        args.extend(["--permission-mode".into(), mode.into()]);
    } else if mode {
        if o.launch_args
            .iter()
            .any(|a| a == "--dangerously-skip-permissions")
        {
            return Err(Error::unsupported(
                "launchArgs",
                "conflicting permission flags",
            ));
        }
        if !host {
            args.extend(["--permission-prompts".into(), "none".into()])
        }
    } else {
        args.push("--dangerously-skip-permissions".into())
    }
    if host {
        args.extend(["--permission-prompt-tool".into(), "stdio".into()])
    }
    if let Some(schema) = &o.output_schema {
        args.extend(["--json-schema".into(), schema.to_string()])
    }
    Ok(())
}
fn read_layer(path: &Path) -> Result<Value> {
    match std::fs::read(path) {
        Ok(b) => {
            let v: Value = serde_json::from_slice(&b)?;
            if !v.is_object() {
                return Err(Error::invalid("invalid settings object"));
            }
            Ok(v)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(e) => Err(e.into()),
    }
}
fn qwen_memory(p: &mut Prepared, o: &SessionOptions, ins: &Installation) -> Result<()> {
    if !version_at_least(ins.version(), "0.26.0") {
        return Ok(());
    }
    let env = &o.env;
    let sys = env_value(env, "QWEN_CODE_SYSTEM_SETTINGS_PATH")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(if cfg!(target_os = "macos") {
                "/Library/Application Support/QwenCode/settings.json"
            } else if cfg!(windows) {
                r"C:\ProgramData\qwen-code\settings.json"
            } else {
                "/etc/qwen-code/settings.json"
            })
        });
    let default_path = env_value(env, "QWEN_CODE_SYSTEM_DEFAULTS_PATH")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| sys.with_file_name("system-defaults.json"));
    let mut defaults = match read_layer(&default_path) {
        Ok(v) => v,
        Err(e) if o.native_memory_default.is_some() => return Err(e),
        Err(_) => return Ok(()),
    };
    let keys = [
        "enableManagedAutoMemory",
        "enableManagedAutoDream",
        "enableAutoSkill",
    ];
    if o.native_memory_default.is_some() {
        if !defaults["memory"].is_object() {
            defaults["memory"] = json!({})
        }
        for key in keys {
            defaults["memory"][key] = false.into()
        }
        p.launch.env.insert(
            "QWEN_CODE_SYSTEM_DEFAULTS_PATH".into(),
            Some(save_config(&defaults, &mut p.files)?),
        );
    }
    let home = home(env)?;
    let user = env_value(env, "QWEN_HOME")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".qwen"));
    let mut layers = vec![defaults];
    for path in [
        user.join("settings.json"),
        o.cwd.join(".qwen/settings.json"),
        sys,
    ] {
        if o.cwd == home && path == o.cwd.join(".qwen/settings.json") && layers.len() > 1 {
            continue;
        }
        let Ok(layer) = read_layer(&path) else {
            return Ok(());
        };
        layers.push(layer)
    }
    let enabled = keys.iter().enumerate().any(|(i, k)| {
        layers
            .iter()
            .rev()
            .find_map(|v| v["memory"][*k].as_bool())
            .unwrap_or(i != 2)
    });
    p.memory = Some(if enabled {
        NativeMemory::On
    } else {
        NativeMemory::Off
    });
    Ok(())
}
fn check_qwen_args(o: &SessionOptions) -> Result<()> {
    let flags = normalized_launch_flags(&o.launch_args);
    if o.approvals.is_some() {
        managed_args(&flags, &["--allowed-tools"])?;
    }
    managed_args(
        &flags,
        &[
            "--input-format",
            "--output-format",
            "--channel",
            "--approval-mode",
            "--yolo",
            "-y",
            "--include-partial-messages",
            "--no-include-partial-messages",
            "--session-id",
            "--resume",
            "-r",
            "--continue",
            "-c",
            "--fork-session",
            "--acp",
            "--prompt",
            "-p",
            "--json-schema",
            "-o",
            "--prompt-interactive",
            "-i",
            "--model",
            "-m",
            "--system-prompt",
            "--append-system-prompt",
            "--experimental-acp",
            "--json-fd",
            "--json-file",
            "--input-file",
            "--sandbox-session-id",
            "--list-extensions",
            "-l",
            "--",
        ],
    )
}

pub(super) fn prepare(
    runtime: &str,
    id: &str,
    o: &SessionOptions,
    ins: &Installation,
) -> Result<Prepared> {
    if runtime == "qwen" {
        check_qwen_args(o)?;
    }
    let mut p = Prepared {
        launch: Launch::new(ins.command()?).with_options(o),
        files: vec![],
        daemon: None,
        memory: None,
        requests: None,
    };
    for a in &o.launch_args {
        let flag = a.split('=').next().unwrap_or("");
        if matches!(
            flag,
            "--continue"
                | "-c"
                | "--resume"
                | "-r"
                | "--session-id"
                | "--fork-session"
                | "--permission-prompt-tool"
                | "--print"
                | "-p"
                | "--input-format"
                | "--output-format"
                | "--include-partial-messages"
                | "--no-include-partial-messages"
                | "--replay-user-messages"
        ) || o.fork.is_some() && flag == "--resume-session-at"
            || runtime != "claude"
                && matches!(
                    flag,
                    "--model"
                        | "-m"
                        | "--reasoning-effort"
                        | "--permission-mode"
                        | "--approval-mode"
                        | "--channel"
                        | "--sdk"
                )
        {
            return Err(Error::unsupported(
                "launchArgs",
                format!("OAR manages {flag}"),
            ));
        }
    }
    if o.name.as_ref().is_some_and(|s| s.trim().is_empty()) {
        return Err(Error::unsupported("name", "empty session name"));
    }
    let flags: &[&str] = match runtime {
        "claude" => &[
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--replay-user-messages",
            "--include-partial-messages",
        ],
        "qwen" => &[
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--channel=SDK",
            "--include-partial-messages",
            "--approval-mode",
            if o.approvals.is_some() {
                "default"
            } else {
                "yolo"
            },
        ],
        "qoder" => &[
            "--print",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--include-partial-messages",
            "--replay-user-messages",
            "--permission-mode",
            "bypass_permissions",
            "--permission-prompt-tool",
            "stdio",
        ],
        _ => return Err(Error::UnknownRuntime(runtime.into())),
    };
    let args = &mut p.launch.args;
    args.extend(flags.iter().map(|s| s.to_string()));
    if let Some(source) = &o.resume {
        args.push(format!("--resume={source}"))
    }
    if o.fork.is_some() {
        args.push("--fork-session".into())
    }
    if o.resume.is_none() || o.fork.is_some() {
        args.push(format!("--session-id={id}"));
        if let Some(cut) = o.fork.as_ref().and_then(|f| f.through.as_ref()) {
            args.push(format!("--resume-session-at={cut}"))
        }
        flag(args, "--name", o.name.as_ref())
    }
    flag(args, "--model", o.model.as_ref());
    match runtime {
        "claude" => {
            flag(args, "--effort", o.effort.as_ref());
            claude_options(o, &mut p)?
        }
        "qwen" => {
            flag(args, "--system-prompt", o.system_prompt.as_ref());
            flag(
                args,
                "--append-system-prompt",
                o.append_system_prompt.as_ref(),
            );
            qwen_memory(&mut p, o, ins)?
        }
        _ => {
            flag(args, "--reasoning-effort", o.effort.as_ref());
            p.launch
                .env
                .insert("QODER_EXPOSE_TOKEN_USAGE".into(), Some("1".into()));
        }
    }
    let args = &mut p.launch.args;
    if runtime != "qwen" {
        p.files.extend(prompt_files(args, o)?)
    }
    args.extend(o.launch_args.clone());
    if !o.additional_directories.is_empty() {
        args.push(
            if runtime == "qwen" {
                "--include-directories"
            } else {
                "--add-dir"
            }
            .to_owned(),
        );
        args.extend(
            o.additional_directories
                .iter()
                .map(|d| o.cwd.join(d).to_string_lossy().into_owned()),
        );
    }
    if runtime != "qwen" && !o.mcp_servers.is_empty() {
        args.extend([
            "--mcp-config".into(),
            save_config(
                &json!({"mcpServers":mcp_config(&o.mcp_servers,false)}),
                &mut p.files,
            )?,
        ])
    }
    let mut tools = o.disallowed_tools.clone();
    if o.user_questions.is_some() {
        for name in ["EnterPlanMode", "ExitPlanMode"] {
            if !tools.iter().any(|n| n == name) {
                tools.push(name.into())
            }
        }
    }
    if !tools.is_empty() {
        args.push(
            if runtime == "qwen" {
                "--exclude-tools"
            } else {
                "--disallowed-tools"
            }
            .into(),
        );
        if runtime == "qoder" {
            args.push(tools.join(","))
        } else {
            args.extend(tools)
        }
    }
    if runtime == "qoder" {
        if ins
            .version()
            .and_then(extract_semver)
            .is_none_or(|v| !v.pre.is_empty())
        {
            return Err(Error::Unavailable("Qoder requires a stable version".into()));
        }
        if version_at_least(ins.version(), "1.1.81") {
            p.daemon = Some(std::mem::replace(args, vec!["--sdk".into()]));
            p.launch
                .env
                .insert("QODER_AGENT_SDK_DAEMON".into(), Some("1".into()));
        }
    }
    Ok(p)
}
