//! Provider-scoped authentication. These methods affect the selected provider
//! only. An ambient credential is never removed on logout.
use super::*;
use async_trait::async_trait;
mod errors;
pub use errors::*;
mod opencode;
mod qwen;
pub use opencode::*;
pub use qwen::*;
#[derive(Default, Clone)]
pub struct ProviderLoginOptions {
    pub get_device_id: Option<Arc<dyn Fn() -> String + Send + Sync>>,
    pub agent_name: Option<String>,
}
#[derive(Default, Clone)]
pub struct ProviderAuthReadOptions {
    pub query: QueryOptions,
    pub resolve: bool,
}
#[async_trait]
pub trait ProviderAuthFacade: Send + Sync {
    async fn list_providers(&self, resolve: bool) -> Result<Vec<ProviderAuthStatus>>;
    fn login_providers(&self) -> Vec<LoginProvider>;
    async fn status(&self, provider_id: &str) -> Result<ProviderAuthStatus>;
    async fn login(
        &self,
        provider_id: &str,
        method: ProviderLoginMethod,
        interaction: &dyn ProviderLoginInteraction,
        options: &ProviderLoginOptions,
    ) -> Result<ProviderAuthStatus>;
    async fn set_api_key(&self, provider_id: &str, api_key: &str) -> Result<()>;
    async fn logout(&self, provider_id: &str) -> Result<()>;
    async fn close(&self) -> Result<()> {
        Ok(())
    }
}
fn provider_id(id: &str) -> Result<()> {
    if id.is_empty() || matches!(id, "." | "..") || id.chars().any(char::is_control) {
        return Err(Error::invalid("invalid provider identifier"));
    }
    Ok(())
}
fn valid_timeout(duration: Duration, allow_zero: bool) -> bool {
    (allow_zero || duration.as_millis() > 0) && duration.as_millis() <= i32::MAX as u128
}
mod pi;
pub use pi::*;
