use oar::*;
#[test]
fn cli_and_crate_match_oar_name_and_version() {
    assert_eq!(env!("CARGO_PKG_NAME"), "oar");
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_oar"))
        .arg("--version")
        .output()
        .unwrap();
    assert!(output.status.success());
    assert_eq!(catalog().version, env!("CARGO_PKG_VERSION"));
    assert_eq!(
        String::from_utf8(output.stdout).unwrap().trim(),
        format!("oar {}", catalog().version)
    );
}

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

#[test]
fn declarations_match_rust_adapter_limits_at_every_version() {
    for (id, option) in [
        ("morph", "effort"),
        ("oi", "effort"),
        ("pi", "outputSchema"),
    ] {
        let rt = &catalog().runtimes[id];
        let message = &rt.refused_session_options[option];
        assert!(!message.is_empty());
        assert!(!message.contains("Pi SDK"));
        for cap in
            std::iter::once(&rt.capabilities).chain(rt.versions.iter().map(|v| &v.capabilities))
        {
            assert_eq!(&cap.refused_session_options[option], message);
        }
    }
}
#[test]
fn brand_icons_are_read_from_shared_sources() {
    for (id, brand) in runtime_brands() {
        for (suffix, uri) in [
            ("", brand.icon.as_ref()),
            ("-on-dark", brand.icons.as_ref().and_then(|m| m.get("dark"))),
            (
                "-on-light",
                brand.icons.as_ref().and_then(|m| m.get("light")),
            ),
        ] {
            let file = format!("../oar/assets/brands/{id}{suffix}.svg");
            let raw = std::fs::read(&file).ok();
            assert_eq!(
                uri.map(|u| percent_encoding::percent_decode_str(
                    u.strip_prefix("data:image/svg+xml,").unwrap()
                )
                .collect::<Vec<_>>()),
                raw,
                "{file}"
            );
        }
    }
}
