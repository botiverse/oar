use super::*;

fn serialize_ratio<S: serde::Serializer>(
    ratio: &f64,
    s: S,
) -> std::result::Result<S::Ok, S::Error> {
    if *ratio == 0.0 || *ratio == 1.0 {
        s.serialize_u8(*ratio as u8)
    } else {
        s.serialize_f64(*ratio)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AccountUsageWindowScope {
    Account,
    Model { name: String },
    Models { name: String },
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountUsageWindow {
    pub label: String,
    #[serde(serialize_with = "serialize_ratio")]
    pub used_ratio: f64,
    pub resets_at: Option<UtcInstant>,
    pub id: Option<String>,
    pub duration_ms: Option<u64>,
    pub scope: Option<AccountUsageWindowScope>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountLimitResetStatus {
    Available,
    Redeeming,
    Redeemed,
    Unknown,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountLimitReset {
    pub id: String,
    pub status: AccountLimitResetStatus,
    pub granted_at: Option<UtcInstant>,
    pub expires_at: Option<UtcInstant>,
    pub title: Option<String>,
    pub description: Option<String>,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountLimitResets {
    pub available: u64,
    pub resets: Option<Vec<AccountLimitReset>>,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountCredits {
    pub available: bool,
    pub unlimited: Option<bool>,
    pub balance: Option<String>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountUsageUnsupportedReason {
    VersionUnsupported,
    CapabilityUnavailable,
    UnsupportedInstallation,
    UnsupportedAuthMode,
    UnsupportedAuthStorage,
    AuthConfigurationUnavailable,
    EndpointUnavailable,
    QuotaUnavailable,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountUsageUnavailableReason {
    AccessTokenExpired,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountUsageReauthReason {
    NotAuthenticated,
    CredentialsMissing,
    ScopeMissing,
    CredentialsRejected,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableUsage {
    pub plan: Option<String>,
    pub email: Option<String>,
    pub display_name: Option<String>,
    pub rate_limited: bool,
    pub windows: Vec<AccountUsageWindow>,
    pub credits: Option<AccountCredits>,
    pub limit_resets: Option<AccountLimitResets>,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum AccountUsageSnapshot {
    Available(AvailableUsage),
    ReauthRequired {
        last_account: Option<LastAccount>,
        reason: Option<AccountUsageReauthReason>,
    },
    Unsupported {
        reason: Option<AccountUsageUnsupportedReason>,
        installed_version: Option<String>,
        required_version: Option<String>,
    },
    Unavailable {
        reason: AccountUsageUnavailableReason,
        last_account: Option<LastAccount>,
    },
}
impl AccountUsageSnapshot {
    pub fn unsupported(reason: AccountUsageUnsupportedReason) -> Self {
        Self::Unsupported {
            reason: Some(reason),
            installed_version: None,
            required_version: None,
        }
    }
    pub fn reauth(reason: AccountUsageReauthReason) -> Self {
        Self::ReauthRequired {
            reason: Some(reason),
            last_account: None,
        }
    }
    pub fn available(&self) -> Option<&AvailableUsage> {
        if let Self::Available(a) = self {
            Some(a)
        } else {
            None
        }
    }
}
#[derive(Clone)]
pub struct AccountUsageReadOptions {
    pub query: QueryOptions,
    /// Include the individual reset grants when the runtime supports them.
    pub limit_reset_details: bool,
}
impl Default for AccountUsageReadOptions {
    fn default() -> Self {
        QueryOptions::default().into()
    }
}
impl From<QueryOptions> for AccountUsageReadOptions {
    fn from(query: QueryOptions) -> Self {
        Self {
            query,
            limit_reset_details: true,
        }
    }
}
#[derive(Clone, Default)]
pub struct LimitResetOptions {
    pub idempotency_key: String,
    pub reset_id: Option<String>,
    pub five_hour_limit_consent: bool,
    pub query: QueryOptions,
}
impl LimitResetOptions {
    pub fn new(key: impl Into<String>) -> Self {
        Self {
            idempotency_key: key.into(),
            ..Default::default()
        }
    }
}
#[derive(Clone, Default)]
pub struct LimitResetInspectOptions {
    pub five_hour_limit_consent: bool,
    pub include_five_hour: Option<bool>,
    pub query: QueryOptions,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimitResetUnsupportedReason {
    VersionUnsupported,
    CapabilityUnavailable,
    UnsupportedInstallation,
    UnsupportedAuthMode,
    UnsupportedAuthStorage,
    AuthConfigurationUnavailable,
    EndpointUnavailable,
    QuotaUnavailable,
    UnsupportedPlatform,
    UnsupportedVersion,
    ResetIdRequired,
    ConsentRequired,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimitResetNotAttemptedReason {
    Busy,
    UsageUnread,
    Deadline,
    StartupFailed,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimitResetStartupScreen {
    Blank,
    Exited,
    Onboarding,
    TrustUnrecognised,
    Dialog,
    PromptWithText,
    NoBanner,
    Unsettled,
    Unknown,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LimitResetStartupDiagnostic {
    pub screen: LimitResetStartupScreen,
    pub version: Option<String>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimitResetState {
    Available,
    None,
    NotOffered,
    Unknown,
    NotChecked,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LimitResetKindStatus {
    pub id: String,
    pub state: LimitResetState,
    pub resets_left: Option<u64>,
    pub expires_text: Option<String>,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum LimitResetOutcome {
    Reset,
    NothingToReset,
    NoReset,
    AlreadyRedeemed,
    ReauthRequired {
        reason: AccountUsageReauthReason,
    },
    Unsupported {
        reason: LimitResetUnsupportedReason,
    },
    NotAttempted {
        reason: LimitResetNotAttemptedReason,
        startup: Option<LimitResetStartupDiagnostic>,
    },
    Unknown {
        five_hour_spent: Option<bool>,
    },
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LimitResetResult {
    #[serde(flatten)]
    pub outcome: LimitResetOutcome,
    pub onboarding_completed: Option<bool>,
}
impl From<LimitResetOutcome> for LimitResetResult {
    fn from(outcome: LimitResetOutcome) -> Self {
        Self {
            outcome,
            onboarding_completed: None,
        }
    }
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum LimitResetInspectionOutcome {
    Inspected {
        program: Option<String>,
        five_hour_spent: Option<bool>,
        resets: Vec<LimitResetKindStatus>,
        version: Option<String>,
    },
    ReauthRequired {
        reason: AccountUsageReauthReason,
    },
    Unsupported {
        reason: LimitResetUnsupportedReason,
    },
    NotAttempted {
        reason: LimitResetNotAttemptedReason,
        startup: Option<LimitResetStartupDiagnostic>,
    },
    Unknown,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LimitResetInspection {
    #[serde(flatten)]
    pub outcome: LimitResetInspectionOutcome,
    pub onboarding_completed: Option<bool>,
}
impl From<LimitResetInspectionOutcome> for LimitResetInspection {
    fn from(outcome: LimitResetInspectionOutcome) -> Self {
        Self {
            outcome,
            onboarding_completed: None,
        }
    }
}
