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
