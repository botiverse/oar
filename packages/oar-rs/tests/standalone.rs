//! No package manager, JavaScript runtime, or vendor SDK is on PATH here.
#![cfg(unix)]
mod common;
use oar::*;
use serde_json::Value;
use std::{path::Path, process::Command};

fn cli(dir: &Path, args: &[&str]) -> Value {
    let out = Command::new(env!("CARGO_BIN_EXE_oar"))
        .current_dir(dir)
        .env_clear()
        .env("HOME", dir)
        .env("PATH", dir)
        // Old variables must not select a JavaScript execution mode.
        .env("OAR_PI_SDK_DIR", dir)
        .env("OAR_BOTTEGA_DIR", dir)
        .env("OAR_CURSOR_SDK_MODULE", "unavailable")
        .args(args)
        .arg("--json")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).unwrap()
}

#[test]
fn discovery_and_pi_rpc_without_javascript() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path();
    let missing = cli(dir, &["installation", "pi"]);
    assert_eq!(missing[0]["installation"]["kind"], "not_found");
    assert_eq!(
        cli(dir, &["installation", "bottega"])[0]["installation"]["kind"],
        "not_found"
    );
    for id in ["cursor", "dsh", "pi-durable"] {
        assert!(default_runtimes().get(id).is_none());
    }
    // A shell-only RPC fixture validates both the command and the transport.
    // There must be no extension injection or extra socket handshake.
    common::executable(
        dir,
        "pi",
        r#"
if [ "$1" = --version ]; then printf '1.9.0\n'; exit; fi
[ "$1" = --mode ] && [ "$2" = rpc ] || exit 2
[ -z "${OAR_PI_PORT:-}${OAR_PI_NONCE:-}" ] || exit 3
for arg do
  case "$arg" in -e|--extension|*.mjs|*.js) exit 4;; esac
done
while IFS= read -r req; do
  id=${req#*\"id\":\"}
  id=${id%%\"*}
  case "$req" in
    *get_state*) command=get_state; data='{"sessionId":"local"}';;
    *get_available_models*) command=get_available_models; data='{"models":[{"id":"local","provider":"standalone"}]}';;
    *) exit 5;;
  esac
  printf '{"id":"%s","type":"response","command":"%s","success":true,"data":%s}\n' "$id" "$command" "$data"
done
"#,
    );
    let models = cli(dir, &["models", "pi"]);
    assert_eq!(
        models[0]["models"]["models"][0]["id"], "standalone/local",
        "{models}"
    );
}

#[tokio::test]
async fn javascript_only_capabilities_are_refused_before_startup() {
    let root = tempfile::tempdir().unwrap();
    let opts = SessionOptions::new(root.path())
        .env("HOME", root.path().to_string_lossy())
        .unset("OAR_DSH_BRIDGE");
    let ins = Installation::executable(root.path().join("must-not-start"), Some("1.9.0".into()));
    let mut capture = opts.clone();
    capture.model_requests = Some("latest".into());
    assert!(
        matches!(pi_runtime().session(&ins,capture).await,Err(Error::UnsupportedOption{option,..}) if option=="modelRequests")
    );
    assert!(
        matches!(pi_runtime().session(&ins,opts.clone().mcp(McpServer::http("local","http://127.0.0.1/"))).await,Err(Error::UnsupportedOption{option,..}) if option=="mcpServers")
    );
    assert!(matches!(
        pi_runtime()
            .session(&Installation::bundled(), opts.clone())
            .await,
        Err(Error::Unavailable(_))
    ));
    assert!(
        matches!(dsh_runtime().session(&ins,opts).await,Err(Error::UnsupportedOption{option,..}) if option=="dsh")
    );
    assert!(matches!(
        bottega_runtime()
            .session(&Installation::bundled(), SessionOptions::new(root.path()))
            .await,
        Err(Error::Unavailable(_))
    ));
}
