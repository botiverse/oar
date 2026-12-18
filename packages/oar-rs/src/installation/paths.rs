//! Vendor installers and GUI applications often use directories outside
//! the current PATH. These candidates are never executed while enumerating.
use super::*;
fn directories(root: &Path) -> Vec<PathBuf> {
    if !root.is_absolute() {
        return vec![];
    }
    std::fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| {
            !e.file_name().to_string_lossy().starts_with('.')
                && e.file_type().is_ok_and(|t| t.is_dir())
        })
        .map(|e| e.path())
        .collect()
}
pub fn claude_desktop_cache_executables(home: &Path) -> Vec<PathBuf> {
    let root = home.join("Library/Application Support/Claude/claude-code");
    let mut candidates = vec![];
    for folder in directories(&root) {
        let Some(version) = folder
            .file_name()
            .and_then(|s| s.to_str())
            .and_then(|s| semver::Version::parse(s).ok())
        else {
            continue;
        };
        for build in directories(&folder) {
            let path = build.join("claude.app/Contents/MacOS/claude");
            let Ok(metadata) = path.metadata() else {
                continue;
            };
            if !metadata.is_file() {
                continue;
            }
            #[cfg(unix)]
            if nix::unistd::access(&path, nix::unistd::AccessFlags::X_OK).is_err() {
                continue;
            }
            candidates.push((version.clone(), metadata.modified().ok(), path))
        }
    }
    candidates.sort_by(|a, b| {
        b.0.cmp_precedence(&a.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| a.2.cmp(&b.2))
    });
    candidates.into_iter().take(3).map(|x| x.2).collect()
}
pub fn claude_installed_executable_candidates(home: &Path) -> Vec<PathBuf> {
    if !home.is_absolute() {
        return vec![];
    }
    let mut candidates = vec![home.join(if cfg!(windows) {
        ".local/bin/claude.exe"
    } else {
        ".local/bin/claude"
    })];
    if cfg!(target_os = "macos") {
        candidates.extend(claude_desktop_cache_executables(home))
    }
    candidates
}
pub fn codex_desktop_build_executables(bin: &Path) -> Vec<PathBuf> {
    let mut matches: Vec<_> = directories(bin)
        .into_iter()
        .filter_map(|d| {
            let file = d.join("codex.exe");
            let stat = file.metadata().ok()?;
            stat.is_file().then_some((stat.modified().ok(), file))
        })
        .collect();
    matches.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    matches.into_iter().take(3).map(|(_, path)| path).collect()
}
fn folder(env: &Environment, key: &str) -> Option<PathBuf> {
    env_value(env, key)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}
fn bundles(home: &Path, paths: &[&str]) -> Vec<PathBuf> {
    if !cfg!(target_os = "macos") {
        return vec![];
    }
    [PathBuf::from("/Applications"), home.join("Applications")]
        .into_iter()
        .flat_map(|root| paths.iter().map(move |p| root.join(p)))
        .collect()
}
pub fn codex_installed_executable_candidates(home: &Path, env: &Environment) -> Vec<PathBuf> {
    if !home.is_absolute() {
        return vec![];
    }
    if cfg!(windows) {
        let roaming = folder(env, "APPDATA").unwrap_or_else(|| home.join("AppData/Roaming"));
        let mut paths = vec![roaming.join("npm/codex.cmd")];
        let mut visited = HashSet::new();
        for local in [
            folder(env, "LOCALAPPDATA"),
            folder(env, "USERPROFILE").map(|p| p.join("AppData/Local")),
            Some(home.join("AppData/Local")),
        ]
        .into_iter()
        .flatten()
        {
            if !visited.insert(
                local
                    .to_string_lossy()
                    .trim_end_matches(['\\', '/'])
                    .to_lowercase(),
            ) {
                continue;
            }
            for name in ["Programs/OpenAI/Codex/bin", "OpenAI/Codex/bin"] {
                let bin = local.join(name);
                paths.push(bin.join("codex.exe"));
                paths.extend(codex_desktop_build_executables(&bin));
            }
        }
        return paths;
    }
    let mut paths = bundles(
        home,
        &[
            "ChatGPT.app/Contents/Resources/codex",
            "Codex.app/Contents/Resources/codex",
        ],
    );
    if let Some(custom) = folder(env, "CODEX_INSTALL_DIR") {
        paths.push(custom.join("codex"))
    }
    paths.push(home.join(".local/bin/codex"));
    paths
}
pub fn vibe_tool_bin_directories(home: &Path, env: &Environment) -> Vec<PathBuf> {
    let mut directories = vec![];
    for k in ["UV_TOOL_BIN_DIR", "XDG_BIN_HOME"] {
        if let Some(path) = folder(env, k) {
            directories.push(path)
        }
    }
    if let Some(dir) = folder(env, "XDG_DATA_HOME")
        && let Some(parent) = dir.parent()
    {
        directories.push(parent.join("bin"))
    }
    directories.push(home.join(".local/bin"));
    let mut seen = HashSet::new();
    directories.retain(|p| p.is_absolute() && seen.insert(p.clone()));
    directories
}
pub fn executable_candidates(id: &str, env: &Environment) -> Vec<PathBuf> {
    let Ok(home) = home(env) else { return vec![] };
    let configured = |key: &str| folder(env, key);
    let windows = cfg!(windows);
    let local = configured("LOCALAPPDATA").unwrap_or_else(|| home.join("AppData/Local"));
    let local_bin = home.join(".local/bin");
    let mut paths = vec![];
    let mut add = |dir: PathBuf| {
        let name = executable_name(id);
        let binary = if windows {
            format!("{name}.exe")
        } else {
            name.into()
        };
        if windows && matches!(id, "muse" | "pi") {
            paths.push(dir.join(format!("{name}.cmd")))
        }
        paths.push(dir.join(binary));
    };
    match id {
        "claude" => paths.extend(claude_installed_executable_candidates(&home)),
        "codex" => paths.extend(codex_installed_executable_candidates(&home, env)),
        "antigravity" if windows => add(local.join("agy/bin")),
        "devin" if windows => add(local.join("devin/cli/bin")),
        "dsh" if windows => {
            paths.push(local.join("Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd"))
        }
        "dsh" => {
            paths.extend(bundles(
                &home,
                &["DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"],
            ));
        }
        "grok" => {
            if let Some(p) = configured("GROK_BIN_DIR") {
                add(p)
            }
            if let Some(p) = configured("GROK_HOME") {
                add(p.join("bin"))
            }
            add(home.join(".grok/bin"));
        }
        "kimi" => {
            if let Some(p) = configured("KIMI_INSTALL_DIR") {
                add(p.join("bin"))
            }
            add(home.join(".kimi-code/bin"))
        }
        "muse" => {
            if let Some(p) = configured("MUSE_INSTALL_DIR") {
                add(p)
            }
            add(if windows {
                local.join("Programs/muse")
            } else {
                local_bin
            })
        }
        "opencode" => add(home.join(".opencode/bin")),
        "pi" => {
            add(local_bin);
            if let Ok(agent) = runtimes::pi::agent_dir(env) {
                for base in ["bin", "install", "install/bin"] {
                    add(agent.join(base))
                }
            }
        }
        "qwen" if !windows => {
            let root = configured("QWEN_INSTALL_ROOT").unwrap_or_else(|| home.join(".local"));
            add(configured("QWEN_INSTALL_BIN_DIR").unwrap_or_else(|| root.join("bin")))
        }
        "fx" if !windows => {
            if let Some(p) = configured("FX_INSTALL_DIR") {
                add(p)
            }
            add(local_bin)
        }
        "oi" => {
            if let Some(p) = configured("OI_INSTALL_DIR") {
                add(p)
            }
            add(if windows {
                local.join("Programs/oi")
            } else {
                local_bin
            })
        }
        "minimax-code" => {
            for dir in [
                configured("MCODE_INSTALL_DIR"),
                Some(home.join(".minimax-code")),
            ]
            .into_iter()
            .flatten()
            {
                paths.push(dir.join(if windows { "mcode.cmd" } else { "bin/mcode" }))
            }
        }
        "vibe" => {
            for dir in vibe_tool_bin_directories(&home, env) {
                paths.extend([dir.join("vibe-acp"), dir.join("vibe-acp.exe")])
            }
        }
        "antigravity" | "devin" | "codebuddy" | "factory" | "qoder" | "bub" => add(local_bin),
        _ => {}
    }
    let mut seen = HashSet::new();
    paths.retain(|p| p.is_absolute() && seen.insert(p.clone()));
    paths
}
