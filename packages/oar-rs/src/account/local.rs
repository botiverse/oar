//! Presence-only inspection. Never run credential helpers or open a keyring.
use super::*;
use indexmap::IndexSet;
use regex::Regex;
use std::collections::HashMap;
use std::sync::LazyLock;
fn dotenv(raw: &str, vibe: bool) -> HashMap<String, String> {
    static LINE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$").unwrap()
    });
    raw.lines()
        .filter_map(|l| {
            let c = LINE.captures(l)?;
            let name = c[1].to_owned();
            let raw = c[2].trim();
            let value = if let Some(quote) = raw
                .chars()
                .next()
                .filter(|c| matches!(*c, '\'' | '"' | '\x60'))
                && raw.ends_with(quote)
                && raw.len() > 1
            {
                &raw[1..raw.len() - 1]
            } else if vibe {
                raw
            } else {
                raw.split('#').next()?.trim()
            };
            Some((name, value.to_owned()))
        })
        .collect()
}
pub fn parse_vibe_provider_key_variables(config: &str) -> Vec<String> {
    static ENTRY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?m)^[ \t]*api_key_env_var[ \t]*=[ \t]*["']([A-Za-z_][A-Za-z0-9_]*)["'][ \t]*(?:#.*)?\r?$"#).unwrap()
    });
    ENTRY
        .captures_iter(config)
        .map(|c| c[1].to_string())
        .collect::<IndexSet<_>>()
        .into_iter()
        .collect()
}
pub fn vibe_uses_credential_command(config: &str) -> bool {
    config
        .lines()
        .filter_map(|l| {
            l.trim()
                .strip_prefix("credential_command")?
                .trim_start()
                .strip_prefix('=')?
                .trim_start()
                .strip_prefix('[')
        })
        .any(|v| !v.trim().starts_with(']'))
}
async fn vibe(q: &QueryOptions, source: &str) -> Result<AuthStatus> {
    let home = dir(q, "VIBE_HOME", ".vibe")?;
    let label = if configured(q, "VIBE_HOME") {
        "$VIBE_HOME"
    } else {
        "~/.vibe"
    };
    let config = file(home.join("config.toml")).await?.unwrap_or_default();
    let local = dotenv(&file(home.join(".env")).await?.unwrap_or_default(), true);
    let mut variables = IndexSet::from(["MISTRAL_API_KEY".to_owned()]);
    variables.extend(parse_vibe_provider_key_variables(&config));
    let mut found = vec![];
    for k in variables {
        if env_value(&q.env, &k).is_some_and(|v| !v.to_string_lossy().trim().is_empty()) {
            found.push(format!("environment: {k}"))
        } else if local.get(&k).is_some_and(|v| !v.trim().is_empty()) {
            found.push(format!("{label}/.env {k}"))
        }
    }
    if vibe_uses_credential_command(&config) {
        found.push(format!("{label}/config.toml credential_command"))
    }
    Ok(AuthStatus::unknown(source,"Vibe exposes no ACP status query. Configured credentials have not been validated. The OS keyring was not read.").with_sources(found))
}
fn jsonc(s: &str) -> Result<Value> {
    let mut chars = s.trim_start_matches('\u{feff}').chars().peekable();
    let mut out = String::new();
    let mut quoted = false;
    let mut escaped = false;
    while let Some(c) = chars.next() {
        if quoted {
            if escaped {
                escaped = false
            } else if c == '\\' {
                escaped = true
            } else if c == '"' {
                quoted = false
            }
        } else if c == '"' {
            quoted = true
        } else if c == '/' && chars.peek() == Some(&'/') {
            for x in chars.by_ref() {
                if x == '\n' {
                    break;
                }
            }
            out.push('\n');
            continue;
        } else if c == '/' && chars.peek() == Some(&'*') {
            chars.next();
            let mut end = false;
            while let Some(x) = chars.next() {
                if x == '*' && chars.peek() == Some(&'/') {
                    chars.next();
                    end = true;
                    break;
                }
            }
            if !end {
                return Err(Error::protocol("unfinished settings comment"));
            }
            out.push(' ');
            continue;
        }
        out.push(c)
    }
    let v: Value = serde_json::from_str(&out)?;
    if !v.is_object()
        || v.get("$version")
            .is_some_and(|n| !matches!(n.as_u64(), Some(1..=4)))
    {
        return Err(Error::protocol("unrecognized Qwen settings version"));
    }
    Ok(v)
}
async fn is_file(path: &Path) -> Result<bool> {
    match tokio::fs::metadata(path).await {
        Ok(m) => Ok(m.is_file()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}
async fn qwen(q: &QueryOptions, source: &str) -> Result<AuthStatus> {
    let home = home(&q.env)?;
    let config = |s: &str| {
        if s.is_empty() {
            home.join(".qwen")
        } else if s == "~" {
            home.clone()
        } else if s.starts_with("~/") || s.starts_with("~\\") {
            home.join(&s[2..])
        } else {
            PathBuf::from(s)
        }
    };
    let initial = env_value(&q.env, "QWEN_HOME");
    let mut base = config(&initial.clone().unwrap_or_default().to_string_lossy());
    if initial.is_none() {
        for path in [base.join(".env"), home.join(".env")] {
            if let Some(s) = file(path).await?
                && let Some(v) = dotenv(&s, false).get("QWEN_HOME").filter(|s| !s.is_empty())
            {
                base = config(v);
                break;
            }
        }
    }
    let system = env_value(&q.env, "QWEN_CODE_SYSTEM_SETTINGS_PATH")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(if cfg!(target_os = "macos") {
                "/Library/Application Support/QwenCode/settings.json"
            } else if cfg!(windows) {
                r"C:\ProgramData\qwen-code\settings.json"
            } else {
                "/etc/qwen-code/settings.json"
            })
        });
    let defaults = env_value(&q.env, "QWEN_CODE_SYSTEM_DEFAULTS_PATH")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| system.with_file_name("system-defaults.json"));
    let mut keys: IndexSet<String> = [
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "BAILIAN_CODING_PLAN_API_KEY",
        "BAILIAN_TOKEN_PLAN_API_KEY",
        "OPENROUTER_API_KEY",
        "REQUESTY_API_KEY",
        "DASHSCOPE_API_KEY",
        "QWENCLOUD_API_KEY",
        "QWENCLOUD_TOKEN_PLAN_API_KEY",
        "MOONSHOT_API_KEY",
        "IDEALAB_API_KEY",
        "MODELSCOPE_API_KEY",
        "MINIMAX_API_KEY",
        "ZAI_API_KEY",
        "DEEPSEEK_API_KEY",
        "XAI_API_KEY",
    ]
    .into_iter()
    .map(String::from)
    .collect();
    let mut found = IndexSet::new();
    let mut local = HashMap::<String, String>::new();
    for (label, path) in [
        ("system defaults", defaults),
        ("user settings", base.join("settings.json")),
        ("system settings", system),
    ] {
        let Some(body) = file(path).await? else {
            continue;
        };
        let v = jsonc(&body)?;
        let auth = &v["security"]["auth"];
        let kind = auth["selectedType"]
            .as_str()
            .or(v["selectedAuthType"].as_str())
            .unwrap_or("");
        let known = matches!(
            kind,
            "openai" | "openai-responses" | "anthropic" | "gemini" | "vertex-ai" | "qwen-oauth"
        );
        let suffix = if known {
            format!(" ({kind})")
        } else {
            String::new()
        };
        if !key(auth, "apiKey").is_empty() {
            found.insert(format!("{label}: security.auth.apiKey{suffix}"));
        }
        if matches!(kind, "vertex-ai" | "qwen-oauth") {
            found.insert(format!("{label}: selectedType{suffix}, cached or external credentials have not been validated"));
        } else if !known && !kind.is_empty() {
            found.insert(format!("{label}: unrecognized selectedType"));
        }
        if auth["useExternal"] == true || v["useExternalAuth"] == true {
            found.insert(format!("{label}: external authentication configured"));
        }
        if let Some(map) = v["env"].as_object() {
            for (k, val) in map {
                if let Some(s) = val.as_str().filter(|s| !s.is_empty()) {
                    local.insert(k.clone(), s.into());
                }
            }
        }
        for row in v["modelProviders"]
            .as_object()
            .into_iter()
            .flat_map(|v| v.values())
            .flat_map(list)
        {
            if let Some(k) = first_string(row, &["envKey"]) {
                keys.insert(k);
            }
        }
    }
    for path in [
        home.join(".env"),
        home.join(".qwen/.env"),
        base.join(".env"),
    ] {
        if let Some(s) = file(path).await? {
            local.extend(dotenv(&s, false).into_iter().filter(|(_, v)| !v.is_empty()))
        }
    }
    let safe = Regex::new(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$").unwrap();
    for k in keys {
        let label = if safe.is_match(&k) {
            &k
        } else {
            "custom modelProviders envKey"
        };
        if configured(q, &k) {
            found.insert(format!("environment: {label}"));
        } else if local.contains_key(&k) {
            found.insert(format!("user .env or settings.env: {label}"));
        }
    }
    let value = |name: &str| {
        env_value(&q.env, name)
            .filter(|s| !s.is_empty())
            .or_else(|| local.get(name).map(Into::into))
    };
    if let Some(p) = value("GOOGLE_APPLICATION_CREDENTIALS") {
        let state = if is_file(Path::new(&p)).await? {
            "exists"
        } else {
            "not found"
        };
        found.insert(format!(
            "GOOGLE_APPLICATION_CREDENTIALS file {state}, contents and validity not read"
        ));
    }
    if value("QWEN_OAUTH").is_some() {
        found.insert("QWEN_OAUTH requests legacy OAuth".into());
    }
    if value("GOOGLE_CLOUD_PROJECT").is_some() {
        found.insert("GOOGLE_CLOUD_PROJECT: Vertex ADC may use external credentials".into());
    }
    let config = if cfg!(windows) {
        dir(q, "APPDATA", ".config")?
    } else {
        home.join(".config")
    };
    if is_file(&config.join("gcloud/application_default_credentials.json")).await? {
        found.insert("Vertex ADC file exists, contents and validity not read".into());
    }
    if is_file(&base.join("oauth_creds.json")).await? {
        found.insert("legacy Qwen OAuth credential file exists".into());
    }
    if found.is_empty() {
        return Ok(AuthStatus::LoggedOut {
            source: source.into(),
            detail: Some(
                "No user or system credential was found. Project settings may supply credentials."
                    .into(),
            ),
            last_account: None,
        });
    }
    Ok(AuthStatus::unknown(
        source,
        "Configured sources have not been validated. Project settings may supply credentials.",
    )
    .with_sources(found.into_iter().collect()))
}
pub(super) async fn inspect(id: &str, q: &QueryOptions, source: &str) -> Result<AuthStatus> {
    if id == "vibe" {
        vibe(q, source).await
    } else {
        qwen(q, source).await
    }
}
