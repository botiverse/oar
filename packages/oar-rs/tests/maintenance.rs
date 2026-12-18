#![cfg(unix)]
mod common;
use common::*;
use oar::*;
use serde_json::json;
use std::{fs, time::Duration};
fn options(d: &tempfile::TempDir) -> InstallOptions {
    let root = d.path().display().to_string();
    InstallOptions::default()
        .env("PATH", &root)
        .env("HOME", &root)
        .env(
            "OAR_CODEX_BIN",
            d.path().join("codex").display().to_string(),
        )
}
#[tokio::test]
async fn script_install_validates_payload_and_reprobes() {
    let d = tempfile::tempdir().unwrap();
    let o = options(&d);
    assert_eq!(
        json!(codex_runtime().install_plan(&o).await.unwrap())["reason"],
        "missing_tool"
    );
    std::os::unix::fs::symlink("/bin/sh", d.path().join("sh")).unwrap();
    executable(
        d.path(),
        "curl",
        r#"test "$1" = -fsSL && test "$2" = -o && test "$4" = -- && test "$5" = https://chatgpt.com/codex/install.sh
        printf '%s\n' '<html>failed</html>' >"$3""#,
    );
    let plan = codex_runtime().install_plan(&o).await.unwrap();
    assert!(matches!(
        plan,
        InstallPlan::Plan {
            network: true,
            privileges: false,
            ..
        }
    ));
    let r = codex_runtime().install(&o).await.unwrap();
    assert_eq!(json!(r)["reason"], "non_script_response");
    assert!(json!(r)["exitCode"].is_null());
    executable(
        d.path(),
        "curl",
        r#"/bin/cat >"$3" <<'END_SCRIPT'
#!/bin/sh
set -e
test "$CODEX_NON_INTERACTIVE" = 1
test -z "$npm_lifecycle_event"
/bin/cat >"$HOME/codex" <<'CLI'
#!/bin/sh
if [ "$1" = app-server ]; then echo "Usage: codex app-server";else echo "codex-cli 0.180.0";fi
CLI
/bin/chmod +x "$HOME/codex"
echo installed
END_SCRIPT"#,
    );
    let r = codex_runtime()
        .install(&o.clone().env("npm_lifecycle_event", "test"))
        .await
        .unwrap();
    assert!(
        matches!(&r,InstallResult::Installed{installation,..}if installation.version()==Some("codex-cli 0.180.0")),
        "{r:?}"
    );
    assert!(matches!(
        codex_runtime().install(&o).await.unwrap(),
        InstallResult::AlreadyInstalled { .. }
    ));
}
#[tokio::test]
async fn npm_planning_uses_private_cache_and_validates_location() {
    let d = tempfile::tempdir().unwrap();
    let o = options(&d);
    executable(
        d.path(),
        "npm",
        r#"test "$1 $2 $3" = "prefix -g --cache"
        test -d "$4";echo "$4" > "$HOME/cache-path"
        echo "$HOME/prefix""#,
    );
    let r = bottega_runtime().install_plan(&o).await.unwrap();
    assert_eq!(
        json!(r)["steps"][0]["command"],
        json!(["npm", "install", "-g", "@botiverse/bottega"])
    );
    let path = fs::read_to_string(d.path().join("cache-path")).unwrap();
    assert!(!std::path::Path::new(path.trim()).exists());
    executable(d.path(), "npm", "echo 'PRIVATE_NATIVE_OUTPUT'");
    let r = bottega_runtime().install_plan(&o).await.unwrap();
    assert_eq!(json!(r)["reason"], "location_unknown");
    assert!(!json!(r).to_string().contains("PRIVATE"));
}
#[tokio::test]
async fn parallel_release_lines_are_explicit() {
    let d = tempfile::tempdir().unwrap();
    let o = options(&d);
    assert_eq!(
        json!(opencode_runtime().install_plan(&o).await.unwrap())["reason"],
        "line_required"
    );
    assert_eq!(
        json!(
            opencode_runtime()
                .install_plan(&o.clone().line("invalid"))
                .await
                .unwrap()
        )["reason"],
        "unknown_line"
    );
    assert_eq!(
        json!(
            claude_runtime()
                .install_plan(&o.clone().line("v2"))
                .await
                .unwrap()
        )["reason"],
        "unknown_line"
    );
    for (line, url) in [
        ("v1", "https://opencode.ai/install"),
        ("v2", "https://opencode.ai/v2/install"),
    ] {
        let plan = opencode_runtime()
            .install_plan(&o.clone().line(line))
            .await
            .unwrap();
        assert!(
            json!(plan)["steps"][0]["display"]
                .as_str()
                .unwrap()
                .contains(url)
        )
    }
}
#[tokio::test]
async fn native_update_is_checked_and_verified() {
    let d = tempfile::tempdir().unwrap();
    let path = executable(
        d.path(),
        "grok",
        r#"case "$1" in
        --version) if test -f current;then echo grok 2.0.0;else echo grok 1.0.0;fi;;
        update) if test "$#" -gt 1;then echo '{"latestVersion":"2.0.0","channel":"stable"}';else echo applied > current;fi;;
        *) exit 1;;
    esac"#,
    );
    let ins = Installation::executable(path, Some("1.0.0".into()));
    let q = QueryOptions::new(d.path());
    assert!(matches!(
        grok_runtime().check_update(&ins, &q).await.unwrap(),
        UpdateCheck::Ok {
            update_available: true,
            ..
        }
    ));
    assert!(!d.path().join("current").exists());
    assert!(
        matches!(grok_runtime().upgrade(&ins,&q).await.unwrap(),UpgradeResult::Upgraded{from,to,..}if from=="1.0.0"&&to=="2.0.0")
    );
    assert!(matches!(
        grok_runtime().upgrade(&ins, &q).await.unwrap(),
        UpgradeResult::Current { .. }
    ));
    assert!(matches!(
        kimi_runtime()
            .upgrade(&Installation::executable("no", Some("0.42.2".into())), &q)
            .await
            .unwrap(),
        UpgradeResult::Unsupported {
            reason: UpgradeUnsupported::RequiresTerminal,
            ..
        }
    ));
    assert!(matches!(
        opencode_runtime()
            .upgrade(
                &Installation::executable(executable(d.path(), "oc", "echo opencode 1.20.0"), None),
                &q
            )
            .await
            .unwrap(),
        UpgradeResult::Unsupported { .. }
    ));
}
#[test]
fn release_sources_respect_native_semantics() {
    let codex = project_codex_update_status(
        "1.2.3",
        &json!({"checks":{"updates.status":{"details":{"latest version":"1.2.2","latest version status":"not older"}}}}),
    );
    assert_eq!(json!(codex)["updateAvailable"], false);
    assert_eq!(
        json!(project_release(
            "muse",
            "1.2.3",
            r#"{"version":"2.3.4.20260301","channel":"stable"}"#,
            "test"
        ))["latest"],
        "2.3.4"
    );
    assert_eq!(
        json!(project_release(
            "pi",
            "2.0.0",
            r#"{"version":"1.0.0"}"#,
            "test"
        ))["updateAvailable"],
        false
    );
    assert_eq!(
        json!(project_factory_update_check(
            "1.0.0",
            "Update available: v1.1.0"
        ))["updateAvailable"],
        true
    );
    assert_eq!(
        claude_install_method("/opt/homebrew/Cellar/apps/claude", Some("global")),
        ClaudeInstallMethod::PackageManager
    );
    assert!(
        antigravity_release_source("linux", "arm64", true)
            .unwrap()
            .ends_with("linux_arm64_musl.json")
    );
    assert!(devin_release_source("custom").is_none());
}
#[tokio::test]
async fn timeouts_are_bounded() {
    let d = tempfile::tempdir().unwrap();
    let o = InstallOptions {
        timeout: Some(Duration::from_millis(180)),
        ..options(&d)
    };
    std::os::unix::fs::symlink("/bin/sh", d.path().join("sh")).unwrap();
    executable(d.path(), "curl", "/bin/sleep 30");
    let r = codex_runtime().install(&o).await.unwrap();
    assert_eq!(json!(r)["reason"], "timed_out");
}
