#![cfg(unix)]
mod common;
use oar::*;
use std::path::Path;
use tokio::time::{Duration, timeout};

fn installation(dir: &Path, version: &str) -> Installation {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp-startup.mjs");
    let exe = common::executable(
        dir,
        "engine",
        &format!("exec node '{}' \"$@\"", file.display()),
    );
    Installation::executable(exe, Some(version.into()))
}
fn options(dir: &Path, scenario: &str, name: &str) -> SessionOptions {
    SessionOptions::new(dir)
        .env("SCENARIO", scenario)
        .env("STARTUP_NAME", name)
}
async fn marked(dir: &Path, name: &str) {
    timeout(Duration::from_secs(4), async {
        while !dir.join(name).exists() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("missing {name}"));
}
fn release(dir: &Path, name: &str) {
    std::fs::write(dir.join(name), []).unwrap()
}

#[tokio::test]
async fn failed_or_cancelled_handshake_reaps_the_runtime() {
    use nix::{sys::signal::kill, unistd::Pid};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let i = installation(root, "1.0.100");
    let alive = |name: &str| {
        let file = std::fs::read_to_string(root.join(format!("{name}-pid"))).unwrap();
        kill(Pid::from_raw(file.parse().unwrap()), None).is_ok()
    };
    for scenario in ["init-missing", "auth"] {
        let opts = options(root, scenario, scenario);
        assert!(grok_runtime().session(&i, opts).await.is_err());
        assert!(!alive(scenario), "{scenario} left its process running");
    }

    let opts = options(root, "gate", "cancel");
    let open = tokio::spawn(async move { grok_runtime().session(&i, opts).await });
    marked(root, "cancel-entered").await;
    assert!(alive("cancel"));
    open.abort();
    assert!(matches!(open.await, Err(e) if e.is_cancelled()));
    timeout(Duration::from_secs(4), async {
        while alive("cancel") {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn opencode_serializes_only_initialize_for_the_same_canonical_directory() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    std::os::unix::fs::symlink(root, root.join("alias")).unwrap();
    let i = installation(root, "2.3.1");
    let launch = |name: &str, data: &str| {
        let opts = options(root, "gate", name).env("XDG_DATA_HOME", data);
        let i = i.clone();
        tokio::spawn(async move { opencode_runtime().session(&i, opts).await })
    };
    let a = launch("a", "./new-data");
    marked(root, "a-entered").await;
    let b = launch("b", "alias/new-data");
    let c = launch("c", "different");
    marked(root, "c-entered").await;
    assert!(!root.join("b-entered").exists());
    release(root, "a-initialize");
    marked(root, "a-opening").await;
    marked(root, "b-entered").await;
    for name in ["b", "c"] {
        release(root, &format!("{name}-initialize"))
    }
    for name in ["a", "b", "c"] {
        release(root, &format!("{name}-open"))
    }
    for open in [a, b, c] {
        let session = timeout(Duration::from_secs(4), open)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        session.dispose().await.unwrap();
    }
}

fn host(name: &str) -> McpServer {
    McpServer::Http {
        name: name.into(),
        transport: HttpTransport::Http,
        url: "http://127.0.0.1:1/host".into(),
        headers: std::collections::BTreeMap::from([(
            "Authorization".into(),
            "Bearer test-mcp-private-marker".into(),
        )]),
        origin: Some("serveMcpTools".into()),
    }
}
#[tokio::test]
async fn grok_waits_for_the_complete_set_of_host_tools_on_the_right_session() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let i = installation(root, "1.0.100");
    let opts = options(root, "mcp", "x")
        .mcp(host("host"))
        .mcp(host("peer"))
        .mcp(McpServer::http("ordinary", "http://127.0.0.1:1/ordinary"));
    let open = tokio::spawn(async move { grok_runtime().session(&i, opts).await });
    marked(root, "x-waiting").await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!open.is_finished());
    release(root, "x-resume");
    let s = timeout(Duration::from_secs(4), open)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let mut records = s.raw_events(Some(&s.start())).unwrap();
    timeout(Duration::from_secs(2),async{
        while let Some(r)=records.recv().await {
            if matches!(&r.record,Record::Frame{body} if body.native["name"]=="host" && body.native["status"]=="ready" && r.is_root(s.id())){return}
        }
        panic!("missing readiness frame")
    }).await.unwrap();
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn grok_mcp_failure_is_redacted_and_early_exit_does_not_hang() {
    let dir = tempfile::tempdir().unwrap();
    let i = installation(dir.path(), "1.0.100");
    for scenario in ["mcp-error", "mcp-exit"] {
        let opts = options(dir.path(), scenario, "e").mcp(host("host"));
        let result = timeout(Duration::from_secs(4), grok_runtime().session(&i, opts))
            .await
            .unwrap();
        let Err(error) = result else {
            panic!("startup unexpectedly succeeded")
        };
        let text = error.to_string();
        if scenario == "mcp-error" {
            assert!(text.contains("failed to open"));
            assert!(!text.contains("test-mcp-private-marker"))
        } else {
            assert!(text.contains("exited"), "{text}")
        }
    }
}
#[tokio::test]
async fn only_native_resume_misses_map_to_missing_session() {
    let dir = tempfile::tempdir().unwrap();
    let i = installation(dir.path(), "1.0.100");
    let grok = grok_runtime();
    let opts = |scenario| options(dir.path(), scenario, "e");
    for scenario in ["init-missing", "missing"] {
        assert!(matches!(
            grok.session(&i, opts(scenario)).await,
            Err(Error::Protocol(_))
        ));
    }
    assert!(
        matches!(grok.session(&i,opts("missing").resume("gone")).await,Err(Error::SessionNotFound(id)) if id=="gone")
    );
    assert!(
        matches!(grok.session(&i,opts("auth")).await,Err(Error::RuntimeFailure{
        failure:FailureClass::Auth,reason,cause:Some(cause),..
    }) if reason=="Access denied: Please sign in" && cause.method == "session/new" &&
        cause.native["code"] == -32000 && cause.native["data"] == "Please sign in")
    );
    assert!(
        matches!(grok.session(&i,opts("model").model("x")).await,Err(Error::RuntimeFailure{failure:FailureClass::ModelUnavailable,reason,..}) if reason=="Bad choice: Model not offered")
    );
    assert!(matches!(
        create_vibe_runtime().session(&i, opts("vibe-rate")).await,
        Err(Error::RuntimeFailure {
            failure: FailureClass::RateLimited,
            ..
        })
    ));
    assert!(
        matches!(antigravity_runtime().session(&i,opts("worker-exit")).await,Err(Error::RuntimeFailure{failure:FailureClass::RuntimeExited,reason,..}) if reason.chars().count()==1025)
    );
}

#[tokio::test]
async fn opencode_background_child_after_parent_end_matches_the_recorded_wire() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let monorepo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let replay = monorepo.join("tests/fixtures/fake-acp-opencode-replay.mjs");
    let evidence = monorepo.join("experiments/opencode-child-background/enabled.json");
    let exe = common::executable(
        root,
        "engine",
        &format!(
            "exec node '{}' '{}' init.json",
            replay.display(),
            evidence.display()
        ),
    );
    let i = Installation::executable(exe, Some("2.3.0".into()));
    let s = opencode_runtime()
        .session(&i, SessionOptions::new(root))
        .await
        .unwrap();
    let init: serde_json::Value =
        serde_json::from_slice(&std::fs::read(root.join("init.json")).unwrap()).unwrap();
    assert_eq!(
        init["clientCapabilities"]["_meta"]["opencode/child-session-updates"],
        true
    );
    let mut rx = s.raw_events(None).unwrap();
    let run = common::prompt(&s, "ACP_SHARE_A_child").await;
    assert_eq!(run.text(), "ANSWER_A_child");
    let mut seen = 0;
    timeout(Duration::from_secs(4), async {
        while let Some(r) = rx.recv().await {
            if r.is_root(s.id())
                && r.events()
                    .iter()
                    .any(|ev| matches!(ev, EventBody::TextDelta { .. }))
            {
                seen += 1;
                if seen == 2 {
                    return;
                }
            }
        }
        panic!("missing parent wake")
    })
    .await
    .unwrap();
    let records = s.records();
    let mut root_end = None;
    let mut child_text = None;
    let mut child_end = None;
    let mut links = 0;
    for r in &records {
        for event in r.events() {
            match event {
                EventBody::TurnEnded { .. } if r.is_root(s.id()) => {
                    assert!(root_end.replace(r.seq).is_none())
                }
                EventBody::TextDelta { text, .. } if r.session_id == "session-2" => {
                    assert_eq!(text, "ANSWER_A_childreply");
                    child_text = Some(r.seq);
                }
                EventBody::TaskEnded {
                    task_id, status, ..
                } => {
                    assert_eq!(task_id, "session-2");
                    assert_eq!(status, &TaskEndStatus::Completed);
                    child_end = Some(r.seq)
                }
                EventBody::SessionLinked { .. } => {
                    links += 1;
                    assert!(
                        matches!(&r.record,Record::Frame{body} if body.ty=="tool_call_update" && body.native["update"]["rawOutput"]["metadata"]["sessionID"]=="session-2")
                    );
                }
                _ => {}
            }
        }
    }
    assert_eq!(links, 1);
    assert!(root_end.unwrap() < child_text.unwrap() && child_text.unwrap() < child_end.unwrap());
    assert_eq!(s.graph(), graph_of(&records));
    assert_eq!(s.graph().edges.len(), 1);
    let task = &s.tasks().value[0];
    assert_eq!(task.status, TaskStatus::Completed);
    assert_eq!(task.background, Some(true));
    assert_eq!(task.child_session_id.as_deref(), Some("session-2"));
    assert_eq!(s.status().value.kind, StatusKind::Idle);
    s.dispose().await.unwrap();
}

fn received_overlay(root: &Path, name: &str) -> (String, serde_json::Value) {
    let raw = std::fs::read_to_string(root.join(format!("{name}-inline.json"))).unwrap();
    let json = serde_json::from_str(&raw).unwrap();
    (raw, json)
}

#[tokio::test]
async fn opencode_preserves_interpolation_and_cleans_up_on_early_exit() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let i = installation(root, "2.3.1");
    let mut opts = options(root,"prompt-exit","v2")
        .env("OPENCODE_CONFIG_CONTENT",r#"{ "same":"{env:HOME}", "kept":"\u007bfile:old}", "instructions":["existing"], "agents":{"plan":{"other":true},"sub":{"system":"original"}} }"#);
    opts.system_prompt = Some("{env:HOME}".into());
    opts.append_system_prompt = Some("prompt contents".into());
    let s = opencode_runtime().session(&i, opts).await.unwrap();
    let (raw, value) = received_overlay(root, "v2");
    assert!(raw.starts_with(r#"{ "same":"{env:HOME}", "kept":"\u007bfile:old}","#));
    assert_eq!(raw.matches(r#"\u007benv:HOME}"#).count(), 2);
    assert_eq!(value["agents"]["build"]["system"], "{env:HOME}");
    assert_eq!(value["agents"]["plan"]["other"], true);
    assert_eq!(value["agents"]["sub"]["system"], "original");
    assert!(value["agents"].get("hidden").is_none());
    assert_eq!(value["instructions"][0], "existing");
    let file = Path::new(value["instructions"][1].as_str().unwrap());
    assert_eq!(std::fs::read_to_string(file).unwrap(), "prompt contents");
    assert_eq!(file.metadata().unwrap().permissions().mode() & 0o077, 0);
    release(root, "v2-exit");
    timeout(Duration::from_secs(3), async {
        while file.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn opencode_v1_resumes_with_the_saved_agent_and_cleans_up_once_on_dispose() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let i = installation(root, "1.19.5");
    let mut opts = options(root, "prompt-resume", "v1")
        .resume("saved")
        .env("OPENCODE_CONFIG_CONTENT", r#"{"default_agent":"build"}"#);
    opts.system_prompt = Some(" ".into());
    opts.append_system_prompt = Some("".into());
    let s = opencode_runtime().session(&i, opts).await.unwrap();
    let (_, value) = received_overlay(root, "v1");
    assert_eq!(value["agent"]["plan"]["prompt"], " ");
    assert!(value["agent"].get("build").is_none());
    let file = Path::new(value["instructions"][0].as_str().unwrap());
    assert!(file.exists());
    let (a, b) = tokio::join!(s.dispose(), s.dispose());
    a.unwrap();
    b.unwrap();
    assert!(!file.exists());
}

#[tokio::test]
async fn opencode_rejects_unconfirmed_overrides_and_cleans_up_failed_open() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let i = installation(root, "1.19.5");
    let rt = opencode_runtime();
    let cases = [
        ("bad", "[]", None, "appendSystemPrompt"),
        (
            "conflict",
            r#"{"agent":{"build":{"prompt":"old"}}}"#,
            Some("new"),
            "systemPrompt",
        ),
        ("refused", "{}", None, "appendSystemPrompt"),
        (
            "unknown",
            r#"{"default_agent":"missing"}"#,
            Some("new"),
            "systemPrompt",
        ),
        ("wrong", "{}", Some("new"), "systemPrompt"),
    ];
    for (name, inline, system, option) in cases {
        let mut opts =
            options(root, &format!("prompt-{name}"), name).env("OPENCODE_CONFIG_CONTENT", inline);
        opts.system_prompt = system.map(String::from);
        opts.append_system_prompt = Some("extra".into());
        assert!(
            matches!(rt.session(&i,opts).await,Err(Error::UnsupportedOption{option:o,..}) if o==option),
            "{name}"
        );
        if name == "wrong" {
            let (_, value) = received_overlay(root, name);
            assert!(!Path::new(value["instructions"][0].as_str().unwrap()).exists());
        } else {
            assert!(!root.join(format!("{name}-inline.json")).exists());
        }
    }
}

#[tokio::test]
async fn resume_failure_keeps_the_session_and_only_reports_a_known_directory() {
    let dir = tempfile::tempdir().unwrap();
    let i = installation(dir.path(), "1.5.32");
    for (scenario, id, why, saved) in [
        (
            "bad-list",
            "saved",
            ResumeCwdReason::ListingUnavailable,
            None,
        ),
        ("no-cwd", "saved", ResumeCwdReason::CwdUnreported, None),
        (
            "wrong-cwd",
            "saved",
            ResumeCwdReason::OtherCwd,
            Some("/other"),
        ),
        ("unlisted", "another", ResumeCwdReason::NotListed, None),
    ] {
        let o = options(dir.path(), scenario, "test").resume(id);
        let err = antigravity_runtime().session(&i, o).await.unwrap_err();
        assert!(
            matches!(err, Error::ResumeCwd {session_id, requested_cwd, reason, saved_cwd}
            if session_id == id && requested_cwd == dir.path().to_string_lossy() && reason == why && saved_cwd.as_deref() == saved)
        );
    }
}

#[tokio::test]
async fn model_errors_distinguish_an_empty_catalog_from_missing_readback() {
    let dir = tempfile::tempdir().unwrap();
    let i = installation(dir.path(), "1.5.32");
    for (scenario, list) in [("catalog", vec!["a", "b"]), ("empty-catalog", vec![])] {
        let o = options(dir.path(), scenario, "test").model("unknown");
        let err = antigravity_runtime().session(&i, o).await.unwrap_err();
        let Error::ModelConfirmation(details) = err else {
            panic!("{err}")
        };
        assert_eq!(details.requested, "unknown");
        assert_eq!(details.reported.as_deref(), Some("a"));
        assert_eq!(details.catalog_selector_ids.unwrap(), list);
    }
}
