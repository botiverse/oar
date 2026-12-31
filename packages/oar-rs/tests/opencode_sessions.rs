#[path = "common/node_peer.rs"]
mod node_peer;
use oar::{
    runtimes::opencode::{
        OpencodeSessionListOptions as Options, OpencodeSessionListOutcome as Outcome,
        OpencodeSessionListUnsupportedReason as Reason,
        experimental_opencode_list_sessions as list,
    },
    *,
};
use serde_json::{Value, json};
use std::{fs, path::Path, time::Duration};
use tokio_util::sync::CancellationToken;

const SECRET: &str = "oar-synthetic-secret-in-title";

fn peer(dir: &Path) -> Installation {
    node_peer::install(
        dir,
        include_str!("fixtures/opencode-session-list.mjs"),
        "2.4.6",
    )
}
fn options(scenario: &str) -> Options {
    Options {
        env: SessionOptions::default()
            .env("SCENARIO", scenario)
            .env("OPENAI_API_KEY", SECRET)
            .env("XDG_DATA_HOME", "opencode-test")
            .env,
        ..Default::default()
    }
}
fn trace(path: &Path) -> Vec<Value> {
    fs::read_to_string(path)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect()
}

#[tokio::test]
async fn session_list_preserves_native_fields_filters_cursors_and_redaction() {
    let dir = tempfile::tempdir().unwrap();
    let ins = peer(dir.path());
    let log = dir.path().join("trace");
    let mut opts = options("ok");
    opts.env
        .insert("TRACE".into(), Some(log.display().to_string()));
    opts.cwd = Some("./unsaved/../.".into());
    opts.cursor = Some("before/opaque?token=5".into());
    let cwd = std::env::current_dir().unwrap();
    let response = list(&ins, &opts).await.unwrap();
    let v = json!(response);
    assert_eq!(
        v,
        json!({"kind":"ok","sessions":[{
        "sessionId":"id","cwd":"/workspace","title":"[redacted]","updatedAt":null,
        "additionalDirectories":["other"],"future":{"kept":true}
    }],"nextCursor":"opaque:next","_meta":{"params":{"cwd":cwd,"cursor":opts.cursor}}})
    );
    let calls = trace(&log);
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0]["method"], "initialize");
    assert_eq!(calls[1]["method"], "session/list");
    assert_eq!(calls[1]["params"], v["_meta"]["params"]);
    assert_eq!(
        fs::canonicalize(calls[1]["cwd"].as_str().unwrap()).unwrap(),
        cwd.canonicalize().unwrap()
    );
    let response = list(&ins, &options("ok")).await.unwrap();
    assert_eq!(json!(response)["_meta"]["params"], json!({}));
    for (mode, expected) in [
        ("null", json!({"kind":"ok","sessions":[],"nextCursor":null})),
        ("no-cursor", json!({"kind":"ok","sessions":[]})),
    ] {
        let result = list(&ins, &options(mode)).await.unwrap();
        assert_eq!(json!(result), expected);
        assert_eq!(serde_json::from_value::<Outcome>(expected).unwrap(), result);
    }
}

#[tokio::test]
async fn unsupported_is_distinct_from_invalid_pages_and_initialization_failures() {
    let dir = tempfile::tempdir().unwrap();
    let ins = peer(dir.path());
    assert_eq!(
        list(&Installation::bundled(), &options("ok"))
            .await
            .unwrap(),
        Outcome::Unsupported {
            reason: Reason::UnsupportedInstallation
        }
    );
    for mode in ["absent", "method"] {
        assert_eq!(
            list(&ins, &options(mode)).await.unwrap(),
            Outcome::Unsupported {
                reason: Reason::EndpointUnavailable
            }
        );
    }
    for mode in [
        "init-error",
        "refused",
        "bad-array",
        "bad-entry",
        "empty",
        "missing",
        "bad-cursor",
    ] {
        let err = list(&ins, &options(mode)).await.unwrap_err();
        assert!(!format!("{err:?}").contains(SECRET), "{mode}");
        assert!(matches!(err, Error::Protocol(_)), "{mode}: {err:?}");
    }
}

#[tokio::test]
async fn query_deadline_covers_startup_list_and_the_startup_gate() {
    let dir = tempfile::tempdir().unwrap();
    let ins = peer(dir.path());
    let mut opts = options("ok");
    opts.timeout = Some(Duration::ZERO);
    assert!(list(&Installation::bundled(), &opts).await.is_err());
    let signal = CancellationToken::new();
    signal.cancel();
    let stop = Options {
        signal: Some(signal),
        ..Default::default()
    };
    assert!(matches!(list(&ins, &stop).await, Err(Error::Cancelled)));
    for mode in ["hang-init", "hang"] {
        let opts = Options {
            timeout: Some(Duration::from_millis(350)),
            cwd: Some(dir.path().into()),
            ..options(mode)
        };
        assert!(matches!(list(&ins, &opts).await, Err(Error::Timeout(_))));
    }
    let opts = Options {
        timeout: Some(Duration::from_secs(5)),
        cwd: Some(dir.path().into()),
        ..options("slow")
    };
    assert!(matches!(list(&ins, &opts).await, Ok(Outcome::Ok(_))));
}
#[tokio::test]
async fn queued_deadline_never_spawns_and_cancelling_an_active_query_releases_the_gate() {
    let dir = tempfile::tempdir().unwrap();
    let ins = peer(dir.path());
    let log = dir.path().join("calls");
    let signal = CancellationToken::new();
    let mut waiting = options("ok");
    waiting.cwd = Some(dir.path().into());
    waiting
        .env
        .insert("TRACE".into(), Some(log.display().to_string()));
    waiting.timeout = Some(Duration::from_millis(100));
    let mut active = Options {
        signal: Some(signal.clone()),
        timeout: Some(Duration::from_secs(10)),
        ..waiting.clone()
    };
    active
        .env
        .insert("SCENARIO".into(), Some("hang-init".into()));
    let worker = list(&ins, &active);
    tokio::pin!(worker);
    let started = tokio::time::timeout(Duration::from_secs(5), async {
        while !fs::read_to_string(&log).is_ok_and(|s| s.ends_with('\n')) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    });
    tokio::select! {
        result = &mut worker => panic!("initialize finished early: {result:?}"),
        ready = started => ready.unwrap(),
    };
    assert!(matches!(list(&ins, &waiting).await, Err(Error::Timeout(_))));
    signal.cancel();
    // Poll cancellation up to the first await in close. Keep the query
    // suspended there while a second caller tries the very same directory.
    assert!(futures_util::poll!(worker.as_mut()).is_pending());
    waiting.timeout = Some(Duration::from_millis(500));
    assert!(matches!(list(&ins, &waiting).await, Err(Error::Timeout(_))));
    assert!(matches!(worker.await, Err(Error::Cancelled)));
    let entries = trace(&log);
    assert_eq!(entries.len(), 1);
    #[cfg(unix)]
    {
        use nix::{sys::signal::kill, unistd::Pid};
        let pid = Pid::from_raw(entries[0]["pid"].as_i64().unwrap() as i32);
        assert!(
            kill(pid, None).is_err(),
            "cancelled query left the child alive"
        );
    }
    // A successful initialize releases the gate even if session/list hangs.
    let signal = CancellationToken::new();
    let mut slow = Options {
        signal: Some(signal.clone()),
        timeout: Some(Duration::from_secs(15)),
        ..waiting.clone()
    };
    slow.env.insert("SCENARIO".into(), Some("hang".into()));
    let worker = list(&ins, &slow);
    tokio::pin!(worker);
    tokio::select! {
        result = &mut worker => panic!("session/list finished early: {result:?}"),
        ready = tokio::time::timeout(Duration::from_secs(5), async {
            while !fs::read_to_string(&log).unwrap().contains("session/list") {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }) => ready.unwrap(),
    }
    waiting.timeout = Some(Duration::from_secs(5));
    assert!(matches!(list(&ins, &waiting).await, Ok(Outcome::Ok(_))));
    signal.cancel();
    assert!(matches!(worker.await, Err(Error::Cancelled)));
    assert_eq!(trace(&log).len(), 5);
}
