use super::*;
use crate::installation::env_value;
use tokio::sync::mpsc::UnboundedSender;

/// An application-owned Cursor session. Each independent operation receives
/// a fresh handle. Implementations emit send deltas, stream messages or login
/// events on the supplied channel. Never include credentials in these values.
/// The adapter runs entirely inside the host process.
#[async_trait::async_trait]
pub trait CursorSdk: Send + Sync + 'static {
    async fn call(
        &self,
        method: &str,
        args: Value,
        events: Option<UnboundedSender<Value>>,
    ) -> Result<Value>;
    fn features(&self) -> Value {
        json!({"auth":true,"store":true,"logout":true})
    }
    async fn shutdown(&self) -> Result<()> {
        Ok(())
    }
    fn stop(&self) {}
}

#[derive(Clone)]
pub struct CursorRuntimeOptions {
    create: Arc<dyn Fn() -> Result<Arc<dyn CursorSdk>> + Send + Sync>,
}
impl CursorRuntimeOptions {
    pub fn host<F: Fn() -> Result<Arc<dyn CursorSdk>> + Send + Sync + 'static>(create: F) -> Self {
        Self {
            create: Arc::new(create),
        }
    }
    pub(super) fn api_key(&self, env: &Environment) -> Option<String> {
        env_value(env, "CURSOR_API_KEY")
            .map(|s| s.to_string_lossy().into_owned())
            .filter(|s| !s.trim().is_empty())
    }
    pub(super) fn access(&self, o: &SessionOptions) -> Result<(Arc<dyn CursorSdk>, Redactor)> {
        if !o.env.is_empty() {
            return Err(Error::unsupported(
                "env",
                "in-process Cursor uses the host environment",
            ));
        }
        let redactor = Redactor::from_options(o);
        redactor.remember_runtime("cursor", &o.env);
        if let Some(key) = self.api_key(&o.env) {
            redactor.add_secret(&key);
        }
        Ok(((self.create)()?, redactor))
    }
}
