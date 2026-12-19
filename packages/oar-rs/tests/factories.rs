#![cfg(unix)]
mod common;
use common::*;
use oar::*;
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

fn empty_home(dir: &Path) -> QueryOptions {
    let mut q = QueryOptions::new(dir);
    for (key, _) in std::env::vars_os() {
        if let Ok(key) = key.into_string() {
            q.env.insert(key, None);
        }
    }
    let path = std::env::var("OAR_TEST_NODE_BIN").unwrap_or_else(|_| {
        let node = which::which("node").unwrap();
        node.parent().unwrap().to_string_lossy().into_owned()
    });
    q.env("HOME", dir.to_string_lossy())
        .env("PATH", format!("{path}:/usr/bin:/bin"))
        .env("LANG", "en_US.UTF-8")
}
fn probe(q: &QueryOptions) -> ProbeOptions {
    ProbeOptions {
        env: q.env.clone(),
        ..Default::default()
    }
}
fn options(q: &QueryOptions) -> SessionOptions {
    SessionOptions {
        env: q.env.clone(),
        ..SessionOptions::new(q.cwd.clone())
    }
}

#[tokio::test]
async fn carried_bottega_uses_lazy_recipe_for_each_operation() {
    let dir = tempfile::tempdir().unwrap();
    let fake = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/bottega/fake-bottega-serve.mjs");
    let program = executable(
        dir.path(),
        "host",
        r#"
[ "$1" = "my host" ]
if [ "$3" = models ];then
  [ "$4" = --json ] && [ "$5" = --stale ] || exit 2
  echo '{"models":[{"provider":"example","id":"test/id","name":"Fake","default":true}]}'
else
  [ "$3" = serve ]
  exec node "$2" serve
fi"#,
    );
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let runtime = create_bottega_runtime(BottegaRuntimeOptions {
        carried: Some(Arc::new(move || {
            counter.fetch_add(1, Ordering::Relaxed);
            Ok(BottegaChildProcess {
                command: program.clone(),
                args: vec!["my host".into(), fake.to_string_lossy().into_owned()],
            })
        })),
    });
    let q = empty_home(dir.path());
    let ins = runtime.probe(&probe(&q)).await.unwrap();
    assert_eq!(ins, Installation::bundled());
    let install = InstallOptions {
        env: q.env.clone(),
        ..Default::default()
    };
    assert!(matches!(
        runtime.install(&install).await.unwrap(),
        InstallResult::AlreadyInstalled { .. }
    ));
    assert_eq!(calls.load(Ordering::Relaxed), 0);
    let models = runtime.list_models(&ins, &q).await.unwrap();
    assert_eq!(models.entries()[0].id, "example/test/id");
    let s = runtime.session(&ins, options(&q)).await.unwrap();
    assert_eq!(prompt(&s, "hello").await.text(), "echo:hello");
    s.dispose().await.unwrap();
    assert_eq!(calls.load(Ordering::Relaxed), 2);
    let pin = dir.path().join("absent");
    let q = q.env("OAR_BOTTEGA_BIN", pin.to_string_lossy());
    assert_eq!(
        runtime.probe(&probe(&q)).await.unwrap(),
        Installation::NotFound
    );
    assert_eq!(calls.load(Ordering::Relaxed), 2);
}

#[tokio::test]
async fn bottega_discovers_executables_without_node_or_npm() {
    let dir = tempfile::tempdir().unwrap();
    let q = empty_home(dir.path()).env("PATH", dir.path().to_string_lossy());
    let q = q.env("OAR_BOTTEGA_DIR", dir.path().display().to_string());
    let body = r#"if [ "$1" = --help ];then echo 'bottega — a coding agent';else echo '0.3.2';fi"#;
    let r = bottega_runtime();
    assert_eq!(r.probe(&probe(&q)).await.unwrap(), Installation::NotFound);
    // A direct or pinned executable wins before any npm fallback.
    for name in ["npm", "node"] {
        executable(
            dir.path(),
            name,
            r#"echo unexpected > "$HOME/called"; exit 1"#,
        );
    }
    let direct = executable(dir.path(), "bottega", body);
    assert_eq!(
        r.probe(&probe(&q)).await.unwrap().command().unwrap(),
        direct
    );
    let pinned = executable(dir.path(), "pinned", body);
    let q = q.env("OAR_BOTTEGA_BIN", pinned.to_string_lossy());
    assert_eq!(
        r.probe(&probe(&q)).await.unwrap().command().unwrap(),
        pinned
    );
    assert!(!dir.path().join("called").exists());
}

#[tokio::test]
async fn npm_fallback_only_probes_the_global_cli_and_honors_a_missing_pin() {
    let d = tempfile::tempdir().unwrap();
    let q = empty_home(d.path()).env("PATH", d.path().to_string_lossy());
    executable(
        d.path(),
        "npm",
        r#"
test "$1 $2 $3" = "prefix -g --cache"
test -d "$4"
echo "$4" > "$HOME/cache"
echo "$HOME/prefix""#,
    );
    let bin = d.path().join("prefix/bin");
    std::fs::create_dir_all(&bin).unwrap();
    let path = executable(
        &bin,
        "bottega",
        r#"if [ "$1" = --help ]; then echo "bottega - CLI"; else echo 0.3.2; fi"#,
    );
    let runtime = bottega_runtime();
    assert_eq!(
        runtime.probe(&probe(&q)).await.unwrap().command().unwrap(),
        path
    );
    let cache = std::fs::read_to_string(d.path().join("cache")).unwrap();
    assert!(!Path::new(cache.trim()).exists());
    std::fs::remove_file(d.path().join("cache")).unwrap();
    let q = q.env(
        "OAR_BOTTEGA_BIN",
        d.path().join("missing").display().to_string(),
    );
    assert_eq!(
        runtime.probe(&probe(&q)).await.unwrap(),
        Installation::NotFound
    );
    assert!(!d.path().join("cache").exists());
}

#[tokio::test]
#[ignore = "set OAR_TEST_BOTTEGA_BIN for the official Bottega CLI"]
async fn official_bottega_no_credentials() {
    let dir = tempfile::tempdir().unwrap();
    let q = empty_home(dir.path()).env(
        "OAR_BOTTEGA_BIN",
        std::env::var("OAR_TEST_BOTTEGA_BIN").unwrap(),
    );
    let r = bottega_runtime();
    let i = r.probe(&probe(&q)).await.unwrap();
    assert!(i.is_available(), "{i:?}");
    assert!(matches!(
        r.list_models(&i, &q).await.unwrap(),
        ListModelsResult::Unauthenticated { .. }
    ));
}

use serde_json::json;
#[test]
fn pi_factory_exposes_only_cli_operations() {
    assert!(create_pi_runtime(PiRuntimeOptions::cli("")).is_err());
    assert!(
        create_pi_runtime(PiRuntimeOptions {
            args: vec!["invalid\0".into()],
            ..Default::default()
        })
        .is_err()
    );
    for (options, cli) in [
        (PiRuntimeOptions::default(), true),
        (PiRuntimeOptions::cli("pi"), true),
        (PiRuntimeOptions::cli("private-pi"), false),
    ] {
        let r = create_pi_runtime(options).unwrap();
        for op in ["checkUpdate", "installPlan", "install", "upgrade"] {
            assert_eq!(r.supports(op), cli);
        }
        assert!(!r.supports("providers"));
        for opt in ["modelRequests", "userConfiguration", "mcpServers"] {
            assert!(r.refused_session_options.contains_key(opt));
            assert!(r.capabilities.refused_session_options.contains_key(opt));
        }
    }
    let projected = pi_models(
        &[
            json!({"id":"a/b","reasoning":true,"provider":"p","thinkingLevelMap":{"high":null,"minimal":null,"xhigh":"high"}}),
        ],
        Some(&json!({"id":"a/b","provider":"p"})),
    );
    assert_eq!(
        projected[0].effort_levels.clone().unwrap(),
        ["off", "low", "medium", "xhigh"]
    );
    assert_eq!(projected[0].default, Some(true));
}

#[tokio::test]
async fn pi_prefix_probe_requires_a_stable_semver_and_rejects_host_mcp_before_launch() {
    let d = tempfile::tempdir().unwrap();
    let path = executable(
        d.path(),
        "private pi",
        r#"
[ "$1" = "custom subcommand" ] && [ "$2" = "--version" ] || exit 4
echo "$REPORTED"
"#,
    );
    let mut cfg = PiRuntimeOptions::cli(path);
    cfg.args = vec!["custom subcommand".into()];
    let r = create_pi_runtime(cfg).unwrap();
    for version in [
        "pi 1.5.0",
        "1.5.0-preview",
        "1.4.0+local",
        "1.3.99",
        "1.4.0",
    ] {
        let q = empty_home(d.path()).env("REPORTED", version);
        let i = r.probe(&probe(&q)).await.unwrap();
        assert_eq!(i.is_available(), version == "1.4.0", "{version} {i:?}");
        if i.is_available() {
            let o = options(&q).mcp(McpServer::stdio("tool", "one", vec![]));
            assert!(
                matches!(r.session(&i,o).await,Err(Error::UnsupportedOption{option,..})if option=="mcpServers")
            );
            assert!(matches!(
                r.tools(&i, &q).await.unwrap(),
                InventoryResult::Unsupported {
                    code: InventoryUnsupported::InstallationUnsupported,
                    ..
                }
            ));
        }
    }
}

#[tokio::test]
async fn pi_blocked_package_installation_has_a_machine_readable_code() {
    let d = tempfile::tempdir().unwrap();
    std::fs::write(
        d.path().join("settings.json"),
        r#"{"packages":["npm:test"]}"#,
    )
    .unwrap();
    let o = SessionOptions::new(d.path())
        .env("PI_CODING_AGENT_DIR", d.path().to_string_lossy())
        .env("PI_OFFLINE", "0");
    let i = Installation::executable(d.path().join("must-not-run"), Some("1.9.0".into()));
    assert!(matches!(
        pi_runtime().session(&i, o).await,
        Err(Error::RuntimeFailure {
            failure: FailureClass::InvalidRequest,
            code: Some(RuntimeFailureCode::ProjectPackagesBlocked),
            ..
        })
    ));
}
