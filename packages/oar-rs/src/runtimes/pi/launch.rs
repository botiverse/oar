use super::*;
use crate::installation::{env_value, home};
use std::{
    io::{BufRead, BufReader},
    path::Path,
};
pub(super) struct PiLaunch {
    pub launch: Launch,
    pub temp: tempfile::TempDir,
}
pub fn agent_dir(env: &Environment) -> Result<PathBuf> {
    ["OAR_PI_AGENT_DIR", "PI_CODING_AGENT_DIR"]
        .iter()
        .find_map(|k| {
            env_value(env, k)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
        })
        .map_or_else(|| home(env).map(|h| h.join(".pi/agent")), Ok)
}
pub fn session_dir(cwd: &Path, agent: &Path) -> Result<PathBuf> {
    let name = std::path::absolute(cwd)?
        .to_string_lossy()
        .trim_start_matches(['/', '\\'])
        .replace(['/', '\\', ':'], "-");
    Ok(agent.join("sessions").join(format!("--{name}--")))
}
fn find_session(id: &str, dir: &Path, cwd: &Path) -> Result<(PathBuf, bool)> {
    let missing = || Error::SessionNotFound(id.into());
    let cwd = std::path::absolute(cwd)?;
    let physical = cwd.canonicalize().unwrap_or_else(|_| cwd.clone());
    let entries = std::fs::read_dir(dir).map_err(|_| missing())?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().is_none_or(|s| s != "jsonl")
            || !entry.file_type().is_ok_and(|f| f.is_file())
        {
            continue;
        }
        let Ok(file) = std::fs::File::open(&path) else {
            continue;
        };
        let mut lines = BufReader::new(file)
            .lines()
            .map_while(std::result::Result::ok);
        if let Some(head) = lines
            .next()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            && head["id"] == id
            && head["type"] == "session"
        {
            let Some(saved) = head["cwd"].as_str().map(Path::new) else {
                continue;
            };
            if saved != cwd && saved != physical {
                continue;
            }
            return Ok((
                path,
                lines.any(|s| {
                    serde_json::from_str::<Value>(&s).is_ok_and(|v| v["type"] == "session_info")
                }),
            ));
        }
    }
    Err(missing())
}
fn save(dir: &Path, name: &str, data: &str) -> Result<String> {
    let path = dir.join(name);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&path)?;
    std::io::Write::write_all(&mut file, data.as_bytes())?;
    drop(file);
    if std::fs::read(&path)? != data.as_bytes() {
        return Err(Error::protocol(
            "The private Pi prompt file was not retained",
        ));
    }
    Ok(path.to_string_lossy().into_owned())
}
async fn rpc_command(
    config: &PiRuntimeOptions,
    ins: &Installation,
    o: &SessionOptions,
) -> Result<Launch> {
    let mut command = Launch::new(ins.command()?)
        .args(config.args.clone())
        .with_options(o);
    command.env = environment(&o.env)?;
    let version = command
        .clone()
        .args(["--version"])
        .capture(Duration::from_secs(15), None)
        .await?;
    if !version.success || !stable(Some(version.stdout.trim()), (1, 4, 0)) {
        return Err(Error::Unavailable(format!(
            "Pi RPC requires stable {PI_RPC_MINIMUM_VERSION} or later"
        )));
    }
    Ok(command.args(["--mode", "rpc"]))
}
pub(super) async fn prepare(
    config: &PiRuntimeOptions,
    ins: &Installation,
    o: &SessionOptions,
    read: bool,
) -> Result<PiLaunch> {
    config.check_installation(ins)?;
    if o.model.as_ref().is_some_and(|s| {
        s.split_once('/')
            .is_none_or(|(p, m)| p.is_empty() || m.is_empty())
    }) {
        return Err(Error::unsupported("model", "expected provider/model"));
    }
    if o.effort.as_deref().is_some_and(|s| {
        !matches!(
            s,
            "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
        )
    }) {
        return Err(Error::unsupported(
            "effort",
            "unsupported Pi thinking level",
        ));
    }
    if o.system_prompt.as_ref().is_some_and(|s| s.is_empty()) {
        return Err(Error::unsupported("systemPrompt", "empty system prompt"));
    }
    if o.name.as_ref().is_some_and(|s| s.trim().is_empty()) {
        return Err(Error::unsupported("name", "empty session name"));
    }
    if !o.mcp_servers.is_empty() {
        return Err(Error::unsupported(
            "mcpServers",
            "Pi CLI RPC cannot register host MCP servers",
        ));
    }
    setup::check_packages(config, o)?;
    let agent = std::path::absolute(agent_dir(&o.env)?)?;
    let sessions = session_dir(&o.cwd, &agent)?;
    let restored = o
        .resume
        .as_deref()
        .map(|id| find_session(id, &sessions, &o.cwd))
        .transpose()?;
    let file = restored.as_ref().map(|(p, _)| p);
    let name = o
        .name
        .as_ref()
        .filter(|_| !restored.as_ref().is_some_and(|(_, named)| *named));
    let temp = tempfile::Builder::new().prefix("oar-pi-").tempdir()?;
    let mut launch = rpc_command(config, ins, o).await?;
    let args = &mut launch.args;
    args.push(
        if config.project_trusted {
            "--approve"
        } else {
            "--no-approve"
        }
        .into(),
    );
    if !config.allow_project_package_install {
        args.push("--offline".into())
    }
    args.extend([
        "--no-mcp".into(),
        "--session-dir".into(),
        sessions.to_string_lossy().into_owned(),
    ]);
    if read {
        args.push("--no-session".into())
    }
    if let Some(path) = file {
        args.extend(["--session".into(), path.to_string_lossy().into_owned()])
    }
    if let Some(name) = name {
        args.extend(["--name".into(), name.clone()])
    }
    if let Some(model) = &o.model {
        args.extend(["--model".into(), model.clone()])
    }
    if let Some(effort) = &o.effort {
        args.extend(["--thinking".into(), effort.clone()])
    }
    if let Some(prompt) = &o.system_prompt {
        args.extend([
            "--system-prompt".into(),
            save(temp.path(), "system.txt", prompt)?,
        ])
    }
    if let Some(prompt) = &o.append_system_prompt
        && !prompt.is_empty()
    {
        let project = o.cwd.join(".pi/APPEND_SYSTEM.md");
        let path = if config.project_trusted && project.exists() {
            project
        } else {
            agent.join("APPEND_SYSTEM.md")
        };
        let prior = match std::fs::read_to_string(path) {
            Ok(s) => s,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(e.into()),
        };
        let prior = prior.trim_start_matches('\u{feff}');
        let combined = if prior.is_empty() {
            prompt.clone()
        } else {
            format!("{prior}\n\n{prompt}")
        };
        args.extend([
            "--append-system-prompt".into(),
            save(temp.path(), "append.txt", &combined)?,
        ])
    }
    if !o.disallowed_tools.is_empty() {
        args.extend(["--exclude-tools".into(), o.disallowed_tools.join(",")])
    }
    launch.redactor = Redactor::from_options(o);
    launch.redactor.remember_runtime("pi", &launch.env);
    Ok(PiLaunch { launch, temp })
}
