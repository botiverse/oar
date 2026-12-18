#![cfg(unix)]
mod common;
use oar::{runtimes::codex::*, *};
use serde_json::json;
use tempfile::TempDir;
use tokio::time::{Duration, timeout};
use tokio_util::sync::CancellationToken;
const DUMMY: &str = "sk-realtime-fake-secret-9921";
fn fixture(mode: &str) -> (TempDir, Installation, QueryOptions) {
    let d = tempfile::tempdir().unwrap();
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures/fake-codex-realtime.ts");
    let source = std::fs::read_to_string(file).unwrap();
    let worker = source
        .split_once("const FAKE_CODEX_REALTIME = \x60")
        .unwrap()
        .1
        .split_once("\n\x60;")
        .unwrap()
        .0
        .replace("\\\x60", "\x60")
        .replace("\\\\", "\\");
    std::fs::write(d.path().join("fake.mjs"), worker).unwrap();
    let cmd = common::executable(d.path(), "codex", "exec node fake.mjs \"$@\"");
    let q = QueryOptions::new(d.path())
        .env("HOME", d.path().to_str().unwrap())
        .env("OPENAI_API_KEY", DUMMY)
        .env("FAKE_REALTIME_MODE", mode);
    (d, Installation::executable(cmd, Some("0.174.0".into())), q)
}
async fn open(mode: &str) -> (TempDir, Session, CodexRealtimeSession) {
    let (d, ins, q) = fixture(mode);
    let session = codex_runtime()
        .session(
            &ins,
            SessionOptions {
                env: q.env,
                ..SessionOptions::new(&q.cwd)
            },
        )
        .await
        .unwrap();
    let rt = experimental_codex_realtime(&session).unwrap();
    (d, session, rt)
}
fn offer() -> CodexRealtimeStartWebrtcOptions {
    CodexRealtimeStartWebrtcOptions::new("v=0\r\noffer\r\n")
}
#[test]
fn optional_realtime_parameters_have_correct_wire_shape() {
    let opts = CodexRealtimeStartWebrtcOptions {
        prompt: Some(None),
        include_startup_context: Some(false),
        initial_items: Some(vec![CodexRealtimeInitialItem {
            role: CodexRealtimeTextRole::Assistant,
            text: "hi".into(),
        }]),
        ..offer()
    };
    let v = build_realtime_start_params("tid", &opts);
    assert_eq!(
        v,
        json!({"threadId":"tid","transport":{"type":"webrtc","sdp":"v=0\r\noffer\r\n"},"prompt":null,"includeStartupContext":false,"initialItems":[{"role":"assistant","text":"hi"}],"outputModality":"audio","version":"v3"})
    );
    assert!(
        build_realtime_start_params("tid", &offer())
            .get("prompt")
            .is_none()
    );
}
#[tokio::test]
async fn realtime_handshake_live_events_and_native_frames() {
    let (_d, s, rt) = open("ok").await;
    let mut events = rt.events();
    let started = rt.start_webrtc(offer()).await.unwrap();
    assert_eq!(started.version, "v3");
    assert_eq!(started.realtime_session_id.as_deref(), Some("rt-1"));
    assert!(!started.sdp.is_empty());
    assert!(rt.active());
    assert!(rt.start_webrtc(offer()).await.is_err());
    let mut seen = vec![];
    timeout(Duration::from_secs(5), async {
        while let Some(e) = events.recv().await {
            let last = matches!(e, CodexRealtimeEvent::Other { .. });
            seen.push(e);
            if last {
                break;
            }
        }
    })
    .await
    .unwrap();
    assert!(
        seen.iter()
            .any(|e| matches!(e, CodexRealtimeEvent::ItemTranscriptDelta { .. }))
    );
    assert!(!json!(seen).to_string().contains(DUMMY));
    assert!(!json!(s.records()).to_string().contains(DUMMY));
    rt.append_text("extra", Some(CodexRealtimeTextRole::Developer))
        .await
        .unwrap();
    rt.append_speech("read").await.unwrap();
    rt.stop().await.unwrap();
    assert!(!rt.active());
    assert!(matches!(
        events.recv().await,
        Some(CodexRealtimeEvent::Closed { .. })
    ));
    s.dispose().await.unwrap();
    assert!(rt.stop().await.is_err());
    assert!(events.recv().await.is_none())
}
#[tokio::test]
async fn realtime_notifications_can_arrive_early_or_in_reverse_order() {
    for (mode, id) in [
        ("early_notifications", "rt-early"),
        ("late_close_then_start", "rt-after-close"),
        ("sdp_before_started", "rt-rev"),
    ] {
        let (_d, s, rt) = open(mode).await;
        let result = rt.start_webrtc(offer()).await.unwrap();
        assert_eq!(result.realtime_session_id.as_deref(), Some(id), "{mode}");
        s.dispose().await.unwrap();
        assert!(!rt.active());
    }
}
#[tokio::test]
async fn realtime_errors_and_disconnect_reject_pending_offers() {
    for mode in [
        "empty_sdp",
        "start_error",
        "close_before_sdp",
        "exit_mid_start",
    ] {
        let (_d, s, rt) = open(mode).await;
        let err = rt.start_webrtc(offer()).await.unwrap_err();
        assert!(!err.to_string().contains(DUMMY));
        assert!(!rt.active(), "{mode}");
        if mode == "close_before_sdp" {
            assert!(err.to_string().contains("transport_closed"))
        }
        s.dispose().await.unwrap();
    }
}
#[tokio::test]
async fn realtime_timeout_stop_and_cancellation_during_rpc() {
    let (_d, s, rt) = open("hang_rpc").await;
    assert!(
        rt.start_webrtc(CodexRealtimeStartWebrtcOptions::new(" "))
            .await
            .is_err()
    );
    assert!(matches!(
        rt.start_webrtc(CodexRealtimeStartWebrtcOptions {
            timeout: Some(Duration::from_millis(250)),
            ..offer()
        })
        .await,
        Err(Error::Timeout(_))
    ));
    assert!(!rt.active());
    for action in ["cancel", "stop", "dispose"] {
        let cancel = CancellationToken::new();
        let waiting = rt.start_webrtc(CodexRealtimeStartWebrtcOptions {
            signal: Some(cancel.clone()),
            ..offer()
        });
        let control = async {
            while !rt.active() {
                tokio::task::yield_now().await
            }
            assert!(
                rt.start_webrtc(offer())
                    .await
                    .unwrap_err()
                    .to_string()
                    .contains("progress")
            );
            match action {
                "cancel" => cancel.cancel(),
                "stop" => rt.stop().await.unwrap(),
                _ => s.dispose().await.unwrap(),
            }
        };
        let (result, _) = timeout(Duration::from_secs(6), async {
            tokio::join!(waiting, control)
        })
        .await
        .unwrap();
        assert!(result.is_err());
        assert!(!rt.active());
    }
}
#[tokio::test]
async fn voice_settings_and_catalog_validate_data_and_map_unavailable_endpoints() {
    use CodexVoiceSettingsReadOutcome as Read;
    let (_d, i, q) = fixture("ok");
    let r = experimental_codex_read_voice_settings(&i, &q)
        .await
        .unwrap();
    assert!(matches!(&r,Read::Ok(choices)if choices.selected=="glimmer"&&choices.voices.len()==2));
    let o = CodexWriteVoiceSettingsOptions {
        query: q.clone(),
        voice: "cove".into(),
    };
    assert_eq!(
        experimental_codex_write_voice_settings(&i, &o)
            .await
            .unwrap(),
        CodexVoiceSettingsWriteOutcome::Ok
    );
    let voices = experimental_codex_list_realtime_voices(&i, &q)
        .await
        .unwrap();
    assert_eq!(
        json!(voices)["voices"]["v3"],
        json!(["cove", "sol", "marin"])
    );
    assert!(
        project_codex_realtime_voices(
            &json!({"voices":{"v1":[],"v2":[],"defaultV1":"","defaultV2":""}})
        )
        .unwrap()
        .v3
        .is_empty()
    );
    assert!(project_codex_voice_settings(&json!({"selected":"cove","voices":[42]})).is_err());
    for (mode, reason) in [
        ("api_key_auth", "unsupported_auth_mode"),
        ("signed_out", "not_authenticated"),
        ("endpoint_unavailable", "endpoint_unavailable"),
    ] {
        let answer =
            experimental_codex_read_voice_settings(&i, &q.clone().env("FAKE_REALTIME_MODE", mode))
                .await
                .unwrap();
        assert_eq!(json!(answer)["reason"], reason);
    }
    let q = q.env("FAKE_REALTIME_MODE", "secret_error");
    assert!(
        !experimental_codex_read_voice_settings(&i, &q)
            .await
            .unwrap_err()
            .to_string()
            .contains(DUMMY)
    );
}
