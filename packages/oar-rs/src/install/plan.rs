use super::*;
use InstallUnsupportedReason::*;

#[derive(Deserialize)]
pub(super) struct Method {
    pub source: String,
    #[serde(flatten)]
    pub method: Source,
}
#[derive(Deserialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub(super) enum Source {
    Npm {
        package_name: String,
        #[serde(default)]
        ignore_scripts: bool,
    },
    Script {
        url: String,
        shell: String,
        args: Vec<String>,
        env: Environment,
        display: String,
        windows: String,
    },
}
pub(super) fn lookup(id: &str, line: Option<&str>) -> Option<&'static Method> {
    static RECIPES: LazyLock<HashMap<String, Method>> = LazyLock::new(|| {
        serde_json::from_str(include_str!("../../assets/install.json"))
            .expect("valid upstream installer catalog")
    });
    match line {
        Some(line) => RECIPES.get(&format!("{id}/{line}")),
        None => RECIPES.get(id),
    }
}
impl Method {
    pub fn step(&self) -> InstallStep {
        match &self.method {
            Source::Script { display, .. } => InstallStep {
                command: vec!["sh".into(), "-c".into(), display.clone()],
                display: display.clone(),
                ..Default::default()
            },
            Source::Npm {
                package_name,
                ignore_scripts,
            } => {
                let mut command = vec!["npm".into(), "install".into(), "-g".into()];
                if *ignore_scripts {
                    command.push("--ignore-scripts".into())
                }
                command.push(package_name.clone());
                InstallStep {
                    display: command.join(" "),
                    command,
                    ..Default::default()
                }
            }
        }
    }
}
pub(super) fn blocked(dir: &Path) -> Option<PathBuf> {
    let dir = std::path::absolute(dir).unwrap_or_else(|_| dir.to_owned());
    let ancestor = dir.ancestors().find(|p| p.exists())?;
    #[cfg(unix)]
    let writable = nix::unistd::access(ancestor, nix::unistd::AccessFlags::W_OK).is_ok();
    #[cfg(not(unix))]
    let writable = ancestor
        .metadata()
        .is_ok_and(|m| !m.permissions().readonly());
    (!writable).then(|| ancestor.into())
}
/// Only controlled categories reach the public plan. npm can echo credentials
/// and arbitrary user configuration on both output streams.
#[derive(Debug, thiserror::Error)]
pub(super) enum PrefixError {
    #[error("local query failed")]
    Failed,
    #[error("query timed out")]
    Timeout,
    #[error("query exited with code {0}")]
    Exit(i32),
    #[error("query output is not an absolute path")]
    Relative,
    #[error("query output is not a single path")]
    Multiple,
}

pub(super) async fn npm_prefix(
    npm: &Path,
    env: &Environment,
) -> std::result::Result<PathBuf, PrefixError> {
    let temp = tempfile::Builder::new()
        .prefix("oar-npm-prefix-")
        .tempdir()
        .map_err(|_| PrefixError::Failed)?;
    let out = Launch::new(npm)
        .args([
            "prefix",
            "-g",
            "--cache",
            &temp.path().to_string_lossy(),
            "--loglevel=error",
            "--logs-max=0",
            "--timing=false",
            "--update-notifier=false",
        ])
        .env(&updater_env(env))
        .capture(Duration::from_secs(15), None)
        .await
        .map_err(|e| {
            if matches!(e, Error::Timeout(_)) {
                PrefixError::Timeout
            } else {
                PrefixError::Failed
            }
        })?;
    if !out.success {
        return Err(out.code.map_or(PrefixError::Failed, PrefixError::Exit));
    }
    let raw = out
        .stdout
        .strip_suffix("\r\n")
        .or_else(|| out.stdout.strip_suffix('\n'))
        .unwrap_or(&out.stdout);
    if !Path::new(raw).is_absolute() {
        return Err(PrefixError::Relative);
    }
    if raw.contains(['\r', '\n', '\0']) {
        return Err(PrefixError::Multiple);
    }
    Ok(raw.into())
}
fn dirs(id: &str, env: &Environment) -> Result<Vec<PathBuf>> {
    let home = home(env)?;
    let local = home.join(".local/bin");
    let setting = |k: &str, default: PathBuf| {
        env_value(env, k)
            .filter(|p| !p.is_empty())
            .map(PathBuf::from)
            .unwrap_or(default)
    };
    let data = setting("XDG_DATA_HOME", home.join(".local/share"));
    Ok(match id {
        "antigravity" => vec![local, home.join(".cache/antigravity")],
        "claude" => vec![
            local,
            home.join(".local/share/claude"),
            home.join(".claude"),
        ],
        "codex" => vec![
            setting("CODEX_INSTALL_DIR", local),
            setting("CODEX_HOME", home.join(".codex")),
        ],
        "devin" => vec![local, data.join("devin"), data.join("man/man1")],
        "muse" => vec![local, data.join("muse")],
        "grok" => vec![
            setting("GROK_BIN_DIR", home.join(".grok/bin")),
            home.join(".grok"),
        ],
        "kimi" => vec![
            setting("KIMI_INSTALL_DIR", home.join(".kimi-code")),
            setting("KIMI_CODE_HOME", home.join(".kimi-code")),
        ],
        "opencode" => vec![home.join(".opencode/bin")],
        "qoder" => vec![local, home.join(".qoder")],
        "qwen" => {
            let root = setting("QWEN_INSTALL_ROOT", home.join(".local"));
            let lib = setting("QWEN_INSTALL_LIB_PARENT", root.join("lib"));
            let library = setting("QWEN_INSTALL_LIB_DIR", lib.join("qwen-code"));
            vec![
                setting("QWEN_INSTALL_BIN_DIR", root.join("bin")),
                library.parent().unwrap_or(&library).to_owned(),
            ]
        }
        "bub" => vec![home.join(".bub"), local],
        "fx" => vec![setting("FX_INSTALL_DIR", local)],
        "oi" => vec![setting("OI_INSTALL_DIR", local)],
        "vibe" => vec![
            setting(
                "UV_TOOL_BIN_DIR",
                setting(
                    "XDG_BIN_HOME",
                    data.parent()
                        .map_or_else(|| local.clone(), |p| p.join("bin")),
                ),
            ),
            local,
            data.join("uv/tools/mistral-vibe"),
            data.join("uv/python"),
        ],
        _ => vec![local],
    })
}
pub(super) enum Prepared {
    Unsupported(InstallUnsupported),
    Plan {
        method: &'static Method,
        steps: Vec<InstallStep>,
        npm: Option<npm::Plan>,
    },
}
impl Prepared {
    pub(super) fn public(self) -> InstallPlan {
        match self {
            Self::Plan { method, steps, .. } => InstallPlan::Plan {
                steps,
                source: method.source.clone(),
                network: true,
                privileges: false,
            },
            Self::Unsupported(reason) => InstallPlan::Unsupported(reason),
        }
    }
}

pub(super) fn refusal(
    reason: InstallUnsupportedReason,
    detail: impl Into<String>,
    recipe: Option<&Method>,
) -> Prepared {
    Prepared::Unsupported(InstallUnsupported {
        reason,
        detail: Some(detail.into()),
        steps: recipe.map(|m| vec![m.step()]),
        source: recipe.map(|m| m.source.clone()),
    })
}
async fn selection(runtime: &Runtime, o: &InstallOptions) -> Result<Option<Prepared>> {
    let id = runtime.id.as_str();
    if !matches!(id, "antigravity" | "devin" | "muse" | "pi") {
        return Ok(None);
    }
    let variable = executable_override(id);
    let pinned = env_value(&o.env, &variable).is_some_and(|s| !s.is_empty());
    let official = home(&o.env)?.join(".local/bin").join(executable_name(id));
    if !cfg!(windows)
        && id == "devin"
        && !pinned
        && official.symlink_metadata().is_ok_and(|m| m.is_file())
    {
        return Ok(Some(refusal(
            Configuration,
            "The official Devin installer refuses to overwrite regular files",
            None,
        )));
    }
    let installed = runtime.probe(&o.probe()).await?;
    if id != "pi" && pinned && installed == Installation::NotFound {
        return Ok(Some(refusal(
            Configuration,
            format!(
                "{variable} selects a missing executable. Correct or unset the override before installing."
            ),
            None,
        )));
    }
    if let Installation::Unsupported { reason, .. } = installed {
        let conflict = if pinned || id == "pi" {
            true
        } else {
            let mut opts = o.probe();
            opts.env
                .insert(variable, Some(official.to_string_lossy().into_owned()));
            matches!(
                runtime.probe(&opts).await?,
                Installation::Unsupported { .. }
            )
        };
        if conflict {
            return Ok(Some(refusal(
                Configuration,
                format!("{reason}. The installer cannot replace this selection."),
                None,
            )));
        }
    }
    Ok(None)
}
pub(super) async fn make(runtime: &Runtime, o: &InstallOptions) -> Result<Prepared> {
    let id = runtime.id.as_str();
    if !runtime.supports("installPlan") {
        return Err(Error::unsupported(
            "installPlan",
            "runtime has no installer",
        ));
    }
    if id == "opencode" && o.line.is_none() {
        return Ok(refusal(LineRequired, "choose a release line: v1, v2", None));
    }
    if id != "opencode" && o.line.is_some()
        || id == "opencode" && !matches!(o.line.as_deref(), Some("v1" | "v2"))
    {
        return Ok(refusal(
            UnknownLine,
            if id == "opencode" {
                "OpenCode release lines are v1 and v2"
            } else {
                "This runtime ships a single release line"
            },
            None,
        ));
    }
    let method = lookup(id, o.line.as_deref())
        .ok_or_else(|| Error::unsupported("installPlan", "no known official installer"))?;
    let env = &o.env;
    let tool = |s: &str| resolve_bin(Path::new(s), env);
    let paths = match &method.method {
        Source::Npm { .. } => {
            if !cfg!(any(target_os = "macos", target_os = "linux", windows)) {
                return Ok(refusal(
                    Platform,
                    "npm installation requires Linux, macOS or Windows",
                    None,
                ));
            }
            if let Some(plan) = selection(runtime, o).await? {
                return Ok(plan);
            }
            return npm::prepare(id, method, env).await;
        }
        Source::Script { shell, windows, .. } => {
            if !cfg!(any(target_os = "macos", target_os = "linux"))
                || !cfg!(any(target_arch = "x86_64", target_arch = "aarch64"))
            {
                return Ok(refusal(
                    Platform,
                    if cfg!(windows) {
                        windows.as_str()
                    } else {
                        "The script installer requires macOS or Linux on x64 or arm64"
                    },
                    None,
                ));
            }
            for name in ["curl", shell.as_str()] {
                if tool(name).is_none() {
                    return Ok(refusal(MissingTool, name, Some(method)));
                }
            }
            if let Some(plan) = selection(runtime, o).await? {
                return Ok(plan);
            }
            dirs(id, env)?
        }
    };
    for dir in paths {
        if let Some(p) = blocked(&dir) {
            return Ok(refusal(
                RequiresPrivileges,
                format!(
                    "The installer writes {} and {} is not writable by this user",
                    dir.display(),
                    p.display()
                ),
                Some(method),
            ));
        }
    }
    Ok(Prepared::Plan {
        method,
        steps: vec![method.step()],
        npm: None,
    })
}
