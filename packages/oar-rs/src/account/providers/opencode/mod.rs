//! An isolated, password-protected OpenCode 2 server. Every request stays
//! on the loopback endpoint announced by the child process.
use super::*;
use crate::runtimes::{
    opencode::{Server, release},
    segment,
};
use reqwest::Method;
mod pool;
use OpencodeProviderAuthErrorKind as Kind;
use pool::{Lease, Pool};
use tokio::time::sleep;
mod form;
mod oauth;
pub use oauth::loopback_redirect;

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoopbackPolicy {
    #[default]
    Allow,
    Refuse,
}
#[derive(Clone)]
pub struct OpencodeProviderAuthOptions {
    pub query: QueryOptions,
    pub login_timeout: Duration,
    pub idle: Duration,
    pub status_poll: Duration,
    pub loopback: LoopbackPolicy,
}
impl Default for OpencodeProviderAuthOptions {
    fn default() -> Self {
        Self {
            query: QueryOptions::default(),
            login_timeout: Duration::from_secs(600),
            idle: Duration::from_secs(5),
            status_poll: Duration::from_secs(1),
            loopback: LoopbackPolicy::Allow,
        }
    }
}
pub struct OpencodeProviderAuth {
    installation: Installation,
    options: OpencodeProviderAuthOptions,
    pool: Arc<Pool>,
    registry: Vec<LoginProvider>,
}
fn fail(kind: Kind, message: impl Into<String>) -> Error {
    OpencodeProviderAuthError {
        kind,
        message: message.into(),
        status: None,
    }
    .into()
}
fn reject(message: &str, status: u16) -> Error {
    OpencodeProviderAuthError {
        kind: Kind::Rejected,
        message: format!("OpenCode {message} (HTTP {status})"),
        status: Some(status),
    }
    .into()
}
fn auth_failed() -> Error {
    OpencodeProviderAuthError {
        kind: Kind::AuthenticationFailed,
        message: "OpenCode refused the process-local server password".into(),
        status: Some(401),
    }
    .into()
}
fn map_error(e: Error, kind: Kind) -> Error {
    match e {
        Error::Cancelled | Error::OpencodeProviderAuth(_) | Error::Invalid(_) => e,
        Error::Timeout(_) => fail(Kind::TimedOut, "OpenCode operation timed out"),
        _ if kind == Kind::StartupFailed => fail(kind, "OpenCode could not start a local server"),
        _ => fail(kind, "OpenCode's local server did not answer"),
    }
}
fn path(id: &str) -> Result<String> {
    provider_id(id)?;
    Ok(format!("/api/integration/{}", segment(id)))
}
fn valid(v: &Value) -> bool {
    let id = key(v, "id");
    !id.is_empty() && provider_id(id).is_ok()
}
fn connections(v: &Value) -> Vec<String> {
    list(&v["connections"])
        .iter()
        .filter(|r| r["type"] == "credential" && valid(r))
        .filter_map(|r| text(r, "id"))
        .collect()
}
fn status(id: &str, v: &Value) -> ProviderAuthStatus {
    let mut state = ProviderAuthStatus {
        provider_id: id.into(),
        ..Default::default()
    };
    let rows = list(&v["connections"]);
    if let Some(c) = rows.iter().find(|r| r["type"] == "credential" && valid(r)) {
        state.configured = true;
        state.method = match key(c, "method") {
            "key" => Some(ProviderLoginMethod::ApiKey),
            "oauth" => Some(ProviderLoginMethod::Oauth),
            _ => None,
        };
        state.label = trimmed(c, "label")
    } else if let Some(name) = rows
        .iter()
        .filter(|r| r["type"] == "env")
        .find_map(|r| trimmed(r, "name"))
    {
        state.configured = true;
        state.method = Some(ProviderLoginMethod::ApiKey);
        state.label = Some(name)
    }
    state
}
fn entry(v: &Value) -> Option<LoginProvider> {
    if !valid(v) {
        return None;
    }
    let provider_id = text(v, "id")?;
    let name = trimmed(v, "name").unwrap_or_else(|| provider_id.clone());
    let mut methods = vec![];
    let mut keys = vec![];
    for m in list(&v["methods"]) {
        match key(m, "type") {
            "oauth" if valid(m) => methods.push(LoginProviderMethod::Oauth {
                name: trimmed(m, "label").unwrap_or_else(|| key(m, "id").into()),
                subscription: None,
                login_label: None,
            }),
            "key" => keys.push(LoginProviderMethod::ApiKey {
                name: trimmed(m, "label").unwrap_or_else(|| format!("{name} API key")),
                ambient: None,
            }),
            "env" => {
                let names = list(&m["names"])
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>();
                if !names.is_empty() {
                    keys.push(LoginProviderMethod::ApiKey {
                        name: names.join(", "),
                        ambient: Some(true),
                    })
                }
            }
            _ => {}
        }
    }
    methods.extend(keys);
    (!methods.is_empty()).then_some(LoginProvider {
        provider_id,
        name,
        methods,
    })
}
fn key_method(v: &Value) -> Result<&Value> {
    list(&v["methods"])
        .iter()
        .find(|m| m["type"] == "key")
        .ok_or_else(|| {
            fail(
                Kind::MethodUnavailable,
                "OpenCode does not offer an API-key prompt for this integration",
            )
        })
}
impl Lease {
    async fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<(u16, Value)> {
        let result = tokio::select! {
            biased;
            _=self.cancelled.cancelled()=>return Err(fail(Kind::ServerFailed,"OpenCode server was closed")),
            result=self.options.query.run("OpenCode API",30,self.server.call(method,path,body))=>result.map_err(|e|map_error(e,Kind::ServerFailed))?,
        };
        if result.0 == 401 {
            return Err(auth_failed());
        }
        Ok(result)
    }
    async fn api(&self, method: Method, path: &str, body: Option<&Value>) -> Result<Value> {
        let (code, result) = self.request(method, path, body).await?;
        if !(200..300).contains(&code) {
            return Err(reject("refused the request", code));
        }
        Ok(result)
    }
    async fn list(&self) -> Result<Vec<Value>> {
        let result = self.api(Method::GET, "/api/integration", None).await?;
        Ok(list(&result["data"])
            .iter()
            .filter(|r| valid(r))
            .cloned()
            .collect())
    }
    async fn find(&self, id: &str, required: bool) -> Result<Value> {
        let (code, mut result) = self.request(Method::GET, &path(id)?, None).await?;
        if code == 404 && !required {
            return Ok(Value::Null);
        }
        if code == 404 {
            return Err(OpencodeProviderAuthError {
                kind: Kind::UnknownProvider,
                message: "Unknown OpenCode integration".into(),
                status: Some(404),
            }
            .into());
        }
        if code != 200 || result["data"]["id"] != id {
            return Err(reject("could not describe the integration", code));
        }
        Ok(result["data"].take())
    }
    async fn remove(&self, ids: &[String]) -> Result<()> {
        for id in ids {
            provider_id(id)?;
            self.api(
                Method::DELETE,
                &format!("/api/credential/{}", segment(id)),
                None,
            )
            .await?;
        }
        Ok(())
    }
    async fn after(&self, id: &str, before: &Value) -> Result<ProviderAuthStatus> {
        let previous = connections(before);
        let after = self.find(id, true).await?;
        let current = connections(&after);
        if current.iter().any(|id| !previous.contains(id)) {
            let stale = previous
                .into_iter()
                .filter(|id| current.contains(id))
                .collect::<Vec<_>>();
            let _ = self.remove(&stale).await;
        }
        Ok(status(id, &after))
    }
    async fn store_key(&self, id: &str, api_key: &str, answer: Value) -> Result<()> {
        if api_key.trim().is_empty() {
            return Err(Error::invalid("empty API key"));
        }
        let mut params = json!({"key":api_key});
        if answer.as_object().is_some_and(|m| !m.is_empty()) {
            params["answer"] = answer
        }
        self.api(
            Method::POST,
            &format!("{}/connect/key", path(id)?),
            Some(&params),
        )
        .await?;
        Ok(())
    }
}
pub async fn create_opencode_provider_auth(
    ins: &Installation,
    o: &OpencodeProviderAuthOptions,
) -> Result<OpencodeProviderAuth> {
    if ins.command().is_err() {
        return Err(fail(
            Kind::UnsupportedInstallation,
            "OpenCode provider sign-in requires the executable",
        ));
    }
    if !valid_timeout(o.login_timeout, false)
        || !valid_timeout(o.idle, true)
        || !valid_timeout(o.status_poll, false)
    {
        return Err(Error::invalid("Invalid OpenCode provider timeout"));
    }
    let mut options = o.clone();
    options.query.cwd = home(&options.query.env)?;
    if options
        .query
        .run(
            "OpenCode version",
            30,
            release(ins, &options.query.session()),
        )
        .await
        .map_err(|e| map_error(e, Kind::VersionUnsupported))?
        .major
        != 2
    {
        return Err(fail(
            Kind::VersionUnsupported,
            "OpenCode provider sign-in requires version 2",
        ));
    }
    let mut auth = OpencodeProviderAuth {
        installation: ins.clone(),
        options,
        pool: Default::default(),
        registry: vec![],
    };
    auth.registry = auth
        .lease()
        .await?
        .list()
        .await?
        .iter()
        .filter_map(entry)
        .collect();
    Ok(auth)
}
#[async_trait]
impl ProviderAuthFacade for OpencodeProviderAuth {
    fn login_providers(&self) -> Vec<LoginProvider> {
        self.registry.clone()
    }
    async fn list_providers(&self, _resolve: bool) -> Result<Vec<ProviderAuthStatus>> {
        let entries = self.lease().await?.list().await?;
        Ok(entries
            .iter()
            .filter(|r| !connections(r).is_empty())
            .map(|r| status(key(r, "id"), r))
            .collect())
    }
    async fn status(&self, id: &str) -> Result<ProviderAuthStatus> {
        Ok(status(id, &self.lease().await?.find(id, false).await?))
    }
    async fn login(
        &self,
        id: &str,
        method: ProviderLoginMethod,
        ui: &dyn ProviderLoginInteraction,
        _: &ProviderLoginOptions,
    ) -> Result<ProviderAuthStatus> {
        let signal = ui.signal().unwrap_or_default();
        if signal.is_cancelled() {
            return Err(Error::Cancelled);
        }
        let lease = tokio::select! {biased;_=signal.cancelled()=>return Err(Error::Cancelled),v=self.lease()=>v?};
        let closed = lease.cancelled.clone();
        let attempt = async {
            let data = lease.find(id, true).await?;
            match method {
                ProviderLoginMethod::Oauth => lease.oauth(id, &data, ui, &signal).await?,
                ProviderLoginMethod::ApiKey => {
                    let m = key_method(&data)?;
                    let name = trimmed(&data, "name").unwrap_or_else(|| id.into());
                    let message = trimmed(m, "label").unwrap_or_else(|| format!("{name} API key"));
                    let key = zeroize::Zeroizing::new(
                        form::ask(
                            ui,
                            ProviderLoginPrompt::Secret {
                                message,
                                placeholder: None,
                            },
                            &signal,
                        )
                        .await?,
                    );
                    let answer = form::answers(ui, m, &signal).await?;
                    if signal.is_cancelled() {
                        return Err(Error::Cancelled);
                    }
                    lease.store_key(id, &key, answer).await?
                }
            }
            lease.after(id, &data).await
        };
        tokio::select! {
            biased;
            _=closed.cancelled()=>Err(fail(Kind::ServerFailed,"OpenCode server was closed")),
            r=attempt=>r
        }
    }
    async fn set_api_key(&self, id: &str, key: &str) -> Result<()> {
        let lease = self.lease().await?;
        let data = lease.find(id, true).await?;
        if form::requires_answers(key_method(&data)?) {
            return Err(fail(
                Kind::MethodUnavailable,
                "This integration requires additional fields. Use interactive login.",
            ));
        }
        lease.store_key(id, key, json!({})).await?;
        let _ = lease.after(id, &data).await;
        Ok(())
    }
    async fn logout(&self, id: &str) -> Result<()> {
        let lease = self.lease().await?;
        let data = lease.find(id, true).await?;
        lease.remove(&connections(&data)).await
    }
    async fn close(&self) -> Result<()> {
        self.pool.close().await
    }
}
