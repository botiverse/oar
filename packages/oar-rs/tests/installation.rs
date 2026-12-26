#![cfg(unix)]
mod common;
use common::*;
use oar::*;
use std::{
    fs,
    path::{Path, PathBuf},
};
fn env(home: &Path) -> ProbeOptions {
    let mut o = ProbeOptions::default();
    for key in ["HOME", "PATH"] {
        o.env.insert(key.into(), Some(home.display().to_string()));
    }
    for key in [
        "OAR_CLAUDE_BIN",
        "OAR_QODER_BIN",
        "OAR_CODEBUDDY_BIN",
        "OAR_OPENCODE_BIN",
    ] {
        o.env.insert(key.into(), None);
    }
    o
}
fn bin(dir: &Path, name: &str, body: &str) -> PathBuf {
    fs::create_dir_all(dir).unwrap();
    executable(dir, name, body)
}
#[test]
fn desktop_cache_excludes_hidden_invalid_and_non_executable_copies() {
    use std::os::unix::fs::PermissionsExt;
    let d = tempfile::tempdir().unwrap();
    let root = d
        .path()
        .join("Library/Application Support/Claude/claude-code");
    let cli = |version: &str, build: &str| {
        bin(
            &root
                .join(version)
                .join(build)
                .join("claude.app/Contents/MacOS"),
            "claude",
            "exit 1",
        )
    };
    let _ = cli("staging", "foo");
    let _ = cli("9.9.9", ".hidden");
    let broken = cli("9.9.9", "bad");
    fs::set_permissions(broken, fs::Permissions::from_mode(0o600)).unwrap();
    let top = cli("2.1.331", "release");
    let pre = cli("2.1.331-beta.1", "preview");
    let third = cli("2.1.100", "pack");
    cli("2.1.9", "old");
    assert_eq!(
        claude_desktop_cache_executables(d.path()),
        [top, pre, third]
    );
}
#[tokio::test]
async fn fallback_probes_vendor_identity_but_pinned_selection_is_exclusive() {
    let d = tempfile::tempdir().unwrap();
    let home = d.path();
    let mut o = env(home);
    let path = bin(home, "claude", "echo 'other 1.2.3'");
    let cli = bin(
        &home.join(".local/bin"),
        "claude",
        "echo '2.1.331 (Claude Code)'",
    );
    let probe = claude_installation(&o).await.unwrap();
    assert_eq!(probe.command().unwrap(), cli);
    assert_eq!(probe.version(), Some("2.1.331 (Claude Code)"));
    o.env
        .insert("OAR_CLAUDE_BIN".into(), Some(path.display().to_string()));
    assert!(matches!(
        claude_installation(&o).await.unwrap(),
        Installation::Unsupported {
            code: InstallationCode::UnrecognizedExecutable,
            ..
        }
    ));
    o.env.insert(
        "OAR_CLAUDE_BIN".into(),
        Some(home.join("missing").display().to_string()),
    );
    assert_eq!(
        claude_installation(&o).await.unwrap(),
        Installation::NotFound
    );
}
#[tokio::test]
async fn prefers_actionable_version_refusal_over_an_unrelated_binary() {
    let d = tempfile::tempdir().unwrap();
    let o = env(d.path());
    bin(d.path(), "opencode", "echo unrelated");
    let local = bin(
        &d.path().join(".opencode/bin"),
        "opencode",
        r#"if [ "$1" = --help ];then echo 'opencode acp';else echo '2.0.9';fi"#,
    );
    assert!(
        matches!(opencode_runtime().probe(&o).await.unwrap(),Installation::Unsupported{code:InstallationCode::VersionUnsupported,command:Some(p),installed_version:Some(v),..} if p==local&&v=="2.0.9")
    );
    bin(
        &d.path().join(".opencode/bin"),
        "opencode",
        r#"if [ "$1" = --help ];then echo 'opencode acp';else echo '2.0.27';fi"#,
    );
    assert_eq!(
        opencode_runtime()
            .probe(&o)
            .await
            .unwrap()
            .command()
            .unwrap(),
        local
    );
}
#[tokio::test]
async fn successful_probes_are_coalesced_and_cache_tracks_env_and_file_replacements() {
    let d = tempfile::tempdir().unwrap();
    let mut o = env(d.path());
    let body = "echo probe >> \"$HOME/count\"\necho '2.1.321 (Claude Code)'";
    bin(d.path(), "claude", body);
    let (x, y) = tokio::join!(claude_installation(&o), claude_installation(&o));
    assert_eq!(x.unwrap(), y.unwrap());
    let count = || {
        fs::read_to_string(d.path().join("count"))
            .unwrap()
            .lines()
            .count()
    };
    assert_eq!(count(), 1);
    o.env.insert("CUSTOM".into(), Some("different".into()));
    claude_installation(&o).await.unwrap();
    assert_eq!(count(), 2);
    let file = bin(d.path(), "update", &body.replace("321", "322"));
    fs::rename(file, d.path().join("claude")).unwrap();
    assert_eq!(
        claude_installation(&o).await.unwrap().version(),
        Some("2.1.322 (Claude Code)")
    );
    assert_eq!(count(), 3);
}
#[tokio::test]
async fn path_aliases_do_not_claim_to_be_distinct_installs() {
    let d = tempfile::tempdir().unwrap();
    let mut o = env(d.path());
    let first = bin(d.path(), "claude", "echo '2.1.100 (Claude Code)'");
    let second = bin(
        &d.path().join("second"),
        "claude",
        "echo '2.1.110 (Claude Code)'",
    );
    let alias = d.path().join("alias");
    fs::create_dir_all(&alias).unwrap();
    std::os::unix::fs::symlink(&first, alias.join("claude")).unwrap();
    let path =
        std::env::join_paths([d.path(), &alias, d.path(), second.parent().unwrap()]).unwrap();
    o.env
        .insert("PATH".into(), Some(path.to_string_lossy().into_owned()));
    assert!(
        matches!(claude_installation(&o).await.unwrap(),Installation::Available{command:Some(p),shadowed,..} if p==first&&shadowed==[second])
    );
}
#[test]
fn vendor_directories_follow_the_installer_environment() {
    let d = tempfile::tempdir().unwrap();
    let mut o = env(d.path());
    for variable in [
        "GROK_BIN_DIR",
        "KIMI_INSTALL_DIR",
        "QWEN_INSTALL_ROOT",
        "FX_INSTALL_DIR",
        "MCODE_INSTALL_DIR",
        "OAR_PI_AGENT_DIR",
    ] {
        o.env.insert(
            variable.into(),
            Some(d.path().join(variable).to_string_lossy().into_owned()),
        );
    }
    o.env.insert("QWEN_INSTALL_BIN_DIR".into(), None);
    for (id, expected) in [
        ("grok", "GROK_BIN_DIR/grok"),
        ("kimi", "KIMI_INSTALL_DIR/bin/kimi"),
        ("fx", "FX_INSTALL_DIR/fx"),
        ("qwen", "QWEN_INSTALL_ROOT/bin/qwen"),
        ("minimax-code", "MCODE_INSTALL_DIR/bin/mcode"),
        ("pi", "OAR_PI_AGENT_DIR/install/bin/pi"),
    ] {
        assert!(
            executable_candidates(id, &o.env).contains(&d.path().join(expected)),
            "{id}"
        )
    }
}

#[tokio::test]
async fn failed_start_falls_through_path_but_never_bypasses_a_pin() {
    use std::os::unix::fs::PermissionsExt;
    let d = tempfile::tempdir().unwrap();
    let mut o = env(d.path());
    let broken = d.path().join("claude");
    fs::write(&broken, "#!/no/such/interpreter\n").unwrap();
    fs::set_permissions(&broken, fs::Permissions::from_mode(0o700)).unwrap();
    let valid = bin(
        &d.path().join("second"),
        "claude",
        "echo '2.1.331 (Claude Code)'",
    );
    let path = std::env::join_paths([d.path(), valid.parent().unwrap()]).unwrap();
    o.env
        .insert("PATH".into(), Some(path.into_string().unwrap()));
    assert_eq!(
        claude_installation(&o).await.unwrap().command().unwrap(),
        valid
    );
    o.env
        .insert("OAR_CLAUDE_BIN".into(), Some(broken.display().to_string()));
    assert!(matches!(claude_installation(&o).await.unwrap(),
        Installation::Unsupported { code: InstallationCode::ReadinessFailed,
            via: Some(InstallationVia::Executable), command: Some(p), .. } if p == broken));
}
