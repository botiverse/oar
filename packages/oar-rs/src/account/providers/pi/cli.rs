use super::*;
use crate::process::terminal::{Dialogue, Read, script, strip_escapes};
use url::Url;
pub const PI_ULTRA_PROVIDER: &str = "google-ai-ultra";
const TITLE: &str = "Google AI Ultra plan";
const SAVED: &str = "Google AI Ultra plan connected. Credentials saved to ";
const FINISHING: &str = "Finishing sign-in...";

/// OAuth for Google AI Ultra is offered by the official CLI only.
pub struct PiCliProviderAuth {
    query: QueryOptions,
    command: Option<PathBuf>,
}
pub fn create_pi_cli_provider_auth(ins: &Installation, q: &QueryOptions) -> PiCliProviderAuth {
    let supported = cfg!(any(target_os = "linux", target_os = "macos"))
        && stable(ins.version(), (1, 9, 0))
        && ["/bin/script", "/usr/bin/script"]
            .iter()
            .any(|p| Path::new(p).is_file());
    let command = ins
        .command()
        .ok()
        .filter(|p| supported && !p.as_os_str().is_empty())
        .map(PathBuf::from);
    PiCliProviderAuth {
        query: q.clone(),
        command,
    }
}
impl PiCliProviderAuth {
    fn launch(&self, id: &str) -> Result<Launch> {
        let command = self
            .command
            .as_ref()
            .filter(|_| id == PI_ULTRA_PROVIDER)
            .ok_or_else(|| {
                Error::unsupported(
                    "providerId",
                    "Unsupported Pi CLI login provider or installation",
                )
            })?;
        Ok(Launch::new(command)
            .cwd(&self.query.cwd)
            .env(&environment(&self.query.env)?)
            .args(["auth"]))
    }
    pub fn login_providers(&self) -> Vec<LoginProvider> {
        if self.command.is_none() {
            return vec![];
        }
        vec![LoginProvider {
            provider_id: PI_ULTRA_PROVIDER.into(),
            name: TITLE.into(),
            methods: vec![LoginProviderMethod::Oauth {
                name: TITLE.into(),
                subscription: Some(true),
                login_label: Some("Sign in with Google (AI Ultra)".into()),
            }],
        }]
    }
    pub async fn status(&self, id: &str) -> Result<ProviderAuthStatus> {
        let launch = self
            .launch(id)?
            .args(["check", "--provider", id, "--json", "--no-refresh"]);
        let out = self
            .query
            .run(
                "Pi sign-in status",
                30,
                launch.capture(self.query.timeout.unwrap_or(Duration::from_secs(30)), None),
            )
            .await?;
        let v = json_body(&out.stdout);
        if v["provider"] == id {
            let mut status = ProviderAuthStatus {
                provider_id: id.into(),
                ..Default::default()
            };
            if out.success && v["status"] == "ready" && v["authType"] == "oauth" {
                status.configured = true;
                status.method = Some(ProviderLoginMethod::Oauth);
                status.subscription = Some(true);
                return Ok(status);
            }
            if out.code == Some(1)
                && v["status"] == "not_ready"
                && v["reason"] == "credentials_not_configured"
            {
                return Ok(status);
            }
        }
        Err(Error::protocol("Pi could not check the local sign-in"))
    }
    pub async fn logout(&self, id: &str) -> Result<()> {
        let launch = self.launch(id)?.args(["logout", id]);
        let out = self
            .query
            .run(
                "Pi sign-out",
                30,
                launch.capture(self.query.timeout.unwrap_or(Duration::from_secs(30)), None),
            )
            .await?;
        if out.success {
            Ok(())
        } else {
            Err(Error::protocol("Pi could not sign out"))
        }
    }
    pub async fn login(
        &self,
        id: &str,
        method: ProviderLoginMethod,
        ui: &dyn ProviderLoginInteraction,
    ) -> Result<ProviderAuthStatus> {
        if method != ProviderLoginMethod::Oauth {
            return Err(Error::unsupported(
                "method",
                "Pi CLI sign-in requires OAuth",
            ));
        }
        let mut launch = self.launch(id)?.args(["login", id, "--no-browser"]);
        script(&mut launch, 4096, 40, true)?;
        let signal = ui.signal().unwrap_or_default();
        self.query
            .run("Pi sign-in", 600, async {
                if signal.is_cancelled() {
                    return Err(Error::Cancelled);
                }
                let mut term = Dialogue::open(&launch)?;
                let result = interact(&mut term, ui, &signal).await;
                term.close().await;
                result
            })
            .await?;
        let status = self.status(id).await?;
        if !status.configured {
            return Err(Error::protocol("Pi did not save the sign-in"));
        }
        Ok(status)
    }
}
struct Challenge {
    url: String,
    message: String,
    notice: String,
    state: String,
    redirect: String,
}
fn field(u: &Url, k: &str) -> Option<String> {
    u.query_pairs()
        .find(|(name, _)| name == k)
        .map(|(_, v)| v.into_owned())
        .filter(|s| !s.is_empty())
}
fn failure() -> Error {
    Error::protocol("Pi sign-in failed")
}
impl Challenge {
    fn parse(output: &str) -> Result<Option<Self>> {
        static PATTERN: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(concat!(
            r"(?:^|\n)Open this URL to sign in:\n  (https://accounts\.google\.com/o/oauth2/v2/auth\?\S+)\n",
            r"(Requests on the Google AI Ultra plan [^\n]+\n  Unpaid Services terms: https://ai\.google\.dev/gemini-api/terms#unpaid-services)\n",
            r"(Continue with Google [^\n]+:) \((http://127\.0\.0\.1:\d+/oauth2callback)\): "
        )).unwrap()
        });
        let content = strip_escapes(output).replace('\r', "");
        let Some(parts) = PATTERN.captures(&content) else {
            return Ok(None);
        };
        let parsed = Url::parse(&parts[1]).map_err(|_| failure())?;
        let redirect = field(&parsed, "redirect_uri")
            .filter(|v| v == &parts[4])
            .ok_or_else(failure)?;
        let state = field(&parsed, "state").ok_or_else(failure)?;
        Ok(Some(Self {
            url: parts[1].into(),
            notice: parts[2].into(),
            message: parts[3].into(),
            state,
            redirect,
        }))
    }
    async fn answer(
        self,
        ui: &dyn ProviderLoginInteraction,
        signal: &CancellationToken,
    ) -> Result<zeroize::Zeroizing<String>> {
        for event in [
            ProviderLoginEvent::AuthUrl {
                url: self.url,
                instructions: None,
            },
            ProviderLoginEvent::Info {
                message: self.notice,
            },
        ] {
            if signal.is_cancelled() {
                return Err(Error::Cancelled);
            }
            let shown = ui.on_event(event).await;
            if signal.is_cancelled() {
                return Err(Error::Cancelled);
            }
            shown.map_err(|_| failure())?;
        }
        if signal.is_cancelled() {
            return Err(Error::Cancelled);
        }
        let answer = scoped_prompt(
            ui,
            ProviderLoginPrompt::ManualCode {
                message: self.message,
                placeholder: None,
            },
        )
        .await
        .map(zeroize::Zeroizing::new);
        if signal.is_cancelled() {
            return Err(Error::Cancelled);
        }
        let mut value = answer.map_err(|_| failure())?;
        if value.len() > 8192
            || !value.bytes().all(|b| b.is_ascii_graphic())
            || !value.starts_with(&format!("{}?", self.redirect))
        {
            return Err(failure());
        }
        let u = Url::parse(&value).map_err(|_| failure())?;
        if field(&u, "state").as_ref() != Some(&self.state)
            || field(&u, "code").is_none()
            || u.query_pairs().any(|(k, _)| k == "error")
        {
            return Err(failure());
        }
        value.push('\r');
        Ok(value)
    }
}
async fn interact(
    term: &mut Dialogue,
    ui: &dyn ProviderLoginInteraction,
    signal: &CancellationToken,
) -> Result<()> {
    let mut buffer = zeroize::Zeroizing::new(String::new());
    let mut pending: Option<BoxFuture<'_, Result<zeroize::Zeroizing<String>>>> = None;
    let (mut asked, mut saved) = (false, false);
    loop {
        tokio::select! {
            biased;
            _=signal.cancelled()=>return if saved{Ok(())}else{Err(Error::Cancelled)},
            answer=async{pending.as_mut().unwrap().await},if pending.is_some()=>{
                pending=None;
                term.write(answer?.as_bytes()).await.map_err(|_|failure())?;
            }
            chunk=term.read()=>match chunk?{
                Read::Exit(_)=>return if saved{Ok(())}else{Err(failure())},
                Read::Chunk{bytes,..}=>{
                    buffer.push_str(&String::from_utf8_lossy(&bytes));
                    if !asked{
                        if buffer.len()>32768{return Err(failure())}
                        let Some(c)=Challenge::parse(&buffer)?else{continue};
                        asked=true;
                        pending=Some(Box::pin(c.answer(ui,signal)));
                    }
                    if buffer.contains(SAVED){saved=true}
                    if saved||buffer.contains(FINISHING){pending=None}
                    if buffer.len()>128{let mut i=buffer.len()-128;while !buffer.is_char_boundary(i){i+=1}buffer.drain(..i);}
                }
            }
        }
    }
}
