use super::*;
pub fn project_codex_account(result: &Value) -> Option<LoginAccount> {
    let raw = &result["account"];
    raw.as_object()?;
    let method = trimmed(raw, "type");
    let (credential, metering) = match method.as_deref() {
        Some("chatgpt") => (Some(Credential::Account), Some(Metering::Plan)),
        Some("apiKey") => (Some(Credential::ApiKey), None),
        _ => (None, None),
    };
    Some(LoginAccount {
        method,
        credential,
        metering,
        email: trimmed(raw, "email"),
        plan: trimmed(raw, "planType"),
        ..Default::default()
    })
}
impl Flow<'_> {
    pub(super) async fn device_login(&self) -> Result<LoginResult> {
        let codex = self.id() == "codex";
        let mut opts = WireOptions::new(if codex { Codec::Codex } else { Codec::Rpc });
        let (tx, mut rx) = mpsc::channel(64);
        let completion = if codex {
            "account/login/completed"
        } else {
            "account/loginCompleted"
        };
        opts.notice = Some(Arc::new(move |name, v| {
            if name == completion {
                let _ = tx.try_send(v.clone());
            }
        }));
        let mut launch = query_launch(self.ins, self.q)?;
        launch = if codex {
            launch.args(["app-server", "--listen", "stdio://"])
        } else {
            launch.args(["serve", "--provider", "meta", "--disable-sandbox"])
        };
        let w = Wire::open(launch, opts)?;
        let (method, ty) = if codex {
            w.call("initialize",json!({"clientInfo":{"name":"oar","version":"0.0.0"},"capabilities":{"experimentalApi":true}})).await?;
            w.notify("initialized", json!({})).await?;
            ("account/login/start", "chatgptDeviceCode")
        } else {
            runtimes::muse::initialize(&w, "oar_login", json!({"experimentalApi":true})).await?;
            ("account/loginStart", "deviceCode")
        };
        let start = match w.call(method, json!({"type":ty})).await {
            Ok(v) => v,
            Err(e) if !e.native.is_null() => return Ok(rejected()),
            Err(_) => return Ok(process_failed()),
        };
        if !codex {
            *self.muse.lock() = Some(w.clone())
        }
        let login_id = trimmed(&start, "loginId");
        let url = trimmed(&start, "verificationUrl");
        let code = trimmed(&start, "userCode");
        if codex && (login_id.is_none() || url.is_none() || code.is_none()) {
            return Ok(process_failed());
        }
        let ours = |v: &Value| !codex || v["loginId"].is_null() || text(v, "loginId") == login_id;
        let early = if codex {
            std::iter::from_fn(|| rx.try_recv().ok()).find(ours)
        } else {
            None
        };
        let done = if let Some(v) = early {
            v
        } else {
            if let Some(url) = url {
                let event = if let Some(code) = code {
                    device(url, code)
                } else {
                    url_event(url, None)
                };
                if let Err(r) = self.event(event).await {
                    return Ok(*r);
                }
                if codex {
                    let message = "Device code sign-in must be enabled in your ChatGPT security settings. Your workspace administrator may need to enable it.";
                    let info = ProviderLoginEvent::Info {
                        message: message.into(),
                    };
                    if let Err(result) = self.event(info).await {
                        return Ok(*result);
                    }
                }
            }
            loop {
                tokio::select! {
                    biased;
                    Some(v)=rx.recv()=>if ours(&v){break v},
                    _=w.exited()=>return Ok(process_failed())
                }
            }
        };
        self.muse.lock().take();
        let outcome = key(&done, "outcome");
        if (codex && done["success"] != true) || (!codex && outcome != "granted") {
            return Ok(if outcome == "cancelled" {
                LoginResult::Cancelled
            } else if codex || matches!(outcome, "denied" | "expired") {
                rejected()
            } else {
                process_failed()
            });
        }
        self.stored();
        let result = match w
            .request(
                "account/read",
                json!({}),
                false,
                None,
                Duration::from_secs(20),
            )
            .await
        {
            Err(_) => success(),
            Ok(v) if !codex => confirm(project_muse_account_state(&v, self.q).await, false),
            Ok(v) => match project_codex_account(&v) {
                Some(mut a) => {
                    status::codex_account_id(&mut a, self.q).await;
                    LoginResult::LoggedIn {
                        account: (a != LoginAccount::default()).then_some(a),
                    }
                }
                None => unverified(),
            },
        };
        let _ = w.close().await;
        Ok(result)
    }
    pub(super) async fn factory(&self) -> Result<LoginResult> {
        let mut opts = WireOptions::new(Codec::Rpc);
        let (tx, mut rx) = mpsc::channel(4);
        opts.asynchronous = Some(Arc::new(move |method, p| {
            let tx = tx.clone();
            Box::pin(async move {
                if method != "elicitation/create" || p["mode"] != "url" {
                    return None;
                }
                let event = url_event(text(&p, "url")?, text(&p, "message"));
                let (send, receive) = tokio::sync::oneshot::channel::<bool>();
                tx.send((event, send)).await.ok()?;
                let action = if receive.await.unwrap_or(false) {
                    "accept"
                } else {
                    "decline"
                };
                Some(json!({"result":{"action":action}}))
            })
        }));
        let w = Wire::open(status::acp_auth_launch("factory", self.ins, self.q)?, opts)?;
        let init = w.call("initialize", status::acp_init(true)).await?;
        if !list(&init["authMethods"])
            .iter()
            .any(|m| m["id"] == "device-pairing")
        {
            return Ok(process_failed());
        }
        let call = w.request(
            "authenticate",
            json!({"methodId":"device-pairing"}),
            false,
            None,
            Duration::from_secs(2160000),
        );
        tokio::pin!(call);
        loop {
            tokio::select! {
                Some((event,reply))=rx.recv()=>{
                    let sent=self.event(event).await;let _=reply.send(sent.is_ok());
                    if let Err(r)=sent{return Ok(*r)}
                }
                answer=&mut call=>{
                    if let Err(e)=answer{return Ok(if e.native.is_null(){process_failed()}else{rejected()})}
                    break
                }
            }
        }
        self.stored();
        let result = match w
            .call("auth/status", json!({}))
            .await
            .map(|v| project_factory_auth_status(&v))
        {
            Ok(AuthStatus::Unknown {
                configured: Some(_),
                ..
            }) => unverified(),
            Ok(status) => confirm(status, false),
            Err(_) => success(),
        };
        let _ = w.close().await;
        Ok(result)
    }
    pub(super) async fn codebuddy(&self) -> Result<LoginResult> {
        let mut opts = WireOptions::new(Codec::Stream);
        let (tx, mut rx) = mpsc::channel(32);
        opts.stream_callback = Some(Arc::new(move |method, v| {
            if matches!(method, "auth_url_callback" | "auth_result_callback") {
                let _ = tx.try_send(v.clone());
            }
        }));
        let mut launch = query_launch(self.ins, self.q)?.args([
            "--print",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
        ]);
        let _browser = if self.open_browser {
            None
        } else {
            terminal::suppress(self.id(), &mut launch, self.q)?
        };
        let w = Wire::open(launch, opts)?;
        w.call("initialize", json!({})).await?;
        let call = w.request(
            "authenticate",
            json!({}),
            false,
            None,
            Duration::from_secs(2160000),
        );
        tokio::pin!(call);
        let mut signed = false;
        let mut failure = None;
        loop {
            tokio::select! {
                biased;
                Some(v)=rx.recv()=>{
                    if let Some(url)=text(&v["authState"],"authUrl")
                        &&let Err(r)=self.event(url_event(url,Some("Open this URL to sign in to CodeBuddy.".into()))).await{return Ok(*r)}
                    if v["subtype"]=="auth_result_callback"{
                        if v["success"]==true{signed=true;self.stored()}
                        else if v["error"].is_object(){failure=Some(codebuddy_failure(&v["error"]))}
                    }
                }
                result=&mut call=>{
                    if let Ok(r)=result{
                        let answer=&r["response"]["response"];
                        signed|=answer["success"]==true;
                        if failure.is_none(){failure=Some(codebuddy_failure(&answer["error"]))}
                    }
                    break
                }
            }
        }
        w.stop();
        w.exited().await;
        if !signed {
            return Ok(failure.unwrap_or_else(process_failed));
        }
        self.stored();
        self.verify(false).await
    }
}
fn codebuddy_failure(e: &Value) -> LoginResult {
    match key(e, "type") {
        "cancelled" => LoginResult::Cancelled,
        "timeout" => failed(Failure::TimedOut, "CodeBuddy login timed out"),
        _ => process_failed(),
    }
}
