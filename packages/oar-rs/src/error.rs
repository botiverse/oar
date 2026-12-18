use crate::{CredentialProblem, FailureClass, RejectionCode, ResumeCwdReason, RuntimeFailureCode};
use serde_json::Value;
pub type Result<T> = std::result::Result<T, Error>;

/// The selector could not be confirmed. The model may still be available.
#[derive(Debug, thiserror::Error)]
#[error("the runtime did not confirm model {requested}")]
pub struct ModelConfirmationError {
    pub requested: String,
    pub reported: Option<String>,
    /// None means no catalog was read. Some([]) means the catalog was empty.
    pub catalog_selector_ids: Option<Vec<String>>,
}

/// Redacted evidence for an open failure. The payload retains vendor fields.
#[derive(Debug)]
pub struct RuntimeDiagnostic {
    pub method: String,
    pub native: Value,
}
impl RuntimeDiagnostic {
    pub(crate) fn new(method: &str, native: Value) -> Box<Self> {
        Box::new(Self {
            method: method.to_owned(),
            native,
        })
    }
}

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
    #[error("could not verify directory {requested_cwd} for session {session_id}: {reason}{}", saved_cwd.as_ref().map(|p| format!(" ({p})")).unwrap_or_default())]
    ResumeCwd {
        session_id: String,
        requested_cwd: String,
        reason: ResumeCwdReason,
        saved_cwd: Option<String>,
    },
    #[error(transparent)]
    ModelConfirmation(#[from] ModelConfirmationError),
    #[error("{failure}: {reason}")]
    RuntimeFailure {
        failure: FailureClass,
        reason: String,
        code: Option<RuntimeFailureCode>,
        credential: Option<CredentialProblem>,
        status: Option<u16>,
        cause: Option<Box<RuntimeDiagnostic>>,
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
    pub fn runtime_failure(failure: FailureClass, reason: impl Into<String>) -> Self {
        Self::RuntimeFailure {
            failure,
            reason: reason.into(),
            code: None,
            credential: None,
            status: None,
            cause: None,
        }
    }
    pub(crate) fn policy(code: RuntimeFailureCode, reason: impl Into<String>) -> Self {
        Self::RuntimeFailure {
            failure: FailureClass::InvalidRequest,
            reason: reason.into(),
            code: Some(code),
            credential: None,
            status: None,
            cause: None,
        }
    }
    pub(crate) fn with_diagnostic(mut self, method: &str, native: Value) -> Self {
        if let Self::RuntimeFailure { cause, .. } = &mut self {
            *cause = Some(RuntimeDiagnostic::new(method, native));
        }
        self
    }
    pub fn unconfirmed_model(
        requested: impl Into<String>,
        reported: Option<String>,
        catalog_selector_ids: Option<Vec<String>>,
    ) -> Self {
        ModelConfirmationError {
            requested: requested.into(),
            reported,
            catalog_selector_ids,
        }
        .into()
    }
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
