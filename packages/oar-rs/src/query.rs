//! Read-only operation options. The deadline includes startup and all replies.
use crate::*;
use std::{future::Future, path::PathBuf, time::Duration};
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
pub struct QueryOptions {
    pub cwd: PathBuf,
    pub env: Environment,
    pub timeout: Option<Duration>,
    pub signal: Option<CancellationToken>,
}
impl Default for QueryOptions {
    fn default() -> Self {
        Self::from(&SessionOptions::default())
    }
}
impl From<&SessionOptions> for QueryOptions {
    fn from(o: &SessionOptions) -> Self {
        Self {
            cwd: o.cwd.clone(),
            env: o.env.clone(),
            timeout: None,
            signal: None,
        }
    }
}
impl QueryOptions {
    pub fn new(cwd: impl Into<PathBuf>) -> Self {
        Self {
            cwd: cwd.into(),
            ..Default::default()
        }
    }
    pub fn env(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.insert(key.into(), Some(value.into()));
        self
    }
    pub fn unset(mut self, key: impl Into<String>) -> Self {
        self.env.insert(key.into(), None);
        self
    }
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);
        self
    }
    pub(crate) fn session(&self) -> SessionOptions {
        SessionOptions {
            env: self.env.clone(),
            ..SessionOptions::new(&self.cwd)
        }
    }
    pub(crate) async fn run<T>(
        &self,
        label: &str,
        seconds: u64,
        future: impl Future<Output = Result<T>>,
    ) -> Result<T> {
        let duration = self.timeout.unwrap_or(Duration::from_secs(seconds));
        if duration.as_millis() == 0 || duration.as_millis() > i32::MAX as u128 {
            return Err(Error::invalid(
                "timeout must be between 1 and 2147483647 milliseconds",
            ));
        }
        let signal = self.signal.clone().unwrap_or_default();
        tokio::select! {
            biased;
            _=signal.cancelled()=>Err(Error::Cancelled),
            _=tokio::time::sleep(duration)=>Err(Error::timeout(label)),
            r=future=>r
        }
    }
}
