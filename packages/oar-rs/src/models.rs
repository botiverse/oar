//! Model selection and provider-scoped model metadata.
use crate::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_with::skip_serializing_none;
#[skip_serializing_none]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelOptionDetail {
    pub id: String,
    pub display_name: Option<String>,
    pub description: Option<String>,
}
#[skip_serializing_none]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelProvider {
    pub id: String,
    pub display_name: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DisabledModel {
    pub reason: String,
}
#[skip_serializing_none]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelEntry {
    pub id: String,
    pub resolved_id: Option<String>,
    pub display_name: Option<String>,
    pub effort_levels: Option<Vec<String>>,
    pub effort_details: Option<Vec<ModelOptionDetail>>,
    pub default_effort: Option<String>,
    pub effort_unavailable_reason: Option<String>,
    pub service_tiers: Option<Vec<String>>,
    pub service_tier_details: Option<Vec<ModelOptionDetail>>,
    pub default_service_tier: Option<String>,
    pub disabled: Option<DisabledModel>,
    pub default: Option<bool>,
    pub provider: Option<ModelProvider>,
}
impl ModelEntry {
    pub fn new(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            ..Default::default()
        }
    }
    pub fn label(&self) -> &str {
        self.display_name.as_deref().unwrap_or(&self.id)
    }
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ListModelsResult {
    Ok {
        models: Vec<ModelEntry>,
    },
    Unauthenticated {
        detail: Option<String>,
    },
    Unsupported {
        reason: String,
        code: Option<String>,
        installed_version: Option<String>,
        required_version: Option<String>,
    },
}
impl ListModelsResult {
    pub fn entries(&self) -> &[ModelEntry] {
        if let Self::Ok { models } = self {
            models
        } else {
            &[]
        }
    }
    pub fn unsupported(reason: impl Into<String>) -> Self {
        Self::Unsupported {
            reason: reason.into(),
            code: None,
            installed_version: None,
            required_version: None,
        }
    }
    pub fn values(models: Vec<Value>) -> Result<Self> {
        Ok(Self::Ok {
            models: models
                .into_iter()
                .map(serde_json::from_value)
                .collect::<serde_json::Result<_>>()?,
        })
    }
}
pub fn pi_models(models: &[Value], saved: Option<&Value>) -> Vec<ModelEntry> {
    use runtimes::{first_string, list, text};
    models
        .iter()
        .filter_map(|m| {
            let provider = first_string(m, &["provider"])?;
            let id = first_string(m, &["id", "modelId"])?;
            let label = text(m, "name")
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| id.clone());
            let display_name = text(m, "providerName")
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty() && *s != provider);
            let mut levels = vec![];
            if m["reasoning"] == true {
                levels =
                    if let Some(menu) = m.get("thinkingLevels").or_else(|| m.get("effortLevels")) {
                        list(menu)
                            .iter()
                            .filter_map(|v| v.as_str().map(String::from))
                            .collect()
                    } else {
                        ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
                            .into_iter()
                            .filter(|&level| match m["thinkingLevelMap"].get(level) {
                                Some(v) => !v.is_null(),
                                None => !matches!(level, "xhigh" | "max"),
                            })
                            .map(String::from)
                            .collect()
                    };
            }
            let default = saved
                .is_some_and(|s| s["provider"] == provider && s["id"] == id)
                .then_some(true);
            Some(ModelEntry {
                id: format!("{provider}/{id}"),
                display_name: Some(label),
                provider: Some(ModelProvider {
                    id: provider,
                    display_name,
                }),
                effort_levels: (!levels.is_empty()).then_some(levels),
                default,
                ..Default::default()
            })
        })
        .collect()
}
