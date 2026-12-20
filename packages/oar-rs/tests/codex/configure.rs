use super::*;
use oar::runtimes::codex::experimental_codex_native;

fn updates(peer: &Peer) -> Vec<Value> {
    peer.transcript()
        .into_iter()
        .filter(|v| v["method"] == "thread/settings/update")
        .map(|v| v["params"].clone())
        .collect()
}

async fn select(s: &Session, change: SessionConfiguration) -> ControlOutcome {
    timeout(Duration::from_secs(3), s.configure(change))
        .await
        .expect("configure should not wait for the report timeout")
        .unwrap()
}

pub(super) async fn busy(s: &Session) {
    assert_eq!(
        select(s, SessionConfiguration::new().model("blocked"))
            .await
            .code,
        Some(RejectionCode::Busy)
    );
}

#[tokio::test]
async fn version_gate_prefers_the_live_server_then_the_installation() {
    for (mode, installed, supported) in [
        ("old", Some("0.174.0"), false),
        ("ok", Some("0.120.0"), true),
        ("unreported", Some("0.133.0"), true),
        ("unreported", Some("0.132.9"), false),
        ("unreported", None, false),
    ] {
        let mut peer = Peer::new();
        peer.installation =
            Installation::executable(peer.dir.path().join("codex"), installed.map(str::to_owned));
        let s = peer.open(peer.options(mode)).await.unwrap();
        assert_eq!(s.features().configure, supported);
        let result = select(&s, SessionConfiguration::new().model("next")).await;
        if supported {
            result.ensure_accepted().unwrap();
        } else {
            assert_eq!(result.code, Some(RejectionCode::Unsupported));
            assert!(updates(&peer).is_empty());
        }
        s.dispose().await.unwrap();
    }
    let other = scripted_runtime(|_| async { Ok(()) })
        .session(SessionOptions::default())
        .await
        .unwrap();
    assert!(!other.features().configure);
    assert_eq!(
        select(&other, SessionConfiguration::new().effort("high"))
            .await
            .code,
        Some(RejectionCode::Unsupported)
    );
    other.dispose().await.unwrap();
}

#[tokio::test]
async fn confirms_the_root_frame_in_record_order_on_either_side_of_the_reply() {
    for mode in ["ok", "settings-late"] {
        let peer = Peer::new();
        let s = peer.open(peer.options(mode)).await.unwrap();
        let change = SessionConfiguration::new().model("next").effort("high");
        let result = select(&s, change.clone()).await;
        assert!(
            matches!(result.response.response(), Some(ResponseBody::Accepted { native: Some(v), .. }) if v == &json!({}))
        );
        assert_eq!(
            result.request.request(),
            Some(&RequestBody::Configure {
                configuration: change
            })
        );
        let report = record(&s, |r| {
            r.is_root(s.id()) && kind(r) == "thread/settings/updated"
        })
        .await;
        assert!(result.request.seq < report.seq && report.seq < result.response.seq);
        assert_eq!(
            report.events(),
            &[
                EventBody::Model {
                    model: "next".into()
                },
                EventBody::Effort {
                    effort: Some("high".into())
                },
            ]
        );
        select(&s, SessionConfiguration::new().model("another"))
            .await
            .ensure_accepted()
            .unwrap();
        assert_eq!(s.effort().value.as_deref(), Some("high"));
        select(&s, SessionConfiguration::new().effort("medium"))
            .await
            .ensure_accepted()
            .unwrap();
        assert_eq!(s.model().value.as_deref(), Some("another"));
        assert_eq!(s.effort().value.as_deref(), Some("medium"));
        assert_eq!(
            updates(&peer),
            [
                json!({"threadId":"root","model":"next","effort":"high"}),
                json!({"threadId":"root","model":"another"}),
                json!({"threadId":"root","effort":"medium"}),
            ]
        );
        s.dispose().await.unwrap();
    }
}

#[tokio::test]
async fn rejects_malformed_or_unrepresentable_changes_before_the_rpc() {
    let peer = Peer::new();
    let secret = "synthetic-secret-for-configure";
    let s = peer
        .open(peer.options("ok").env("OPENAI_API_KEY", secret))
        .await
        .unwrap();
    for raw in [
        json!({}),
        json!({"model":" \t"}),
        json!({"model":"x\0z"}),
        json!({"effort":" "}),
        json!({"effort":"high\0"}),
        json!({"effort":null}),
        json!({"model":"next","effort":null}),
    ] {
        let result = select(&s, serde_json::from_value(raw.clone()).unwrap()).await;
        assert_eq!(result.code, Some(RejectionCode::Unsupported));
        assert_eq!(
            json!(result.request.request().unwrap()),
            json!({"kind":"configure","configuration":raw})
        );
    }
    assert!(updates(&peer).is_empty());
    assert_eq!(s.model().value.as_deref(), Some("initial"));
    assert_eq!(s.effort().value.as_deref(), Some("low"));
    let result = select(&s, SessionConfiguration::new().model(secret).effort(secret)).await;
    assert!(!json!(result).to_string().contains(secret));
    assert!(!json!(s.records()).to_string().contains(secret));
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn only_a_confirmed_noop_can_succeed_without_a_root_report() {
    let peer = Peer::new();
    let s = peer.open(peer.options("settings-silent")).await.unwrap();
    let c = SessionConfiguration::new();
    for change in [
        c.clone().model("initial"),
        c.clone().effort("low"),
        c.model("initial").effort("low"),
    ] {
        select(&s, change).await.ensure_accepted().unwrap();
    }
    assert_eq!(updates(&peer).len(), 3);
    // Only a foreign thread reports "bad". Its push must neither confirm
    // this change nor replace the previously confirmed root effort.
    let result = timeout(
        Duration::from_secs(15),
        s.configure(SessionConfiguration::new().effort("bad")),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(result.code, Some(RejectionCode::Error));
    assert!(result.reason.unwrap().contains("10000 ms"));
    assert_eq!(s.effort().value.as_deref(), Some("low"));
    assert_eq!(common::prompt(&s, "after timeout").await.text(), "pong");
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn native_errors_and_conflicting_reports_preserve_runtime_evidence() {
    for (mode, expected) in [
        ("settings-error", "thread not loaded"),
        (
            "bad-model",
            "codex thread/settings/updated reports model other although initial was configured",
        ),
        (
            "bad-effort",
            "codex thread/settings/updated reports effort low although high was configured",
        ),
        (
            "missing-effort",
            "codex thread/settings/updated reports effort absent although high was configured",
        ),
    ] {
        let peer = Peer::new();
        let s = peer.open(peer.options(mode)).await.unwrap();
        // In bad-model the requested model already matched before the RPC.
        let change = if mode == "bad-model" {
            SessionConfiguration::new().model("initial")
        } else {
            SessionConfiguration::new().effort("high")
        };
        let result = select(&s, change).await;
        assert_eq!(result.code, Some(RejectionCode::RuntimeRefused));
        assert_eq!(result.reason.as_deref(), Some(expected));
        if mode == "settings-error" {
            assert!(
                matches!(result.response.response(), Some(ResponseBody::Rejected{native:Some(v),..}) if v["code"] == -32600)
            );
        }
        assert_eq!(
            s.model().value.as_deref(),
            Some(if mode == "bad-model" {
                "other"
            } else {
                "initial"
            })
        );
        assert_eq!(s.effort().value.as_deref(), Some("low"));
        s.dispose().await.unwrap();
    }
}

#[tokio::test]
async fn active_turn_interrupt_and_native_queue_block_changes() {
    let peer = Peer::new();
    let s = peer.open(peer.options("ok")).await.unwrap();
    s.prompt("hold").await.unwrap().ensure_accepted().unwrap();
    // Invalid requests are rejected before reserving the idle boundary.
    for invalid in [
        SessionConfiguration::new(),
        SessionConfiguration::new().clear_effort(),
    ] {
        assert_eq!(
            select(&s, invalid).await.code,
            Some(RejectionCode::Unsupported)
        );
    }
    busy(&s).await;
    assert!(events_from(&s.records()).iter().any(|e| matches!(
        e.body,
        EventBody::ControlRejected {
            action: ControlAction::Configure,
            code: RejectionCode::Busy,
            ..
        }
    )));
    s.abort().await.unwrap().ensure_accepted().unwrap();
    frame(&s, "turn/completed").await;
    busy(&s).await;
    assert_eq!(common::prompt(&s, "again").await.text(), "pong");
    s.queue("later").await.unwrap().ensure_accepted().unwrap();
    busy(&s).await;
    assert!(updates(&peer).is_empty());
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn concurrent_controls_are_gated_until_the_report_and_held_input_drains_afterwards() {
    for ephemeral in [false, true] {
        let peer = Peer::new();
        let mut opts = peer.options("settings-defer");
        opts.ephemeral = Some(ephemeral);
        let s = peer.open(opts).await.unwrap();
        let pending = s.configure(SessionConfiguration::new().model("next"));
        let other = async {
            frame(&s, "settings/pending").await;
            assert_eq!(
                s.prompt("blocked").await.unwrap().code,
                Some(RejectionCode::Busy)
            );
            let queued = s.queue("later").await.unwrap();
            if ephemeral {
                queued.ensure_accepted().unwrap();
            } else {
                assert_eq!(queued.code, Some(RejectionCode::Busy));
            }
            assert!(matches!(
                s.compact(compact_options()).await.unwrap(),
                CompactionOutcome::Rejected {
                    code: RejectionCode::Busy,
                    ..
                }
            ));
            busy(&s).await;
            assert_eq!(updates(&peer).len(), 1);
            assert!(!peer.transcript().iter().any(|m| matches!(
                m["method"].as_str(),
                Some("turn/start" | "thread/queue/add" | "thread/compact/start")
            )));
            experimental_codex_native(&s)
                .unwrap()
                .request("oar/test/releaseSettings", None)
                .await
                .unwrap()
                .ensure_accepted()
                .unwrap();
        };
        let (result, _) = tokio::join!(pending, other);
        let result = result.unwrap();
        result.ensure_accepted().unwrap();
        if ephemeral {
            let prompt = record(
                &s,
                |r| matches!(r.request(), Some(RequestBody::Prompt(i)) if i.input == "later"),
            )
            .await;
            assert!(prompt.seq > result.response.seq);
            frame(&s, "turn/completed").await;
            assert_eq!(peer.params("turn/start")["input"][0]["text"], "later");
        }
        s.dispose().await.unwrap();
    }
}

#[tokio::test]
async fn exit_and_dispose_settle_a_pending_report_without_a_timer() {
    for mode in ["settings-exit", "settings-defer"] {
        let peer = Peer::new();
        let s = peer.open(peer.options(mode)).await.unwrap();
        let pending = select(&s, SessionConfiguration::new().model("next"));
        let close = async {
            if mode == "settings-defer" {
                frame(&s, "settings/pending").await;
                s.dispose().await.unwrap();
            }
        };
        let (result, _) = tokio::join!(pending, close);
        assert!(matches!(
            result.code,
            Some(RejectionCode::RuntimeExited | RejectionCode::Disposed)
        ));
        if mode == "settings-exit" {
            assert_eq!(result.code, Some(RejectionCode::RuntimeExited));
        }
        assert_eq!(s.model().value.as_deref(), Some("initial"));
        assert_eq!(
            select(&s, SessionConfiguration::new().model("after"))
                .await
                .code,
            Some(RejectionCode::RuntimeExited)
        );
        assert_eq!(updates(&peer).len(), 1);
    }
}
