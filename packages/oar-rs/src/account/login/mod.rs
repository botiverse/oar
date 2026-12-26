use super::*;
use LoginFailureReason as Failure;
use parking_lot::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
mod rpc;
pub(super) mod terminal;
pub use rpc::project_codex_account;
pub use terminal::claude_sign_in_url;

fn failed(reason: Failure, detail: impl Into<String>) -> LoginResult {
    LoginResult::Failed {
        reason,
        detail: Some(detail.into()),
    }
}
fn process_failed() -> LoginResult {
    failed(
        Failure::ProcessFailed,
        "The native login ended without confirmation",
    )
}
fn rejected() -> LoginResult {
    failed(Failure::Rejected, "The runtime rejected this login")
}
fn interaction_failed() -> LoginResult {
    failed(
        Failure::InteractionFailed,
        "Could not present the sign-in instructions or collect a response",
    )
}
fn unverified() -> LoginResult {
    failed(
        Failure::NotLoggedIn,
        "The runtime did not confirm an active login",
    )
}
fn success() -> LoginResult {
    LoginResult::LoggedIn { account: None }
}
fn confirm(status: AuthStatus, require_verified: bool) -> LoginResult {
    match status {
        AuthStatus::LoggedIn { account, .. } => LoginResult::LoggedIn { account },
        AuthStatus::Unknown { .. } if !require_verified => success(),
        _ => unverified(),
    }
}
fn url_event(url: String, instructions: Option<String>) -> ProviderLoginEvent {
    ProviderLoginEvent::AuthUrl { url, instructions }
}
fn device(url: String, code: String) -> ProviderLoginEvent {
    ProviderLoginEvent::DeviceCode {
        verification_uri: url,
        user_code: code,
        interval_seconds: None,
        expires_in_seconds: None,
    }
}
fn browser_noop(q: &QueryOptions) -> String {
    if cfg!(windows) {
        env_value(&q.env, "SystemRoot")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
            .join("System32/hostname.exe")
            .to_string_lossy()
            .into_owned()
    } else {
        "true".to_owned()
    }
}
struct Flow<'a> {
    r: &'a Runtime,
    ins: &'a Installation,
    q: &'a QueryOptions,
    open_browser: bool,
    region: Option<&'a str>,
    ui: &'a dyn ProviderLoginInteraction,
    ui_signal: CancellationToken,
    stored: AtomicBool,
    muse: Mutex<Option<Arc<Wire>>>,
    cancel: CancellationToken,
}
impl Flow<'_> {
    fn id(&self) -> &str {
        self.r.id.as_str()
    }
    fn stored(&self) {
        self.stored.store(true, Ordering::Release)
    }
    fn cancelled(&self) -> bool {
        self.cancel.is_cancelled()
            || self.ui_signal.is_cancelled()
            || self
                .q
                .signal
                .as_ref()
                .is_some_and(CancellationToken::is_cancelled)
    }
    async fn event(&self, event: ProviderLoginEvent) -> std::result::Result<(), Box<LoginResult>> {
        if self.cancelled() {
            return Err(Box::new(LoginResult::Cancelled));
        }
        let url = match &event {
            ProviderLoginEvent::AuthUrl { url, .. } => Some(url),
            ProviderLoginEvent::DeviceCode {
                verification_uri, ..
            } => Some(verification_uri),
            _ => None,
        };
        if let Some(url) = url
            && (url.chars().any(char::is_control)
                || !url::Url::parse(url).is_ok_and(|v| {
                    matches!(v.scheme(), "https" | "http")
                        && v.username().is_empty()
                        && v.password().is_none()
                        && v.has_host()
                }))
        {
            return Err(Box::new(process_failed()));
        }
        let shown = self.ui.on_event(event).await;
        // A handler may cancel synchronously, even when it also returns an
        // error. The outer select cannot observe that until the next poll.
        if self.cancelled() {
            return Err(Box::new(LoginResult::Cancelled));
        }
        shown.map_err(|_| Box::new(interaction_failed()))
    }
    async fn verify(&self, require_verified: bool) -> Result<LoginResult> {
        let check = QueryOptions {
            timeout: Some(Duration::from_secs(20)),
            ..self.q.clone()
        };
        Ok(confirm(
            self.r.auth_status(self.ins, &check).await?,
            require_verified,
        ))
    }
    async fn backend(&self, b: &dyn RuntimeBackend) -> Result<LoginResult> {
        let (tx, mut events) = mpsc::unbounded_channel();
        let q = QueryOptions {
            signal: Some(self.cancel.clone()),
            ..self.q.clone()
        };
        let call = b.operation(
            "login",
            &q,
            json!({"installation":self.ins,"openBrowser":self.open_browser}),
            tx,
        );
        tokio::pin!(call);
        let mut done = None;
        loop {
            tokio::select! {
                biased;
                Some(mut event)=events.recv()=>{
                    if event["kind"]=="url"{event["kind"]="auth_url".into()}
                    if let Err(result)=self.event(serde_json::from_value(event)?).await{return Ok(*result)}
                }
                reply=&mut call,if done.is_none()=>{done=Some(reply?);events.close();}
                else=>break
            }
        }
        let mut result = done.ok_or_else(|| Error::protocol("missing login response"))?;
        if result["reason"] == "timeout" {
            result["reason"] = "timed_out".into()
        }
        Ok(serde_json::from_value(result)?)
    }
    async fn drive(&self) -> Result<LoginResult> {
        if let Some(b) = &self.r.backend {
            return self.backend(&**b).await;
        }
        if let Some((reason, detail)) = account_target(self.id(), self.ins, true) {
            return Ok(LoginResult::Unsupported {
                reason,
                detail: Some(detail),
            });
        }
        if self.id() == "devin" && configured(self.q, "WINDSURF_API_KEY") {
            return Ok(failed(Failure::Rejected, DEVIN_OVERRIDE));
        }
        match self.id() {
            "codex" | "muse" => self.device_login().await,
            "codebuddy" => self.codebuddy().await,
            "factory" => self.factory().await,
            "cursor" => Ok(LoginResult::Unsupported {
                reason: LoginUnsupportedReason::UnsupportedInstallation,
                detail: Some("Cursor requires a host-provided SDK".into()),
            }),
            _ => self.terminal_login().await,
        }
    }
}
impl Runtime {
    /// Start a provider's own login flow. The caller receives only public
    /// challenges and explicit prompts. Cancelling drops in-flight prompts.
    pub async fn login(
        &self,
        ins: &Installation,
        ui: &dyn ProviderLoginInteraction,
        options: &LoginOptions,
    ) -> Result<LoginResult> {
        if !self.supports("login") {
            return Err(Error::unsupported(
                "login",
                "this runtime does not support account login",
            ));
        }
        let q = &options.query;
        let seconds = match self.id.as_str() {
            "codex" | "muse" => 960,
            "cursor" | "codebuddy" | "qoder" => 300,
            "devin" => 600,
            _ => 900,
        };
        let signal = ui.signal().unwrap_or_default();
        if q.signal
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
            || signal.is_cancelled()
        {
            return Ok(LoginResult::Cancelled);
        }
        let flow = Flow {
            r: self,
            ins,
            q,
            open_browser: options.open_browser.unwrap_or(true),
            region: options.region.as_deref(),
            ui,
            ui_signal: signal.clone(),
            stored: AtomicBool::new(false),
            muse: Mutex::default(),
            cancel: CancellationToken::new(),
        };
        let mut started = false;
        let attempt = flow.drive();
        tokio::pin!(attempt);
        let result=q.run("login",seconds,async{
            started=true;
            tokio::select!{biased;_=signal.cancelled()=>Err(Error::Cancelled),result=&mut attempt=>result}
        }).await;
        let stopped = matches!(
            result,
            Err(Error::Cancelled | Error::Timeout(_))
                | Ok(LoginResult::Cancelled)
                | Ok(LoginResult::Failed {
                    reason: Failure::InteractionFailed,
                    ..
                })
        );
        if stopped {
            flow.cancel.cancel();
            if started
                && self.backend.is_some()
                && matches!(result, Err(Error::Timeout(_) | Error::Cancelled))
            {
                // The SDK may need to acknowledge cancellation, or finish a
                // credential write that has already started.
                if let Ok(Ok(r @ LoginResult::LoggedIn { .. })) =
                    tokio::time::timeout(Duration::from_secs(2), &mut attempt).await
                {
                    return Ok(r);
                }
            }
            let muse = flow.muse.lock().take();
            if let Some(w) = muse {
                let _ = w
                    .request(
                        "account/loginCancel",
                        json!({}),
                        false,
                        None,
                        Duration::from_secs(2),
                    )
                    .await;
                w.stop();
            }
            if flow.stored.load(Ordering::Acquire) {
                return Ok(success());
            }
        }
        match result {
            Ok(v) => Ok(v),
            Err(Error::Cancelled) => Ok(LoginResult::Cancelled),
            Err(Error::Timeout(_)) => Ok(failed(
                Failure::TimedOut,
                "The login did not finish before its deadline",
            )),
            Err(e @ (Error::Invalid(_) | Error::UnsupportedOption { .. })) => Err(e),
            Err(_) => Ok(process_failed()),
        }
    }
}
