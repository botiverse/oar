#![allow(dead_code)]
use oar::*;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
pub fn executable(dir: &Path, name: &str, body: &str) -> PathBuf {
    let file = dir.join(name);
    std::fs::write(&file, format!("#!/bin/sh\nset -eu\n{body}\n")).unwrap();
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o700)).unwrap();
    file
}
pub fn fixture(dir: &Path, name: &str, args: &str, version: &str) -> Installation {
    let source = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures")
        .join(name);
    node_fixture(dir, &source, args, version)
}
pub fn local_fixture(dir: &Path, name: &str, version: &str) -> Installation {
    let source = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name);
    node_fixture(dir, &source, "", version)
}
fn node_fixture(dir: &Path, source: &Path, args: &str, version: &str) -> Installation {
    assert!(source.is_file(), "missing fixture {}", source.display());
    let exe = executable(
        dir,
        "engine",
        &format!(
            "exec node '{}' {args} \"$@\"",
            source.to_string_lossy().replace('\'', "'\"'\"'")
        ),
    );
    Installation::executable(exe, Some(version.into()))
}
pub async fn prompt(s: &Session, input: impl Into<Input>) -> PromptRun {
    tokio::time::timeout(std::time::Duration::from_secs(5), s.prompt_and_wait(input))
        .await
        .expect("turn timeout")
        .unwrap()
}
