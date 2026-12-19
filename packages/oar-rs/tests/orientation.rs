use oar::*;
use serde_json::{Value, json};
use std::{
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Default)]
struct Inspector {
    calls: Arc<Mutex<Vec<(String, PathBuf, Value)>>>,
    active: Arc<AtomicUsize>,
    peak: Arc<AtomicUsize>,
    local: bool,
    logged_out: bool,
    partial: bool,
    fail: bool,
    absent: bool,
    hang: bool,
}
impl Inspector {
    fn runtime(&self, id: &str) -> Runtime {
        let ops = [
            "installation",
            "authStatus",
            "listModels",
            "providers",
            "accountUsage",
            "skills",
            "commands",
            "mcpServers",
            "tools",
        ];
        Runtime::custom(
            RuntimeInfo {
                id: id.into(),
                operations: ops.into_iter().map(String::from).collect(),
                ..Default::default()
            },
            self.clone(),
        )
    }
    async fn work(&self) {
        let n = self.active.fetch_add(1, Ordering::SeqCst) + 1;
        self.peak.fetch_max(n, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(8)).await;
        self.active.fetch_sub(1, Ordering::SeqCst);
    }
}
#[async_trait::async_trait]
impl RuntimeBackend for Inspector {
    fn auth_status_local_only(&self) -> bool {
        self.local
    }
    async fn installation(&self, o: &ProbeOptions) -> Result<Installation> {
        assert!(o.timeout.unwrap() <= Duration::from_secs(30));
        if self.fail {
            return Err(Error::protocol("secret-not-for-output"));
        }
        if self.hang {
            std::future::pending::<()>().await
        }
        Ok(if self.absent {
            Installation::NotFound
        } else {
            Installation::bundled()
        })
    }
    async fn session(
        &self,
        _: &Installation,
        _: SessionOptions,
        _: PlacementRequest,
    ) -> Result<Session> {
        unreachable!()
    }
    async fn list_models(&self, _: &Installation, _: &SessionOptions) -> Result<Vec<Value>> {
        self.work().await;
        Ok(vec![json!({"id":"test-available"})])
    }
    async fn operation(
        &self,
        method: &str,
        q: &QueryOptions,
        params: Value,
        _: tokio::sync::mpsc::UnboundedSender<Value>,
    ) -> Result<Value> {
        self.calls
            .lock()
            .unwrap()
            .push((method.into(), q.cwd.clone(), params));
        Ok(match method {
            "providers" => json!([{"providerId":"demo","configured":true}]),
            "authStatus" => {
                json!({"kind":if self.logged_out{"logged_out"}else{"logged_in"},"source":"test"})
            }
            "accountUsage" => json!({"kind":"available","windows":[],"rateLimited":false}),
            method => {
                self.work().await;
                assert!(q.cwd.is_dir());
                let items = match method {
                    "skills" => json!([{"scope":"user"},{"scope":"project"},{"scope":"managed"}]),
                    "tools" => json!([{"source":"external"}]),
                    "mcpServers" => json!([]),
                    "commands" => json!([{"source":"builtin"},{"source":"user"},{"source":"user"}]),
                    _ => unreachable!(),
                };
                json!({"kind":"ok","partial":self.partial,"observedAt":"2026-01-02T00:00:00.000Z","scope":{"kind":"workspace","cwd":q.cwd},"view":"registered","items":items})
            }
        })
    }
}
#[tokio::test]
async fn local_is_metadata_only_and_keeps_requested_order() {
    let backend = Inspector::default();
    let mut local = backend.clone();
    local.local = true;
    let registry =
        RuntimeRegistry::new([local.runtime("local"), backend.runtime("remote")]).unwrap();
    let options = OrientOptions {
        runtimes: Some(vec!["remote".into(), "local".into(), "remote".into()]),
        ..Default::default()
    };
    let result = registry.orient(&options).await.unwrap();
    assert_eq!(result.depth, OrientationDepth::Local);
    assert_eq!(result.runtimes.len(), 2);
    assert_eq!(result.runtimes[0].id, "remote");
    assert_eq!(
        result.runtimes[0].auth,
        Probe::Skipped {
            because: ProbeSkip::Depth
        }
    );
    assert!(result.runtimes[1].auth.value().unwrap().logged_in());
    assert!(result.runtimes.iter().all(|r| r.models.is_none()
        && r.customization.is_none()
        && r.account_usage.is_none()
        && r.session_capabilities.is_some()));
    let calls = backend.calls.lock().unwrap();
    assert_eq!(calls.len(), 3);
    for (method, _, params) in calls.iter().filter(|(m, _, _)| m == "providers") {
        assert_eq!(method, "providers");
        assert_eq!(params["resolve"], false)
    }
}
#[tokio::test]
async fn deeper_reads_limit_concurrency_and_summarize_user_provenance() {
    let b = Inspector::default();
    let registry = RuntimeRegistry::new([b.runtime("a"), b.runtime("b"), b.runtime("c")]).unwrap();
    let o = OrientOptions {
        depth: OrientationDepth::Models,
        include: vec![OrientationInclude::Customization],
        ..Default::default()
    };
    let result = orient(&registry, &o).await.unwrap();
    for r in result.runtimes {
        let v = r.customization.unwrap();
        assert_eq!(
            v.value(),
            Some(&Customization {
                skills: Some(1),
                commands: Some(2),
                mcp_servers: Some(0),
                tools: None
            })
        );
        assert_eq!(r.models.unwrap().value().unwrap()[0].id, "test-available");
        assert!(matches!(
            r.account_usage.unwrap().value(),
            Some(AccountUsageSnapshot::Available(_))
        ));
    }
    assert_eq!(b.peak.load(Ordering::SeqCst), 2);
    for (method, dir, params) in b.calls.lock().unwrap().iter() {
        if method == "providers" {
            assert_eq!(params["resolve"], true)
        }
        if method == "skills" {
            assert!(!dir.exists());
            assert!(dir.to_string_lossy().contains("oar-orient-"))
        }
    }
}
#[tokio::test]
async fn skipped_and_failed_evidence_is_distinct() {
    let o = OrientOptions {
        depth: OrientationDepth::Models,
        include: vec![OrientationInclude::Customization],
        ..Default::default()
    };
    let out = Inspector {
        logged_out: true,
        partial: true,
        ..Default::default()
    }
    .runtime("logged-out")
    .orient(&o)
    .await
    .unwrap();
    assert_eq!(
        out.models.unwrap(),
        Probe::Skipped {
            because: ProbeSkip::LoggedOut
        }
    );
    assert!(matches!(
        out.account_usage,
        Some(Probe::Skipped {
            because: ProbeSkip::LoggedOut
        })
    ));
    assert!(matches!(out.customization, Some(Probe::Failed { .. })));
    let missing = Inspector {
        absent: true,
        ..Default::default()
    }
    .runtime("absent")
    .orient(&o)
    .await
    .unwrap();
    assert_eq!(
        missing.auth,
        Probe::Skipped {
            because: ProbeSkip::NotInstalled
        }
    );
    assert!(missing.session_capabilities.is_none());
    let failed = Inspector {
        fail: true,
        ..Default::default()
    }
    .runtime("broken")
    .orient(&o)
    .await
    .unwrap();
    assert!(matches!(failed.providers, Some(Probe::Failed { .. })));
    assert!(
        !serde_json::to_string(&failed)
            .unwrap()
            .contains("secret-not-for-output")
    );
}
#[tokio::test]
async fn timeout_and_cancellation_are_not_configuration_errors() {
    let b = Inspector {
        hang: true,
        ..Default::default()
    }
    .runtime("hang");
    let mut o = OrientOptions {
        timeout: Some(Duration::from_millis(30)),
        ..Default::default()
    };
    let result = b.orient(&o).await.unwrap();
    assert!(matches!(result.installation, Probe::TimedOut { .. }));
    assert!(matches!(result.auth, Probe::TimedOut { .. }));
    let signal = CancellationToken::new();
    o.signal = Some(signal.clone());
    o.timeout = None;
    tokio::spawn(async move {
        tokio::task::yield_now().await;
        signal.cancel()
    });
    assert!(matches!(b.orient(&o).await, Err(Error::Cancelled)));
    assert!(matches!(b.orient(&o).await, Err(Error::Cancelled)));
    o.signal = None;
    o.timeout = Some(Duration::ZERO);
    assert!(matches!(b.orient(&o).await, Err(Error::Invalid(_))));
    o.runtimes = Some(vec!["unknown".into()]);
    o.timeout = None;
    assert!(matches!(
        default_runtimes().orient(&o).await,
        Err(Error::UnknownRuntime(_))
    ));
}
