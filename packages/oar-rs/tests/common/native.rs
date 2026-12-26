//! End-to-end CLI checks using temporary homes and loopback providers.
use oar::*;
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use std::{path::Path, time::Duration};

use tokio::{process::Command, time::timeout};

pub fn isolated_command(dir: &Path, test_env: &str, bin_env: &str) -> Command {
    let installed = std::env::var_os(test_env)
        .unwrap_or_else(|| panic!("set {test_env} to an absolute installation path"));
    assert!(Path::new(&installed).is_absolute());
    let mut command = Command::new(env!("CARGO_BIN_EXE_oar"));
    command
        .env_clear()
        .current_dir(dir)
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .env("HOME", dir)
        .env("USERPROFILE", dir)
        .env("XDG_CONFIG_HOME", dir.join("config"))
        .env("XDG_CACHE_HOME", dir.join("cache"))
        .env("XDG_DATA_HOME", dir.join("data"))
        .env("XDG_STATE_HOME", dir.join("state"))
        .env(bin_env, installed)
        .env("NO_PROXY", "127.0.0.1,localhost")
        .env("HTTPS_PROXY", "http://127.0.0.1:1")
        .env("HTTP_PROXY", "http://127.0.0.1:1")
        .kill_on_drop(true);
    command
}

pub async fn turn(
    mut command: Command,
    dir: &Path,
    runtime: &str,
    model: Option<&str>,
    prompt: &str,
    resume: Option<&str>,
    flags: &[&str],
) -> Voyage {
    let file = dir.join(format!("{prompt}.jsonl"));
    command
        .args(["run", runtime, prompt, "--json", "--record"])
        .arg(&file)
        .args(flags);
    if let Some(model) = model {
        command.args(["--model", model]);
    }
    let image = resume.is_none()
        && matches!(
            runtime,
            "codex" | "grok" | "opencode" | "claude" | "antigravity"
        );
    if image {
        // Same 32x32 fixture as sea-trial/cases/session-images.ts.
        use base64::{Engine, engine::general_purpose::STANDARD};
        let data = STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKElEQVR4nO3NsQ0AAAzCMP5/un0CNkuZ41wybXsHAAAAAAAAAAAAxR4yw/wuPL6QkAAAAABJRU5ErkJggg==").unwrap();
        let path = dir.join("image.png");
        std::fs::write(&path, data).unwrap();
        command.arg("--image").arg(path);
    }
    if let Some(id) = resume {
        command.args(["--resume", id]);
    }
    let output = timeout(Duration::from_secs(45), command.output())
        .await
        .unwrap_or_else(|_| panic!("{runtime} CLI timed out"))
        .unwrap();
    let out = String::from_utf8(output.stdout).unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stderr),
        out.lines()
            .rev()
            .take(8)
            .map(|l| l.chars().take(700).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n")
    );
    let mut lines = out.lines();
    let summary: Value = serde_json::from_str(lines.next_back().unwrap()).unwrap();
    assert_eq!(summary, json!({"outcome":{"kind":"completed"}}));
    let records: Vec<RawEvent> = lines
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let voyage = read_voyage(std::io::BufReader::new(std::fs::File::open(file).unwrap())).unwrap();
    assert_eq!(records.len(), voyage.records.len());
    for (saved, live) in voyage.records.iter().zip(records) {
        assert_eq!(**saved, live);
    }
    assert!(voyage.end.is_some());
    assert!(
        voyage
            .records
            .iter()
            .any(|r| matches!(r.response(), Some(ResponseBody::Exited { .. })))
    );
    let request = voyage
        .records
        .iter()
        .find(|r| matches!(r.request(), Some(RequestBody::Prompt(_))))
        .unwrap();
    let input = request.request().and_then(RequestBody::input).unwrap();
    assert_eq!(input.images.len(), usize::from(image));
    assert!(
        !serde_json::to_string(&request)
            .unwrap()
            .contains("iVBORw0KGgo")
    );
    assert_eq!(
        turn_end_after(
            &voyage.records,
            request.seq,
            Some(&voyage.header.session_id),
            None
        ),
        Some(TurnEnd::Outcome(TurnOutcome::completed()))
    );
    voyage
}

/// Skip any session/load replay preceding the current prompt.
pub fn reply(voyage: &Voyage) -> String {
    voyage
        .records
        .iter()
        .skip_while(|r| !matches!(r.request(), Some(RequestBody::Prompt(_))))
        .flat_map(|r| r.events())
        .filter_map(|e| match e {
            EventBody::TextDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

/// Let an SDK caller exercise control operations before the model answers.
pub async fn pace(data: &Value) {
    if data.to_string().contains("oar-slow-turn") {
        tokio::time::sleep(Duration::from_millis(650)).await;
    }
}

/// Only the first SDK prompt asks for a call. Use the actual tool result
/// (or an explicit tool receipt) to stop, even if the client retries.
pub fn requests_echo(data: &Value) -> bool {
    let text = data.to_string();
    text.contains("invoke-test-echo")
        && !text.contains("call_echo_oar")
        && !text.contains("oar-reply-echo")
        && !text.contains("oar-slow-turn two")
        && !text.contains("oar-slow-turn abort")
        && data["tools"]
            .as_array()
            .is_some_and(|tools| !tools.is_empty())
}

/// The tool handler ran and its response made it back into model input.
pub fn verify_echo(calls: &[Value]) {
    assert!(
        calls.iter().any(|v| v
            .get("messages")
            .or_else(|| v.get("input"))
            .is_some_and(|history| history.to_string().contains("oar-reply-echo"))),
        "the provider did not receive the local MCP tool result"
    );
}

pub fn isolated_options(command: &Command) -> SessionOptions {
    let cmd = command.as_std();
    let mut opts = SessionOptions::new(cmd.get_current_dir().unwrap());
    for (name, _) in std::env::vars_os() {
        opts.env.insert(name.into_string().unwrap(), None);
    }
    for (name, value) in cmd.get_envs() {
        opts.env.insert(
            name.to_str().unwrap().into(),
            value.map(|v| v.to_str().unwrap().into()),
        );
    }
    opts
}

/// A local MCP handler reports the exact number of authorized executions.
/// A permission test omits the optional read-only hint.
pub async fn echo_server(received: Arc<AtomicUsize>, read_only: bool) -> ServedMcpTools {
    let echo = HostTool::new(
        "echo",
        json!({"type":"object","properties":{"text":{"type":"string"}},"required":["text"]}),
        move |args, _| {
            let received = received.clone();
            async move {
                received.fetch_add(1, Ordering::SeqCst);
                if args["text"] != "rust-sdk" {
                    return Err(Error::invalid("unexpected test echo input"));
                }
                Ok("oar-reply-echo".to_owned())
            }
        },
    )
    .description("Return a fixed local test response");
    let echo = if read_only {
        echo.annotations(json!({"readOnlyHint":true}))
    } else {
        echo
    };
    serve_mcp_tools(ServeMcpToolsOptions::new("localoar", vec![echo]))
        .await
        .unwrap()
}

/// Use exactly the disposable CLI home and provider settings for a new SDK
/// session. Never inherit login variables or mutate process-wide settings.
pub async fn controls(command: Command, id: &str, model: Option<&str>, mcp: bool) {
    let mut opts = isolated_options(&command);
    opts.model = model.map(str::to_owned);
    let calls = Arc::new(AtomicUsize::new(0));
    let server = if mcp {
        let server = echo_server(calls.clone(), true).await;
        opts.mcp_servers.push(server.server.clone());
        Some(server)
    } else {
        None
    };
    let runtime = default_runtimes().require(id).unwrap();
    let session = timeout(Duration::from_secs(45), runtime.open(opts))
        .await
        .unwrap()
        .unwrap();
    if id == "codex" {
        let channel = runtimes::codex::experimental_codex_native(&session).unwrap();
        let loaded = channel.request("thread/loaded/list", None).await.unwrap();
        loaded.ensure_accepted().unwrap();
    }
    let checked = timeout(Duration::from_secs(35), check_turns(&session, mcp)).await;
    timeout(Duration::from_secs(20), session.dispose())
        .await
        .unwrap()
        .unwrap();
    checked
        .unwrap_or_else(|_| panic!("{id} controls timed out, status {:?}", session.status()))
        .unwrap();
    let records = session.records();
    if let Some(server) = server {
        server.close().await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1, "{id} loopback MCP calls");
        let log = serde_json::to_string(&records).unwrap();
        if let McpServer::Http { headers, .. } = &server.server {
            let auth = &headers["Authorization"];
            assert!(
                !log.contains(auth.trim_start_matches("Bearer ")),
                "MCP authorization was not redacted"
            );
        }
        let events: Vec<_> = records.iter().flat_map(|r| r.events()).collect();
        assert!(
            events
                .iter()
                .any(|e| matches!(e, EventBody::ToolCallStarted { .. }))
        );
        assert!(
            events
                .iter()
                .any(|e| matches!(e, EventBody::ToolCallEnded { .. }))
        );
    }
    assert!(
        records
            .iter()
            .any(|r| matches!(r.request(), Some(RequestBody::Dispose)))
    );
    assert!(
        records
            .iter()
            .any(|r| matches!(r.response(), Some(ResponseBody::Exited { .. })))
    );
    assert!(!session.prompt("after disposal").await.unwrap().accepted());
}

async fn check_turns(s: &Session, mcp: bool) -> Result<()> {
    assert!(!s.status().value.busy());
    let empty = s.prompt("").await?;
    assert_eq!(empty.code, Some(RejectionCode::Unsupported));
    let cursor = s.cursor();
    let prompt = if mcp {
        "oar-slow-turn one invoke-test-echo"
    } else {
        "oar-slow-turn one"
    };
    let first = s.prompt(prompt).await?;
    first.ensure_accepted()?;
    assert!(s.status().value.is_running());
    assert_eq!(
        s.prompt("overlapping").await?.code,
        Some(RejectionCode::Busy)
    );
    if s.can_withdraw() {
        let held = s.queue("withdraw this").await?;
        held.ensure_accepted()?;
        s.withdraw(held.input_id().unwrap())
            .await?
            .ensure_accepted()?;
    }
    let queued = s.queue("oar-slow-turn two").await?;
    queued.ensure_accepted()?;
    assert_eq!(
        s.await_turn_end(first.seq, first.input_id()).await?,
        TurnEnd::Outcome(TurnOutcome::completed())
    );
    // The durable Codex queue has no input_queued/turn_active pair
    // identifying its next turn. The first end after queue() can still be
    // the previous turn. Anchor the next wait to that actual boundary.
    let first_end = s
        .records()
        .iter()
        .find(|record| {
            record.is_root(s.id())
                && record.seq > first.seq
                && record
                    .events()
                    .iter()
                    .any(|e| matches!(e, EventBody::TurnEnded { .. }))
        })
        .expect("a completed turn has a root turn end")
        .seq;
    let after = if s.capabilities().queue.durable {
        first_end
    } else {
        queued.seq
    };
    assert_eq!(
        s.await_turn_end(after, queued.input_id()).await?,
        TurnEnd::Outcome(TurnOutcome::completed())
    );
    s.await_idle().await?;
    assert!(!s.status().value.busy());
    if s.features().steer {
        assert!(!s.steer("too late").await?.accepted());
    }
    let mut replay = s.raw_events(Some(&cursor))?;
    let mut turns = 0;
    for record in s.records().iter().filter(|r| r.seq > cursor.after_seq) {
        assert_eq!(replay.recv().await.as_ref(), Some(record));
        if record.is_root(s.id()) {
            turns += record
                .events()
                .iter()
                .filter(|e| matches!(e, EventBody::TurnEnded { .. }))
                .count()
        }
    }
    assert_eq!(turns, 2);
    let last = s.prompt("oar-slow-turn abort").await?;
    last.ensure_accepted()?;
    let abort = s.abort().await?;
    assert_eq!(abort.response.request_id(), Some(abort.request_id.as_str()));
    let outcome = s.await_turn_end(last.seq, last.input_id()).await?;
    assert!(
        matches!(
            outcome,
            TurnEnd::Outcome(TurnOutcome::Aborted | TurnOutcome::Completed { .. })
        ),
        "{outcome:?}"
    );
    s.await_idle().await?;
    assert!(!s.abort().await?.accepted());
    assert_eq!(
        turn_end_after(&s.records(), last.seq, Some(s.id()), last.input_id()),
        Some(outcome)
    );
    Ok(())
}
