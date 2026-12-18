//! External CLI packages only. The Rust SDK does not load a Node SDK.
use super::*;
use InstallUnsupportedReason::*;
use node::{Policy, Toolchain};
use plan::{PrefixError, Prepared, blocked, refusal};
use std::fs;
mod upgrade;
pub(crate) use upgrade::pi_upgrade;

pub(super) enum Plan {
    System(PathBuf),
    Managed(Box<Managed>),
}
pub(super) struct Managed {
    data: PathBuf,
    node: Option<Toolchain>,
    policy: Policy,
    extractor: Option<node::Extractor>,
    dist: String,
}

fn data_dir(env: &Environment) -> Result<PathBuf> {
    let absolute = |key: &str| {
        env_value(env, key)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    };
    if let Some(root) = absolute("OAR_DATA_DIR") {
        return Ok(root);
    }
    if env_value(env, "OAR_DATA_DIR").is_some_and(|s| !s.is_empty()) {
        return Err(Error::invalid("OAR_DATA_DIR must be an absolute directory"));
    }
    let home = home(env)?;
    let base = if cfg!(windows) {
        absolute("LOCALAPPDATA").unwrap_or_else(|| home.join("AppData/Local"))
    } else {
        absolute("XDG_DATA_HOME").unwrap_or_else(|| home.join(".local/share"))
    };
    Ok(base.join("oar"))
}

fn global_bin(prefix: &Path) -> PathBuf {
    if cfg!(windows) {
        prefix.to_owned()
    } else {
        prefix.join("bin")
    }
}
fn candidate(dir: &Path, id: &str) -> PathBuf {
    let name = executable_name(id);
    dir.join(if cfg!(windows) {
        format!("{name}.cmd")
    } else {
        name.to_owned()
    })
}

pub(crate) fn packaged(id: &str) -> bool {
    matches!(
        plan::lookup(id, None).map(|m| &m.method),
        Some(Source::Npm { .. })
    )
}
pub(crate) fn managed_candidate(id: &str, env: &Environment) -> Option<PathBuf> {
    let npm = data_dir(env).ok()?.join("npm");
    Some(candidate(
        &npm.join(if cfg!(windows) { "packages" } else { "bin" }),
        id,
    ))
}
pub(crate) async fn global_candidate(id: &str, env: &Environment) -> Result<Option<PathBuf>> {
    let Some(npm) = resolve_bin(Path::new("npm"), env) else {
        return Ok(None);
    };
    match plan::npm_prefix(&npm, env).await {
        Ok(prefix) => Ok(resolve_bin(&candidate(&global_bin(&prefix), id), env)),
        Err(PrefixError::Timeout) => Err(Error::timeout("npm prefix -g")),
        Err(_) => Ok(None),
    }
}

fn configured(env: &Environment, key: &str) -> bool {
    std::env::vars_os()
        .filter_map(|(k, _)| k.into_string().ok())
        .chain(env.keys().cloned())
        .any(|k| k.eq_ignore_ascii_case(key) && env_value(env, &k).is_some_and(|s| !s.is_empty()))
}
fn set(env: &mut Environment, key: &str, value: &str) {
    if cfg!(windows) {
        env.retain(|k, _| !k.eq_ignore_ascii_case(key));
    } else {
        env.insert(key.to_ascii_lowercase(), Some(value.to_owned()));
    }
    env.insert(key.to_owned(), Some(value.to_owned()));
}

pub(super) async fn prepare(
    id: &str,
    method: &'static Method,
    env: &Environment,
) -> Result<Prepared> {
    let Source::Npm { package_name, .. } = &method.method else {
        unreachable!()
    };
    let policy = Policy::for_runtime(id);
    let fallback =
        |reason: String, system| managed(method, env, package_name, policy, reason, system);
    let Some(npm) = resolve_bin(Path::new("npm"), env) else {
        return fallback("npm was not found on PATH".into(), None);
    };
    let mut verified = None;
    if let Some(node) = resolve_bin(Path::new("node"), env) {
        let Some(version) = node::version(&node, env, Duration::from_secs(10)).await else {
            return fallback(
                "node on PATH did not report a readable version".into(),
                None,
            );
        };
        if !policy.accepts(&version) {
            return fallback(
                format!(
                    "node v{version} on PATH does not satisfy {}",
                    policy.required()
                ),
                None,
            );
        }
        verified = Some(Toolchain {
            bin: node.parent().unwrap().to_owned(),
            npm: npm.clone(),
            version,
        });
    }
    let prefix = match plan::npm_prefix(&npm, env).await {
        Ok(path) => path,
        Err(PrefixError::Exit(127)) if verified.is_none() => {
            return fallback("node was not found on PATH".into(), None);
        }
        Err(reason) => {
            return Ok(refusal(
                LocationUnknown,
                format!("Could not determine npm's global installation directory: {reason}."),
                Some(method),
            ));
        }
    };
    let lib = prefix.join(if cfg!(windows) {
        "node_modules"
    } else {
        "lib/node_modules"
    });
    for dir in [prefix.clone(), global_bin(&prefix), lib.join(package_name)] {
        if let Some(parent) = blocked(&dir) {
            if verified.is_some() && !configured(env, "NPM_CONFIG_PREFIX") {
                return fallback(
                    format!(
                        "default npm global prefix {} is not writable without elevated privileges",
                        prefix.display()
                    ),
                    verified,
                );
            }
            return Ok(refusal(
                RequiresPrivileges,
                format!(
                    "npm writes {} and {} is not writable by this user",
                    dir.display(),
                    parent.display()
                ),
                Some(method),
            ));
        }
    }
    Ok(Prepared::Plan {
        method,
        steps: vec![method.step()],
        npm: Some(Plan::System(npm)),
    })
}

fn managed(
    method: &'static Method,
    env: &Environment,
    package: &str,
    policy: Policy,
    reason: String,
    system: Option<Toolchain>,
) -> Result<Prepared> {
    let data = data_dir(env)?;
    let prefix = data.join("npm/packages");
    let toolchains = data.join("toolchains/node");
    let existing = node::installed(&toolchains, policy);
    let mut reason = Some(match &existing {
        Some(tool) => format!("{reason}; using OAR-managed Node.js v{}", tool.version),
        None => reason,
    });
    let node = existing.or(system);
    let mut steps = vec![];
    let mut paths = vec![data.join("npm"), prefix.clone()];
    let mut extractor = None;
    if node.is_none() {
        extractor = node::Extractor::locate(env);
        if extractor.is_none() || node::target().is_none() {
            let detail = if resolve_bin(Path::new("npm"), env).is_none() {
                "npm".into()
            } else {
                format!("node ({})", policy.required())
            };
            return Ok(refusal(MissingTool, detail, Some(method)));
        }
        paths.push(toolchains.clone());
        steps.push(InstallStep {
            stage: Some("node-toolchain".into()),
            label: Some("Install Node.js 24 LTS toolchain".into()),
            reason: reason.take(),
            command: vec![
                "oar-node-toolchain".into(),
                node::DIST.into(),
                toolchains.display().to_string(),
            ],
            display: format!(
                "Download and verify Node.js 24 LTS ({}) into {}",
                node::DIST,
                toolchains.display()
            ),
        });
    }
    for path in paths {
        if let Some(parent) = blocked(&path) {
            return Ok(refusal(
                RequiresPrivileges,
                format!(
                    "OAR writes {} and {} is not writable by this user",
                    path.display(),
                    parent.display()
                ),
                Some(method),
            ));
        }
    }
    let mut command = method.step().command;
    command.splice(3..3, ["--prefix".into(), prefix.display().to_string()]);
    steps.push(InstallStep {
        stage: Some("npm-package".into()),
        label: Some(format!("Install {package} via npm")),
        reason,
        display: command.join(" "),
        command,
    });
    Ok(Prepared::Plan {
        method,
        steps,
        npm: Some(Plan::Managed(Box::new(Managed {
            data,
            node,
            policy,
            extractor,
            dist: node::DIST.into(),
        }))),
    })
}

fn configure(env: &mut Environment, bin: &Path, prefix: &Path) -> Result<()> {
    let path = env_value(env, "PATH").unwrap_or_default();
    let paths = std::iter::once(bin.to_path_buf())
        .chain(std::env::split_paths(&path).filter(|p| p.is_absolute()));
    let merged =
        std::env::join_paths(paths).map_err(|_| Error::invalid("invalid Node.js bin directory"))?;
    if cfg!(windows) {
        env.retain(|k, _| !k.eq_ignore_ascii_case("PATH"));
    }
    env.insert("PATH".into(), Some(merged.to_string_lossy().into_owned()));
    set(env, "NPM_CONFIG_PREFIX", &prefix.to_string_lossy());
    Ok(())
}

impl Plan {
    pub(super) async fn run(&mut self, method: &Method, exec: &Execution<'_>) -> Result<Run> {
        let mut env = exec.env.clone();
        let injected = exec.stage.enabled() && !configured(&env, "NPM_CONFIG_LOGLEVEL");
        if injected {
            set(&mut env, "NPM_CONFIG_LOGLEVEL", "silly");
            set(&mut env, "NPM_CONFIG_LOGS_MAX", "0");
        }
        let tool = match self {
            Self::System(npm) => {
                let launch = Launch::new(&*npm)
                    .env(&env)
                    .args(method.step().command.into_iter().skip(1));
                return exec.command(launch, None, true, injected).await;
            }
            Self::Managed(m) => m,
        };
        if let Some(extractor) = tool.extractor.take() {
            return match node::bootstrap(exec, &tool.data, tool.policy, extractor, &tool.dist).await
            {
                Ok(node) => {
                    let output = format!("[oar: installed Node.js v{}]\n", node.version);
                    tool.node = Some(node);
                    Ok(Run {
                        command: IsolatedOutput {
                            code: Some(0),
                            timed_out: false,
                            output,
                        },
                        reason: None,
                        ran: false,
                    })
                }
                Err(run) => Ok(run),
            };
        }
        let Some(node) = &tool.node else {
            return Ok(Run::failed(
                "installer_failed",
                "compatible Node.js toolchain unavailable",
            ));
        };
        let npm_dir = tool.data.join("npm");
        let prefix = npm_dir.join("packages");
        fs::create_dir_all(&prefix)?;
        let cache = tempfile::Builder::new()
            .prefix("oar-npm-install-")
            .tempdir()?;
        configure(&mut env, &node.bin, &prefix)?;
        set(
            &mut env,
            "NPM_CONFIG_CACHE",
            &cache.path().to_string_lossy(),
        );
        for key in [
            "NPM_CONFIG_AUDIT",
            "NPM_CONFIG_FUND",
            "NPM_CONFIG_UPDATE_NOTIFIER",
        ] {
            set(&mut env, key, "false");
        }
        let mut args = exec.stage.step().command.clone();
        args.splice(
            5..5,
            [
                "--cache".into(),
                cache.path().display().to_string(),
                "--no-audit".into(),
                "--no-fund".into(),
            ],
        );
        let launch = Launch::new(&node.npm)
            .env(&env)
            .args(args.into_iter().skip(1));
        let run = exec.command(launch, None, true, injected).await?;
        if run.reason.is_none() {
            let bin =
                node::launcher_bin(&npm_dir, node, tool.policy, &exec.env, exec.remaining()).await;
            bind(&npm_dir, &bin)?;
        }
        Ok(run)
    }
}

#[cfg(not(windows))]
fn bind(npm: &Path, bin: &Path) -> Result<()> {
    use std::io::Write;
    fn quote(p: &Path) -> String {
        format!("'{}'", p.to_string_lossy().replace('\'', r"'\''"))
    }
    let source = npm.join("packages/bin");
    if !source.is_dir() {
        return Ok(());
    }
    let dest = npm.join("bin");
    fs::create_dir_all(&dest)?;
    for file in fs::read_dir(source)? {
        let file = file?;
        if file.file_name().as_encoded_bytes().starts_with(b".") || !file.path().is_file() {
            continue;
        }
        let mut stage = tempfile::NamedTempFile::new_in(&dest)?;
        writeln!(
            stage,
            "#!/bin/sh\nPATH={}${{PATH:+\":$PATH\"}}\nexport PATH\nexec {} \"$@\"",
            quote(bin),
            quote(&file.path())
        )?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            stage
                .as_file()
                .set_permissions(fs::Permissions::from_mode(0o755))?;
        }
        stage
            .persist(dest.join(file.file_name()))
            .map_err(|e| e.error)?;
    }
    Ok(())
}

#[cfg(windows)]
fn bind(npm: &Path, bin: &Path) -> Result<()> {
    let prefix = npm.join("packages");
    if bin == prefix {
        return Ok(());
    }
    let stage = tempfile::Builder::new()
        .prefix(".node-")
        .tempdir_in(&prefix)?;
    let temp = stage.path().join("node.exe");
    let source = bin.join("node.exe");
    fs::hard_link(&source, &temp).or_else(|_| fs::copy(&source, &temp).map(|_| ()))?;
    let target = prefix.join("node.exe");
    if fs::rename(&temp, &target).is_err() {
        // A running process may still have the previous image mapped.
        let previous = stage.path().join("previous.exe");
        fs::rename(&target, &previous)?;
        if let Err(e) = fs::rename(&temp, &target) {
            let _ = fs::rename(previous, target);
            return Err(e.into());
        }
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod tests;
