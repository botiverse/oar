use super::*;
use std::io::{BufRead, IsTerminal, Read};
use tokio::sync::oneshot;
struct Terminal {
    json: bool,
    cancel: CancellationToken,
}

#[cfg(unix)]
struct Echo(nix::sys::termios::Termios);
#[cfg(unix)]
impl Echo {
    fn hide() -> Result<Self> {
        use nix::sys::termios::{LocalFlags, SetArg, tcgetattr, tcsetattr};
        let original = tcgetattr(io::stdin()).map_err(io::Error::from)?;
        let mut hidden = original.clone();
        hidden
            .local_flags
            .remove(LocalFlags::ECHO | LocalFlags::ECHONL);
        tcsetattr(io::stdin(), SetArg::TCSANOW, &hidden).map_err(io::Error::from)?;
        Ok(Self(original))
    }
}
#[cfg(unix)]
impl Drop for Echo {
    fn drop(&mut self) {
        use nix::sys::termios::{SetArg, tcsetattr};
        let _ = tcsetattr(io::stdin(), SetArg::TCSANOW, &self.0);
    }
}
fn input_line(hidden: bool) -> Result<String> {
    #[cfg(windows)]
    if hidden {
        return Ok(rpassword::read_password()?);
    }
    let _ = hidden;
    let mut answer = String::new();
    let n = io::stdin().lock().take(65537).read_line(&mut answer)?;
    if n == 0 || n > 65536 {
        return Err(Error::invalid("login input ended or exceeded the limit"));
    }
    Ok(answer.trim_end_matches(['\n', '\r']).into())
}
fn prompt_text(p: &ProviderLoginPrompt) -> String {
    match p {
        ProviderLoginPrompt::Select { message, options } => {
            let mut parts = vec![message.clone()];
            for (n, c) in options.iter().enumerate() {
                let note = c
                    .description
                    .as_ref()
                    .map(|d| format!(" - {d}"))
                    .unwrap_or_default();
                parts.push(format!("  {}. {}{note}", n + 1, c.label))
            }
            parts.push("Choose a number: ".into());
            parts.join("\n")
        }
        ProviderLoginPrompt::Text {
            message,
            placeholder,
        }
        | ProviderLoginPrompt::Secret {
            message,
            placeholder,
        }
        | ProviderLoginPrompt::ManualCode {
            message,
            placeholder,
        } => {
            let hint = placeholder
                .as_ref()
                .map(|s| format!(" ({s})"))
                .unwrap_or_default();
            format!("{message}{hint}: ")
        }
    }
}
#[async_trait::async_trait]
impl ProviderLoginInteraction for Terminal {
    fn signal(&self) -> Option<CancellationToken> {
        Some(self.cancel.clone())
    }
    async fn on_event(&self, event: ProviderLoginEvent) -> Result<()> {
        if self.json {
            return emit(&json!({"event":event}), false);
        }
        match event {
            ProviderLoginEvent::AuthUrl { url, instructions } => line(&format!(
                "{}\n  {url}",
                instructions
                    .as_deref()
                    .unwrap_or("Open this URL to sign in:")
            )),
            ProviderLoginEvent::DeviceCode {
                verification_uri,
                user_code,
                expires_in_seconds,
                ..
            } => {
                let hint = expires_in_seconds
                    .map(|s| format!(" (expires in {s} s)"))
                    .unwrap_or_default();
                line(&format!(
                    "Open {verification_uri} and enter this code{hint}:\n  {user_code}"
                ))
            }
            ProviderLoginEvent::Info { message } => line(&message),
        }
    }
    async fn prompt(&self, p: ProviderLoginPrompt) -> Result<String> {
        let hidden = matches!(
            p,
            ProviderLoginPrompt::Secret { .. } | ProviderLoginPrompt::ManualCode { .. }
        );
        let tty = io::stdin().is_terminal();
        #[cfg(unix)]
        let _restore = if tty && hidden {
            Some(Echo::hide()?)
        } else {
            None
        };
        if self.json {
            emit(&json!({"prompt":p}), false)?
        } else {
            output(&prompt_text(&p))?
        }
        // A blocked terminal or pipe must not keep the async runtime alive
        // after cancellation, timeout or a browser callback.
        let (tx, rx) = oneshot::channel();
        std::thread::Builder::new()
            .name("oar-login-input".into())
            .spawn(move || {
                let _ = tx.send(input_line(tty && hidden));
            })?;
        let typed = tokio::select! {biased;_=self.cancel.cancelled()=>return Err(Error::Cancelled),r=rx=>r.map_err(|_|Error::Cancelled)??};
        if !self.json && (hidden || !tty) {
            line("")?
        }
        if let ProviderLoginPrompt::Select { options, .. } = p {
            let answer = typed.trim();
            return Ok(answer
                .parse::<usize>()
                .ok()
                .and_then(|i| i.checked_sub(1))
                .and_then(|i| options.get(i))
                .map(|o| o.id.clone())
                .unwrap_or_else(|| answer.into()));
        }
        Ok(typed)
    }
}
fn label(v: &Value) -> String {
    let who = v["email"]
        .as_str()
        .map(|email| format!(" as {email}"))
        .unwrap_or_default();
    let mut notes = ["method", "plan"]
        .iter()
        .filter_map(|k| v[k].as_str().map(String::from))
        .collect::<Vec<_>>();
    if let Some(t) = v["expiresAt"].as_str() {
        notes.push(format!("expires {t}"))
    }
    if notes.is_empty() {
        who
    } else {
        format!("{who} ({})", notes.join(", "))
    }
}
pub(super) fn render(report: &Value, action: &str) -> String {
    let id = s(report, "runtimeId");
    let value = &report[if action == "status" {
        "status"
    } else {
        "result"
    }];
    let verdict = if let Some(message) = report["error"].as_str() {
        format!("error: {message}")
    } else if let Some(reason) = report["unsupported"].as_str() {
        reason.into()
    } else if report["installation"].is_object() {
        format!("not available ({})", kind(&report["installation"]))
    } else {
        match kind(value) {
            "logged_in" => format!("logged in{}", label(&value["account"])),
            "logged_out" => "logged out".into(),
            "unknown" => format!("status unknown{}", suffix(value, "detail")),
            "cancelled" => "login cancelled".into(),
            k @ ("failed" | "unsupported") => format!(
                "{action} {k}: {}{}",
                s(value, "reason"),
                suffix(value, "detail")
            ),
            _ => format!("no {action}"),
        }
    };
    format!("{id}\t{verdict}")
}
async fn call(runtime: &Runtime, output: &Output, action: &str) -> Result<Value> {
    let id = &runtime.id;
    if !runtime.supports("installation") {
        return Ok(
            json!({"runtimeId":id,"unsupported":format!("{id} exposes no installation probe")}),
        );
    }
    let ins = runtime.installation().await?;
    if !ins.is_available() {
        return Ok(json!({"runtimeId":id,"installation":ins}));
    }
    if !runtime.supports(action) {
        return Ok(
            json!({"runtimeId":id,"unsupported":format!("{id} has no {action} oar can drive")}),
        );
    }
    let query = QueryOptions {
        timeout: output.timeout,
        ..Default::default()
    };
    let result = if action == "login" {
        let ui = Terminal {
            cancel: shutdown_signal(),
            json: output.json,
        };
        json!(runtime.login(&ins, &ui, &query.into()).await?)
    } else {
        json!(runtime.logout(&ins, &query).await?)
    };
    Ok(json!({"runtimeId":id,"result":result}))
}
async fn change(runtime: &Runtime, options: Output, action: &str) -> Result<u8> {
    let r = call(runtime, &options, action)
        .await
        .unwrap_or_else(|e| json!({"runtimeId":runtime.id,"error":e.to_string()}));
    if options.json {
        emit(&json!({"result":r}), false)?
    } else {
        line(&render(&r, action))?
    }
    Ok(match (action, kind(&r["result"])) {
        ("login", "logged_in") | ("logout", "logged_out") => 0,
        ("login", "cancelled") => 130,
        _ => 1,
    })
}
pub(super) async fn login(runtime: &Runtime, options: Output) -> Result<u8> {
    change(runtime, options, "login").await
}
pub(super) async fn logout(runtime: &Runtime, options: Output) -> Result<u8> {
    change(runtime, options, "logout").await
}
