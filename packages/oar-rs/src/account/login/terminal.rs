use super::*;
use crate::process::terminal::{Dialogue, Read, script, strip_escapes};
use regex::Regex;
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};
use url::Url;

pub fn claude_sign_in_url(line: &str) -> Option<String> {
    static CANDIDATE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"\bhttps://[^\s<>"'()\[\]{}]+"#).unwrap());
    static OPAQUE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{44,}(?:&|$)").unwrap());
    CANDIDATE.find_iter(line).find_map(|m| {
        let u = Url::parse(m.as_str()).ok()?;
        if !u.username().is_empty() || u.password().is_some() || u.port().is_some() {
            return None;
        }
        match (u.host_str()?, u.path()) {
            ("claude.ai", "/oauth/authorize") if OPAQUE.is_match(u.query()?) => {
                Some(m.as_str().to_owned())
            }
            ("claude.com", "/cai/oauth/authorize")
            | ("platform.claude.com", "/oauth/authorize") => {
                let fields: HashMap<_, _> = u.query_pairs().collect();
                let get = |k: &str| fields.get(k).map(|s| s.as_ref()).unwrap_or("");
                (get("response_type") == "code"
                    && get("code_challenge_method") == "S256"
                    && get("redirect_uri") == "https://platform.claude.com/oauth/code/callback"
                    && ["client_id", "state", "code_challenge"]
                        .iter()
                        .all(|k| !get(k).is_empty()))
                .then(|| m.as_str().to_owned())
            }
            _ => None,
        }
    })
}
fn devin_sign_in_url(text: &str, q: &QueryOptions) -> Option<String> {
    let raw = Regex::new(r"Visit\s+(https?://\S+)\s+to sign in")
        .unwrap()
        .captures(text)?
        .get(1)?
        .as_str();
    let u = Url::parse(raw).ok()?;
    if !u.username().is_empty()
        || u.password().is_some()
        || u.fragment().is_some()
        || u.scheme() != "https" && u.host_str() != Some("localhost")
    {
        return None;
    }
    let (var, default) = match u.path() {
        "/auth/cli/continue" => ("DEVIN_WEBAPP_URL", "https://app.devin.ai"),
        "/devin/account/login" => ("WINDSURF_WEBSITE_URL", "https://windsurf.com"),
        _ => return None,
    };
    let host = env_value(&q.env, var).unwrap_or_else(|| default.into());
    if u.origin() != Url::parse(&host.to_string_lossy()).ok()?.origin() {
        return None;
    }
    let mut fields = HashMap::new();
    for (k, v) in u.query_pairs() {
        if !matches!(
            k.as_ref(),
            "state"
                | "prompt"
                | "code_challenge"
                | "code_challenge_method"
                | "cli_pkce_marker"
                | "redirect_uri"
                | "response_type"
                | "redirect_parameters_type"
        ) || fields.insert(k, v).is_some()
        {
            return None;
        }
    }
    (fields.get("cli_pkce_marker")? == "1"
        && fields.get("code_challenge_method")? == "S256"
        && fields.contains_key("code_challenge")
        && fields.contains_key("state"))
    .then(|| raw.into())
}
pub(in crate::account) fn suppress(
    id: &str,
    launch: &mut Launch,
    q: &QueryOptions,
) -> Result<Option<tempfile::TempDir>> {
    let unavailable = || Error::unsupported("openBrowser", "browser suppression is unavailable");
    if id == "minimax-code" {
        launch.args.push("--no-browser".into());
        return Ok(None);
    }
    if id == "devin" && cfg!(target_os = "macos") {
        let sandbox = PathBuf::from("/usr/bin/sandbox-exec");
        if !sandbox.is_file() {
            return Err(unavailable());
        }
        let rules = r#"(version 1)(allow default)(deny lsopen)(deny mach-lookup (global-name-prefix "com.apple.coreservices.launchservices") (global-name-prefix "com.apple.lsd"))(deny process-exec (literal "/usr/bin/open") (literal "/usr/bin/osascript"))"#;
        launch.args.splice(
            0..0,
            [
                "-p".to_owned(),
                rules.into(),
                launch.program.to_string_lossy().into_owned(),
            ],
        );
        launch.program = sandbox;
        return Ok(None);
    }
    if cfg!(windows) && matches!(id, "grok" | "antigravity" | "devin") {
        return Err(unavailable());
    }
    if !matches!(id, "antigravity" | "kimi" | "devin") {
        crate::installation::set_env_value(
            &mut launch.env,
            "BROWSER",
            if id == "qoder" {
                "www-browser".into()
            } else {
                browser_noop(q)
            },
        );
        return Ok(None);
    }
    if cfg!(target_os = "linux")
        && id == "devin"
        && std::fs::read_to_string("/proc/sys/kernel/osrelease")
            .unwrap_or_default()
            .to_lowercase()
            .contains("microsoft")
    {
        return Err(unavailable());
    }
    let temp = tempfile::Builder::new().prefix("oar-browser-").tempdir()?;
    let folder = temp.path().canonicalize()?;
    let cwd = q.cwd.canonicalize()?;
    if id == "kimi" && cwd.parent().is_some() && folder.starts_with(&cwd) {
        return Err(unavailable());
    }
    let names: &[&str] = if cfg!(windows) {
        &["powershell.exe"]
    } else if cfg!(target_os = "macos") {
        &["open"]
    } else if id == "devin" {
        &["xdg-open", "gio", "gnome-open", "kde-open", "wslview"]
    } else {
        &["xdg-open"]
    };
    for name in names {
        let path = folder.join(name);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::write(&path, "#!/bin/sh\nexit 0\n")?;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))?;
        }
        #[cfg(windows)]
        std::fs::copy(browser_noop(q), path)?;
    }
    let path = env_value(&q.env, "PATH").unwrap_or_default();
    let paths = std::env::join_paths(
        std::iter::once(folder.clone())
            .chain(std::env::split_paths(&path).filter(|v| !v.as_os_str().is_empty())),
    )
    .map_err(|_| unavailable())?;
    crate::installation::set_env_value(
        &mut launch.env,
        "PATH",
        paths.into_string().map_err(|_| unavailable())?,
    );
    if id == "devin" {
        crate::installation::set_env_value(
            &mut launch.env,
            "BROWSER",
            folder.join(names[0]).to_string_lossy().into_owned(),
        );
    }
    Ok(Some(temp))
}

#[derive(Default)]
struct State {
    buffers: [Vec<u8>; 2],
    urls: HashSet<String>,
    device_url: Option<String>,
    last_code: Option<(String, String)>,
    asked: bool,
    retry: bool,
    received: bool,
    reported: bool,
    existing: bool,
    refused: bool,
    diagnostic: bool,
    screen: String,
}
impl State {
    fn prompt(&mut self, id: &str) -> ProviderLoginPrompt {
        self.asked = true;
        let message = match id {
            "devin" => "Paste the code from the Devin sign-in page",
            "antigravity" => "Paste the authorization code or the full URL of the landing page",
            _ if self.retry => "Paste the full code shown after signing in",
            _ => "Paste the code shown after signing in",
        };
        ProviderLoginPrompt::ManualCode {
            message: message.into(),
            placeholder: (id == "claude").then(|| "code#state".into()),
        }
    }
    async fn observe(
        &mut self,
        flow: &Flow<'_>,
        line: &str,
        stderr: bool,
        complete: bool,
    ) -> std::result::Result<(), Box<LoginResult>> {
        let id = flow.id();
        if line.is_empty() {
            return Ok(());
        }
        self.diagnostic |= stderr || id == "grok" || id == "antigravity";
        let standalone = |s: &str| !s.contains(char::is_whitespace) && s.starts_with("http");
        match id {
            "claude" => {
                if !stderr
                    && complete
                    && self.urls.is_empty()
                    && let Some(url) = claude_sign_in_url(line)
                {
                    self.urls.insert(url.clone());
                    flow.event(url_event(url, None)).await?;
                }
                if !stderr
                    && !self.asked
                    && line.contains("Paste code here if prompted")
                    && line.contains('>')
                {
                    if self.urls.is_empty() {
                        return Err(Box::new(failed(
                            Failure::ProcessFailed,
                            "login_url_missing: Claude requested a code without a recognized sign-in URL",
                        )));
                    }
                    self.retry = true;
                }
                if stderr && complete && line.starts_with("Invalid code") {
                    self.retry = true;
                }
                self.refused |= line.starts_with("Login failed:");
                self.reported |= line.contains("Login successful");
            }
            "devin" => {
                if complete {
                    self.screen.push_str(line);
                    self.screen.push('\n');
                }
                let screen = if complete {
                    self.screen.clone()
                } else {
                    format!("{}{line}", self.screen)
                };
                if screen.len() > 65536 {
                    return Err(Box::new(process_failed()));
                }
                self.existing |= !self.asked && screen.contains("You are already logged in.");
                self.reported |=
                    self.received && screen.contains("Login successful! Credentials stored.");
                if !self.asked && !self.existing && self.urls.is_empty() && screen.contains("Code:")
                {
                    let url = devin_sign_in_url(&screen, flow.q).ok_or_else(process_failed)?;
                    self.urls.insert(url.clone());
                    flow.event(url_event(url, None)).await?;
                    self.retry = true
                }
            }
            _ if !complete => {}
            "antigravity" => {
                if self.urls.is_empty()
                    && line.starts_with("https://accounts.google.com/")
                    && standalone(line)
                {
                    self.urls.insert(line.into());
                    flow.event(url_event(line.into(), None)).await?;
                }
                if !self.asked && line.contains("Then paste the authorization code") {
                    self.retry = true
                }
            }
            "qoder" => {
                self.reported |= line.starts_with("Login successful!")
                    || line.starts_with("Already logged in as ");
                self.refused |= line.starts_with("Login failed:");
                if (line.starts_with("https://") || line.starts_with("http://"))
                    && standalone(line)
                    && self.urls.insert(line.into())
                {
                    flow.event(url_event(
                        line.into(),
                        Some("Open this URL to sign in to Qoder.".into()),
                    ))
                    .await?;
                }
            }
            "grok"
                if self.urls.is_empty()
                    && line.starts_with("https://accounts.x.ai/oauth2/device?")
                    && standalone(line) =>
            {
                if let Ok(url) = Url::parse(line)
                    && let Some((_, code)) = url
                        .query_pairs()
                        .find(|(k, v)| k == "user_code" && !v.is_empty())
                {
                    self.urls.insert(line.into());
                    flow.event(device(line.into(), code.into_owned())).await?;
                }
            }
            "minimax-code" if !stderr => {
                let plain = line
                    .strip_prefix("Already signed in")
                    .or_else(|| line.strip_prefix("Signed in"));
                self.reported |= matches!(
                    plain,
                    Some(" with MiniMax." | " with MiniMax China." | " with MiniMax Global.")
                )
            }
            "kimi" | "minimax-code" if stderr => {
                let (prefix, code) = if id == "kimi" {
                    self.reported |= line.starts_with("Logged in to ") && line.ends_with('.');
                    self.refused |=
                        line.starts_with("Login failed") || line.starts_with("Login cancelled");
                    (
                        "Opening browser for Kimi device login: ",
                        "If the browser did not open, paste the URL above and enter code: ",
                    )
                } else {
                    ("Open: ", "Code: ")
                };
                if line.starts_with(prefix.trim_end()) {
                    self.device_url = line
                        .strip_prefix(prefix)
                        .filter(|s| {
                            standalone(s)
                                && ((id == "kimi" && s.starts_with("http://"))
                                    || s.starts_with("https://"))
                                && Url::parse(s).is_ok()
                        })
                        .map(String::from)
                }
                if let Some(code) = line
                    .strip_prefix(code)
                    .filter(|s| !s.is_empty() && !s.contains(char::is_whitespace))
                    && let Some(url) = self.device_url.clone()
                {
                    if id == "minimax-code" {
                        self.device_url = None
                    }
                    let pair = (url.clone(), code.to_owned());
                    if self.last_code.as_ref() != Some(&pair) {
                        self.last_code = Some(pair);
                        flow.event(device(url, code.into())).await?
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }
}
impl Flow<'_> {
    pub(super) async fn terminal_login(&self) -> Result<LoginResult> {
        let id = self.id();
        let mut launch = query_launch(self.ins, self.q)?;
        match id {
            "claude" => {
                launch.env = runtimes::stream::claude_env(&self.q.session());
                launch = launch.args(["auth", "login"]);
            }
            "antigravity" => {
                launch = status::acp_auth_launch(id, self.ins, self.q)?;
                launch.args.insert(1, "--login".into());
                antigravity_env(&mut launch);
            }
            "devin" => launch = launch.args(["auth", "login", "--force-manual-token-flow"]),
            "grok" => launch = launch.args(["login", "--device-auth"]),
            "kimi" | "minimax-code" | "qoder" => launch = launch.args(["login"]),
            _ => return Err(Error::unsupported("login", "no native login protocol")),
        }
        let _temp = if self.open_browser {
            None
        } else {
            match suppress(id, &mut launch, self.q) {
                Ok(tmp) => tmp,
                Err(_) => {
                    return Ok(LoginResult::Unsupported {
                        reason: LoginUnsupportedReason::BrowserSuppressionUnavailable,
                        detail: Some(format!(
                            "Cannot prevent {id} from opening a browser on this host"
                        )),
                    });
                }
            }
        };
        if let Some(region) = self.region {
            if !matches!(
                (id, region),
                ("kimi", "mainland-cn" | "global") | ("minimax-code", "cn" | "global")
            ) {
                return Err(Error::invalid("invalid region for this runtime"));
            }
            launch = launch.args(["--region", region])
        }
        if id == "devin" && script(&mut launch, 240, 32, true).is_err() {
            return Ok(LoginResult::Unsupported {
                reason: LoginUnsupportedReason::UnsupportedInstallation,
                detail: Some("Devin requires the script terminal on macOS or Linux".into()),
            });
        }
        let mut io = Dialogue::open(&launch)?;
        let mut state = State::default();
        let outcome = self.drive_terminal(&mut io, &mut state).await;
        io.close().await;
        let code = match outcome? {
            Ok(exit) => exit,
            Err(result) => return Ok(result),
        };
        if state.existing {
            return self.verify(true).await;
        }
        if state.reported || matches!(id, "antigravity" | "grok" | "claude") && code == Some(0) {
            if id == "minimax-code" {
                return Ok(success());
            }
            if state.reported || id != "claude" {
                self.stored()
            }
            let login = self.verify(id == "claude" && !state.reported).await?;
            if id == "grok" && matches!(login, LoginResult::LoggedIn { .. }) {
                return Ok(success());
            }
            return Ok(login);
        }
        Ok(
            if state.refused
                || state.diagnostic
                    && ((matches!(id, "claude" | "antigravity") && code == Some(1)) || id == "grok")
                || id == "devin" && state.received
            {
                rejected()
            } else {
                process_failed()
            },
        )
    }
    async fn drive_terminal(
        &self,
        io: &mut Dialogue,
        state: &mut State,
    ) -> Result<std::result::Result<Option<i32>, LoginResult>> {
        use futures_util::future::BoxFuture;
        let mut prompt: Option<BoxFuture<'_, Result<String>>> = None;
        let id = self.id();
        loop {
            if state.reported && matches!(id, "claude" | "devin") || state.existing {
                return Ok(Ok(Some(0)));
            }
            if prompt.is_none() && state.retry {
                if self.cancelled() {
                    return Err(Error::Cancelled);
                }
                state.retry = state.asked;
                let question = state.prompt(id);
                state.retry = false;
                prompt = Some(Box::pin(scoped_prompt(self.ui, question)));
            }
            tokio::select! {
                message=io.read()=>{
                    let (stderr,bytes)=match message?{
                        Read::Chunk{stderr,bytes}=>(stderr,bytes),
                        Read::Exit(code)=>{
                            for i in 0..2{
                                let line=strip_escapes(&String::from_utf8_lossy(&state.buffers[i]));
                                if let Err(r)=state.observe(self,line.trim(),i==1,true).await{return Ok(Err(*r))}
                            }
                            return Ok(Ok(code))
                        }
                    };
                    let index=usize::from(stderr);
                    state.buffers[index].extend(bytes);
                    if state.buffers[index].len()>256*1024{return Ok(Err(process_failed()))}
                    let buffer=std::mem::take(&mut state.buffers[index]);
                    for part in buffer.split_inclusive(|b|*b==b'\n'){
                        let complete=part.ends_with(b"\n");
                        if !complete{state.buffers[index].extend_from_slice(part)}
                        let raw=String::from_utf8_lossy(part);
                        if id=="devin"&&raw.contains("\x1b[6n"){io.write(b"\x1b[1;1R").await?;}
                        let line=strip_escapes(&raw);
                        if let Err(r)=state.observe(self,line.trim(),stderr,complete).await{return Ok(Err(*r))}
                    }
                }
                response=async{prompt.as_mut().unwrap().await},if prompt.is_some()=>{
                    prompt=None;
                    if self.cancelled() { return Err(Error::Cancelled); }
                    let Ok(response)=response else{return Ok(Err(interaction_failed()))};
                    let code=if id=="claude"{response.split_whitespace().collect::<String>()}else{response.trim().into()};
                    if id=="devin"&&(!(1..=4096).contains(&code.len())||!code.bytes().all(|b|b.is_ascii_graphic())){return Ok(Err(rejected()))}
                    if code.is_empty(){state.retry=true;continue}
                    if code.chars().any(char::is_control)||code.len()>65536{return Ok(Err(rejected()))}
                    let end=if id=="devin"{'\r'}else{'\n'};
                    io.write(format!("{code}{end}").as_bytes()).await?;state.received=true;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codebuddy_disables_the_browser_even_with_mixed_case_overrides() {
        let q = QueryOptions::default()
            .env("Browser", "caller")
            .unset("browser");
        let mut launch = Launch::new("codebuddy").env(&q.env);
        suppress("codebuddy", &mut launch, &q).unwrap();
        assert_eq!(launch.env["BROWSER"], Some(browser_noop(&q)));
        for other in ["Browser", "browser"] {
            assert_eq!(launch.env.contains_key(other), !cfg!(windows));
        }
    }

    #[test]
    fn browser_shim_precedes_the_callers_path() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().display().to_string();
        let key = if cfg!(windows) { "Path" } else { "PATH" };
        let mut q = QueryOptions::new(dir.path()).env(key, &home);
        if !cfg!(windows) {
            q = q.env("Path", "unrelated");
        }
        let mut launch = Launch::new("kimi").env(&q.env);
        let temp = suppress("kimi", &mut launch, &q).unwrap().unwrap();
        let path = env_value(&launch.env, "PATH").unwrap();
        let parts: Vec<_> = std::env::split_paths(&path).collect();
        assert_eq!(
            parts,
            [
                temp.path().canonicalize().unwrap(),
                dir.path().to_path_buf()
            ]
        );
        if cfg!(windows) {
            assert!(!launch.env.contains_key("Path"));
            assert!(parts[0].join("powershell.exe").is_file());
        } else {
            assert_eq!(launch.env["Path"].as_deref(), Some("unrelated"));
        }
    }
}
