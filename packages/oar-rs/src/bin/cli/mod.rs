use args::*;
use clap::Parser;
use oar::*;
use serde_json::{Value, json};
use std::{
    io::{self, Write},
    path::PathBuf,
    time::Duration,
};
use tokio_util::sync::CancellationToken;
mod account;
mod args;
mod maintenance;
mod progress;
mod reports;
mod run;

fn output(text: &str) -> Result<()> {
    let mut out = io::stdout().lock();
    out.write_all(text.as_bytes())?;
    out.flush()?;
    Ok(())
}
fn line(text: &str) -> Result<()> {
    output(&format!("{text}\n"))
}
fn emit(value: &impl serde::Serialize, pretty: bool) -> Result<()> {
    let s = if pretty {
        serde_json::to_string_pretty(value)?
    } else {
        serde_json::to_string(value)?
    };
    line(&s)
}
fn s<'v>(v: &'v Value, key: &str) -> &'v str {
    v[key].as_str().unwrap_or_default()
}
fn kind(v: &Value) -> &str {
    s(v, "kind")
}
fn suffix(v: &Value, key: &str) -> String {
    v[key]
        .as_str()
        .map(|s| format!(" ({s})"))
        .unwrap_or_default()
}
fn registry() -> Result<RuntimeRegistry> {
    let mut registry = default_runtimes().clone();
    if std::env::var_os("OAR_DSH_BRIDGE").is_some_and(|p| !p.is_empty()) {
        registry.register(dsh_runtime())?;
    }
    for id in ["morph", "dim", "bub", "minimax-code", "fx", "vibe", "oi"] {
        registry.register(runtime(id)?)?
    }
    Ok(registry)
}
fn named<'a>(registry: &'a RuntimeRegistry, id: &str) -> Result<&'a Runtime> {
    registry.get(id).ok_or_else(|| {
        Error::invalid(format!(
            "unknown runtime '{id}' (known: {})",
            registry
                .iter()
                .map(|r| r.id.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ))
    })
}
fn selected<'a>(registry: &'a RuntimeRegistry, id: &str) -> Result<Vec<&'a Runtime>> {
    if id == "all" {
        Ok(registry.iter().collect())
    } else {
        Ok(vec![named(registry, id)?])
    }
}
fn shutdown_signal() -> CancellationToken {
    let token = CancellationToken::new();
    let cancel = token.clone();
    tokio::spawn(async move {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{SignalKind, signal};
            if let Ok(mut term) = signal(SignalKind::terminate()) {
                tokio::select! {_=term.recv()=>{},_=tokio::signal::ctrl_c()=>{}}
            } else {
                let _ = tokio::signal::ctrl_c().await;
            }
        }
        #[cfg(not(unix))]
        {
            let _ = tokio::signal::ctrl_c().await;
        }
        cancel.cancel();
    });
    token
}
pub async fn execute() -> Result<u8> {
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(err) => {
            let code = u8::from(err.use_stderr());
            err.print()?;
            return Ok(code);
        }
    };
    let registry = registry()?;
    use reports::Read;
    match cli.command {
        Command::Installation(sel) => reports::read(&registry, sel, None, Read::Installation).await,
        Command::Models { selection, cwd } => {
            reports::read(&registry, selection, cwd, Read::Models).await
        }
        Command::Inventory {
            kind,
            selection,
            cwd,
        } => reports::read(&registry, selection, cwd, Read::Inventory(kind.into())).await,
        Command::Account {
            sub: Account::Status(sel),
        } => reports::read(&registry, sel, None, Read::Status).await,
        Command::Account {
            sub: Account::Usage(sel),
        } => reports::read(&registry, sel, None, Read::Usage).await,
        Command::Account {
            sub: Account::Login { runtime, output },
        } => account::login(named(&registry, &runtime)?, output).await,
        Command::Account {
            sub: Account::Logout { runtime, output },
        } => account::logout(named(&registry, &runtime)?, output).await,
        Command::Install {
            runtime,
            plan,
            line,
            output,
        } => maintenance::install(named(&registry, &runtime)?, plan, line, output).await,
        Command::Upgrade {
            runtime,
            check,
            output,
        } => maintenance::upgrade(selected(&registry, &runtime)?, check, output).await,
        Command::Dictation {
            runtime,
            wav,
            source,
            location,
        } => reports::dictation(named(&registry, &runtime)?, wav, source, location).await,
        Command::Run(args) => Box::pin(run::turn(named(&registry, &args.runtime)?, *args)).await,
        Command::Mcp {
            runtimes,
            max_running,
            max_depth,
            cwd,
            log_dir,
        } => {
            let offered = if let Some(ids) = runtimes {
                let allowed = ids.split(',').map(str::trim).collect::<Vec<_>>();
                RuntimeRegistry::new(
                    registry
                        .iter()
                        .filter(|r| allowed.contains(&r.id.as_str()))
                        .cloned(),
                )?
            } else {
                registry
            };
            let cwd = std::path::absolute(cwd.unwrap_or_else(|| ".".into()))?;
            let opts = agents::SubagentsOptions {
                runtimes: offered,
                max_running,
                max_depth,
                cwd,
                log_dir: log_dir.map(std::path::absolute).transpose()?,
                ..Default::default()
            };
            let crew = agents::create_subagents(opts);
            let token = shutdown_signal();
            let mut input = stdio_input()?;
            agents::serve_subagent_mcp(&mut input, tokio::io::stdout(), crew, token).await?;
            Ok(0)
        }
    }
}

/// Tokio's global stdin uses an uncancellable blocking task. Use a detached
/// reader so SIGTERM can close the MCP service with a client pipe still open.
fn stdio_input() -> Result<tokio::io::DuplexStream> {
    use std::io::Read;
    use tokio::io::AsyncWriteExt;
    let (read, mut write) = tokio::io::duplex(65536);
    let handle = tokio::runtime::Handle::current();
    std::thread::Builder::new()
        .name("oar-mcp-input".into())
        .spawn(move || {
            let mut stream = io::stdin().lock();
            let mut buf = [0; 8192];
            loop {
                let n = match stream.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => n,
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                };
                if handle.block_on(write.write_all(&buf[..n])).is_err() {
                    break;
                }
            }
        })?;
    Ok(read)
}
