#![cfg(unix)]
mod common;
use oar::*;
use serde_json::{Value, json};
use std::{path::Path, time::Duration};
use tokio::time::timeout;

async fn session(dir: &Path, grok: bool, cleanup: bool) -> Session {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp-terminals.mjs");
    let cmd = common::executable(
        dir,
        "test-engine",
        &format!("exec node '{}' \"$@\"", peer.display()),
    );
    let (rt, version) = if grok {
        (grok_runtime(), "1.0.100")
    } else {
        (devin_runtime(), "3000.14.30821")
    };
    let installation = Installation::executable(cmd, Some(version.into()));
    let mut opts = SessionOptions::new(dir);
    opts.end_turn_processes_on_abort = Some(cleanup);
    rt.session(&installation, opts).await.unwrap()
}

async fn marker(dir: &Path, name: &str) {
    timeout(Duration::from_secs(4), async {
        while !dir.join(name).exists() {
            tokio::time::sleep(Duration::from_millis(5)).await
        }
    })
    .await
    .unwrap_or_else(|_| panic!("no {name}"));
}

#[tokio::test]
async fn terminal_rpc_preserves_utf8_and_checks_paths_and_ownership() {
    let tmp = tempfile::tempdir().unwrap();
    let s = session(tmp.path(), true, true).await;
    let run = common::prompt(&s, "terminal").await;
    let value: Value = serde_json::from_str(run.text()).unwrap();
    let exit = json!({"exitCode":0,"signal":null});
    assert_eq!(
        value,
        json!({
            "invalid":-32602,"exit":exit,
            "output":{"output":":αβγ","truncated":true,"exitStatus":exit},
            "foreign":-32602,"removed":-32602
        })
    );
    s.dispose().await.unwrap();
}

async fn cancel(action: &str, grok: bool, cleanup: bool) {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let s = session(dir, grok, cleanup).await;
    common::prompt(&s, "first").await;
    let initial = s.prompt(action).await.unwrap();
    assert!(initial.accepted());
    marker(dir, "ready").await;
    let mut stream = s.raw_events(None).unwrap();
    let abort = s.abort().await.unwrap();
    assert!(abort.accepted());
    let again = s.abort().await.unwrap();
    assert!(again.accepted());
    marker(dir, "before.json").await;
    let before: Value =
        serde_json::from_slice(&std::fs::read(dir.join("before.json")).unwrap()).unwrap();
    assert_eq!(
        before,
        json!({"first":"running","current":"running","child":"running"})
    );
    assert!(
        !s.records()
            .iter()
            .any(|r| matches!(r.response(), Some(ResponseBody::Cleanup { .. })))
    );
    std::fs::write(dir.join("release"), []).unwrap();
    if cleanup {
        let mut expected = std::collections::HashSet::from([abort.request_id, again.request_id]);
        timeout(Duration::from_secs(4), async {
            while let Some(r) = stream.recv().await {
                if let Some(ResponseBody::Cleanup { result }) = r.response() {
                    assert!(expected.remove(r.request_id().unwrap()));
                    if action == "exit" {
                        assert!(matches!(result, SessionCleanup::Failed { .. }));
                    } else {
                        let count = match action {
                            "completed" => 0,
                            "late" => 2,
                            _ => 1,
                        };
                        assert_eq!(
                            result,
                            &SessionCleanup::Completed {
                                signalled: Some(count),
                                foreign: None
                            }
                        );
                    }
                    if expected.is_empty() {
                        return;
                    }
                }
            }
            panic!("closed before cleanup");
        })
        .await
        .unwrap();
    }
    if action != "exit" {
        timeout(
            Duration::from_secs(3),
            s.await_turn_end(initial.seq, initial.input_id()),
        )
        .await
        .unwrap()
        .unwrap();
        let run = common::prompt(&s, "inspect").await;
        let status: Value = serde_json::from_str(run.text()).unwrap();
        assert_eq!(status["first"], "running");
        assert_eq!(status["child"], "running");
        assert_eq!(
            status["current"],
            if !cleanup || action == "completed" {
                "running"
            } else {
                "SIGKILL"
            }
        );
        if action == "late" {
            assert_eq!(status["late"], "SIGKILL");
        }
    }
    s.dispose().await.unwrap();
    assert_eq!(
        s.records()
            .iter()
            .filter(|r| matches!(r.response(), Some(ResponseBody::Cleanup { .. })))
            .count(),
        if cleanup { 2 } else { 0 }
    );
}

#[tokio::test]
async fn accepted_aborts_preserve_other_turns_and_child_sessions() {
    cancel("aborted", true, true).await;
    cancel("late", false, true).await;
}
#[tokio::test]
async fn completion_or_no_opt_in_leaves_the_terminal_running() {
    cancel("completed", false, true).await;
    cancel("aborted", true, false).await;
}
#[tokio::test]
async fn early_exit_reports_unconfirmed_cleanup_for_every_accepted_abort() {
    cancel("exit", true, true).await;
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[tokio::test]
async fn cancellation_retains_detached_descendants_only_for_final_teardown() {
    use nix::{sys::signal::kill, unistd::Pid};
    let alive = |pid: i32| {
        #[cfg(target_os = "linux")]
        if std::fs::read_to_string(format!("/proc/{pid}/stat"))
            .ok()
            .is_some_and(|stat| {
                stat.rsplit_once(") ")
                    .is_some_and(|(_, rest)| rest.starts_with("Z "))
            })
        {
            // In a container pid 1 can leave a stopped orphan unreaped.
            return false;
        }
        kill(Pid::from_raw(pid), None).is_ok()
    };
    for abort in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let s = session(dir, true, false).await;
        let control = s.prompt("detach").await.unwrap();
        assert!(control.accepted());
        marker(dir, "descendants.json").await;
        let [worker, tool]: [i32; 2] =
            serde_json::from_slice(&std::fs::read(dir.join("descendants.json")).unwrap()).unwrap();
        assert!(worker > 1 && tool > 1 && alive(worker) && alive(tool));
        if abort {
            assert!(s.abort().await.unwrap().accepted());
            let end = timeout(
                Duration::from_secs(4),
                s.await_turn_end(control.seq, control.input_id()),
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(end, TurnEnd::Outcome(TurnOutcome::Aborted));
            assert!(!alive(worker) && alive(tool));
        }
        s.dispose().await.unwrap();
        let records = s.records();
        let exits: Vec<_> = records
            .iter()
            .filter_map(|r| match r.response() {
                Some(ResponseBody::Exited { reason, .. }) => Some(reason),
                _ => None,
            })
            .collect();
        assert_eq!(exits, vec![&None]);
        timeout(Duration::from_secs(2), async {
            while alive(worker) || alive(tool) {
                tokio::time::sleep(Duration::from_millis(20)).await
            }
        })
        .await
        .expect("owned test process still alive");
    }
}
