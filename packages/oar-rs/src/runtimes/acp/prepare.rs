use super::*;
use crate::installation::env_value;
use std::io::Write;

pub(super) struct Prepared {
    pub launch: Launch,
    pub files: Vec<tempfile::NamedTempFile>,
    pub agents: Vec<String>,
}
async fn query(launch: &Launch, args: &[&str]) -> Result<Value> {
    let result = launch
        .clone()
        .args(args.iter().copied())
        .capture(Duration::from_secs(30), None)
        .await?;
    if !result.success {
        return Err(Error::protocol(format!(
            "runtime configuration query failed: {}",
            result.stderr
        )));
    }
    Ok(serde_json::from_str(&result.stdout)?)
}
async fn object(launch: &Launch, args: &[&str]) -> Result<Value> {
    let value = query(launch, args).await?;
    if !value.is_object() {
        return Err(Error::protocol(
            "OpenCode did not return a configuration object",
        ));
    }
    Ok(value)
}

async fn primary_agents(launch: &Launch, o: &SessionOptions) -> Result<Vec<Value>> {
    let _gate = startup::acquire(o).await?;
    let value = query(launch, &["debug", "agents", "--standalone"]).await?;
    let Value::Array(mut agents) = value else {
        return Err(Error::protocol(
            "OpenCode debug agents returned no agent list",
        ));
    };
    agents.retain(|a| a["id"].is_string() && a["mode"] != "subagent" && a["hidden"] != true);
    if agents.is_empty() {
        return Err(Error::unsupported(
            "systemPrompt",
            "no selectable primary agent",
        ));
    }
    Ok(agents)
}

async fn opencode(p: &mut Prepared, v2: bool, o: &SessionOptions) -> Result<()> {
    if o.system_prompt.is_none() && o.append_system_prompt.is_none() {
        return Ok(());
    }
    let inline = env_value(&o.env, "OPENCODE_CONFIG_CONTENT");
    let source = inline
        .as_deref()
        .unwrap_or_else(|| std::ffi::OsStr::new("{}"))
        .to_string_lossy();
    let system = o.system_prompt.as_deref();
    prompt_config::validate(&source, system)?;
    if system.is_some() {
        if v2 {
            p.agents = primary_agents(&p.launch, o)
                .await?
                .iter()
                .filter_map(|a| text(a, "id"))
                .collect();
        } else {
            let config = object(&p.launch, &["debug", "config"]).await?;
            let saved = if let Some(id) = &o.resume {
                let export = object(&p.launch, &["export", id, "--sanitize"]).await?;
                prompt_config::saved_agent(&export)
            } else {
                None
            };
            let agent = saved
                .or_else(|| text(&config, "default_agent").filter(|name| !name.is_empty()))
                .unwrap_or_else(|| "build".into());
            if !matches!(agent.as_str(), "build" | "plan") && !config["agent"][&agent].is_object() {
                return Err(Error::unsupported("systemPrompt", "unknown OpenCode agent"));
            }
            p.agents.push(agent);
        }
    }
    if let Some(append) = &o.append_system_prompt {
        let mut file = tempfile::Builder::new()
            .prefix("oar-")
            .suffix(".md")
            .tempfile()?;
        file.write_all(append.as_bytes())?;
        p.files.push(file);
    }
    let file = p.files.last().map(|f| f.path().to_string_lossy());
    let encoded = prompt_config::overlay(&source, v2, &p.agents, system, file.as_deref())?;
    crate::installation::set_env_value(&mut p.launch.env, "OPENCODE_CONFIG_CONTENT", encoded);
    if inline.is_some() {
        if v2 {
            let current = primary_agents(&p.launch, o).await?;
            for name in &p.agents {
                if current
                    .iter()
                    .find(|a| a["id"] == *name)
                    .and_then(|a| a["system"].as_str())
                    != system
                {
                    return Err(Error::unsupported(
                        "systemPrompt",
                        "OpenCode did not confirm the agent prompt",
                    ));
                }
            }
        } else {
            let current = object(&p.launch, &["debug", "config"]).await?;
            if p.agents
                .iter()
                .any(|name| current["agent"][name]["prompt"].as_str() != system)
            {
                return Err(Error::unsupported(
                    "systemPrompt",
                    "OpenCode did not confirm the agent prompt",
                ));
            }
            if let Some(file) = file
                && list(&current["instructions"])
                    .last()
                    .and_then(Value::as_str)
                    != Some(&file)
            {
                return Err(Error::unsupported(
                    "appendSystemPrompt",
                    "OpenCode did not confirm the last instructions entry",
                ));
            }
        }
    }
    Ok(())
}

// CodeBuddy accepts camelCase aliases even for flags that OAR passes in
// kebab-case. Normalize only the name, keeping the original argv for launch.
fn check_codebuddy_args(o: &SessionOptions) -> Result<()> {
    let flags: Vec<String> = o
        .launch_args
        .iter()
        .map(|arg| {
            let flag = arg.split('=').next().unwrap_or_default();
            if !flag.starts_with("--") {
                return flag.to_owned();
            }
            let mut name = String::with_capacity(flag.len());
            for c in flag.chars() {
                if c.is_ascii_uppercase() {
                    name.push('-');
                }
                name.push(c.to_ascii_lowercase());
            }
            name
        })
        .collect();
    // These optional CLI overrides can pre-authorize tools or change the
    // policy of child agents. Keep them available for unattended sessions.
    if o.approvals.is_some() {
        managed_args(
            &flags,
            &[
                "-y",
                "--dangerously-skip-permissions",
                "--subagent-permission-mode",
                "--allowed-tools",
            ],
        )?;
    }
    managed_args(
        &flags,
        &[
            "--acp",
            "--acp-transport",
            "--serve",
            "--print",
            "-p",
            "--input-format",
            "--output-format",
            "--resume",
            "-r",
            "--continue",
            "-c",
            "--session-id",
            "--fork-session",
            "--permission-mode",
            "--permission-mode-before-plan",
            "--permission",
            "--disallowed-tools",
            "--model",
            "-m",
            "--system-prompt",
            "--system-prompt-file",
            "--append-system-prompt",
            "--append-system-prompt-file",
            "--",
            "--prompt",
            "--json",
            "--effort",
            "--auth-setup",
            "--cwd",
            "--provider",
            "acp",
        ],
    )
}

pub(super) async fn prepare(
    runtime: &str,
    ins: &Installation,
    o: &SessionOptions,
) -> Result<Prepared> {
    let mut p = Prepared {
        launch: Launch::new(ins.command()?).with_options(o),
        files: vec![],
        agents: vec![],
    };
    p.launch.redactor.remember_runtime(runtime, &o.env);
    if runtime != "opencode"
        && o.system_prompt
            .as_deref()
            .is_some_and(|s| s.trim().is_empty())
    {
        return Err(Error::unsupported("systemPrompt", "empty system prompt"));
    }
    if runtime == "grok" && o.approvals.is_some() {
        managed_args(
            &o.launch_args,
            &["--always-approve", "--yolo", "--permission-mode"],
        )?;
    }
    if runtime == "grok"
        && o.resume.is_some()
        && o.append_system_prompt.is_some()
        && o.system_prompt.is_none()
    {
        return Err(Error::unsupported(
            "appendSystemPrompt",
            "Grok needs systemPrompt to replace instructions on resume",
        ));
    }
    if runtime == "fx" && o.resume.is_some() && o.append_system_prompt.is_some() {
        return Err(Error::unsupported(
            "appendSystemPrompt",
            "fx keeps original instructions on resume",
        ));
    }
    if matches!(runtime, "fx" | "minimax-code")
        && o.append_system_prompt
            .as_deref()
            .is_some_and(|s| s.trim().is_empty())
    {
        return Err(Error::unsupported(
            "appendSystemPrompt",
            "empty appended instructions",
        ));
    }
    if runtime == "kimi" && o.resume.is_some() && !o.additional_directories.is_empty() {
        return Err(Error::unsupported(
            "additionalDirectories",
            "Kimi only applies these to new sessions",
        ));
    }
    if runtime == "oi" && o.effort.is_some() {
        return Err(Error::unsupported(
            "effort",
            "oi does not confirm reasoning effort over ACP",
        ));
    }
    if runtime == "opencode" {
        let v2 = ins
            .version()
            .and_then(opencode::Release::parse)
            .is_some_and(|line| line.major == 2);
        opencode(&mut p, v2, o).await?
    }
    if runtime == "codebuddy" {
        check_codebuddy_args(o)?;
    }
    if runtime == "dim" {
        let mut flags = vec!["runtime".to_string(), "list".into()];
        let mut args = o.launch_args.iter();
        while let Some(a) = args.next() {
            if matches!(
                a.split('=').next(),
                Some("--server" | "--home" | "--model-config")
            ) {
                flags.push(a.clone());
                if !a.contains('=') {
                    flags.push(
                        args.next()
                            .cloned()
                            .ok_or_else(|| Error::invalid("missing Dim flag value"))?,
                    )
                }
            }
        }
        let out = p
            .launch
            .clone()
            .args(flags)
            .capture(Duration::from_secs(60), None)
            .await?;
        if !out.success {
            return Err(Error::Unavailable(format!(
                "Dim App Server unavailable: {}",
                out.stderr
            )));
        }
    }
    let args: &[&str] = match runtime {
        "grok" => match o.approvals {
            None => &["agent", "--always-approve", "--no-leader"],
            Some(ApprovalPolicy::Host) => &["--permission-mode", "default", "agent", "--no-leader"],
            Some(ApprovalPolicy::Decline) => {
                &["--permission-mode", "dontAsk", "agent", "--no-leader"]
            }
        },
        "antigravity" => &[
            "acp",
            "--dangerously-skip-permissions",
            "--process-per-session",
        ],
        "codebuddy" => &[
            "--acp",
            "--permission-mode",
            match o.approvals {
                Some(ApprovalPolicy::Host) => "default",
                Some(ApprovalPolicy::Decline) => "dontAsk",
                None => "bypassPermissions",
            },
        ],
        "oi" if o.native_permissions.is_none() => &["rpc", "--yolo"],
        "oi" => &["rpc"],
        "vibe" => &[],
        "fx" if o.native_permissions.is_none() => &["acp", "--permission-mode", "full-access"],
        _ => &["acp"],
    };
    let launch = &mut p.launch;
    launch.args.extend(args.iter().map(|s| s.to_string()));
    if runtime == "antigravity" {
        if std::env::var_os("AGY_CLI_DISABLE_AUTO_UPDATE").is_none() {
            launch
                .env
                .entry("AGY_CLI_DISABLE_AUTO_UPDATE".into())
                .or_insert_with(|| Some("true".into()));
        }
        if let Some(dir) = env_value(&o.env, "GEMINI_HOME").filter(|s| !s.is_empty()) {
            launch
                .args
                .extend(["--gemini-dir".into(), dir.to_string_lossy().into_owned()])
        }
    }
    if runtime == "oi" && o.ephemeral == Some(true) {
        launch.args.push("--no-save".into())
    }
    if runtime == "codebuddy" && !o.disallowed_tools.is_empty() {
        launch
            .args
            .extend(["--disallowedTools".into(), o.disallowed_tools.join(",")])
    }
    if matches!(runtime, "codebuddy" | "minimax-code") {
        p.files = prompt_files(&mut launch.args, o)?;
    }
    if runtime == "dim"
        && o.launch_args.iter().any(|a| {
            matches!(
                a.split('=').next(),
                Some(
                    "--acp"
                        | "--permission-mode"
                        | "--model"
                        | "--resume"
                        | "--system-prompt-file"
                        | "--disallowedTools"
                        | "--prompt"
                        | "-p"
                        | "--json"
                        | "--effort"
                        | "--permission"
                        | "--auth-setup"
                        | "--cwd"
                        | "--provider"
                        | "acp"
                )
            )
        })
    {
        return Err(Error::unsupported(
            "launchArgs",
            "attempted to override a managed launch argument",
        ));
    }
    launch.args.extend(o.launch_args.clone());
    if runtime == "grok" {
        launch.args.push("stdio".into())
    }
    Ok(p)
}
