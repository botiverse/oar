#![cfg(unix)]
mod common;
use oar::*;
use serde_json::{Value, json};
use std::{
    fs,
    io::BufReader,
    path::{Path, PathBuf},
    process::{Output, Stdio},
    time::Duration,
};
use tempfile::TempDir;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt},
    process::Command,
    time::timeout,
};
fn workspace() -> TempDir {
    let dir = tempfile::tempdir().unwrap();
    let node = which::which("node").unwrap();
    std::os::unix::fs::symlink(node, dir.path().join("node")).unwrap();
    dir
}
fn command(dir: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_oar"));
    cmd.env_clear()
        .current_dir(dir)
        .env("HOME", dir)
        .env("PATH", dir)
        .env("TEST_OAR_ENGINE", "claude")
        .env("OAR_CLAUDE_BIN", dir.join("claude"))
        .env("CLAUDE_CONFIG_DIR", dir)
        .args(args)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd
}
fn fixture(dir: &Path) {
    let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/stream.mjs");
    common::executable(
        dir,
        "claude",
        &format!(
            "if test \"$1\" = --version;then echo '2.1.350 (Claude Code)';exit;fi\nexec node '{}' \"$@\"",
            source.display()
        ),
    );
}
async fn call(dir: &Path, args: &[&str], stdin: &str) -> Output {
    let mut child = command(dir, args).spawn().unwrap();
    if !stdin.is_empty() {
        child
            .stdin
            .take()
            .unwrap()
            .write_all(stdin.as_bytes())
            .await
            .unwrap()
    }
    timeout(Duration::from_secs(30), child.wait_with_output())
        .await
        .unwrap()
        .unwrap()
}
fn ok(out: Output) -> String {
    assert!(
        out.status.success(),
        "status {:?}, stdout {}, stderr {}",
        out.status.code(),
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap()
}
fn rows(text: &str) -> Vec<Value> {
    text.lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}
#[tokio::test]
async fn help_validation_and_inventory_reports() {
    let d = workspace();
    let dir = d.path();
    let help = ok(call(dir, &["--help"], "").await);
    for word in [
        "installation",
        "install",
        "account",
        "run",
        "upgrade",
        "dictation",
        "models",
        "inventory",
        "mcp",
    ] {
        assert!(help.contains(word))
    }
    let result = call(dir, &["models", "not-an-agent"], "").await;
    assert_eq!(result.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&result.stderr).contains("known:"));
    for bad in ["0", "2147483648", "NaN", "1.5"] {
        let result = call(dir, &["models", "claude", "--timeout", bad], "").await;
        assert_eq!(result.status.code(), Some(1));
        assert!(String::from_utf8_lossy(&result.stderr).contains("positive integer"))
    }
    let missing = ok(call(dir, &["inventory", "skills", "claude"], "").await);
    let v: Value = serde_json::from_str(&missing).unwrap();
    assert_eq!(
        v,
        json!([{"runtimeId":"claude","installation":{"kind":"not_found"},"inventory":null}])
    );
    fixture(dir);
    let result = ok(call(dir, &["installation", "claude", "--json"], "").await);
    let data: Value = serde_json::from_str(&result).unwrap();
    assert_eq!(data[0]["installation"]["version"], "2.1.350 (Claude Code)");
    assert!(data[0]["capabilities"].is_object());
    assert!(
        ok(call(dir, &["installation", "claude"], "").await)
            .starts_with("claude\t2.1.350 (Claude Code)\t")
    );
}
#[tokio::test]
async fn install_plan_and_update_do_not_mutate_installations() {
    let d = workspace();
    let dir = d.path();
    let plan = ok(call(dir, &["install", "opencode", "--plan", "--json"], "").await);
    assert_eq!(
        serde_json::from_str::<Value>(&plan).unwrap()["plan"]["reason"],
        "line_required"
    );
    let text = ok(call(dir, &["install", "opencode", "--plan"], "").await);
    assert!(text.contains("--line: v1, v2"));
    let check = ok(call(dir, &["upgrade", "claude", "--check", "--json"], "").await);
    assert_eq!(
        serde_json::from_str::<Value>(&check).unwrap()[0]["installation"]["kind"],
        "not_found"
    );
    assert!(!dir.join("claude").exists())
}
#[tokio::test]
async fn login_and_logout_use_native_events_but_never_print_manual_code() {
    let d = workspace();
    let dir = d.path();
    let i = common::fixture(dir, "fake-claude-login.mjs", "state.json", "2.1.300");
    std::os::unix::fs::symlink(i.command().unwrap(), dir.join("claude")).unwrap();
    fs::write(
        dir.join("state.json"),
        json!({"version":"2.1.300","code":"my-dummy#state","email":"hello@example.invalid"})
            .to_string(),
    )
    .unwrap();
    let result = call(
        dir,
        &["account", "login", "claude", "--json", "--timeout", "15000"],
        "my-dummy#state\n",
    )
    .await;
    assert!(!String::from_utf8_lossy(&result.stderr).contains("my-dummy"));
    let text = ok(result);
    assert!(!text.contains("my-dummy"));
    let events = rows(&text);
    assert!(events.iter().any(|r| r["event"]["kind"] == "auth_url"));
    assert!(events.iter().any(|r| r["prompt"]["kind"] == "manual_code"));
    assert_eq!(
        events.last().unwrap()["result"]["result"]["kind"],
        "logged_in"
    );
    let status = ok(call(dir, &["account", "status", "claude"], "").await);
    assert!(status.contains("logged in as hello@example.invalid"));
    let text = ok(call(dir, &["account", "logout", "claude", "--json"], "").await);
    assert_eq!(rows(&text)[0]["result"]["result"]["kind"], "logged_out");
}
#[tokio::test]
async fn run_validates_every_mcp_field_before_launch() {
    let d = workspace();
    let dir = d.path();
    common::executable(dir, "claude", "echo probe > marker");
    for config in [
        r#"{"mcpServers":[{"name":"bad","command":"should-not-run","enabled":false,"env":{"KEY":"dummy-secret"}}]}"#,
        r#"{"bad":"dummy-secret" "#,
        r#"[{"name":"bad","type":"http","url":"https://example.invalid","headers":{"key":["dummy-secret"]}}]"#,
    ] {
        fs::write(dir.join("m.json"), config).unwrap();
        let out = call(
            dir,
            &["run", "claude", "test", "--mcp-config", "m.json"],
            "",
        )
        .await;
        let err = String::from_utf8_lossy(&out.stderr);
        assert_eq!(out.status.code(), Some(1));
        assert!(!err.contains("dummy-secret"));
        assert!(err.contains("--mcp-config"));
    }
    assert!(!dir.join("marker").exists())
}
#[tokio::test]
async fn run_streams_complete_json_and_voyage_and_can_resume() {
    let d = workspace();
    let dir = d.path();
    fixture(dir);
    fs::write(dir.join("mcp.json"),r#"{"mcpServers":[{"name":"demo","command":"offline","env":{"TOKEN":"synthetic-key-000"}}]}"#).unwrap();
    fs::write(dir.join("system.txt"), "Base").unwrap();
    let text = ok(call(
        dir,
        &[
            "run",
            "claude",
            "hello",
            "--record",
            "trace.jsonl",
            "--json",
            "--mcp-config",
            "mcp.json",
            "--effort",
            "high",
            "--system-prompt-file",
            "system.txt",
            "--append-system-prompt",
            "Follow instructions.",
        ],
        "",
    )
    .await);
    let lines = rows(&text);
    assert_eq!(lines.last().unwrap()["outcome"]["kind"], "completed");
    let file = dir.join("trace.jsonl");
    let file_text = fs::read_to_string(&file).unwrap();
    assert!(!file_text.contains("synthetic-key-000"));
    assert!(!text.contains("must-never-publish"));
    let voyage = read_voyage(BufReader::new(fs::File::open(&file).unwrap())).unwrap();
    assert_eq!(voyage.header.effort.as_deref(), Some("high"));
    assert_eq!(voyage.header.runtime, "claude");
    assert_eq!(voyage.records.len() + 1, lines.len());
    assert_eq!(voyage.end.unwrap().1, "disposed");
    assert!(
        voyage
            .records
            .iter()
            .any(|r| matches!(r.request(), Some(RequestBody::Dispose)))
    );
    assert!(
        events_from(&voyage.records)
            .iter()
            .any(|e| matches!(&e.body,EventBody::TextDelta{text,..}if text=="echo hello"))
    );
    let id = voyage.header.session_id;
    let text = ok(call(dir, &["run", "claude", "next", "--resume", &id], "").await);
    assert!(text.starts_with(&format!("[resumed {id}")));
    assert!(text.contains("echo next"));
    assert!(text.contains("[turn completed]"))
}
#[tokio::test]
async fn run_interrupt_aborts_and_drains_recording() {
    use nix::{
        sys::signal::{Signal, kill},
        unistd::Pid,
    };
    let d = workspace();
    let dir = d.path();
    fixture(dir);
    let mut child = command(
        dir,
        &["run", "claude", "hold", "--json", "--record", "trace.jsonl"],
    )
    .spawn()
    .unwrap();
    let mut reader = tokio::io::BufReader::new(child.stdout.take().unwrap()).lines();
    timeout(Duration::from_secs(20), async {
        while let Some(line) = reader.next_line().await.unwrap() {
            if line.contains("command_lifecycle") {
                break;
            }
        }
    })
    .await
    .unwrap();
    kill(Pid::from_raw(child.id().unwrap() as i32), Signal::SIGINT).unwrap();
    let status = timeout(Duration::from_secs(12), child.wait())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(status.code(), Some(130));
    let voyage = read_voyage(BufReader::new(
        fs::File::open(dir.join("trace.jsonl")).unwrap(),
    ))
    .unwrap();
    assert_eq!(voyage.end.unwrap().1, "disposed");
    assert!(
        voyage
            .records
            .iter()
            .any(|r| matches!(r.request(), Some(RequestBody::Abort)))
    );
}
#[tokio::test]
async fn mcp_stdio_lists_tools_and_stops_without_waiting_for_client_eof() {
    use nix::{
        sys::signal::{Signal, kill},
        unistd::Pid,
    };
    let d = workspace();
    let mut child = command(
        d.path(),
        &["mcp", "--runtimes", "claude", "--max-running", "1"],
    )
    .spawn()
    .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut reader = tokio::io::BufReader::new(child.stdout.take().unwrap()).lines();
    input
        .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}\n")
        .await
        .unwrap();
    let reply = timeout(Duration::from_secs(10), reader.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(
        rows(&reply)[0]["result"]["tools"].as_array().unwrap().len(),
        8
    );
    kill(Pid::from_raw(child.id().unwrap() as i32), Signal::SIGTERM).unwrap();
    assert!(
        timeout(Duration::from_secs(5), child.wait())
            .await
            .unwrap()
            .unwrap()
            .success()
    );
    drop(input);
}

#[tokio::test]
async fn install_progress_uses_stderr_and_respects_json_and_plan_modes() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    std::os::unix::fs::symlink("/bin/sh", d.join("sh")).unwrap();
    common::executable(
        d,
        "curl",
        r#"printf '#!/bin/sh\necho "50%%"\necho "100%%"\nexit 7\n' >"$3""#,
    );
    let plan = call(d, &["install", "codex", "--plan"], "").await;
    assert!(plan.stderr.is_empty());
    assert!(ok(plan).contains("would run"));
    let json_result = call(d, &["install", "codex", "--json"], "").await;
    assert!(json_result.stderr.is_empty());
    let response: Value = serde_json::from_slice(&json_result.stdout).unwrap();
    assert_eq!(response["install"]["reason"], "installer_failed");
    let text = call(d, &["install", "codex"], "").await;
    let progress = String::from_utf8(text.stderr).unwrap();
    assert!(progress.contains("[1/1]"), "{progress:?}");
    assert!(progress.contains("100%"));
    assert!(!progress.contains('\x1b'));
    assert!(!String::from_utf8(text.stdout).unwrap().contains("[1/1]"));
}
