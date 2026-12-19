//! Offline registry metadata extracted from the pinned upstream release.
//! Runtime capabilities are evaluated against the installed version.
use crate::*;
use indexmap::IndexMap;
use regex::Regex;
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_with::skip_serializing_none;
use std::{collections::BTreeMap, sync::LazyLock};

pub const UPSTREAM_VERSION: &str = "0.155.4";
pub const UPSTREAM_COMMIT: &str = "f682de81904b09f5585627ff525ac58e1a600998";
pub const SUGGESTED_VERSIONS_URL: &str = "https://raw.githubusercontent.com/botiverse/oar/main/packages/oar/assets/suggested-versions.json";
#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeBrand {
    pub name: String,
    #[serialize_always]
    pub icon: Option<String>,
    pub icons: Option<BTreeMap<String, String>>,
}
impl RuntimeBrand {
    pub fn icon_for(&self, theme: &str) -> Option<&str> {
        self.icons
            .as_ref()
            .and_then(|icons| icons.get(theme))
            .map(String::as_str)
            .or(self.icon.as_deref())
    }
}
pub fn runtime_brands() -> &'static IndexMap<String, RuntimeBrand> {
    static BRANDS: LazyLock<IndexMap<String, RuntimeBrand>> = LazyLock::new(|| {
        serde_json::from_str(include_str!(concat!(
            env!("OUT_DIR"),
            "/runtime-brands.json"
        )))
        .expect("runtime brands")
    });
    &BRANDS
}
pub fn runtime_brand_icon(id: &str, theme: &str) -> Option<&'static str> {
    runtime_brands().get(id)?.icon_for(theme)
}

#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuggestedVersionEntry {
    pub version: String,
    pub reason: String,
    pub verified_at: Option<String>,
    pub evidence: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuggestedVersionsManifest {
    pub schema_version: u32,
    pub updated_at: String,
    pub runtimes: BTreeMap<String, SuggestedVersionEntry>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuggestedVersionAdvice {
    pub runtime: String,
    pub installed_version: String,
    pub suggested_min_version: String,
    pub reason: String,
}
pub fn parse_suggested_versions(value: &Value) -> Option<SuggestedVersionsManifest> {
    if value["schemaVersion"] != 1 {
        return None;
    }
    let updated_at = value["updatedAt"].as_str()?.trim();
    if updated_at.is_empty() {
        return None;
    }
    let runtimes = value["runtimes"]
        .as_object()?
        .iter()
        .filter_map(|(id, v)| {
            let field = |name: &str| {
                v[name]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            };
            let version = field("version")?;
            Version::parse(&version).ok()?;
            (!id.trim().is_empty()).then_some((
                id.trim().into(),
                SuggestedVersionEntry {
                    version,
                    reason: field("reason")?,
                    verified_at: field("verifiedAt"),
                    evidence: field("evidence"),
                },
            ))
        })
        .collect();
    Some(SuggestedVersionsManifest {
        schema_version: 1,
        updated_at: updated_at.into(),
        runtimes,
    })
}
pub fn suggested_versions() -> &'static SuggestedVersionsManifest {
    static MANIFEST: LazyLock<SuggestedVersionsManifest> = LazyLock::new(|| {
        serde_json::from_str(include_str!(concat!(
            env!("OUT_DIR"),
            "/suggested-versions.json"
        )))
        .expect("suggested versions")
    });
    &MANIFEST
}
pub fn extract_semver(text: &str) -> Option<Version> {
    static SEMVER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)(?:^|[^0-9.])v?([0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?)",
        )
        .unwrap()
    });
    Version::parse(SEMVER.captures(text)?.get(1)?.as_str()).ok()
}
pub fn version_at_least(installed: Option<&str>, minimum: &str) -> bool {
    installed
        .and_then(extract_semver)
        .zip(Version::parse(minimum).ok())
        .is_some_and(|(a, b)| !a.cmp_precedence(&b).is_lt())
}
pub fn check_suggested_version(
    id: &str,
    installed: &str,
    manifest: &SuggestedVersionsManifest,
) -> Option<SuggestedVersionAdvice> {
    let entry = manifest.runtimes.get(id)?;
    let v = extract_semver(installed)?;
    v.cmp_precedence(&Version::parse(&entry.version).ok()?)
        .is_lt()
        .then(|| SuggestedVersionAdvice {
            runtime: id.into(),
            installed_version: v.to_string(),
            suggested_min_version: entry.version.clone(),
            reason: entry.reason.clone(),
        })
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ManualCompaction {
    Supported { active_turn: String },
    Unsupported { reason: String },
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextUsageCapability {
    pub tokens: bool,
    pub context_window: bool,
}
#[skip_serializing_none]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCapabilityDeclaration {
    pub side_question: Option<bool>,
    pub steer: Option<bool>,
    pub images: Option<bool>,
    #[serde(default, skip_serializing_if = "IndexMap::is_empty")]
    pub refused_session_options: IndexMap<String, String>,
    pub manual_compaction: Option<ManualCompaction>,
    pub compaction_events: Option<Value>,
    pub context_usage: Option<ContextUsageCapability>,
    pub mcp_transports: Option<Vec<String>>,
    pub mcp_startup: Option<Value>,
    pub task_event_types: Option<Vec<TaskType>>,
    pub subagent_results: Option<Value>,
    pub stop_task: Option<bool>,
    pub file_changes: Option<bool>,
    pub native_session_file: Option<bool>,
}
impl SessionCapabilityDeclaration {
    pub fn validate(&self, options: &SessionOptions) -> Result<()> {
        options.validate()?;
        let given = serde_json::to_value(options)?;
        let excluded = match &options.user_configuration {
            Some(UserConfiguration::Exclude) => 3,
            Some(UserConfiguration::Partial { exclude }) => exclude.len(),
            _ => 0,
        };
        for (k, reason) in &self.refused_session_options {
            let present = match k.as_str() {
                "userConfiguration" => excluded > 0,
                "partialUserConfiguration" => (1..3).contains(&excluded),
                "mcpServerCredentials" => options
                    .mcp_servers
                    .iter()
                    .any(|s| !s.credentials().is_empty()),
                "goals" | "ephemeral" | "endTurnProcessesOnAbort" => given[k] == true,
                _ => given.get(k).is_some(),
            };
            if present {
                return Err(Error::unsupported(
                    match k.as_str() {
                        "partialUserConfiguration" => "userConfiguration",
                        "mcpServerCredentials" => "mcpServers",
                        other => other,
                    },
                    reason,
                ));
            }
        }
        if let Some(supported) = &self.mcp_transports {
            for server in &options.mcp_servers {
                if !supported.iter().any(|t| t == server.transport()) {
                    return Err(Error::unsupported(
                        "mcpServers",
                        format!("{} transport is unsupported", server.transport()),
                    ));
                }
            }
        }
        Ok(())
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VersionCapabilities {
    pub min: String,
    pub capabilities: SessionCapabilityDeclaration,
}
#[skip_serializing_none]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeInfo {
    pub id: String,
    pub min_version: Option<String>,
    pub execution: Option<String>,
    pub credentials: Option<Value>,
    pub verified_platforms: Option<Vec<String>>,
    #[serde(default)]
    pub refused_session_options: IndexMap<String, String>,
    pub resumed_session_options: Option<Value>,
    pub mcp_tools_list_changed: Option<String>,
    pub install_lines: Option<Vec<Value>>,
    pub operations: Vec<String>,
    pub capabilities: SessionCapabilityDeclaration,
    pub versions: Vec<VersionCapabilities>,
}
impl RuntimeInfo {
    pub(crate) fn check_approvals(&self, options: &SessionOptions) -> Result<()> {
        if options.approvals.is_some()
            && let Some(reason) = self.refused_session_options.get("approvals")
        {
            return Err(Error::unsupported("approvals", reason));
        }
        Ok(())
    }
    pub fn capabilities_for(&self, version: Option<&str>) -> &SessionCapabilityDeclaration {
        if self.id == "opencode" {
            return version
                .and_then(runtimes::opencode::Release::parse)
                .and_then(|line| self.versions.iter().rev().find(|e| line.supports(&e.min)))
                .map_or(&self.capabilities, |e| &e.capabilities);
        }
        self.versions
            .iter()
            .rev()
            .find(|e| {
                version_at_least(version, &e.min)
                    && (self.id != "kimi"
                        || !e.min.contains("botiverse")
                        || runtimes::kimi::kap_candidate(version))
            })
            .map_or(&self.capabilities, |e| &e.capabilities)
    }
    pub fn brand(&self) -> RuntimeBrand {
        runtime_brands()
            .get(&self.id)
            .cloned()
            .unwrap_or_else(|| RuntimeBrand {
                name: self.id.clone(),
                icon: None,
                icons: None,
            })
    }
}
#[derive(Debug, Deserialize)]
pub struct Catalog {
    pub version: String,
    pub defaults: Vec<String>,
    pub community: Vec<String>,
    pub runtimes: IndexMap<String, RuntimeInfo>,
}
pub fn catalog() -> &'static Catalog {
    static CATALOG: LazyLock<Catalog> = LazyLock::new(|| {
        serde_json::from_str(include_str!("../assets/catalog.json"))
            .expect("pinned runtime metadata")
    });
    &CATALOG
}

pub fn installed_session_capabilities(
    runtime: &Runtime,
    installation: &Installation,
) -> SessionCapabilityDeclaration {
    runtime.session_capabilities(installation)
}
