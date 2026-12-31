use super::*;
use progress::Progress;
use std::path::Path;
use tokio::sync::mpsc;

fn servers(path: &Path) -> Result<Vec<McpServer>> {
    let input = std::fs::read(path)?;
    let mut root: Value =
        serde_json::from_slice(&input).map_err(|_| Error::invalid("--mcp-config: invalid JSON"))?;
    if root.is_object() {
        root = root["mcpServers"].take()
    }
    let invalid = || {
        Error::invalid(
            "--mcp-config: expected an array of OAR stdio or HTTP servers, optionally under mcpServers",
        )
    };
    for entry in root.as_array().ok_or_else(invalid)? {
        let keys: &[&str] = if entry["type"] == "http" {
            &["name", "type", "url", "headers", "origin"]
        } else {
            &["name", "command", "args", "env"]
        };
        if entry
            .as_object()
            .ok_or_else(invalid)?
            .keys()
            .any(|k| !keys.contains(&k.as_str()))
        {
            return Err(Error::invalid(
                "--mcp-config: unsupported field for the selected MCP transport",
            ));
        }
        if entry.get("origin").is_some_and(|v| v != "serveMcpTools") {
            return Err(invalid());
        }
    }
    serde_json::from_value(root).map_err(|_| invalid())
}
fn options(args: &Run) -> Result<SessionOptions> {
    fn value(literal: &Option<String>, file: &Option<PathBuf>) -> Result<Option<String>> {
        Ok(match file {
            Some(path) => Some(std::fs::read_to_string(path)?),
            None => literal.clone(),
        })
    }
    Ok(SessionOptions {
        cwd: std::path::absolute(args.cwd.as_deref().unwrap_or_else(|| Path::new(".")))?,
        model: args.model.clone(),
        effort: args.effort.clone(),
        service_tier: args.service_tier.clone(),
        resume: args.resume.clone(),
        mcp_servers: args
            .mcp_config
            .as_deref()
            .map(servers)
            .transpose()?
            .unwrap_or_default(),
        system_prompt: value(&args.system_prompt, &args.system_prompt_file)?,
        append_system_prompt: value(&args.append_system_prompt, &args.append_system_prompt_file)?,
        ..Default::default()
    })
}
fn signals() -> mpsc::UnboundedReceiver<u8> {
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{SignalKind, signal};
            if let (Ok(mut ctrl), Ok(mut term)) = (
                signal(SignalKind::interrupt()),
                signal(SignalKind::terminate()),
            ) {
                loop {
                    let code = tokio::select! {_=ctrl.recv()=>130,_=term.recv()=>143};
                    if tx.send(code).is_err() {
                        return;
                    }
                }
            }
        }
        while tokio::signal::ctrl_c().await.is_ok() {
            if tx.send(130).is_err() {
                break;
            }
        }
    });
    rx
}
/// Handle the first interrupt as an abort and a second as forced disposal.
/// Always drain the final records, including the dispose control and response.
async fn opened(
    session: &Session,
    args: &Run,
    o: &SessionOptions,
    rx: &mut mpsc::UnboundedReceiver<u8>,
) -> Result<u8> {
    let mut input = Input::new(&args.prompt);
    for path in &args.image {
        input = input.image(std::path::absolute(path)?)
    }
    let mut recorder = if let Some(file) = &args.record {
        let mut header = VoyageHeader::new(&args.runtime, session.id(), o);
        header.recorder = format!("oar-cli/{}", env!("CARGO_PKG_VERSION"));
        Some(open_voyage(file, header)?)
    } else {
        None
    };
    let mut raw = session.raw_events(Some(&session.start()))?;
    let (tx, rx_events) = mpsc::unbounded_channel();
    let mut events = EventStream::new(rx_events, -1).coalesce(Duration::from_millis(250));
    if !args.json {
        line(&progress::opened(session, args.resume.is_some()))?
    }
    let done = CancellationToken::new();
    let interrupt = CancellationToken::new();
    let display = async {
        let mut renderer = Progress::default();
        while let Some(event) = events.recv().await {
            renderer.write(&args.runtime, event)?
        }
        Ok::<_, Error>(())
    };
    let trace = async {
        let mut draining = false;
        loop {
            let record = tokio::select! {
                biased;
                _=done.cancelled(),if !draining=>{raw.close();draining=true;continue},
                r=raw.recv()=>match r{None=>break,Some(r)=>r}
            };
            if let Some(v) = &mut recorder {
                v.record(&record)?
            }
            if args.json {
                emit(&record, false)?
            } else {
                tx.send(record)
                    .map_err(|_| Error::protocol("event renderer closed"))?
            }
        }
        drop(tx);
        if let Some(v) = &mut recorder {
            v.end("disposed")?
        }
        Ok::<_, Error>(())
    };
    let request = async {
        let mut code = None;
        let turn = prompt_and_wait(
            session,
            input,
            PromptRunOptions {
                signal: Some(interrupt.clone()),
                timeout: None,
            },
        );
        tokio::pin!(turn);
        let result = loop {
            tokio::select! {
                r=&mut turn=>break r,
                Some(signal)=rx.recv()=>{
                    if code.is_some(){break Err(Error::Cancelled)}
                    code=Some(signal);interrupt.cancel();
                }
            }
        };
        let disposed = session.dispose().await;
        done.cancel();
        Ok::<_, Error>((result, disposed, code))
    };
    let (_, _, (result, disposed, signal)) = tokio::try_join!(trace, display, request)?;
    disposed?;
    if matches!(result, Err(Error::Cancelled))
        && let Some(code) = signal
    {
        return Ok(code);
    }
    match result? {
        PromptRun::Rejected { code, reason, .. } => {
            eprintln!("prompt not accepted ({code}): {reason}");
            Ok(1)
        }
        PromptRun::Handled { disposition, .. } => {
            if args.json {
                emit(&json!({"disposition":disposition}), false)?
            }
            Ok(0)
        }
        PromptRun::Interrupted {
            by: InterruptedBy::Signal,
            outcome,
            ..
        } => {
            if args.json {
                emit(&json!({"outcome":outcome}), false)?
            }
            Ok(signal.unwrap_or(130))
        }
        PromptRun::Ended { outcome, .. } | PromptRun::Interrupted { outcome, .. } => {
            if args.json {
                emit(&json!({"outcome":outcome}), false)?
            }
            Ok(u8::from(!outcome.is_completed()))
        }
    }
}
pub(super) async fn turn(runtime: &Runtime, args: Run) -> Result<u8> {
    let id = &runtime.id;
    let o = options(&args)?;
    if !runtime.supports("installation") {
        return Err(Error::Unavailable(format!(
            "{id} has no installation capability"
        )));
    }
    let mut rx = signals();
    let ins = tokio::select! {r=runtime.installation()=>r?,Some(code)=rx.recv()=>return Ok(code)};
    if !ins.is_available() {
        let detail = match ins {
            Installation::Unsupported { reason, .. } => format!("unsupported ({reason})"),
            _ => "not_found".into(),
        };
        eprintln!("{id} is not available: {detail}");
        return Ok(1);
    }
    let open = Box::pin(runtime.session(&ins, o.clone()));
    let session = tokio::select! {r=open=>match r{Ok(s)=>s,Err(err)=>{eprintln!("{id} session did not open: {err}");return Ok(1)}},Some(code)=rx.recv()=>return Ok(code)};
    let result = Box::pin(opened(&session, &args, &o, &mut rx)).await;
    let closed = session.dispose().await;
    result.and_then(|code| closed.map(|_| code))
}
