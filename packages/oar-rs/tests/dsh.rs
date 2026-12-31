#![cfg(all(unix, feature = "dsh-sqlite"))]
mod common;
use common::*;
use oar::*;
use serde_json::json;
fn setup(dir: &tempfile::TempDir) -> (Runtime, Installation, SessionOptions) {
    let i = fixture(dir.path(), "fake-dsh.mjs", "", "0.3.0-rc.2");
    let o = SessionOptions::new(dir.path())
        .env(
            "OAR_DSH_BRIDGE",
            concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/dsh-bridge.mjs"),
        )
        .env("DSH_HOME", dir.path().join("config").display().to_string());
    (dsh_runtime(), i, o)
}
#[tokio::test]
async fn startup_persistence_and_limits() {
    let d = tempfile::tempdir().unwrap();
    let (r, i, o) = setup(&d);
    let file = d.path().join("{id}-{turn}.jsonl");
    let mut o = o
        .model("local/thinks")
        .effort("low")
        .env("FAKE_DSH_SESSION_FILE", file.display().to_string())
        .env("FAKE_DSH_BUFFER_UNTIL_FLUSH", "1");
    o.max_tokens = Some(500);
    o.session_log_upload = Some("off".into());
    let s = r.session(&i, o.clone()).await.unwrap();
    let id = s.id().to_owned();
    assert!(s.features().native_session_file);
    assert!(s.native_session_file().await.unwrap().is_none());
    assert!(prompt(&s, "first").await.outcome().unwrap().is_completed());
    let f = s.native_session_file().await.unwrap().unwrap();
    assert!(f.is_file());
    s.dispose().await.unwrap();
    assert_eq!(s.native_session_file().await.unwrap().unwrap(), f);
    let resumed = r.session(&i, o.clone().resume(&id)).await.unwrap();
    assert_eq!(resumed.id(), id);
    resumed.dispose().await.unwrap();
    assert!(matches!(
        r.session(&i, o.clone().resume(&id).env("FAKE_DSH_CWD", "/wrong"))
            .await,
        Err(Error::ResumeCwd { .. })
    ));
    assert!(matches!(
        r.session(&i, o.clone().resume("00000000-fake")).await,
        Err(Error::SessionNotFound(_))
    ));
    assert!(matches!(
        r.session(&i, o.env("FAKE_DSH_DROP_MAX_TOKENS", "1")).await,
        Err(Error::UnsupportedOption { .. })
    ));
}
#[tokio::test]
async fn queue_and_withdraw() {
    let d = tempfile::tempdir().unwrap();
    let (r, i, o) = setup(&d);
    let o = o
        .model("local/thinks")
        .env("FAKE_DSH_MODE", "hold")
        .env("FAKE_DSH_IMAGES", "1");
    let s = r.session(&i, o).await.unwrap();
    assert!(s.capabilities().images);
    let file = d.path().join("image.png");
    std::fs::write(&file, b"test").unwrap();
    let q = s.queue(Input::new("wait").image(file)).await.unwrap();
    q.ensure_accepted().unwrap();
    s.withdraw(q.input_id().unwrap())
        .await
        .unwrap()
        .ensure_accepted()
        .unwrap();
    assert_eq!(
        s.withdraw(q.input_id().unwrap()).await.unwrap().code,
        Some(RejectionCode::NotQueued)
    );
    assert!(s.records().iter().all(|r| {
        !r.events()
            .iter()
            .any(|e| matches!(e, EventBody::InputDropped { .. }))
    }));
    s.dispose().await.unwrap();
}
#[test]
fn nested_usage_and_owned_shell() {
    let mut p = runtimes::dsh::DshProjection::new("root");
    let mut fold = |ty: &str, d| {
        p.fold(json!({"type":"native","sessionId":"child","channel":"session/event","event":{"type":ty,"data":d}}))
    };
    let (f, at) = fold(
        "job/registered",
        json!({"owner":"root","jobId":"bogus","kind":"bash"}),
    );
    assert_eq!(at.session_id.as_deref(), Some("child"));
    assert!(f.events.is_empty());
    let (f, _) = fold(
        "job/registered",
        json!({"owner":"child","jobId":"x","kind":"bash"}),
    );
    assert!(matches!(
        f.events[0],
        EventBody::TaskStarted {
            task_type: TaskType::Shell,
            ..
        }
    ));
    fold("request/context", json!({"contextWindow":100}));
    let (f, _) = fold(
        "assistant/message",
        json!({"usage":{"inputTokens":4,"cacheReadTokens":2,"outputTokens":3,"totalTokens":9}}),
    );
    assert!(
        matches!(&f.events[0],EventBody::Usage{usage} if usage.tokens.unwrap().input==6&&usage.context.unwrap().percent==Some(9.0))
    );
}
#[tokio::test]
async fn dictation_reconfirms_location_and_keeps_speech_private() {
    use DictationCode::*;
    use DictationLocation::*;
    let d = tempfile::tempdir().unwrap();
    let (r, i, o) = setup(&d);
    let marker = d.path().join("speech");
    let opts = QueryOptions::from(&o)
        .env("FAKE_DSH_SPEECH", marker.display().to_string())
        .unset("DEEPSEEK_API_KEY");
    let catalog = r.dictation_sources(&i, &opts).await.unwrap();
    assert!(
        matches!(catalog,DictationCatalog::Ok{ref sources,..}if sources.len()==2&&sources[1].state==DictationState::SignInRequired)
    );
    let wav = pcm16(4);
    for offset in [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40] {
        let mut invalid = wav.clone();
        invalid[offset] ^= 1;
        assert_eq!(
            r.transcribe(&i, &opts, "local", HostLocal, &invalid)
                .await
                .unwrap(),
            DictationResult::Unavailable { code: InvalidAudio },
            "header offset {offset}"
        );
    }
    for invalid in [&wav[..46], &pcm16(0), &pcm16(3)] {
        assert_eq!(
            r.transcribe(&i, &opts, "local", HostLocal, invalid)
                .await
                .unwrap(),
            DictationResult::Unavailable { code: InvalidAudio }
        );
    }
    for (mode, id, loc, code) in [
        ("moved", "local", HostLocal, SourceChanged),
        ("ok", "remote", Cloud, NotReady),
        ("ok", "local", Cloud, SourceChanged),
    ] {
        let result = r
            .transcribe(&i, &opts.clone().env("FAKE_DSH_MODE", mode), id, loc, &wav)
            .await
            .unwrap();
        assert_eq!(result, DictationResult::Unavailable { code })
    }
    assert_eq!(
        r.transcribe(&i, &opts, "local", HostLocal, &[0; 1025])
            .await
            .unwrap(),
        DictationResult::Unavailable { code: InvalidAudio }
    );
    assert!(!marker.exists());
    assert_eq!(
        r.transcribe(&i, &opts, "local", HostLocal, &wav)
            .await
            .unwrap(),
        DictationResult::Ok {
            text: "draft".into()
        }
    );
    assert_eq!(
        r.transcribe(
            &i,
            &opts.clone().env("DEEPSEEK_API_KEY", "sensitive-test-value"),
            "local",
            HostLocal,
            &wav
        )
        .await
        .unwrap(),
        DictationResult::Ok {
            text: "[redacted]".into()
        }
    );
    assert_eq!(
        r.transcribe(
            &i,
            &opts.clone().env("FAKE_DSH_MODE", "speech-error"),
            "local",
            HostLocal,
            &wav
        )
        .await
        .unwrap(),
        DictationResult::Unavailable {
            code: TranscriptionFailed
        }
    );
    let mut opts = opts.env("FAKE_DSH_MODE", "speech-hang");
    let cancel = tokio_util::sync::CancellationToken::new();
    opts.signal = Some(cancel.clone());
    let action = r.transcribe(&i, &opts, "local", HostLocal, &wav);
    let signal = async {
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while std::fs::read_to_string(&marker)
                .unwrap_or_default()
                .lines()
                .count()
                < 4
            {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await
            }
        })
        .await
        .unwrap();
        cancel.cancel();
    };
    let (outcome, ()) = tokio::join!(action, signal);
    assert!(matches!(outcome, Err(Error::Cancelled)));
    assert!(matches!(
        r.dictation_sources(&i, &opts).await,
        Err(Error::Cancelled)
    ));
}

fn pcm16(data: u32) -> Vec<u8> {
    let mut v = b"RIFF".to_vec();
    v.extend((data + 36).to_le_bytes());
    v.extend(b"WAVEfmt ");
    v.extend(16_u32.to_le_bytes());
    v.extend(1_u16.to_le_bytes());
    v.extend(1_u16.to_le_bytes());
    v.extend(16_000_u32.to_le_bytes());
    v.extend(32_000_u32.to_le_bytes());
    v.extend(2_u16.to_le_bytes());
    v.extend(16_u16.to_le_bytes());
    v.extend(b"data");
    v.extend(data.to_le_bytes());
    v.resize(44 + data as usize, 0);
    v
}
