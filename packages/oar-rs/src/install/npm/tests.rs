use super::*;
use axum::{Router, routing::get};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use std::{
    os::unix::fs::{PermissionsExt, symlink},
    sync::Arc,
};

fn executable(path: &Path, body: &str) {
    fs::write(path, format!("#!/bin/sh\nset -eu\n{body}\n")).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

// The only network peer in these tests is a loopback distribution with an
// actual tarball. Production plans have no configurable download mirror.
async fn distribution(root: &Path, valid: bool) -> (String, usize, tokio::task::JoinHandle<()>) {
    let target = node::target().unwrap();
    let archive = format!("node-v24.24.0-{target}");
    let name = archive.strip_suffix(".tar.gz").unwrap();
    let bin = root.join(name).join("bin");
    fs::create_dir_all(&bin).unwrap();
    executable(&bin.join("node"), "echo v24.24.0");
    executable(
        &bin.join("npm"),
        r#"
[ "$1 $2 $3" = 'install -g --prefix' ]
[ "$4" = "$NPM_CONFIG_PREFIX" ]
[ "$5" = --cache ] && [ -d "$6" ]
[ "$npm_config_loglevel" = silly ]
[ "$(node --version)" = v24.24.0 ]
printf '%s\n' "$6" > "$HOME/npm-cache"
/bin/mkdir -p "$4/bin"
/bin/cat > "$4/bin/pi" <<'SH'
#!/bin/sh
test -z "$NPM_CONFIG_PREFIX" && test "$(node --version)" = v24.24.0 || exit 1
echo 1.9.0
SH
/bin/chmod +x "$4/bin/pi"
echo 'npm warn keep this' >&2
echo 'npm silly placeDep ROOT @acme/a@1.2.3 OK for: root' >&2
echo 'npm silly placeDep ROOT b@2.0.0 OK for: root' >&2
echo 'npm silly reify moves {}' >&2
echo 'npm silly ADD node_modules/@acme/a' >&2
echo 'npm silly ADD node_modules/b' >&2
"#,
    );
    let tar = std::process::Command::new("/usr/bin/tar")
        .current_dir(root)
        .args(["-czf", "-", name])
        .output()
        .unwrap();
    assert!(tar.status.success());
    let bytes = tar.stdout;
    let size = bytes.len();
    let hash = if valid {
        format!("{:x}", Sha256::digest(&bytes))
    } else {
        "0".repeat(64)
    };
    let manifest = format!("{hash}  {archive}\n");
    let app = Router::new()
        .route("/SHASUMS256.txt", get(move || async move { manifest }))
        .route(&format!("/{archive}"), get(move || async move { bytes }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://{addr}"), size, server)
}

#[tokio::test]
async fn only_verified_archives_run_and_managed_cli_is_discoverable() {
    if node::target().is_none() {
        return;
    }
    for valid in [false, true] {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let data = root.join("OAR's data");
        let bin = root.join("empty-path");
        fs::create_dir(&bin).unwrap();
        symlink("/usr/bin/tar", bin.join("tar")).unwrap();
        symlink("/usr/bin/gzip", bin.join("gzip")).unwrap();
        let events = Arc::new(Mutex::new(vec![]));
        let observer = events.clone();
        let options = InstallOptions::default()
            .env("HOME", root.display().to_string())
            .env("OAR_DATA_DIR", data.display().to_string())
            .env("PATH", bin.display().to_string())
            .env("OAR_PI_BIN", "")
            .env("npm_config_loglevel", "")
            .env("NPM_CONFIG_LOGLEVEL", "")
            .env("NPM_CONFIG_PREFIX", "")
            .on_progress(move |event| observer.lock().push(event));
        let runtime = pi_runtime();
        let Prepared::Plan {
            method,
            steps,
            npm: Some(Plan::Managed(mut tool)),
        } = plan::make(&runtime, &options).await.unwrap()
        else {
            panic!("expected bootstrap")
        };
        assert!(!data.exists());
        assert_eq!(tool.dist, node::DIST);
        assert_eq!(steps.len(), 2);
        assert_eq!(steps[0].stage.as_deref(), Some("node-toolchain"));
        assert_eq!(steps[1].stage.as_deref(), Some("npm-package"));
        assert!(steps[1].command.contains(&"--ignore-scripts".to_owned()));
        assert!(events.lock().is_empty());
        let (origin, size, server) = distribution(root, valid).await;
        if valid {
            // A previously interrupted attempt left a partial tree.
            let partial = data.join("toolchains/node/node-v24.24.0/bin");
            fs::create_dir_all(&partial).unwrap();
            fs::write(partial.join("node"), "incomplete").unwrap();
        }
        tool.dist = origin;
        let run = execute(
            method,
            &steps,
            Some(Plan::Managed(tool)),
            &options,
            Duration::from_secs(15),
        )
        .await;
        server.abort();
        let _ = server.await;
        let events = events.lock().clone();
        assert!(
            events
                .iter()
                .any(|e| e.unit == Some(InstallProgressUnit::Bytes)
                    && e.completed == Some(size as f64)
                    && e.total == Some(size as f64)),
            "{:?}",
            run.command.output
        );
        assert!(
            events
                .iter()
                .all(|e| e.total_stages == 2 && e.step == steps[e.stage_index])
        );
        if !valid {
            assert_eq!(run.reason, Some("checksum_mismatch"));
            assert_eq!(run.command.code, None);
            assert!(!run.ran && !data.exists());
            assert!(events.iter().all(|e| e.stage_index == 0));
            assert_eq!(events.last().unwrap().phase, InstallProgressPhase::Failed);
            continue;
        }
        assert!(run.reason.is_none(), "{}", run.command.output);
        assert!(run.command.output.contains("npm warn keep this"));
        assert!(!run.command.output.contains("silly"));
        assert!(events.iter().any(|e| e.stage_index == 1
            && e.unit == Some(InstallProgressUnit::Packages)
            && e.completed == Some(2.0)
            && e.total == Some(2.0)));
        assert_eq!(
            events.last().unwrap().phase,
            InstallProgressPhase::Completed
        );
        let cache = fs::read_to_string(root.join("npm-cache")).unwrap();
        assert!(!Path::new(cache.trim()).exists());
        let installation = runtime.probe(&options.probe()).await.unwrap();
        assert_eq!(installation.version(), Some("1.9.0"), "{installation:?}");
        let plan = runtime.install_plan(&options).await.unwrap();
        let InstallPlan::Plan { steps, .. } = plan else {
            panic!("expected reuse")
        };
        assert_eq!(steps.len(), 1);
        assert!(steps[0].reason.as_deref().unwrap().contains("v24.24.0"));

        // Reuse the managed toolchain via the public API, with no system npm.
        fs::remove_file(data.join("npm/bin/pi")).unwrap();
        let result = runtime.install(&options).await.unwrap();
        assert!(
            matches!(&result, InstallResult::Installed { installation, .. }
            if installation.version() == Some("1.9.0")),
            "{result:?}"
        );
        assert!(matches!(
            runtime.install(&options).await.unwrap(),
            InstallResult::AlreadyInstalled { .. }
        ));
    }
}

#[tokio::test]
async fn existing_launchers_keep_the_newer_compatible_node_during_install_and_upgrade() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path().join("data");
    let npm = data.join("npm");
    let packages = npm.join("packages");
    let recent = root.path().join("O'Reilly node24");
    let older = root.path().join("node22");
    let path = root.path().join("path");
    for dir in [&recent, &older, &path, &packages.join("bin")] {
        fs::create_dir_all(dir).unwrap();
    }
    executable(&recent.join("node"), "echo v24.24.0");
    executable(&older.join("node"), "echo v22.19.0");
    executable(&path.join("node"), "echo v18.0.0");
    executable(&packages.join("bin/pi"), "node --version");
    executable(&packages.join("bin/dsh"), "node --version");
    bind(&npm, &recent).unwrap();
    let alias = path.join("pi");
    symlink(npm.join("bin/pi"), &alias).unwrap();
    let opts = InstallOptions::default()
        .env("PATH", path.display().to_string())
        .env("OAR_DATA_DIR", data.display().to_string());
    let method = plan::lookup("codebuddy", None).unwrap();
    let user = Toolchain {
        bin: older.clone(),
        npm: older.join("npm"),
        version: semver::Version::new(22, 19, 0),
    };
    executable(
        &user.npm,
        r#"test "$(node --version)" = v22.19.0
        /bin/cp "$4/bin/pi" "$4/bin/codebuddy""#,
    );
    let Prepared::Plan {
        steps, npm: recipe, ..
    } = managed(
        method,
        &opts.env,
        "@tencent-ai/codebuddy-code",
        Policy::for_runtime("codebuddy"),
        "global directory is read-only".into(),
        Some(user),
    )
    .unwrap()
    else {
        panic!("expected a user-prefix install")
    };
    let run = execute(method, &steps, recipe, &opts, Duration::from_secs(10)).await;
    assert!(run.reason.is_none(), "{}", run.command.output);
    assert_eq!(node::bound_bin(&npm, None), Some(recent.clone()));
    let mut no_toolchain = opts.env.clone();
    let original = pi_upgrade(&alias, &mut no_toolchain, Duration::from_secs(5))
        .await
        .unwrap()
        .unwrap();
    original.sync().unwrap();
    assert_eq!(node::bound_bin(&npm, None), Some(recent.clone()));

    // Pi also accepts this older managed release, but dsh requires >=24.22.3.
    let managed = data.join("toolchains/node/node-v22.19.0/bin");
    fs::create_dir_all(&managed).unwrap();
    executable(&managed.join("node"), "echo v22.19.0");
    executable(&managed.join("npm"), "exit 0");
    let mut update = opts.env.clone();
    let binding = pi_upgrade(&alias, &mut update, Duration::from_secs(5))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(env_value(&update, "NPM_CONFIG_PREFIX").unwrap(), packages);
    assert_eq!(
        std::env::split_paths(&env_value(&update, "PATH").unwrap()).next(),
        Some(recent.clone())
    );
    binding.sync().unwrap();
    for name in ["pi", "codebuddy", "dsh"] {
        let out = Launch::new(npm.join("bin").join(name))
            .env(&opts.env)
            .capture(Duration::from_secs(5), None)
            .await
            .unwrap();
        assert_eq!(out.stdout.trim(), "v24.24.0");
    }
    let mut ordinary = opts.env.clone();
    assert!(
        pi_upgrade(
            &path.join("standalone"),
            &mut ordinary,
            Duration::from_secs(5)
        )
        .await
        .unwrap()
        .is_none()
    );
    assert_eq!(ordinary, opts.env);
}

#[test]
fn node_requirements_cover_each_packaged_cli_and_semver_boundaries() {
    for (runtime, accepted, rejected) in [
        ("dsh", "24.22.3", "24.22.2"),
        ("dsh", "26.13.1", "25.0.0"),
        ("dsh", "26.13.1", "26.13.0"),
        ("dim", "22.19.0", "23.10.9"),
        ("dim", "23.11.0", "22.18.0"),
        ("pi", "22.19.0", "22.18.9"),
        ("bottega", "24.0.0", "23.12.0"),
        ("minimax-code", "22.19.0", "23.1.0"),
        ("minimax-code", "26.0.0", "27.0.0"),
        ("codebuddy", "20.0.0", "19.0.0"),
    ] {
        let policy = Policy::for_runtime(runtime);
        assert!(
            policy.accepts(&semver::Version::parse(accepted).unwrap()),
            "{runtime}"
        );
        assert!(
            !policy.accepts(&semver::Version::parse(rejected).unwrap()),
            "{runtime}"
        );
    }
    let env = InstallOptions::default()
        .env("OAR_DATA_DIR", "relative")
        .env;
    assert!(data_dir(&env).is_err());
    assert!(managed_candidate("pi", &env).is_none());
}
