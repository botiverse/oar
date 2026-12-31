//! Direct usage requests are kept separate from native account controls.
//! Do not follow redirects, relay headers in errors, or forward credentials
//! through proxies selected by the workspace.
use super::*;
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use reqwest::{
    Client, RequestBuilder,
    header::{AUTHORIZATION, HeaderValue},
};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;
mod factory;
mod kimi;
mod minimax;
pub use factory::project_factory_usage;
pub use kimi::{project_kimi_native_usage, project_kimi_usage};
pub use minimax::{minimax_data_directory, project_minimax_code_usage};

fn setting(q: &QueryOptions, k: &str) -> Option<String> {
    env_value(&q.env, k)
        .and_then(|v| v.into_string().ok())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}
fn unavailable() -> Snapshot {
    Snapshot::Unavailable {
        reason: AccountUsageUnavailableReason::AccessTokenExpired,
        last_account: None,
    }
}
fn unresolved() -> Snapshot {
    Snapshot::unsupported(Unsupported::AuthConfigurationUnavailable)
}
fn validate_env(q: &QueryOptions) -> Result<()> {
    const HOST: &[&str] = &[
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "NODE_EXTRA_CA_CERTS",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "NODE_TLS_REJECT_UNAUTHORIZED",
    ];
    for name in q.env.keys() {
        if HOST
            .iter()
            .any(|s| *s == name || cfg!(windows) && name.eq_ignore_ascii_case(s))
            && env_value(&q.env, name) != std::env::var_os(name)
        {
            return Err(Error::unsupported(
                "env",
                format!("Account usage runs on the host and cannot override {name}"),
            ));
        }
    }
    Ok(())
}
fn client() -> Result<Client> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| Error::protocol("Failed to create an account HTTP client"))
}
fn request(client: &Client, base: &str, path: &str, credential: &str) -> Result<RequestBuilder> {
    let url = url::Url::parse(&format!("{}{path}", base.trim_end_matches('/')))
        .map_err(|_| Error::invalid("invalid account API URL"))?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || url.scheme() == "http" && local)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.query().is_some()
    {
        return Err(Error::invalid(
            "Account API requires HTTPS or local loopback HTTP without credentials, fragments or queries",
        ));
    }
    let mut value = HeaderValue::from_str(&format!("Bearer {credential}"))
        .map_err(|_| Error::protocol("invalid account header"))?;
    value.set_sensitive(true);
    Ok(client
        .get(url)
        .header(AUTHORIZATION, value)
        .header("Accept", "application/json"))
}
enum Reply {
    Data(Value),
    State(Snapshot),
}
async fn send(request: RequestBuilder) -> Result<Reply> {
    use futures_util::StreamExt;
    let response = request
        .send()
        .await
        .map_err(|_| Error::protocol("Account API request failed"))?;
    match response.status().as_u16() {
        401 | 403 => return Ok(Reply::State(Snapshot::reauth(Reauth::CredentialsRejected))),
        404 => {
            return Ok(Reply::State(Snapshot::unsupported(
                Unsupported::EndpointUnavailable,
            )));
        }
        200..=299 => {}
        code => return Err(Error::protocol(format!("Account API returned HTTP {code}"))),
    }
    let mut stream = response.bytes_stream();
    let mut body = vec![];
    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|_| Error::protocol("Incomplete account API response"))?;
        if body.len() + bytes.len() > 4 * 1024 * 1024 {
            return Err(Error::protocol("Oversized account API response"));
        }
        body.extend_from_slice(&bytes)
    }
    Ok(Reply::Data(serde_json::from_slice(&body).map_err(
        |_| Error::protocol("Invalid account API response"),
    )?))
}
pub(super) async fn usage(id: &str, ins: &Installation, q: &QueryOptions) -> Result<Snapshot> {
    validate_env(q)?;
    match id {
        "kimi" => kimi::usage(ins, q).await,
        "factory" => factory::usage(ins, q).await,
        "minimax-code" => minimax::usage(q).await,
        _ => Err(Error::unsupported("accountUsage", "no HTTP usage reader")),
    }
}
