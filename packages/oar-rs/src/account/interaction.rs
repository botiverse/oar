use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoginFailureReason {
    TimedOut,
    Rejected,
    NotLoggedIn,
    InteractionFailed,
    ProcessFailed,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoginUnsupportedReason {
    BrowserSuppressionUnavailable,
    UnsupportedInstallation,
    VersionUnsupported,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LoginResult {
    LoggedIn {
        account: Option<LoginAccount>,
    },
    Failed {
        reason: LoginFailureReason,
        detail: Option<String>,
    },
    Cancelled,
    Unsupported {
        reason: LoginUnsupportedReason,
        detail: Option<String>,
    },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LogoutFailureReason {
    TimedOut,
    Rejected,
    ProcessFailed,
    StillLoggedIn,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LogoutResult {
    LoggedOut,
    Failed {
        reason: LogoutFailureReason,
        detail: Option<String>,
    },
    Unsupported {
        reason: LoginUnsupportedReason,
        detail: Option<String>,
    },
}
#[derive(Clone, Default)]
pub struct LoginOptions {
    pub query: QueryOptions,
    pub open_browser: Option<bool>,
    pub region: Option<String>,
}
impl From<QueryOptions> for LoginOptions {
    fn from(query: QueryOptions) -> Self {
        Self {
            query,
            open_browser: None,
            region: None,
        }
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderLoginMethod {
    Oauth,
    ApiKey,
}
#[skip_serializing_none]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAuthStatus {
    pub provider_id: String,
    pub configured: bool,
    pub method: Option<ProviderLoginMethod>,
    pub label: Option<String>,
    pub subscription: Option<bool>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginProvider {
    pub provider_id: String,
    pub name: String,
    pub methods: Vec<LoginProviderMethod>,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "method",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum LoginProviderMethod {
    Oauth {
        name: String,
        subscription: Option<bool>,
        login_label: Option<String>,
    },
    ApiKey {
        name: String,
        ambient: Option<bool>,
    },
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ProviderLoginEvent {
    AuthUrl {
        url: String,
        instructions: Option<String>,
    },
    DeviceCode {
        user_code: String,
        verification_uri: String,
        interval_seconds: Option<u64>,
        expires_in_seconds: Option<u64>,
    },
    Info {
        message: String,
    },
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderChoice {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProviderLoginPrompt {
    Text {
        message: String,
        placeholder: Option<String>,
    },
    Secret {
        message: String,
        placeholder: Option<String>,
    },
    ManualCode {
        message: String,
        placeholder: Option<String>,
    },
    Select {
        message: String,
        options: Vec<ProviderChoice>,
    },
}
impl ProviderLoginPrompt {
    pub fn message(&self) -> &str {
        match self {
            Self::Text { message, .. }
            | Self::Secret { message, .. }
            | Self::ManualCode { message, .. }
            | Self::Select { message, .. } => message,
        }
    }
}
/// The host decides how to present authorization URLs and how to ask for
/// sensitive input. A pending prompt is dropped when the operation is stopped.
#[async_trait::async_trait]
pub trait ProviderLoginInteraction: Send + Sync {
    fn signal(&self) -> Option<CancellationToken> {
        None
    }
    async fn on_event(&self, event: ProviderLoginEvent) -> Result<()>;
    async fn prompt(&self, prompt: ProviderLoginPrompt) -> Result<String>;
    /// Optional hook for hosts with UI that outlives the prompt future.
    /// The token is scoped to this prompt and is cancelled when it finishes
    /// or is dismissed, including browser completion and login timeout.
    async fn prompt_with_signal(
        &self,
        prompt: ProviderLoginPrompt,
        _signal: CancellationToken,
    ) -> Result<String> {
        self.prompt(prompt).await
    }
}

pub(crate) async fn scoped_prompt(
    ui: &dyn ProviderLoginInteraction,
    prompt: ProviderLoginPrompt,
) -> Result<String> {
    let signal = CancellationToken::new();
    let _dismiss = signal.clone().drop_guard();
    ui.prompt_with_signal(prompt, signal).await
}
pub use self::ProviderLoginInteraction as LoginInteraction;
