use super::*;

pub fn antigravity_release_source(platform: &str, arch: &str, musl: bool) -> Option<String> {
    let os = match platform {
        "linux" | "android" | "darwin" => platform,
        "macos" => "darwin",
        "windows" | "win32" => "windows",
        _ => return None,
    };
    let cpu = match arch {
        "x64" | "x86_64" => "amd64",
        "arm64" | "aarch64" => "arm64",
        _ => return None,
    };
    let suffix = if os == "linux" && musl { "_musl" } else { "" };
    Some(format!(
        "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/{os}_{cpu}{suffix}.json"
    ))
}
pub fn devin_release_source(distribution: &str) -> Option<&'static str> {
    Some(match distribution {
        "curl-bash" | "irm-iex" => "https://static.devin.ai/cli/current/manifest.json",
        "curl-bash-enterprise" | "irm-iex-enterprise" => {
            "https://static.devinenterprise.com/cli/current/manifest-enterprise.json"
        }
        "curl-bash-windsurfcom" | "irm-iex-windsurfcom" => {
            "https://static.devin.ai/cli/current/manifest-windsurfcom.json"
        }
        _ => return None,
    })
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClaudeInstallMethod {
    Native,
    Npm,
    PackageManager,
    Unknown,
}
pub fn claude_install_method(real_path: &str, recorded: Option<&str>) -> ClaudeInstallMethod {
    let path = real_path.replace('\\', "/");
    if path.contains("/claude/versions/") || path.to_lowercase().ends_with("/.local/bin/claude.exe")
    {
        return ClaudeInstallMethod::Native;
    }
    if path.contains("/node_modules/@anthropic-ai/claude-code/") {
        return ClaudeInstallMethod::Npm;
    }
    if [
        "/Caskroom/",
        "/Cellar/",
        "/mise/",
        "/asdf/",
        "/WinGet/",
        "/winget/",
    ]
    .iter()
    .any(|p| path.contains(p))
    {
        return ClaudeInstallMethod::PackageManager;
    }
    if recorded == Some("global") {
        ClaudeInstallMethod::Npm
    } else {
        ClaudeInstallMethod::Unknown
    }
}
async fn linux_package(path: &str, o: &QueryOptions) -> Option<&'static str> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let release = tokio::fs::read_to_string("/etc/os-release").await.ok();
    let mut env = Environment::new();
    for key in ["LANG", "PATH"] {
        env.insert(
            key.into(),
            env_value(&o.env, key).and_then(|v| v.into_string().ok()),
        );
    }
    env.insert("LC_ALL".into(), Some("C".into()));
    for (name, distros, args) in [
        ("pacman", &["arch"][..], &["-Qo"][..]),
        ("apk", &["alpine"], &["info", "--who-owns"]),
        ("dpkg", &["debian"], &["-S"]),
        ("rpm", &["fedora", "rhel", "suse"], &["-qf"]),
    ] {
        if release.as_ref().is_some_and(|s| {
            !s.lines()
                .filter_map(|l| l.strip_prefix("ID=").or_else(|| l.strip_prefix("ID_LIKE=")))
                .flat_map(|x| x.trim_matches(['"', '\'']).split_whitespace())
                .any(|d| distros.contains(&d))
        }) {
            continue;
        }
        let mut cmd = Launch::new(name)
            .args(args.iter().copied())
            .args([path])
            .env(&env);
        cmd.clean = true;
        if cmd
            .capture(Duration::from_secs(5), None)
            .await
            .is_ok_and(|r| r.success && !r.stdout.trim().is_empty())
        {
            return Some(name);
        }
    }
    None
}
pub fn project_release(id: &str, installed: &str, body: &str, url: &str) -> UpdateCheck {
    let v = serde_json::from_str::<Value>(body).unwrap_or_default();
    if id == "pi" && v["ok"] == false {
        return unavailable(
            LookupFailed,
            first_string(&v, &["error"])
                .unwrap_or_else(|| "release endpoint returned ok: false".into()),
            Some(url),
        );
    }
    let mut version = if id == "kimi" {
        body.trim()
    } else {
        key(&v, "version")
    };
    let mut channel = None;
    if id == "muse" {
        let re = regex::Regex::new(r"^\d+\.\d+\.\d+").unwrap();
        version = re.find(version.trim()).map_or("", |m| m.as_str());
        channel = first_string(&v, &["channel"])
    }
    let newer = if id == "bottega" {
        None
    } else {
        extract_semver(installed)
            .zip(extract_semver(version))
            .map(|(old, new)| {
                if id == "pi" {
                    old.cmp_precedence(&new).is_lt()
                } else {
                    (old.major, old.minor, old.patch) < (new.major, new.minor, new.patch)
                }
            })
    };
    compared(installed, version, url, channel, newer)
}
async fn fetch(url: &str) -> std::result::Result<String, UpdateCheck> {
    let fail = || unavailable(LookupFailed, "Could not read the release source", Some(url));
    let mut response = reqwest::Client::builder()
        .user_agent(concat!("oar-rs/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| fail())?
        .get(url)
        .send()
        .await
        .map_err(|_| fail())?;
    if !response.status().is_success() {
        return Err(unavailable(
            LookupFailed,
            format!("HTTP {}", response.status().as_u16()),
            Some(url),
        ));
    }
    let mut data = vec![];
    while let Some(b) = response.chunk().await.map_err(|_| fail())? {
        if data.len() + b.len() > 2 * 1024 * 1024 {
            return Err(fail());
        }
        data.extend_from_slice(&b)
    }
    String::from_utf8(data).map_err(|_| fail())
}
async fn settings(file: PathBuf) -> Value {
    tokio::fs::read(file)
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}
async fn claude(real: &str, installed: &str, o: &QueryOptions) -> UpdateCheck {
    if real.contains("/Library/Application Support/Claude/claude-code/")
        && real.ends_with("/claude.app/Contents/MacOS/claude")
    {
        return unavailable(PackageManager, "Claude Desktop updates this copy", None);
    }
    let Ok(home) = home(&o.env) else {
        return unavailable(LookupFailed, "no user home directory", None);
    };
    let config = env_value(&o.env, "CLAUDE_CONFIG_DIR").map(PathBuf::from);
    let mut method = claude_install_method(real, None);
    if method == ClaudeInstallMethod::Unknown {
        if let Some(manager) = linux_package(real, o).await {
            return unavailable(
                PackageManager,
                format!("this copy updates through {manager}"),
                None,
            );
        }
        let global = settings(config.as_ref().unwrap_or(&home).join(".claude.json")).await;
        method = claude_install_method(real, global["installMethod"].as_str())
    }
    let base = match method {
        ClaudeInstallMethod::PackageManager => {
            return unavailable(
                PackageManager,
                "this copy updates through its package manager",
                None,
            );
        }
        ClaudeInstallMethod::Unknown => {
            return unavailable(
                UnmanagedInstallation,
                "Claude installation layout is not recognized",
                None,
            );
        }
        ClaudeInstallMethod::Npm => "https://registry.npmjs.org/@anthropic-ai/claude-code",
        ClaudeInstallMethod::Native => "https://downloads.claude.ai/claude-code-releases",
    };
    let conf = settings(
        config
            .unwrap_or_else(|| home.join(".claude"))
            .join("settings.json"),
    )
    .await;
    let flag = env_value(&o.env, "DISABLE_UPDATES")
        .filter(|s| !s.is_empty())
        .map(|s| json!(s.to_string_lossy()))
        .unwrap_or_else(|| conf["env"]["DISABLE_UPDATES"].clone());
    if !flag.is_null() && flag != "" && flag != "0" && flag != false {
        return unavailable(UpdatesDisabled, "DISABLE_UPDATES is set", None);
    }
    let channel = if conf["autoUpdatesChannel"] == "stable" {
        "stable"
    } else {
        "latest"
    };
    let url = format!("{base}/{channel}");
    let raw = match fetch(&url).await {
        Ok(s) => s,
        Err(c) => return c,
    };
    let latest = if method == ClaudeInstallMethod::Npm {
        text(&serde_json::from_str(&raw).unwrap_or_default(), "version").unwrap_or_default()
    } else {
        raw
    };
    let mut check = compared(installed, &latest, &url, Some(channel.into()), None);
    if let UpdateCheck::Ok {
        latest,
        update_available,
        ..
    } = &mut check
        && let Some(minimum) = conf["minimumVersion"].as_str()
        && !version_at_least(Some(latest), minimum)
    {
        *update_available = false
    }
    check
}
pub(super) async fn lookup(
    id: &str,
    command: &Path,
    installed: &str,
    o: &QueryOptions,
) -> UpdateCheck {
    let path = tokio::fs::canonicalize(command)
        .await
        .unwrap_or_else(|_| command.to_owned());
    let real = path.to_string_lossy().replace('\\', "/");
    let url = match id {
        "claude" => return claude(&real, installed, o).await,
        "kimi" => {
            if real.contains("/Cellar/") {
                return unavailable(PackageManager, "this copy updates through Homebrew", None);
            }
            let Some(base) = env_value(&o.env, "KIMI_CODE_HOME")
                .map(PathBuf::from)
                .or_else(|| home(&o.env).ok().map(|h| h.join(".kimi-code")))
            else {
                return unavailable(LookupFailed, "no user home directory", None);
            };
            let region = tokio::fs::read_to_string(base.join("region"))
                .await
                .unwrap_or_default();
            if region.trim() == "global" {
                "https://code.kimi.ai/kimi-code/latest".into()
            } else {
                "https://code.kimi.com/kimi-code/latest".into()
            }
        }
        "antigravity" => {
            let musl = cfg!(target_env = "musl")
                || Path::new("/lib/libc.musl-x86_64.so.1").exists()
                || Path::new("/lib/libc.musl-aarch64.so.1").exists();
            let Some(url) =
                antigravity_release_source(std::env::consts::OS, std::env::consts::ARCH, musl)
            else {
                return unavailable(
                    UnsupportedInstallation,
                    "No release manifest for this platform",
                    None,
                );
            };
            url
        }
        "devin" => {
            let distribution = if let Some(root) = path.parent().and_then(Path::parent) {
                tokio::fs::read_to_string(root.join("distribution"))
                    .await
                    .unwrap_or_default()
            } else {
                String::new()
            };
            let Some(url) = devin_release_source(distribution.trim()) else {
                return unavailable(
                    UnsupportedInstallation,
                    "Devin update checks require a standalone installation marker",
                    None,
                );
            };
            url.into()
        }
        "muse" => "https://api.meta.ai/muse-code/channels/muse-stable".into(),
        "pi" => "https://pi.dev/api/latest-version".into(),
        "bottega" => "https://registry.npmjs.org/@botiverse/bottega/latest".into(),
        _ => return unavailable(UnsupportedInstallation, "No release source", None),
    };
    match fetch(&url).await {
        Ok(body) => project_release(id, installed, &body, &url),
        Err(c) => c,
    }
}
