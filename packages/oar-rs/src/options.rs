//! Session configuration and input validation. Options are checked before launch.
use crate::*;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_with::skip_serializing_none;
use std::{collections::BTreeMap, path::PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EffortFallback {
    Lower,
    Any,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfigurationCategory {
    Settings,
    Mcp,
    Instructions,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UserConfiguration {
    Include,
    Exclude,
    #[serde(untagged)]
    Partial {
        exclude: Vec<ConfigurationCategory>,
    },
}
#[skip_serializing_none]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionFork {
    pub through: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum McpServer {
    Http {
        name: String,
        #[serde(rename = "type")]
        transport: HttpTransport,
        url: String,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        headers: BTreeMap<String, String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        origin: Option<String>,
    },
    Stdio {
        name: String,
        command: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        args: Vec<String>,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        env: BTreeMap<String, String>,
    },
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HttpTransport {
    Http,
}
impl std::fmt::Debug for McpServer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("McpServer")
            .field("name", &self.name())
            .field("transport", &self.transport())
            .finish_non_exhaustive()
    }
}
impl McpServer {
    pub fn stdio(name: impl Into<String>, command: impl Into<String>, args: Vec<String>) -> Self {
        Self::Stdio {
            name: name.into(),
            command: command.into(),
            args,
            env: BTreeMap::new(),
        }
    }
    pub fn http(name: impl Into<String>, url: impl Into<String>) -> Self {
        Self::Http {
            name: name.into(),
            transport: HttpTransport::Http,
            url: url.into(),
            headers: BTreeMap::new(),
            origin: None,
        }
    }
    pub fn name(&self) -> &str {
        match self {
            Self::Stdio { name, .. } | Self::Http { name, .. } => name,
        }
    }
    pub fn transport(&self) -> &'static str {
        match self {
            Self::Stdio { .. } => "stdio",
            Self::Http { .. } => "http",
        }
    }
    pub fn credentials(&self) -> &BTreeMap<String, String> {
        match self {
            Self::Stdio { env, .. } => env,
            Self::Http { headers, .. } => headers,
        }
    }
    pub fn validate(&self) -> Result<()> {
        if self.name().trim().is_empty() {
            return Err(Error::invalid("MCP server needs a name"));
        }
        if matches!(
            self.name(),
            "__proto__"
                | "__defineGetter__"
                | "__defineSetter__"
                | "__lookupGetter__"
                | "__lookupSetter__"
        ) {
            return Err(Error::unsupported("mcpServers", "reserved MCP server name"));
        }
        match self {
            Self::Stdio {
                command, args, env, ..
            } => {
                if command.trim().is_empty()
                    || command.contains('\0')
                    || args.iter().any(|s| s.contains('\0'))
                    || env.iter().any(|(k, v)| invalid_variable(k, v))
                {
                    return Err(Error::invalid("invalid stdio MCP server"));
                }
            }
            Self::Http { url, headers, .. } => {
                let uri = url
                    .parse::<axum::http::Uri>()
                    .map_err(|_| Error::invalid("invalid MCP server URL"))?;
                if !matches!(uri.scheme_str(), Some("http" | "https")) || uri.host().is_none() {
                    return Err(Error::invalid("expected an HTTP or HTTPS MCP URL"));
                }
                for (k, v) in headers {
                    if axum::http::HeaderName::try_from(k).is_err()
                        || axum::http::HeaderValue::try_from(v).is_err()
                    {
                        return Err(Error::invalid("invalid MCP HTTP header"));
                    }
                }
            }
        }
        Ok(())
    }
}
fn invalid_variable(k: &str, v: &str) -> bool {
    k.is_empty() || k.contains(['=', '\0']) || v.contains('\0')
}

#[skip_serializing_none]
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct SessionOptions {
    #[serde(skip)]
    pub on_open_step: Option<OpenStepObserver>,
    pub cwd: PathBuf,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub service_tier: Option<String>,
    pub effort_fallback: Option<EffortFallback>,
    pub service_tier_fallback: Option<String>,
    pub max_tokens: Option<u64>,
    pub output_schema: Option<Value>,
    pub name: Option<String>,
    pub resume: Option<String>,
    pub fork: Option<SessionFork>,
    pub resume_cwd_page_timeout_ms: Option<u64>,
    pub retained_bytes: Option<usize>,
    pub model_requests: Option<String>,
    pub ephemeral: Option<bool>,
    pub goals: Option<bool>,
    pub end_turn_processes_on_abort: Option<bool>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub additional_directories: Vec<PathBuf>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub env: Environment,
    pub user_configuration: Option<UserConfiguration>,
    pub system_prompt: Option<String>,
    pub append_system_prompt: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub mcp_servers: Vec<McpServer>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub disallowed_tools: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub launch_args: Vec<String>,
    pub native_memory_default: Option<String>,
    pub session_log_upload: Option<String>,
    pub native_permissions: Option<String>,
    pub user_questions: Option<String>,
    /// Explicit native approvals for Claude Code 2.1.274+, Qwen Code 0.26.0+, CodeBuddy, Codex, Grok and Muse.
    /// Only omission selects the default. Explicit null is invalid.
    #[serde(default, deserialize_with = "crate::contracts::present")]
    pub approvals: Option<ApprovalPolicy>,
}
impl std::fmt::Debug for SessionOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionOptions")
            .field("cwd", &self.cwd)
            .field("model", &self.model)
            .field("env_keys", &self.env.keys())
            .field("mcp_servers", &self.mcp_servers)
            .finish_non_exhaustive()
    }
}
impl Default for SessionOptions {
    fn default() -> Self {
        Self::new(std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
    }
}
impl SessionOptions {
    pub fn new(cwd: impl Into<PathBuf>) -> Self {
        Self {
            on_open_step: None,
            cwd: cwd.into(),
            model: None,
            effort: None,
            service_tier: None,
            effort_fallback: None,
            service_tier_fallback: None,
            max_tokens: None,
            output_schema: None,
            name: None,
            resume: None,
            fork: None,
            resume_cwd_page_timeout_ms: None,
            retained_bytes: None,
            model_requests: None,
            ephemeral: None,
            goals: None,
            end_turn_processes_on_abort: None,
            additional_directories: vec![],
            env: Environment::default(),
            user_configuration: None,
            system_prompt: None,
            append_system_prompt: None,
            mcp_servers: vec![],
            disallowed_tools: vec![],
            launch_args: vec![],
            native_memory_default: None,
            session_log_upload: None,
            native_permissions: None,
            user_questions: None,
            approvals: None,
        }
    }
    pub fn on_open_step(mut self, observer: impl Fn(OpenStep) + Send + Sync + 'static) -> Self {
        self.on_open_step = Some(std::sync::Arc::new(observer));
        self
    }
    pub fn model(mut self, value: impl Into<String>) -> Self {
        self.model = Some(value.into());
        self
    }
    pub fn effort(mut self, value: impl Into<String>) -> Self {
        self.effort = Some(value.into());
        self
    }
    pub fn resume(mut self, id: impl Into<String>) -> Self {
        self.resume = Some(id.into());
        self
    }
    pub fn env(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.insert(name.into(), Some(value.into()));
        self
    }
    pub fn unset(mut self, name: impl Into<String>) -> Self {
        self.env.insert(name.into(), None);
        self
    }
    pub fn mcp(mut self, server: McpServer) -> Self {
        self.mcp_servers.push(server);
        self
    }
    pub fn validate(&self) -> Result<()> {
        if self
            .name
            .as_ref()
            .is_some_and(|name| name.trim().is_empty() || name.contains('\0'))
        {
            return Err(Error::unsupported(
                "name",
                "blank names and NUL bytes are unsupported",
            ));
        }
        if self.cwd.as_os_str().is_empty() {
            return Err(Error::invalid("cwd is required"));
        }
        if self
            .retained_bytes
            .is_some_and(|n| n == 0 || n as u64 > 9_007_199_254_740_991)
        {
            return Err(Error::unsupported(
                "retainedBytes",
                "must be a positive safe integer",
            ));
        }
        if self
            .max_tokens
            .is_some_and(|n| n == 0 || n > 9_007_199_254_740_991)
        {
            return Err(Error::unsupported(
                "maxTokens",
                "must be a positive safe integer",
            ));
        }
        if self.output_schema.as_ref().is_some_and(|s| !s.is_object()) {
            return Err(Error::unsupported(
                "outputSchema",
                "a JSON schema object is required",
            ));
        }
        if self.fork.is_some() && self.resume.is_none() {
            return Err(Error::unsupported("fork", "fork requires resume"));
        }
        if self
            .resume_cwd_page_timeout_ms
            .is_some_and(|t| t == 0 || t > i32::MAX as u64)
        {
            return Err(Error::unsupported(
                "resumeCwdPageTimeoutMs",
                "page timeout must be a positive timer interval",
            ));
        }
        if self
            .resume
            .as_deref()
            .is_some_and(|s| s.trim().is_empty() || s.starts_with('-') || s.contains('\0'))
        {
            return Err(Error::unsupported("resume", "invalid session ID"));
        }
        if self
            .fork
            .as_ref()
            .and_then(|f| f.through.as_deref())
            .is_some_and(|s| s.trim().is_empty() || s.contains('\0'))
        {
            return Err(Error::unsupported("fork", "invalid fork anchor"));
        }
        if self.ephemeral == Some(true) && self.resume.is_some() && self.fork.is_none() {
            return Err(Error::unsupported(
                "ephemeral",
                "cannot resume an ephemeral session",
            ));
        }
        if self.effort_fallback.is_some() && self.effort.is_none() {
            return Err(Error::unsupported("effortFallback", "requires effort"));
        }
        if self.service_tier_fallback.is_some() && self.service_tier.is_none() {
            return Err(Error::unsupported(
                "serviceTierFallback",
                "requires serviceTier",
            ));
        }
        if self
            .env
            .iter()
            .any(|(k, v)| invalid_variable(k, v.as_deref().unwrap_or_default()))
        {
            return Err(Error::unsupported("env", "invalid environment entry"));
        }
        if self.launch_args.iter().any(|s| s.contains('\0')) {
            return Err(Error::unsupported("launchArgs", "invalid launch argument"));
        }
        for (k, v, expected) in [
            ("modelRequests", &self.model_requests, "latest"),
            (
                "serviceTierFallback",
                &self.service_tier_fallback,
                "default",
            ),
            ("nativeMemoryDefault", &self.native_memory_default, "off"),
            ("sessionLogUpload", &self.session_log_upload, "off"),
            ("nativePermissions", &self.native_permissions, "inherit"),
            ("userQuestions", &self.user_questions, "host"),
        ] {
            if v.as_ref().is_some_and(|s| s != expected) {
                return Err(Error::unsupported(k, format!("expected {expected}")));
            }
        }
        let mut seen = std::collections::HashSet::new();
        for server in &self.mcp_servers {
            server.validate()?;
            if !seen.insert(server.name()) {
                return Err(Error::unsupported("mcpServers", "duplicate server name"));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedImage {
    pub path: PathBuf,
    pub media_type: String,
    pub data: String,
}
fn image_type(image: &InputImage) -> Option<&str> {
    let ext = image
        .path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let ty = image.media_type.as_deref().unwrap_or(match ext.as_str() {
        "png" => "image/png",
        "jpeg" | "jpg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => "",
    });
    matches!(ty, "image/png" | "image/jpeg" | "image/webp" | "image/gif").then_some(ty)
}
fn unreadable(image: &InputImage, e: std::io::Error) -> Error {
    Error::Rejected {
        code: RejectionCode::Error,
        reason: format!("cannot read image {}: {e}", image.path.display()),
    }
}
fn validate_images(images: &[InputImage], supported: bool) -> Result<()> {
    if !images.is_empty() && !supported {
        return Err(Error::unsupported(
            "images",
            "this runtime takes no image input",
        ));
    }
    for image in images {
        if image_type(image).is_none() {
            return Err(Error::unsupported(
                "images",
                format!(
                    "not a png, jpeg, gif or webp image: {}",
                    image.path.display()
                ),
            ));
        }
        let m = image.path.metadata().map_err(|e| unreadable(image, e))?;
        if !m.is_file() {
            return Err(Error::Rejected {
                code: RejectionCode::Error,
                reason: format!("expected a regular image file: {}", image.path.display()),
            });
        }
        #[cfg(unix)]
        nix::unistd::access(&image.path, nix::unistd::AccessFlags::R_OK)
            .map_err(|e| unreadable(image, e.into()))?;
        #[cfg(not(unix))]
        std::fs::File::open(&image.path).map_err(|e| unreadable(image, e))?;
    }
    Ok(())
}
fn image_refusal(error: Error) -> ResponseBody {
    match error {
        Error::UnsupportedOption { reason, .. } => {
            ResponseBody::rejected(RejectionCode::Unsupported, reason)
        }
        Error::Rejected { code, reason } => ResponseBody::rejected(code, reason),
        _ => ResponseBody::rejected(RejectionCode::Error, error.to_string()),
    }
}
/// Check the whole batch without reading image bytes into memory.
pub fn input_images_refusal(
    capabilities: &SessionCapabilities,
    images: &[InputImage],
) -> Option<ResponseBody> {
    validate_images(images, capabilities.images)
        .err()
        .map(image_refusal)
}
pub async fn load_images(images: &[InputImage], supported: bool) -> Result<Vec<LoadedImage>> {
    validate_images(images, supported)?;
    let mut result = Vec::with_capacity(images.len());
    for image in images {
        let ty = image_type(image).expect("validated image type");
        let data = tokio::fs::read(&image.path)
            .await
            .map_err(|e| unreadable(image, e))?;
        result.push(LoadedImage {
            path: image.path.clone(),
            media_type: ty.into(),
            data: base64::engine::general_purpose::STANDARD.encode(data),
        });
    }
    Ok(result)
}
pub async fn with_input_images<F, Fut>(
    capabilities: &SessionCapabilities,
    images: &[InputImage],
    deliver: F,
) -> ResponseBody
where
    F: FnOnce(Vec<LoadedImage>) -> Fut,
    Fut: Future<Output = ResponseBody>,
{
    match load_images(images, capabilities.images).await {
        Ok(loaded) => deliver(loaded).await,
        Err(e) => image_refusal(e),
    }
}
