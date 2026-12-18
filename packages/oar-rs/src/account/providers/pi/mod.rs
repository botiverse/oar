//! Pi authentication through the installed command-line client.
use super::*;
use crate::runtimes::pi::{environment, stable};
use futures_util::future::BoxFuture;
mod cli;
pub use cli::*;

impl Runtime {
    pub async fn providers(
        &self,
        _ins: &Installation,
        o: &ProviderAuthReadOptions,
    ) -> Result<Vec<ProviderAuthStatus>> {
        if !self.supports("providers") {
            return Err(Error::unsupported(
                "providers",
                "runtime has no provider listing",
            ));
        }
        if let Some(backend) = self.backend.as_deref() {
            return o
                .query
                .run(
                    "provider lookup",
                    30,
                    custom(backend, "providers", &o.query, json!({"resolve":o.resolve})),
                )
                .await;
        }
        Err(Error::unsupported(
            "providers",
            "No native provider registry is available",
        ))
    }
}
