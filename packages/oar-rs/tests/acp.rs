#![cfg(unix)]
mod common;
use common::*;
use oar::{runtimes::acp::*, *};
use serde_json::json;

#[tokio::test]
async fn every_acp_profile_opens_and_closes() {
    for &name in RUNTIMES {
        let d = tempfile::tempdir().unwrap();
        let mode = match name {
            "antigravity" | "opencode" => name,
            _ => "session",
        };
        let version = match name {
            "kimi" => "1.0.0",
            "opencode" => "2.3.0",
            _ => "1.5.32",
        };
        let ins = fixture(d.path(), "fake-acp-agent.mjs", mode, version);
        let mut o = SessionOptions::new(d.path());
        if name == "antigravity" {
            o = o.model("requested-y").effort("high");
            o.append_system_prompt = Some("append".into());
        }
        if name == "oi" || name == "fx" {
            o.native_permissions = Some("inherit".into())
        }
        let s = open(name, &ins, o, PlacementRequest::Auto)
            .await
            .unwrap_or_else(|e| panic!("{name} {e}"));
        assert_eq!(s.id(), "fake-session");
        assert_eq!(s.placement(), Some(SessionPlacement::Isolated));
        let run = prompt(&s, "hello").await;
        assert_eq!(run.text(), "echo:hello", "{name}");
        assert!(run.outcome().unwrap().is_completed());
        if name == "antigravity" {
            assert_eq!(s.effort().value.as_deref(), Some("high"));
            assert_eq!(s.model().value.as_deref(), Some("requested-y"))
        }
        if name == "oi" || name == "fx" {
            assert_eq!(prompt(&s, "permission").await.text(), "permission:reject")
        }
        s.dispose().await.unwrap();
        assert!(
            s.records()
                .iter()
                .any(|r| matches!(r.response(), Some(ResponseBody::Exited { .. })))
        );
    }
}
#[tokio::test]
async fn acp_tools_permissions_usage_children_and_failure() {
    let d = tempfile::tempdir().unwrap();
    let ins = fixture(d.path(), "fake-acp-agent.mjs", "session", "1.0.70");
    let s = open(
        "grok",
        &ins,
        SessionOptions::new(d.path()),
        PlacementRequest::Auto,
    )
    .await
    .unwrap();
    assert_eq!(prompt(&s, "tool").await.text(), "tool-done");
    assert_eq!(s.context_usage().value.unwrap().tokens, Some(500));
    let ev: Vec<_> = s
        .records()
        .iter()
        .flat_map(|r| r.events().to_vec())
        .collect();
    assert_eq!(
        ev.iter()
            .filter(|e| matches!(e,EventBody::ToolCallEnded{call_id,..} if call_id=="call-read"))
            .count(),
        1
    );
    assert_eq!(prompt(&s, "permission").await.text(), "permission:always");
    assert_eq!(prompt(&s, "spawn-child").await.text(), "parent-continues");
    assert!(
        s.records()
            .iter()
            .any(|r| r.session_id == "fake-child" && !r.events().is_empty())
    );
    assert!(matches!(
        prompt(&s, "fail").await.outcome(),
        Some(TurnOutcome::Failed {
            failure: FailureClass::Auth,
            ..
        })
    ));
    assert!(
        prompt(&s, "grok-usage")
            .await
            .outcome()
            .unwrap()
            .is_completed()
    );
    assert!(s.usage().value.total.unwrap().input > 0);
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn late_usage_and_verified_resume() {
    let d = tempfile::tempdir().unwrap();
    let ins = fixture(
        d.path(),
        "fake-acp-agent.mjs",
        "usage-after-response",
        "1.12.0",
    );
    let s = open(
        "kimi",
        &ins,
        SessionOptions::new(d.path()),
        PlacementRequest::Auto,
    )
    .await
    .unwrap();
    prompt(&s, "late").await;
    assert_eq!(s.context_usage().value.unwrap().tokens, Some(100));
    s.dispose().await.unwrap();
    let ins = fixture(d.path(), "fake-acp-agent.mjs", "opencode", "2.3.0");
    let mut o = SessionOptions::new(d.path()).resume("fake-session");
    assert!(matches!(
        open("opencode", &ins, o.clone(), PlacementRequest::Auto).await,
        Err(Error::ResumeCwd { .. })
    ));
    o = o.env("FAKE_ACP_SESSION_CWD", d.path().to_string_lossy());
    o.fork = Some(SessionFork::default());
    let fork = open("opencode", &ins, o, PlacementRequest::Auto)
        .await
        .unwrap();
    assert_eq!(fork.id(), "forked-session");
    fork.dispose().await.unwrap()
}
#[tokio::test]
async fn agy_superseding_steer_and_abort() {
    let d = tempfile::tempdir().unwrap();
    let ins = fixture(d.path(), "fake-acp-agent.mjs", "antigravity", "1.5.32");
    let s = open(
        "antigravity",
        &ins,
        SessionOptions::new(d.path()),
        PlacementRequest::Isolated,
    )
    .await
    .unwrap();
    let p = s.prompt("agy-original-held").await.unwrap();
    assert!(p.accepted());
    assert!(s.steer("agy-steer-pending").await.unwrap().accepted());
    assert!(s.abort().await.unwrap().accepted());
    assert_eq!(
        tokio::time::timeout(
            std::time::Duration::from_secs(3),
            s.await_turn_end(p.seq, p.input_id())
        )
        .await
        .unwrap()
        .unwrap(),
        TurnEnd::Outcome(TurnOutcome::Aborted)
    );
    assert_eq!(
        s.records()
            .iter()
            .flat_map(|r| r.events().to_vec())
            .filter(|e| matches!(e, EventBody::TurnEnded { .. }))
            .count(),
        1
    );
    s.dispose().await.unwrap()
}
#[test]
fn tool_projection_deduplicates_and_preserves_input() {
    let mut t = AcpTools::default();
    let data = "a".repeat(10005);
    let start = json!({"sessionUpdate":"tool_call","title":"Run","toolCallId":"1","rawInput":data});
    assert_eq!(
        t.update(&start, false),
        vec![EventBody::tool_start("1", "Run", Some(data))]
    );
    let update = json!({"sessionUpdate":"tool_call_update","toolCallId":"1","rawInput":{"cwd":"dir"},"status":"completed","rawOutput":{"exit_code":null},"content":[{"type":"content","content":{"type":"text","text":"ok"}}]});
    let events = t.update(&update, false);
    assert_eq!(events.len(), 2);
    assert!(matches!(
        events[1],
        EventBody::ToolCallEnded {
            exit_code: Some(None),
            ..
        }
    ));
    assert!(t.update(&update, false).is_empty());
}
#[tokio::test]
async fn open_steps_only_include_timings_and_placement_refuses_unverified_sharing() {
    let d = tempfile::tempdir().unwrap();
    let ins = fixture(d.path(), "fake-acp-agent.mjs", "session", "1.0.70");
    let log = std::sync::Arc::new(parking_lot::Mutex::new(vec![]));
    let copy = log.clone();
    let o = SessionOptions::new(d.path()).on_open_step(move |step| copy.lock().push(step));
    let s = grok_runtime().session(&ins, o).await.unwrap();
    assert_eq!(s.placement(), Some(SessionPlacement::Isolated));
    let steps = log.lock().clone();
    assert_eq!(steps[0].method, "prepare");
    assert_eq!(steps[1].method, "initialize");
    assert_eq!(steps.last().unwrap().method, "session/new");
    assert!(
        steps
            .iter()
            .enumerate()
            .all(|(i, s)| s.seq == i + 1 && s.outcome == "success" && s.duration_ms >= 0.)
    );
    prompt(&s, "no more reports").await;
    assert_eq!(log.lock().len(), steps.len());
    s.dispose().await.unwrap();
    for r in [grok_runtime(), opencode_runtime()] {
        assert!(
            matches!(r.with_placement(PlacementRequest::Shared).session(&ins,SessionOptions::new(d.path())).await,Err(Error::UnsupportedOption{option,reason}) if option=="placement"&&reason.contains("not admitted"))
        )
    }
}

#[tokio::test]
async fn agy_waits_for_each_config_push_before_applying_effort() {
    let d = tempfile::tempdir().unwrap();
    let ins = fixture(d.path(), "fake-acp-agent.mjs", "antigravity", "1.5.32");
    let steps = std::sync::Arc::new(parking_lot::Mutex::new(vec![]));
    let log = steps.clone();
    let opts = SessionOptions::new(d.path())
        .model("requested-y-high")
        .env("FAKE_ACP_MODEL_UPDATE_DELAY_MS", "90")
        .env("FAKE_ACP_CONFIG_PREFIX_WRONG", "effort")
        .env("FAKE_ACP_STALE_EFFORT_ANSWER", "1")
        .on_open_step(move |s| log.lock().push(s));
    let s = antigravity_runtime().session(&ins, opts).await.unwrap();
    assert_eq!(s.model().value.as_deref(), Some("requested-y"));
    assert_eq!(s.effort().value.as_deref(), Some("high"));
    let config: Vec<_> = steps
        .lock()
        .iter()
        .filter(|s| s.method == "session/set_config_option")
        .cloned()
        .collect();
    assert_eq!(config.len(), 2);
    assert!(
        config
            .iter()
            .all(|s| s.rpc_ms.is_some() && s.confirmation_ms.is_some())
    );
    let records = s.records();
    let kinds: Vec<_> = records
        .iter()
        .filter_map(|r| {
            if let Record::Frame { body } = &r.record {
                Some(body.ty.as_str())
            } else {
                None
            }
        })
        .filter(|k| k.contains("config"))
        .collect();
    assert_eq!(
        kinds,
        [
            "session/set_config_option",
            "config_option_update",
            "session/set_config_option",
            "config_option_update",
            "config_option_update"
        ]
    );
    s.dispose().await.unwrap();
    let opts = SessionOptions::new(d.path())
        .model("requested-y")
        .env("FAKE_ACP_CONFIG_FAILURE", "exit-after-response");
    assert!(antigravity_runtime().session(&ins, opts).await.is_err())
}

#[tokio::test]
async fn grok_background_usage_deduplicates_without_billing_child_or_history() {
    for (scenario, input, output, mode) in [
        ("foreground", 2810, 31, "session"),
        ("background-child-first", 2820, 32, "session"),
        ("background-parent-first", 2120, 25, "session"),
        ("background-parent-first", 2120, 25, "grok-usage-load"),
        ("background-parent-first", 2120, 25, "grok-usage-resume"),
    ] {
        let d = tempfile::tempdir().unwrap();
        let ins = fixture(d.path(), "fake-acp-agent.mjs", mode, "1.0.100");
        let mut o = SessionOptions::new(d.path());
        if mode != "session" {
            o.resume = Some("fake-session".into())
        }
        let s = open("grok", &ins, o, PlacementRequest::Auto).await.unwrap();
        assert!(s.usage().value.total.is_none());
        if mode != "session" {
            assert!(s.records().iter().any(|r|matches!(&r.record,Record::Frame{body} if body.ty=="_x.ai/session_notification" && body.events.is_empty())));
        }
        for _ in 0..2 {
            assert!(
                prompt(&s, format!("grok-{scenario}"))
                    .await
                    .outcome()
                    .unwrap()
                    .is_completed()
            );
        }
        let tokens = s.usage().value.total.unwrap();
        assert_eq!(
            tokens,
            TokenTotals {
                input,
                output,
                cache_read: Some(0),
                cache_write: Some(0),
                reasoning: Some(0)
            },
            "{scenario} {mode}"
        );
        let records: Vec<RecordRef> = serde_json::from_value(json!(s.records())).unwrap();
        assert_eq!(usage_of(&records, Some(s.id())), s.usage());
        s.dispose().await.unwrap();
    }
}

async fn compact_session(runtime: &str, mode: &str, dir: &std::path::Path) -> Session {
    let version = if runtime == "opencode" {
        "2.3.0"
    } else {
        "1.0.100"
    };
    let ins = fixture(
        dir,
        "fake-acp-compaction.mjs",
        &format!("{runtime} {mode}"),
        version,
    );
    open(
        runtime,
        &ins,
        SessionOptions::new(dir),
        PlacementRequest::Auto,
    )
    .await
    .unwrap()
}
fn compact_options() -> CompactionOptions {
    CompactionOptions {
        timeout: Some(std::time::Duration::from_secs(4)),
        ..Default::default()
    }
}
#[tokio::test]
async fn compaction_settles_only_after_native_confirmation() {
    for runtime in ["opencode", "grok"] {
        for mode in [
            "complete",
            "failed",
            "cancel",
            "rpc-error",
            "malformed",
            "disconnect",
            "missing",
        ] {
            if mode == "missing" && runtime == "grok" {
                continue;
            }
            let dir = tempfile::tempdir().unwrap();
            let s = compact_session(runtime, mode, dir.path()).await;
            let interrupt =
                async {
                    if mode == "cancel" {
                        tokio::time::timeout(std::time::Duration::from_secs(2), async {
                            while !s.records().iter().any(|r| {
                                matches!(r.response(), Some(ResponseBody::Accepted { .. }))
                            }) {
                                tokio::task::yield_now().await
                            }
                        })
                        .await
                        .unwrap();
                        assert!(s.abort().await.unwrap().accepted());
                    }
                };
            let (result, ()) = tokio::join!(s.compact(compact_options()), interrupt);
            let result = result.unwrap();
            match (mode, runtime, &result) {
                ("complete", _, CompactionOutcome::Completed { frame, .. })
                | ("cancel", _, CompactionOutcome::Aborted { frame, .. }) => {
                    assert!(frame.is_root("root"));
                    if runtime == "opencode" {
                        assert!(frame.events().iter().any(|e| matches!(e,EventBody::CompactionEnded{compaction_id:Some(id),..} if id=="compact-one")))
                    }
                }
                ("failed", _, CompactionOutcome::Failed { code, .. })
                | ("rpc-error", "opencode", CompactionOutcome::Failed { code, .. }) => {
                    assert_eq!(code, "native_failed")
                }
                ("rpc-error", "grok", CompactionOutcome::Rejected { code, .. }) => {
                    assert_eq!(*code, RejectionCode::RuntimeRefused)
                }
                ("missing" | "malformed", _, CompactionOutcome::Unconfirmed { code, .. }) => {
                    assert_eq!(code, "observation_failed")
                }
                ("disconnect", _, CompactionOutcome::Unconfirmed { code, .. }) => {
                    assert_eq!(code, "runtime_exited")
                }
                _ => panic!("{runtime} {mode} {result:?}"),
            }
            if mode != "disconnect" {
                assert!(!s.status().value.busy(), "{runtime} {mode}");
                assert_eq!(prompt(&s, "after").await.text(), "after");
            }
            s.dispose().await.unwrap();
        }
    }
}

#[tokio::test]
async fn opencode_held_compaction_reply_blocks_queue_even_after_matching_end() {
    let dir = tempfile::tempdir().unwrap();
    let s = compact_session("opencode", "reply-held", dir.path()).await;
    let enqueue = async {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while !s.records().iter().any(|r|r.events().iter().any(|e|matches!(e,EventBody::CompactionEnded{compaction_id:Some(id),..} if id=="compact-one"))) {tokio::task::yield_now().await;}
        }).await.unwrap();
        assert!(s.status().value.busy());
        assert!(s.queue("queued").await.unwrap().accepted());
        assert_eq!(
            s.prompt("busy").await.unwrap().code,
            Some(RejectionCode::Busy)
        );
        assert!(s.abort().await.unwrap().accepted());
    };
    let (result, ()) = tokio::join!(s.compact(compact_options()), enqueue);
    assert!(matches!(
        result.unwrap(),
        CompactionOutcome::Completed { .. }
    ));
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while !s.records().iter().any(|r| {
            r.events()
                .iter()
                .any(|e| matches!(e,EventBody::TextDelta{text,..} if text=="queued"))
        }) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    s.dispose().await.unwrap();
}
