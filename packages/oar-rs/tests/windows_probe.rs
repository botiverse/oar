#![cfg(windows)]
use oar::*;
use std::fs;

#[tokio::test]
async fn unknown_batch_wrappers_do_not_hide_native_executables_or_run_through_a_shell() {
    let dir = tempfile::tempdir().unwrap();
    let native = dir.path().join("native");
    fs::create_dir(&native).unwrap();
    let exe = native.join("oar-probe.exe");
    fs::copy(env!("CARGO_BIN_EXE_oar"), &exe).unwrap();
    let marker = dir.path().join("ran");
    for ext in ["cmd", "bat"] {
        let wrapper = dir.path().join(format!("oar-probe.{ext}"));
        fs::write(
            &wrapper,
            format!("@echo off\r\necho executed > \"{}\"\r\n", marker.display()),
        )
        .unwrap();
        let mut o = ProbeOptions::default();
        let paths = std::env::join_paths([dir.path(), &native]).unwrap();
        o.env
            .insert("PATH".into(), Some(paths.into_string().unwrap()));
        o.env.insert("OAR_OAR_PROBE_BIN".into(), None);
        let found = probe_installation("oar-probe", &o).await.unwrap();
        assert_eq!(
            found.command().unwrap().canonicalize().unwrap(),
            exe.canonicalize().unwrap()
        );
        o.env.insert(
            "OAR_OAR_PROBE_BIN".into(),
            Some(wrapper.display().to_string()),
        );
        assert!(matches!(probe_installation("oar-probe", &o).await.unwrap(),
            Installation::Unsupported { code: InstallationCode::ReadinessFailed,
                via: Some(InstallationVia::Executable), command: Some(p), .. } if p == wrapper));
        assert!(!marker.exists());
        fs::remove_file(wrapper).unwrap();
    }
}

#[tokio::test]
async fn opencode_child_receives_one_config_with_the_callers_settings_and_prompt() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let wrapper = root.join("opencode.cmd");
    fs::write(&wrapper, r#"@node "%~dp0\startup.mjs" %*"#).unwrap();
    fs::write(
        root.join("startup.mjs"),
        include_str!("fixtures/acp-startup.mjs"),
    )
    .unwrap();
    let installation = Installation::executable(wrapper, Some("2.3.1".into()));
    // This name sorts after OPENCODE_CONFIG_CONTENT in the Rust environment
    // map. Keeping it alongside the overlay can silently replace that overlay.
    let mut options = SessionOptions::new(root)
        .env("SCENARIO", "prompt-overlay")
        .env("STARTUP_NAME", "windows")
        .env("XDG_DATA_HOME", "local-data")
        .env(
            "OpenCode_Config_Content",
            r#"{"instructions":["existing"]}"#,
        );
    options.system_prompt = Some("host prompt".into());
    let session = tokio::time::timeout(
        std::time::Duration::from_secs(20),
        opencode_runtime().session(&installation, options),
    )
    .await
    .unwrap()
    .unwrap();
    session.dispose().await.unwrap();
    let config: serde_json::Value =
        serde_json::from_slice(&fs::read(root.join("windows-inline.json")).unwrap()).unwrap();
    assert_eq!(config["instructions"][0], "existing");
    assert_eq!(config["agents"]["plan"]["system"], "host prompt");
}
