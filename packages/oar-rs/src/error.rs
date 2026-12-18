use crate::{FailureClass, RejectionCode};
pub type Result<T> = std::result::Result<T, Error>;

/// Errors raised outside normal accepted/rejected session controls.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    OpencodeProviderAuth(#[from] crate::OpencodeProviderAuthError),
    #[error(transparent)]
    QwenProviderAuth(#[from] crate::QwenProviderAuthError),
    #[error("unknown runtime {0}")]
    UnknownRuntime(String),
    #[error("runtime {0} is already registered")]
    DuplicateRuntime(String),
    #[error("unsupported option {option}: {reason}")]
    UnsupportedOption { option: String, reason: String },
    #[error("runtime unavailable: {0}")]
    Unavailable(String),
    #[error("session {id} is unavailable: {reason}")]
    SessionUnavailable { id: String, reason: String },
    #[error("session not found: {0}")]
    SessionNotFound(String),
    #[error("resume directory mismatch: expected {expected}, got {actual}")]
    ResumeCwd { expected: String, actual: String },
    #[error("the runtime did not confirm model {0}")]
    ModelConfirmation(String),
    #[error("{failure}: {reason}")]
    RuntimeFailure {
        failure: FailureClass,
        reason: String,
    },
    #[error("cursor belongs to session {actual}, not {expected}")]
    CursorMismatch { expected: String, actual: String },
    #[error("{code}: {reason}")]
    Rejected { code: RejectionCode, reason: String },
    #[error("timed out waiting for {0}")]
    Timeout(String),
    #[error("operation cancelled")]
    Cancelled,
    #[error("invalid request: {0}")]
    Invalid(String),
    #[error("protocol error: {0}")]
    Protocol(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
}
impl Error {
    pub fn unsupported(option: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::UnsupportedOption {
            option: option.into(),
            reason: reason.into(),
        }
    }
    pub fn invalid(why: impl Into<String>) -> Self {
        Self::Invalid(why.into())
    }
    pub fn protocol(why: impl Into<String>) -> Self {
        Self::Protocol(why.into())
    }
    pub fn timeout(what: impl Into<String>) -> Self {
        Self::Timeout(what.into())
    }
}
