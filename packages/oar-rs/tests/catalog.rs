use oar::*;
#[test]
fn pinned_metadata() {
    let c = catalog();
    assert_eq!(c.version, UPSTREAM_VERSION);
    assert_eq!(
        (c.defaults.len(), c.community.len(), c.runtimes.len()),
        (14, 8, 25)
    );
    for id in c.runtimes.keys() {
        assert!(runtime_brands().contains_key(id))
    }
    let codex = &c.runtimes["codex"];
    assert!(
        codex
            .capabilities_for(Some("codex-cli 0.160.0"))
            .file_changes
            .is_none()
    );
    assert_eq!(
        codex.capabilities_for(Some("0.160.1")).file_changes,
        Some(true)
    );
    assert!(
        codex
            .capabilities_for(Some("0.168.0"))
            .refused_session_options
            .contains_key("ephemeral")
    );
    assert!(
        !codex
            .capabilities_for(Some("0.169.0"))
            .refused_session_options
            .contains_key("ephemeral")
    );
    assert!(check_suggested_version("codex", "codex-cli 0.100.1", suggested_versions()).is_some());
    assert!(!version_at_least(Some("0.2.1-rc.4"), "0.2.1-rc.5"));
    assert!(version_at_least(Some("dsh 0.2.1"), "0.2.1-rc.5"));
}
#[tokio::test]
async fn registry_is_ordered_and_accepts_custom_harness() {
    let mut r = default_runtimes().clone();
    assert_eq!(
        r.iter().map(|r| &r.id).collect::<Vec<_>>(),
        catalog().defaults.iter().collect::<Vec<_>>()
    );
    assert!(matches!(
        r.register(codex_runtime()),
        Err(Error::DuplicateRuntime(_))
    ));
    assert!(r.require("missing").is_err());
    r.register(scripted_runtime(|t| async move {
        t.say("ok");
        Ok(())
    }))
    .unwrap();
    let s = r
        .require("scripted")
        .unwrap()
        .open(SessionOptions::default())
        .await
        .unwrap();
    assert_eq!(s.prompt_and_wait("demo").await.unwrap().text(), "ok");
    s.dispose().await.unwrap();
    assert!(default_runtimes().get("scripted").is_none());
}
