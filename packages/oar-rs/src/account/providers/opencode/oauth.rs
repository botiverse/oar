use super::*;
use url::Url;
pub fn loopback_redirect(input: &str) -> Option<String> {
    let url = Url::parse(input).ok()?;
    for name in ["redirect_uri", "redirect"] {
        if let Some((_, v)) = url.query_pairs().find(|(k, _)| k == name)
            && let Ok(target) = Url::parse(&v)
            && let Some(host @ ("127.0.0.1" | "localhost" | "[::1]")) = target.host_str()
        {
            return Some(
                target
                    .port()
                    .map_or_else(|| host.into(), |p| format!("{host}:{p}")),
            );
        }
    }
    None
}
async fn choose<'a>(
    v: &'a Value,
    ui: &dyn ProviderLoginInteraction,
    signal: &CancellationToken,
) -> Result<&'a Value> {
    let methods = list(&v["methods"])
        .iter()
        .filter(|m| m["type"] == "oauth" && valid(m))
        .collect::<Vec<_>>();
    match methods.as_slice() {
        [] => Err(fail(
            Kind::MethodUnavailable,
            "No OAuth method for this integration",
        )),
        [only] => Ok(only),
        _ => {
            let options = methods
                .iter()
                .map(|m| {
                    let id = key(m, "id").to_string();
                    let label = trimmed(m, "label").unwrap_or_else(|| id.clone());
                    ProviderChoice {
                        id,
                        label,
                        description: None,
                    }
                })
                .collect();
            let name = trimmed(v, "name").unwrap_or_else(|| key(v, "id").to_string());
            let answer = form::ask(
                ui,
                ProviderLoginPrompt::Select {
                    message: format!("Sign in to {name}"),
                    options,
                },
                signal,
            )
            .await?;
            methods
                .into_iter()
                .find(|m| m["id"] == answer)
                .ok_or_else(|| fail(Kind::MethodUnavailable, "unknown OAuth method"))
        }
    }
}
impl Lease {
    pub(super) async fn oauth(
        &self,
        id: &str,
        v: &Value,
        ui: &dyn ProviderLoginInteraction,
        signal: &CancellationToken,
    ) -> Result<()> {
        let method = choose(v, ui, signal).await?;
        let answers = form::answers(ui, method, signal).await?;
        if signal.is_cancelled() {
            return Err(Error::Cancelled);
        }
        let mut params = json!({"methodID":method["id"]});
        if answers.as_object().is_some_and(|v| !v.is_empty()) {
            params["answer"] = answers
        }
        let root = format!("{}/connect/oauth", path(id)?);
        let start = self.api(Method::POST, &root, Some(&params)).await?;
        let data = &start["data"];
        let attempt = key(data, "attemptID");
        provider_id(attempt)?;
        let target = format!("{root}/{}", segment(attempt));
        let wait = self.wait_attempt(ui, signal, &target, data);
        let result = tokio::select! {
            biased;
            _=signal.cancelled()=>Err(Error::Cancelled),
            _=sleep(self.options.login_timeout)=>Err(fail(Kind::TimedOut,"OpenCode sign-in timed out")),
            r=wait=>r
        };
        if result.is_err() {
            let s = &self.server;
            let _ = tokio::time::timeout(
                Duration::from_secs(2),
                s.call(Method::DELETE, &target, None),
            )
            .await;
        }
        result
    }
    async fn wait_attempt(
        &self,
        ui: &dyn ProviderLoginInteraction,
        signal: &CancellationToken,
        path: &str,
        data: &Value,
    ) -> Result<()> {
        let url = key(data, "url");
        if !Url::parse(url).is_ok_and(|u| {
            matches!(u.scheme(), "https" | "http")
                && u.username().is_empty()
                && u.password().is_none()
        }) || url.chars().any(char::is_control)
        {
            return Err(fail(
                Kind::Rejected,
                "OpenCode did not provide a valid sign-in URL",
            ));
        }
        let takes_code = data["mode"] == "code" || data["paste"] == true;
        if !takes_code
            && self.options.loopback == LoopbackPolicy::Refuse
            && loopback_redirect(url).is_some()
        {
            return Err(fail(
                Kind::LoopbackRequired,
                "This sign-in requires a browser on the OpenCode host",
            ));
        }
        let instructions = trimmed(data, "instructions");
        let pattern = regex::Regex::new(r"(?i)\benter code:\s*(\S+)\s*$").unwrap();
        let event = if let Some(code) = instructions.as_deref().and_then(|s| pattern.captures(s)) {
            let times = &data["time"];
            let expiry = times["expires"]
                .as_u64()
                .zip(times["created"].as_u64())
                .map(|(a, b)| a.saturating_sub(b).saturating_add(500) / 1000);
            ProviderLoginEvent::DeviceCode {
                verification_uri: url.into(),
                user_code: code[1].into(),
                expires_in_seconds: expiry,
                interval_seconds: None,
            }
        } else {
            ProviderLoginEvent::AuthUrl {
                url: url.into(),
                instructions: instructions.clone(),
            }
        };
        let shown = ui.on_event(event).await;
        if signal.is_cancelled() {
            return Err(Error::Cancelled);
        }
        shown.map_err(|_| Error::protocol("Could not present the authorization URL"))?;
        let paste = async {
            let message = instructions.unwrap_or_else(|| "Paste the authorization code".into());
            let code = form::ask(
                ui,
                ProviderLoginPrompt::ManualCode {
                    message,
                    placeholder: None,
                },
                signal,
            )
            .await?;
            self.api(
                Method::POST,
                &format!("{path}/complete"),
                Some(&json!({"code":code.trim()})),
            )
            .await?;
            Ok::<(), Error>(())
        };
        tokio::pin!(paste);
        let poll = async {
            loop {
                let reply = self.api(Method::GET, path, None).await?;
                if !reply["data"].is_object() {
                    return Err(fail(Kind::Rejected, "OpenCode lost the sign-in attempt"));
                }
                match key(&reply["data"], "status") {
                    "complete" => return Ok(()),
                    "failed" => {
                        return Err(fail(
                            Kind::Rejected,
                            "OpenCode rejected the sign-in attempt",
                        ));
                    }
                    "expired" => return Err(fail(Kind::Expired, "OpenCode authorization expired")),
                    _ => sleep(self.options.status_poll).await,
                }
            }
        };
        tokio::pin!(poll);
        tokio::select! {
            answer=&mut poll=>answer,
            answer=&mut paste,if takes_code=>{answer?;poll.await}
        }
    }
}
