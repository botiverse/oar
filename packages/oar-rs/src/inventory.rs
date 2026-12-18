//! Metadata-only, workspace-scoped customization catalogs.
use crate::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_with::skip_serializing_none;
use std::path::PathBuf;

pub type UtcInstant = String;
pub fn utc_instant_from_date<T: chrono::TimeZone>(date: chrono::DateTime<T>) -> UtcInstant {
    date.to_utc()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
pub fn utc_instant_from_millis(ms: i64) -> Option<UtcInstant> {
    chrono::DateTime::from_timestamp_millis(ms).map(utc_instant_from_date)
}
pub(crate) fn observed_now() -> UtcInstant {
    utc_instant_from_date(chrono::Utc::now())
}

pub type InventoryOptions = QueryOptions;
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InventoryKind {
    Skills,
    Commands,
    McpServers,
    Tools,
}
impl InventoryKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Skills => "skills",
            Self::Commands => "commands",
            Self::McpServers => "mcpServers",
            Self::Tools => "tools",
        }
    }
    pub const ALL: [Self; 4] = [Self::Skills, Self::Commands, Self::McpServers, Self::Tools];
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum InventoryScope {
    Workspace { cwd: PathBuf },
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum InventoryView {
    Discovered,
    Context,
    Registered,
    McpOnly,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillScope {
    Builtin,
    User,
    Project,
    Managed,
    Other,
}
#[skip_serializing_none]
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillEntry {
    pub name: String,
    pub description: Option<String>,
    pub path: Option<String>,
    pub source: Option<String>,
    pub scope: Option<SkillScope>,
    pub plugin: Option<String>,
    pub enabled: Option<bool>,
    pub disable_model_invocation: Option<bool>,
    pub user_invocable: Option<bool>,
}
#[skip_serializing_none]
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandEntry {
    pub name: String,
    pub description: Option<String>,
    pub source: Option<String>,
    pub argument_hint: Option<String>,
    pub aliases: Option<Vec<String>>,
}
#[skip_serializing_none]
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerEntry {
    pub id: String,
    pub name: String,
    pub status: Option<String>,
    pub auth_status: Option<String>,
    pub enabled: Option<bool>,
    pub source: Option<String>,
    pub tool_count: Option<usize>,
    pub error: Option<String>,
}
#[skip_serializing_none]
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolEntry {
    pub name: String,
    pub description: Option<String>,
    pub mcp_server_id: Option<String>,
    pub source: Option<String>,
    pub enabled: Option<bool>,
    pub active: Option<bool>,
    pub loaded: Option<bool>,
    pub input_schema: Option<Value>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InventoryUnsupported {
    NativeQueryUnavailable,
    TransportUnavailable,
    ScopeUnavailable,
    InstallationUnsupported,
    VersionUnsupported,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InventoryUnavailable {
    Timeout,
    QueryFailed,
    NotAuthenticated,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum InventoryResult<T = Value> {
    Ok {
        scope: InventoryScope,
        observed_at: UtcInstant,
        view: InventoryView,
        items: Vec<T>,
        partial: bool,
    },
    Unsupported {
        code: InventoryUnsupported,
        reason: String,
        installed_version: Option<String>,
        required_version: Option<String>,
    },
    Unavailable {
        code: InventoryUnavailable,
        reason: String,
    },
}
impl<T> InventoryResult<T> {
    pub fn items(&self) -> &[T] {
        if let Self::Ok { items, .. } = self {
            items
        } else {
            &[]
        }
    }
    pub fn unsupported(code: InventoryUnsupported, why: impl Into<String>) -> Self {
        Self::Unsupported {
            code,
            reason: why.into(),
            installed_version: None,
            required_version: None,
        }
    }
    pub fn unavailable(code: InventoryUnavailable, why: impl Into<String>) -> Self {
        Self::Unavailable {
            code,
            reason: why.into(),
        }
    }
    pub fn try_map<U>(self, f: impl FnMut(T) -> Result<U>) -> Result<InventoryResult<U>> {
        Ok(match self {
            Self::Ok {
                scope,
                observed_at,
                view,
                items,
                partial,
            } => InventoryResult::Ok {
                scope,
                observed_at,
                view,
                items: items.into_iter().map(f).collect::<Result<_>>()?,
                partial,
            },
            Self::Unsupported {
                code,
                reason,
                installed_version,
                required_version,
            } => InventoryResult::Unsupported {
                code,
                reason,
                installed_version,
                required_version,
            },
            Self::Unavailable { code, reason } => InventoryResult::Unavailable { code, reason },
        })
    }
}
macro_rules! reader {
    ($method:ident,$kind:ident,$entry:ty) => {
        pub async fn $method(
            &self,
            ins: &Installation,
            o: &QueryOptions,
        ) -> Result<InventoryResult<$entry>> {
            self.inventory(InventoryKind::$kind, ins, o)
                .await?
                .try_map(|item| Ok(serde_json::from_value(item)?))
        }
    };
}
impl Runtime {
    reader!(skills, Skills, SkillEntry);
    reader!(commands, Commands, CommandEntry);
    reader!(mcp_servers, McpServers, McpServerEntry);
    reader!(tools, Tools, ToolEntry);
}
