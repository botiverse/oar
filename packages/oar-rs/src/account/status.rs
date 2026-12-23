use super::*;
#[path = "local.rs"]
mod local;
pub use local::{parse_vibe_provider_key_variables, vibe_uses_credential_command};

fn source(id: &str) -> &'static str {
    match id {
        "claude" => "claude auth status --json",
        "codex" => "codex login status",
        "codebuddy" => "codebuddy stream-json initialize.account",
        "grok" => "grok models",
        "antigravity" => "agy models",
        "qoder" => "qodercli status --output json",
        "devin" => "devin auth status",
        "factory" => "droid exec --output-format acp: auth/status",
        "kimi" => "kimi acp authenticate",
        "muse" => "muse serve account/read",
        "cursor" => "Cursor.auth.status",
        "qwen" => "Qwen user/system credential configuration",
        "vibe" => "Mistral Vibe local credential configuration",
        _ => "",
    }
}
pub fn project_claude_auth_status(stdout: &str) -> AuthStatus {
    let v = json_body(stdout);
    let origin = source("claude");
    match v["loggedIn"].as_bool() {
        None => AuthStatus::unknown(origin, "claude auth status gave no loggedIn field"),
        Some(false) => inactive(origin),
        Some(true) => {
            let method = trimmed(&v, "authMethod");
            let (credential, metering) = match method.as_deref() {
                Some("claude.ai") => (Some(Credential::Account), Some(Metering::Plan)),
                Some("api_key") => (Some(Credential::ApiKey), None),
                _ => (None, None),
            };
            active(
                origin,
                LoginAccount {
                    credential,
                    metering,
                    method,
                    email: trimmed(&v, "email"),
                    plan: trimmed(&v, "subscriptionType"),
                    ..Default::default()
                },
            )
        }
    }
}
pub fn project_codex_login_status(code: Option<i32>, output: &str) -> AuthStatus {
    let origin = source("codex");
    match code {
        Some(0) => {
            let mut a = LoginAccount::default();
            if output.contains("Logged in using ChatGPT") {
                a.method = Some("chatgpt".into());
                a.credential = Some(Credential::Account);
                a.metering = Some(Metering::Plan)
            } else if output.contains("Logged in using an API key")
                || output
                    .lines()
                    .any(|s| s.starts_with("API key configured -"))
            {
                a.method = Some("apiKey".into());
                a.credential = Some(Credential::ApiKey)
            }
            active(origin, a)
        }
        Some(1) if output.lines().any(|s| s.starts_with("Not logged in")) => inactive(origin),
        _ => AuthStatus::unknown(
            origin,
            "Codex login status could not confirm authentication",
        ),
    }
}
pub fn parse_devin_auth_status(output: &str) -> AuthStatus {
    let origin = source("devin");
    if output.lines().any(|l| l.starts_with("Not logged in.")) {
        return inactive(origin);
    }
    if output
        .lines()
        .any(|l| l.starts_with("Failed to load credentials:"))
    {
        return AuthStatus::unknown(origin, "Devin reported unreadable stored credentials");
    }
    let pattern = regex::Regex::new(r"(?m)^Logged in(?:\s+\(via ([^)\r\n]+)\))?\.").unwrap();
    let Some(captures) = pattern.captures(output) else {
        return AuthStatus::unknown(origin, "Devin did not report authentication status");
    };
    if output
        .lines()
        .map(str::trim)
        .any(|l| l.starts_with("Failed to fetch from server:") || l.starts_with("Unavailable:"))
    {
        let lower = output.to_lowercase();
        if lower.contains("authentication required") || lower.contains("invalid api key") {
            return inactive(origin);
        }
        return AuthStatus::unknown(origin, "Stored credentials could not be verified")
            .with_sources(vec!["stored credentials".into()]);
    }
    let mut account = LoginAccount {
        method: captures.get(1).map(|m| m.as_str().trim().into()),
        ..Default::default()
    };
    account.credential = match account.method.as_deref() {
        Some("Devin") => Some(Credential::Account),
        Some("API key") => Some(Credential::ApiKey),
        _ => None,
    };
    let mut section = "";
    for line in output.lines() {
        if !line.starts_with(' ') {
            section = line.trim_end();
            continue;
        }
        let value = |key: &str| {
            line.trim_start()
                .strip_prefix(key)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
        };
        match section {
            "User:" if account.email.is_none() => account.email = value("Email:"),
            "Account:" if account.plan.is_none() => account.plan = value("Plan:"),
            _ => {}
        }
    }
    active(origin, account)
}
pub fn project_factory_auth_status(v: &Value) -> AuthStatus {
    let origin = source("factory");
    match key(v, "state") {
        "unauthenticated" => inactive(origin),
        "authenticated" => {
            let a = list(&v["accounts"])
                .iter()
                .find(|a| a["active"] == true)
                .unwrap_or(&Value::Null);
            if a["label"] == "Factory API key" {
                return AuthStatus::unknown(origin, "Droid reports an unverified API key")
                    .with_sources(vec!["FACTORY_API_KEY".into()]);
            }
            active(
                origin,
                LoginAccount {
                    credential: Some(Credential::Account),
                    email: trimmed(a, "email"),
                    ..Default::default()
                },
            )
        }
        _ => AuthStatus::unknown(origin, "Droid did not report authentication status"),
    }
}
pub async fn read_muse_contributor_mode(o: &QueryOptions) -> Option<bool> {
    if let Some(flag) = env_value(&o.env, "MUSE_CONTRIBUTOR_MODE") {
        match flag.to_string_lossy().trim().to_ascii_lowercase().as_str() {
            "true" | "on" | "1" => return Some(true),
            "false" | "off" | "0" => return Some(false),
            _ => {}
        }
    }
    let root = if cfg!(windows) && !configured(o, "XDG_CONFIG_HOME") {
        dir(o, "APPDATA", ".config")
    } else {
        dir(o, "XDG_CONFIG_HOME", ".config")
    };
    read_json(root.ok()?.join("muse/settings.json"))
        .await
        .ok()??["contributor_mode_enabled"]
        .as_bool()
}
pub async fn project_muse_account_state(v: &Value, o: &QueryOptions) -> AuthStatus {
    let origin = source("muse");
    let Some(state) = trimmed(v, "state") else {
        return AuthStatus::unknown(origin, "Muse returned no account state");
    };
    if state == "loggedOut" {
        return inactive(origin);
    }
    let mut a = LoginAccount::default();
    match state.as_str() {
        "envKey" | "apiKey" => a.credential = Some(Credential::ApiKey),
        "accountLogin" => {
            a.credential = Some(Credential::Account);
            a.training_opt_in = read_muse_contributor_mode(o).await
        }
        _ => {}
    }
    if a.credential.is_some() {
        a.email = trimmed(v, "label").filter(|s| s.contains('@'))
    }
    a.method = Some(state);
    active(origin, a)
}
pub(super) fn acp_init(elicitation: bool) -> Value {
    let mut params = json!({"protocolVersion":1,"clientInfo":{"name":"oar","version":"0.0.0"},"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false}});
    if elicitation {
        params["clientCapabilities"]["elicitation"] = json!({"url":{}})
    }
    params
}
pub(super) fn codebuddy(ins: &Installation, o: &QueryOptions) -> Result<Arc<Wire>> {
    let launch = query_launch(ins, o)?.args([
        "--print",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
    ]);
    Wire::open(launch, WireOptions::new(Codec::Stream))
}
pub(super) fn acp_auth_launch(id: &str, ins: &Installation, o: &QueryOptions) -> Result<Launch> {
    let mut launch = query_launch(ins, o)?;
    if id == "factory" {
        return Ok(launch.args(["exec", "--output-format", "acp"]));
    }
    launch.args.push("acp".into());
    if id == "antigravity"
        && let Some(home) = env_value(&o.env, "GEMINI_HOME").filter(|s| !s.is_empty())
    {
        launch
            .args
            .extend(["--gemini-dir".into(), home.to_string_lossy().into_owned()])
    }
    Ok(launch)
}
async fn inspect(id: &str, ins: &Installation, q: &QueryOptions) -> Result<AuthStatus> {
    let origin = source(id);
    let start = std::time::Instant::now();
    let optional_budget = || {
        q.timeout
            .unwrap_or(Duration::from_secs(30))
            .saturating_sub(start.elapsed() + Duration::from_millis(100))
            .min(Duration::from_secs(5))
    };
    let unknown =
        || AuthStatus::unknown(origin, "The native account query ended without an answer");
    if matches!(id, "qwen" | "vibe") {
        return local::inspect(id, q, origin).await;
    }
    if ins.command().is_err() {
        return Ok(AuthStatus::unknown(
            origin,
            "This operation requires an executable",
        ));
    }
    for (name, k) in [
        ("devin", "WINDSURF_API_KEY"),
        ("codebuddy", "CODEBUDDY_API_KEY"),
    ] {
        if id == name && configured(q, k) {
            return Ok(
                AuthStatus::unknown(origin, format!("The native query cannot verify {k}"))
                    .with_sources(vec![format!("environment: {k}")]),
            );
        }
    }
    match id {
        "codebuddy" => {
            let w = codebuddy(ins, q)?;
            let r = w.call("initialize", json!({})).await?;
            w.close().await?;
            return Ok(match r["response"]["response"].get("account") {
                Some(Value::Null) => inactive(origin),
                Some(Value::Object(_)) => active(origin, LoginAccount::default()),
                _ => unknown(),
            });
        }
        "factory" | "kimi" => {
            let w = Wire::open(acp_auth_launch(id, ins, q)?, WireOptions::new(Codec::Rpc))?;
            let init = w.call("initialize", acp_init(false)).await?;
            let status = if id == "factory" {
                if init["agentCapabilities"]["auth"].get("status").is_none() {
                    unknown()
                } else {
                    project_factory_auth_status(&w.call("auth/status", json!({})).await?)
                }
            } else if list(&init["authMethods"])
                .iter()
                .any(|m| m["id"] == "login")
            {
                match w.call("authenticate", json!({"methodId":"login"})).await {
                    Ok(_) => active(origin, LoginAccount::default()),
                    Err(e) if e.native["code"] == -32000 => inactive(origin),
                    _ => unknown(),
                }
            } else {
                unknown()
            };
            if id == "kimi" {
                w.close_session(true).await?;
            } else {
                w.close().await?;
            }
            return Ok(status);
        }
        "muse" => {
            let w = runtimes::discovery::muse_client(ins, &q.session(), "oar_auth").await?;
            let result = w.call("account/read", json!({})).await?;
            w.close().await?;
            return Ok(project_muse_account_state(&result, q).await);
        }
        _ => {}
    }
    let mut launch = query_launch(ins, q)?;
    let args: &[&str] = match id {
        "codex" => &["login", "status"],
        "claude" => {
            launch.env = runtimes::stream::claude_env(&q.session());
            &["auth", "status", "--json"]
        }
        "grok" => &["models"],
        "antigravity" => {
            let opts = q.session();
            if !runtimes::discovery::default_state(&opts) {
                return Ok(AuthStatus::unknown(
                    origin,
                    "agy models cannot select a separate GEMINI_HOME",
                ));
            }
            let version = runtimes::opencode::version(ins, &opts).await?;
            if !version_at_least(Some(&version), "1.5.0")
                || semver::Version::parse(&version).is_err()
                || version.contains(['-', '+'])
            {
                return Ok(AuthStatus::Unknown {
                    source: Some(origin.into()),
                    code: Some("version_unsupported".into()),
                    required_version: Some("1.5.0".into()),
                    installed_version: extract_semver(&version).map(|v| v.to_string()),
                    configured: None,
                    detail: Some("Antigravity needs a stable agy 1.5.0 or later".into()),
                });
            }
            antigravity_env(&mut launch);
            &["models"]
        }
        "devin" => &["auth", "status"],
        "qoder" => &["status", "--output", "json"],
        _ => return Ok(unknown()),
    };
    let output = launch
        .args(args.iter().copied())
        .capture(q.timeout.unwrap_or(Duration::from_secs(30)), None)
        .await?;
    let whole = format!("{}\n{}", output.stdout, output.stderr);
    Ok(match id {
        "codex" => {
            let mut s = project_codex_login_status(output.code, &whole);
            if let AuthStatus::LoggedIn {
                account: Some(a), ..
            } = &mut s
            {
                codex_account_id(a, q).await
            }
            s
        }
        "claude" if matches!(output.code, Some(0 | 1)) => claude_status(&output.stdout, q).await,
        "grok" if output.success => {
            if whole.contains("You are not authenticated.") {
                let last_account =
                    tokio::time::timeout(optional_budget(), usage::controls::grok_previous(ins, q))
                        .await
                        .ok()
                        .flatten();
                AuthStatus::LoggedOut {
                    source: origin.into(),
                    detail: None,
                    last_account,
                }
            } else if let Some(method) = whole.lines().find_map(|l| {
                l.strip_prefix("You are logged in with ")?
                    .strip_suffix('.')
                    .filter(|s| !s.is_empty() && !s.contains(char::is_whitespace))
            }) {
                active(
                    origin,
                    LoginAccount {
                        method: Some(method.into()),
                        ..Default::default()
                    },
                )
            } else {
                unknown()
            }
        }
        "devin" => parse_devin_auth_status(&output.stdout),
        "qoder" if output.success => match json_body(&output.stdout)["logged_in"].as_bool() {
            Some(true) => active(origin, LoginAccount::default()),
            Some(false) => inactive(origin),
            _ => unknown(),
        },
        "antigravity" if output.success => {
            let email = usage::antigravity::email(q).await;
            let plan = tokio::time::timeout(optional_budget(), usage::antigravity::plan(ins, q))
                .await
                .ok()
                .flatten();
            active(
                origin,
                LoginAccount {
                    email,
                    plan,
                    ..Default::default()
                },
            )
        }
        "antigravity"
            if output.code == Some(1) && whole.to_lowercase().contains("please sign in") =>
        {
            let last_account = usage::antigravity::email(q).await.map(|email| LastAccount {
                email: Some(email),
                display_name: None,
            });
            AuthStatus::LoggedOut {
                source: origin.into(),
                detail: None,
                last_account,
            }
        }
        _ => unknown(),
    })
}
impl Runtime {
    pub fn local_auth_status(&self) -> bool {
        self.backend.as_ref().map_or_else(
            || matches!(self.id.as_str(), "vibe" | "qwen" | "cursor"),
            |b| b.auth_status_local_only(),
        )
    }
    pub async fn auth_status(
        &self,
        ins: &Installation,
        q: &AuthStatusOptions,
    ) -> Result<AuthStatus> {
        if !self.supports("authStatus") {
            return Err(Error::unsupported(
                "authStatus",
                "no runtime account status query",
            ));
        }
        let id = self.id.as_str();
        let seconds = match id {
            "vibe" => 5,
            "qwen" | "codex" | "kimi" | "claude" => 20,
            _ => 30,
        };
        let result = q
            .run("authentication status", seconds, async {
                if let Some(b) = &self.backend {
                    return custom(&**b, "authStatus", q, json!({"installation":ins})).await;
                }
                inspect(id, ins, q).await
            })
            .await;
        match result {
            Ok(s) => Ok(s),
            Err(e @ (Error::Invalid(_) | Error::Cancelled | Error::UnsupportedOption { .. })) => {
                Err(e)
            }
            Err(Error::Timeout(_)) => Ok(AuthStatus::unknown(
                source(id),
                "Authentication status timed out",
            )),
            Err(_) => Ok(AuthStatus::unknown(
                source(id),
                "Authentication status could not be read",
            )),
        }
    }
}

pub(super) async fn claude_status(stdout: &str, q: &QueryOptions) -> AuthStatus {
    let mut status = project_claude_auth_status(stdout);
    let Ok(base) = dir(q, "CLAUDE_CONFIG_DIR", "") else {
        return status;
    };
    let Some(config) = read_json(base.join(".claude.json")).await.ok().flatten() else {
        return status;
    };
    let a = &config["oauthAccount"];
    let email = trimmed(a, "emailAddress");
    match &mut status {
        AuthStatus::LoggedOut { last_account, .. } => {
            let display_name = trimmed(a, "displayName");
            if email.is_some() || display_name.is_some() {
                *last_account = Some(LastAccount {
                    email,
                    display_name,
                })
            }
        }
        AuthStatus::LoggedIn {
            account: Some(account),
            ..
        } if account.method.as_deref() == Some("claude.ai") || account.plan.is_some() => {
            let parsed = json_body(stdout);
            let org = trimmed(&parsed, "orgId").zip(trimmed(a, "organizationUuid"));
            let mail = account.email.as_ref().zip(email.as_ref());
            if (org.is_some() || mail.is_some())
                && !org.is_some_and(|(x, y)| x != y)
                && !mail.is_some_and(|(x, y)| !x.eq_ignore_ascii_case(y))
                && !trimmed(&parsed, "orgName")
                    .zip(trimmed(a, "organizationName"))
                    .is_some_and(|(x, y)| x != y)
            {
                account.account_id = trimmed(a, "accountUuid");
                if let Some(plan) = a["planDisplayName"].as_str().filter(|s| {
                    regex::Regex::new(r"^[\p{L}\p{N}](?:[\p{L}\p{N} .+-]{0,38}[\p{L}\p{N}+])?$")
                        .unwrap()
                        .is_match(s)
                }) {
                    account.plan = Some(plan.into())
                }
            }
        }
        _ => {}
    }
    status
}

/// Attach an optional identity only when the file store and public account
/// claims agree. This metadata is never used to authorize a request.
pub(super) async fn codex_account_id(account: &mut LoginAccount, q: &QueryOptions) {
    if account.method.as_deref() != Some("chatgpt") {
        return;
    }
    let Ok(base) = dir(q, "CODEX_HOME", ".codex") else {
        return;
    };
    let mut configs = vec![base.join("config.toml")];
    let system = if cfg!(windows) {
        env_value(&q.env, "ProgramData").map(|p| PathBuf::from(p).join("OpenAI/Codex"))
    } else {
        Some(PathBuf::from("/etc/codex"))
    };
    if let Some(d) = system {
        configs.extend([d.join("config.toml"), d.join("managed_config.toml")])
    }
    let file_store =
        regex::Regex::new(r#"^cli_auth_credentials_store\s*=\s*(?:"file"|'file')\s*(?:#.*)?$"#)
            .unwrap();
    for path in configs {
        let Ok(raw) = file(path).await else { return };
        let Some(config) = raw else { continue };
        if config.len() > 1024 * 1024 {
            return;
        }
        let mut table = false;
        for line in config
            .lines()
            .map(str::trim)
            .filter(|l| !l.starts_with('#'))
        {
            table |= line.starts_with('[');
            if line.contains("cli_auth_credentials_store") && (table || !file_store.is_match(line))
            {
                return;
            }
        }
    }
    let Ok(Some(raw)) = file(base.join("auth.json")).await else {
        return;
    };
    if raw.len() > 1024 * 1024 {
        return;
    }
    let data = json_body(&raw);
    if data.get("auth_mode").is_some_and(|v| v != "chatgpt") {
        return;
    }
    let tokens = &data["tokens"];
    let Some(id) = trimmed(tokens, "account_id") else {
        return;
    };
    if let Some(jwt) = tokens["id_token"].as_str() {
        use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
        let parts = jwt.split('.').collect::<Vec<_>>();
        if parts.len() != 3 {
            return;
        }
        let Ok(bytes) = URL_SAFE_NO_PAD.decode(parts[1].trim_end_matches('=')) else {
            return;
        };
        let Ok(payload) = serde_json::from_slice::<Value>(&bytes) else {
            return;
        };
        if !payload.is_object()
            || trimmed(
                &payload["https://api.openai.com/auth"],
                "chatgpt_account_id",
            )
            .is_some_and(|v| v != id)
        {
            return;
        }
        if let Some(wanted) = &account.email
            && trimmed(&payload, "email").is_none_or(|v| !v.eq_ignore_ascii_case(wanted))
        {
            return;
        }
    } else if account.email.is_some() {
        return;
    }
    account.account_id = Some(id)
}
