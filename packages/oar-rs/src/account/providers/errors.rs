//! Public, machine-readable provider failures. Never store native response
//! bodies, authorization codes or child diagnostics on these errors.
use super::*;
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpencodeProviderAuthErrorKind {
    VersionUnsupported,
    UnsupportedInstallation,
    StartupFailed,
    ServerFailed,
    AuthenticationFailed,
    TimedOut,
    UnknownProvider,
    MethodUnavailable,
    Rejected,
    Expired,
    LoopbackRequired,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[error("{message}")]
pub struct OpencodeProviderAuthError {
    pub kind: OpencodeProviderAuthErrorKind,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QwenProviderAuthErrorKind {
    Native,
    Timeout,
    ProcessExited,
    LaunchFailed,
    InvalidResponse,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QwenProviderAuthError {
    pub kind: QwenProviderAuthErrorKind,
    pub method: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<i64>,
}
impl std::fmt::Display for QwenProviderAuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        use QwenProviderAuthErrorKind::*;
        let label = match self.kind {
            Native => "native",
            Timeout => "timeout",
            ProcessExited => "process_exited",
            LaunchFailed => "launch_failed",
            InvalidResponse => "invalid_response",
        };
        write!(f, "Qwen {} failed: {}", self.method, label)?;
        if let Some(code) = self.code {
            write!(f, " (ACP {code})")?
        }
        Ok(())
    }
}
impl std::error::Error for QwenProviderAuthError {}
