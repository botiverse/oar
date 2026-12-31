//! Serializable setup forms, edit validation and launch mapping.
//!
//! Submitted values are deliberately kept as JSON until validation. This
//! preserves the difference between missing fields and malformed values.
use crate::{ListModelsResult, ModelEntry};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{collections::HashSet, sync::LazyLock};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RuntimeConfigForm {
    pub protocol: u32,
    pub runtime: String,
    pub fields: Vec<ConfigField>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CopyText {
    pub key: String,
    pub en: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VisibleWhen {
    pub field: String,
    #[serde(rename = "in")]
    pub values: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SelectOption {
    pub value: String,
    pub label: CopyText,
}
#[serde_with::skip_serializing_none]
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigField {
    pub id: String,
    pub required: bool,
    pub label: CopyText,
    pub hint: Option<CopyText>,
    pub visible_when: Option<VisibleWhen>,
    #[serde(flatten)]
    pub kind: FieldKind,
}
#[serde_with::skip_serializing_none]
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum FieldKind {
    Model {
        modes: Vec<ModelMode>,
        launch_modes: Option<Vec<ModelMode>>,
    },
    Effort {
        model_field: String,
    },
    Select {
        options: Vec<SelectOption>,
    },
    Text {
        format: Option<String>,
    },
    Boolean,
    Secret,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelMode {
    Inherit,
    Preset,
    Custom,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ModelValue {
    Inherit,
    Preset { id: String },
    Custom { name: String },
}
impl ModelValue {
    pub fn mode(&self) -> ModelMode {
        match self {
            Self::Inherit => ModelMode::Inherit,
            Self::Custom { .. } => ModelMode::Custom,
            Self::Preset { .. } => ModelMode::Preset,
        }
    }
    pub fn id(&self) -> Option<&str> {
        match self {
            Self::Inherit => None,
            Self::Preset { id } => Some(id),
            Self::Custom { name } => Some(name),
        }
    }
    fn parse(v: &Value) -> Option<Self> {
        let model = serde_json::from_value::<Self>(v.clone()).ok()?;
        if model.id().is_some_and(|id| id.trim().is_empty()) {
            None
        } else {
            Some(model)
        }
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SecretEdit {
    Unset,
    Keep,
    Clear,
    Set { value: String },
}
#[derive(Clone, Serialize, Deserialize)]
pub struct ResolvedSecret {
    pub present: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}
pub type FormValues = Map<String, Value>;
pub type LaunchValues = FormValues;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ListingReason {
    Unauthenticated,
    Timeout,
    Failed,
    Empty,
    MachineOffline,
    Unsupported,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ModelListing {
    Live {
        models: Vec<ModelEntry>,
    },
    Fallback {
        source: String,
        reason: ListingReason,
        models: Vec<ModelEntry>,
    },
    Unavailable {
        reason: ListingReason,
    },
}
impl ModelListing {
    pub fn unavailable(reason: ListingReason, bundled: &[ModelEntry]) -> Self {
        if bundled.is_empty() {
            Self::Unavailable { reason }
        } else {
            Self::Fallback {
                source: "bundled".into(),
                reason,
                models: bundled.to_owned(),
            }
        }
    }
    pub fn models(&self) -> &[ModelEntry] {
        match self {
            Self::Live { models } | Self::Fallback { models, .. } => models,
            Self::Unavailable { .. } => &[],
        }
    }
}
pub fn to_model_listing(outcome: &ListModelsResult, bundled: &[ModelEntry]) -> ModelListing {
    let reason = match outcome {
        ListModelsResult::Ok { models } if !models.is_empty() => {
            return ModelListing::Live {
                models: models.clone(),
            };
        }
        ListModelsResult::Ok { .. } => ListingReason::Empty,
        ListModelsResult::Unauthenticated { .. } => ListingReason::Unauthenticated,
        ListModelsResult::Unsupported { .. } => ListingReason::Unsupported,
    };
    ModelListing::unavailable(reason, bundled)
}
#[derive(Clone, Debug, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IssueCode {
    Required,
    InvalidShape,
    ConflictingFields,
    ModeNotAllowed,
    ModelNotListed,
    ModelDisabled,
    EffortNotOffered,
    OptionNotOffered,
    SecretMissing,
    UnknownField,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConfigIssue {
    pub field: String,
    pub code: IssueCode,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum ValidationContext {
    Create {
        models: ModelListing,
    },
    Edit {
        stored: FormValues,
        models: ModelListing,
    },
}

pub fn config_forms() -> &'static IndexMap<String, RuntimeConfigForm> {
    static FORMS: LazyLock<IndexMap<String, RuntimeConfigForm>> = LazyLock::new(|| {
        serde_json::from_str(include_str!("../assets/forms.json")).expect("bundled forms")
    });
    &FORMS
}
pub fn active_fields<'a>(form: &'a RuntimeConfigForm, values: &FormValues) -> Vec<&'a ConfigField> {
    form.fields
        .iter()
        .filter(|f| {
            let mut seen = HashSet::new();
            let mut next = f.visible_when.as_ref();
            while let Some(parent) = next {
                if !seen.insert(&parent.field) {
                    return false;
                }
                let Some(value) = values.get(&parent.field).and_then(Value::as_str) else {
                    return false;
                };
                if !parent.values.iter().any(|s| s == value) {
                    return false;
                }
                let Some(controller) = form.fields.iter().find(|f| f.id == parent.field) else {
                    return false;
                };
                next = controller.visible_when.as_ref();
            }
            true
        })
        .collect()
}
fn get<'a>(values: &'a FormValues, id: &str) -> &'a Value {
    values.get(id).unwrap_or(&Value::Null)
}
fn empty(v: &Value) -> bool {
    v.is_null() || v == ""
}
fn preflight<'a>(
    form: &'a RuntimeConfigForm,
    values: &FormValues,
) -> (Vec<&'a ConfigField>, Vec<ConfigIssue>) {
    let mut issues: Vec<_> = values
        .keys()
        .filter(|id| !form.fields.iter().any(|f| f.id == **id))
        .map(|id| ConfigIssue {
            field: id.clone(),
            code: IssueCode::UnknownField,
        })
        .collect();
    let fields = active_fields(form, values);
    let mut seen = HashSet::new();
    for f in &fields {
        if matches!(f.kind, FieldKind::Model { .. } | FieldKind::Effort { .. })
            && !empty(get(values, &f.id))
            && !seen.insert(std::mem::discriminant(&f.kind))
        {
            issues.push(ConfigIssue {
                field: f.id.clone(),
                code: IssueCode::ConflictingFields,
            })
        }
    }
    (fields, issues)
}
fn scalar(field: &FieldKind, v: &Value) -> Option<IssueCode> {
    match field {
        FieldKind::Boolean => (!v.is_boolean()).then_some(IssueCode::InvalidShape),
        _ if !v.is_string() => Some(IssueCode::InvalidShape),
        FieldKind::Select { options } if !options.iter().any(|o| o.value == *v) => {
            Some(IssueCode::OptionNotOffered)
        }
        FieldKind::Text { format }
            if format.as_deref() == Some("url")
                && url::Url::parse(v.as_str().unwrap_or_default()).is_err() =>
        {
            Some(IssueCode::InvalidShape)
        }
        _ => None,
    }
}
fn check(
    f: &ConfigField,
    values: &FormValues,
    models: &[ModelEntry],
    stored: Option<&FormValues>,
) -> Option<IssueCode> {
    use IssueCode::*;
    let v = get(values, &f.id);
    if matches!(f.kind, FieldKind::Secret) {
        if v.is_null() {
            return (f.required && stored.is_none()).then_some(Required);
        }
        return match serde_json::from_value::<SecretEdit>(v.clone()) {
            Ok(SecretEdit::Set { value }) => value.is_empty().then_some(InvalidShape),
            Ok(SecretEdit::Keep) if stored.is_some() => None,
            Ok(_) => f.required.then_some(Required),
            Err(_) => Some(InvalidShape),
        };
    }
    if empty(v) {
        return f.required.then_some(Required);
    }
    match &f.kind {
        FieldKind::Model {
            modes,
            launch_modes,
        } => {
            let Some(m) = ModelValue::parse(v) else {
                return Some(InvalidShape);
            };
            let kept =
                stored.is_some_and(|s| ModelValue::parse(get(s, &f.id)).as_ref() == Some(&m));
            if !modes.contains(&m.mode()) {
                return (!(kept
                    && launch_modes
                        .as_ref()
                        .is_some_and(|modes| modes.contains(&m.mode()))))
                .then_some(ModeNotAllowed);
            }
            if !kept && let ModelValue::Preset { id } = m {
                return match models.iter().find(|e| e.id == id) {
                    Some(e) => e.disabled.is_some().then_some(ModelDisabled),
                    None => Some(ModelNotListed),
                };
            }
            None
        }
        FieldKind::Effort { model_field } => {
            let Some(value) = v.as_str() else {
                return Some(InvalidShape);
            };
            let selected = get(values, model_field);
            let m = ModelValue::parse(selected);
            let entry = match &m {
                Some(ModelValue::Inherit) | None if m.is_some() || empty(selected) => {
                    models.iter().find(|e| e.default == Some(true))
                }
                Some(m) => models.iter().find(|e| Some(e.id.as_str()) == m.id()),
                None => None,
            };
            if entry
                .and_then(|e| e.effort_levels.as_ref())
                .is_some_and(|levels| levels.iter().any(|l| l == value))
            {
                return None;
            }
            let kept = stored.is_some_and(|s| {
                let old = get(s, model_field);
                get(s, &f.id) == v
                    && ((empty(old) && empty(selected))
                        || (m.is_some() && m == ModelValue::parse(old)))
            });
            (!kept).then_some(EffortNotOffered)
        }
        _ => scalar(&f.kind, v),
    }
}
pub fn validate_config(
    form: &RuntimeConfigForm,
    values: &FormValues,
    context: &ValidationContext,
) -> Vec<ConfigIssue> {
    let (models, stored) = match context {
        ValidationContext::Create { models } => (models, None),
        ValidationContext::Edit { models, stored } => (models, Some(stored)),
    };
    let (fields, mut issues) = preflight(form, values);
    for field in fields {
        if let Some(code) = check(field, values, models.models(), stored) {
            issues.push(ConfigIssue {
                field: field.id.clone(),
                code,
            })
        }
    }
    issues
}
#[serde_with::skip_serializing_none]
#[derive(Clone, Default, Debug, Serialize, Deserialize)]
pub struct FormSessionOptions {
    pub model: Option<String>,
    pub effort: Option<String>,
}
#[derive(Clone, Serialize)]
#[serde(untagged)]
pub enum SessionMapping {
    Mapped {
        ok: bool,
        options: FormSessionOptions,
        unmapped: FormValues,
        secrets: IndexMap<String, String>,
    },
    Invalid {
        ok: bool,
        issues: Vec<ConfigIssue>,
    },
}
pub fn to_session_options(form: &RuntimeConfigForm, values: &LaunchValues) -> SessionMapping {
    use IssueCode::*;
    let (fields, mut issues) = preflight(form, values);
    let mut options = FormSessionOptions::default();
    let mut unmapped = FormValues::new();
    let mut secrets = IndexMap::new();
    for f in fields {
        let v = get(values, &f.id);
        let issue = match &f.kind {
            FieldKind::Secret => {
                if v.is_null() || v["present"] == false || v["present"] == true && v["value"] == ""
                {
                    f.required.then_some(SecretMissing)
                } else if v["present"] == true
                    && let Some(secret) = v["value"].as_str()
                {
                    secrets.insert(f.id.clone(), secret.to_owned());
                    None
                } else {
                    Some(InvalidShape)
                }
            }
            _ if empty(v) => f.required.then_some(Required),
            FieldKind::Model {
                modes,
                launch_modes,
            } => match ModelValue::parse(v) {
                None => Some(InvalidShape),
                Some(m) if !launch_modes.as_ref().unwrap_or(modes).contains(&m.mode()) => {
                    Some(ModeNotAllowed)
                }
                Some(m) => {
                    options.model = m.id().map(str::to_owned);
                    None
                }
            },
            FieldKind::Effort { .. } => {
                options.effort = v.as_str().map(str::to_owned);
                options.effort.is_none().then_some(InvalidShape)
            }
            _ => {
                let code = scalar(&f.kind, v);
                if code.is_none() {
                    unmapped.insert(f.id.clone(), v.clone());
                }
                code
            }
        };
        if let Some(code) = issue {
            issues.push(ConfigIssue {
                field: f.id.clone(),
                code,
            })
        }
    }
    if issues.is_empty() {
        SessionMapping::Mapped {
            ok: true,
            options,
            unmapped,
            secrets,
        }
    } else {
        SessionMapping::Invalid { ok: false, issues }
    }
}
