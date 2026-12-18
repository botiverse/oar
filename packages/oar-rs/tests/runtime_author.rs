use async_trait::async_trait;
use oar::*;
use std::{
    collections::VecDeque,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

struct TestSession;
#[async_trait]
impl SessionAdapter for TestSession {
    async fn dispatch(
        &self,
        _: &RawEvent,
        _: &RequestBody,
        _: &[LoadedImage],
    ) -> Result<ResponseBody> {
        Ok(ResponseBody::accepted())
    }
}
struct Host(&'static str);
#[async_trait]
impl RuntimeBackend for Host {
    async fn session(
        &self,
        _: &Installation,
        _: SessionOptions,
        _: PlacementRequest,
    ) -> Result<Session> {
        Err(Error::invalid("expected placement context"))
    }
    async fn session_with_context(
        &self,
        _: &Installation,
        o: SessionOptions,
        c: SessionOpenContext,
    ) -> Result<Session> {
        let k = create_session_kernel(SessionKernelOptions {
            session_id: Some(self.0.into()),
            ..Default::default()
        })?;
        assert_eq!(c.open_started_at.is_some(), o.on_open_step.is_some());
        if let Some(placement) = c.placement {
            k.opened(c.requested, placement)?
        }
        Ok(seal_session(k, SessionCapabilities::default(), TestSession))
    }
    fn capabilities(&self, i: &Installation) -> Option<SessionCapabilityDeclaration> {
        let mut cap = SessionCapabilityDeclaration {
            images: Some(i.version() == Some("1.1.0")),
            ..Default::default()
        };
        cap.refused_session_options
            .insert("fork".into(), "override".into());
        Some(cap)
    }
    async fn list_models_result(
        &self,
        _: &Installation,
        _: &QueryOptions,
    ) -> Result<ListModelsResult> {
        Ok(ListModelsResult::Unauthenticated {
            detail: Some("please log in".into()),
        })
    }
}
fn info() -> RuntimeInfo {
    RuntimeInfo {
        id: "test-agent".into(),
        refused_session_options: [
            ("fork".into(), "static".into()),
            ("resume".into(), "none".into()),
        ]
        .into_iter()
        .collect(),
        operations: vec!["listModels".into()],
        ..Default::default()
    }
}
#[tokio::test]
async fn process_shared_placement_is_lazy_and_checks_each_installation() {
    let n = Arc::new(AtomicUsize::new(0));
    let count = n.clone();
    let shared = SharedPlacement::new(
        |i| (!version_at_least(i.version(), "1.1.0")).then(|| "old build".into()),
        move || {
            count.fetch_add(1, Ordering::Relaxed);
            Host("shared")
        },
    );
    let r = define_runtime(
        info(),
        Host("isolated"),
        RuntimePlacementOptions::Process {
            shared: Some(shared),
        },
    );
    let i = Installation::executable("test", Some("1.1.0".into()));
    let old = Installation::executable("test", Some("1.0.0".into()));
    let o = SessionOptions::default().on_open_step(|_| {});
    assert_eq!(r.session(&old, o.clone()).await.unwrap().id(), "isolated");
    assert_eq!(
        r.with_placement(PlacementRequest::Isolated)
            .session(&i, o.clone())
            .await
            .unwrap()
            .id(),
        "isolated"
    );
    assert!(
        matches!(r.with_placement(PlacementRequest::Shared).session(&old,o.clone()).await,Err(Error::UnsupportedOption{reason,..})if reason=="old build")
    );
    assert_eq!(n.load(Ordering::Relaxed), 0);
    for _ in 0..2 {
        let s = r.session(&i, o.clone()).await.unwrap();
        assert_eq!(s.id(), "shared");
        assert_eq!(s.placement(), Some(SessionPlacement::Shared));
        s.dispose().await.unwrap();
    }
    assert_eq!(n.load(Ordering::Relaxed), 1);
    assert!(matches!(
        r.list_models(&i, &QueryOptions::default()).await.unwrap(),
        ListModelsResult::Unauthenticated { .. }
    ));
    let cap = installed_session_capabilities(&r, &i);
    assert_eq!(cap.images, Some(true));
    assert_eq!(cap.refused_session_options["fork"], "override");
    assert_eq!(cap.refused_session_options["resume"], "none");
    assert!(matches!(
        r.skills(&i, &QueryOptions::default()).await.unwrap(),
        InventoryResult::Unsupported { .. }
    ));
}
#[tokio::test]
async fn fixed_placement_and_held_inputs() {
    let r = define_runtime(info(), Host("test"), RuntimePlacementOptions::InProcess);
    assert!(matches!(
        r.with_placement(PlacementRequest::Isolated)
            .open(SessionOptions::default())
            .await,
        Err(Error::UnsupportedOption { .. })
    ));
    let s = r.open(SessionOptions::default()).await.unwrap();
    assert_eq!(s.placement(), Some(SessionPlacement::InProcess));
    s.dispose().await.unwrap();
    let mut held = VecDeque::from([
        Input::new("a").id("1"),
        Input::new("b").id("2"),
        Input::new("c").id("1"),
    ]);
    assert!(matches!(
        withdraw_held(&mut held, "1"),
        ResponseBody::Accepted { .. }
    ));
    assert_eq!(held.len(), 1);
    assert!(matches!(
        withdraw_held(&mut held, "1"),
        ResponseBody::Rejected {
            code: RejectionCode::NotQueued,
            ..
        }
    ));
}
#[tokio::test]
async fn preflight_images_then_send_the_whole_batch() {
    let d = tempfile::tempdir().unwrap();
    let file = d.path().join("test.PNG");
    std::fs::write(&file, [1, 2, 3]).unwrap();
    let a = InputImage::new(file);
    let b = InputImage::new(d.path().join("missing.webp"));
    let caps = SessionCapabilities {
        images: true,
        ..Default::default()
    };
    assert!(input_images_refusal(&caps, std::slice::from_ref(&a)).is_none());
    assert!(matches!(
        input_images_refusal(&SessionCapabilities::default(), std::slice::from_ref(&b)),
        Some(ResponseBody::Rejected {
            code: RejectionCode::Unsupported,
            ..
        })
    ));
    let refusal = with_input_images(&caps, &[a.clone(), b], |_| async {
        panic!("invalid image must refuse before delivery")
    })
    .await;
    assert!(matches!(
        refusal,
        ResponseBody::Rejected {
            code: RejectionCode::Error,
            ..
        }
    ));
    let ok = with_input_images(&caps, &[a], |images| async move {
        assert_eq!(images[0].data, "AQID");
        assert_eq!(images[0].media_type, "image/png");
        ResponseBody::accepted()
    })
    .await;
    assert!(matches!(ok, ResponseBody::Accepted { .. }));
}

struct Installer;

#[async_trait]
impl RuntimeBackend for Installer {
    async fn session(
        &self,
        _: &Installation,
        _: SessionOptions,
        _: PlacementRequest,
    ) -> Result<Session> {
        unreachable!()
    }
    async fn operation(
        &self,
        method: &str,
        _: &QueryOptions,
        _: serde_json::Value,
        tx: tokio::sync::mpsc::UnboundedSender<serde_json::Value>,
    ) -> Result<serde_json::Value> {
        use serde_json::json;
        assert_eq!(method, "install");
        tx.send(json!({
            "stageIndex": 0, "totalStages": 1, "phase": "progress",
            "step": {"command": ["tool", "private-value-marker"], "display": "tool",
                     "label": "\u{1b}[32mStage 1\u{1b}[0m"},
            "message": "fetch private-value-marker sk-abcdefghijklmnopqr"
        }))
        .unwrap();
        Ok(json!({"kind":"failed", "reason":"checksum_mismatch", "exitCode":null, "output":""}))
    }
}

#[tokio::test]
async fn install_drains_and_sanitizes_backend_progress_before_returning() {
    let mut spec = info();
    spec.operations.push("install".into());
    let r = define_runtime(spec, Installer, RuntimePlacementOptions::InProcess);
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let observed = events.clone();
    let options = InstallOptions::default()
        .env("TEST_TOKEN", "private-value-marker")
        .on_progress(move |event| observed.lock().unwrap().push(event));
    let result = r.install(&options).await.unwrap();
    assert_eq!(
        result.known_failure(),
        Some(KnownInstallFailureReason::ChecksumMismatch)
    );
    let events = events.lock().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].step.label.as_deref(), Some("Stage 1"));
    assert_eq!(events[0].step.command, ["tool", "[redacted]"]);
    assert_eq!(
        events[0].message.as_deref(),
        Some("fetch [redacted] [redacted]")
    );
}
