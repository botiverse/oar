//! An ordered registry of built-in and application-defined agent runtimes.
use crate::*;
use async_trait::async_trait;
use indexmap::IndexMap;
use std::ops::Deref;
use std::sync::{Arc, LazyLock};
mod placement;
pub use placement::*;

/// Implement this boundary to register an in-process harness or a custom
/// process transport. An installation probe must not start a model turn.
#[async_trait]
pub trait RuntimeBackend: Send + Sync + 'static {
    /// Opt in only when the status read cannot contact a provider or refresh credentials.
    fn auth_status_local_only(&self) -> bool {
        false
    }
    async fn installation(&self, _o: &ProbeOptions) -> Result<Installation> {
        Ok(Installation::bundled())
    }
    async fn session(
        &self,
        i: &Installation,
        o: SessionOptions,
        placement: PlacementRequest,
    ) -> Result<Session>;
    /// Richer session entry point for adapters registered with define_runtime.
    async fn session_with_context(
        &self,
        i: &Installation,
        o: SessionOptions,
        context: SessionOpenContext,
    ) -> Result<Session> {
        self.session(i, o, context.requested).await
    }
    fn capabilities(&self, _i: &Installation) -> Option<SessionCapabilityDeclaration> {
        None
    }
    fn brand(&self) -> Option<RuntimeBrand> {
        None
    }
    /// Optional native read and account methods for a host-supplied runtime.
    async fn operation(
        &self,
        method: &str,
        _options: &QueryOptions,
        _params: serde_json::Value,
        _events: tokio::sync::mpsc::UnboundedSender<serde_json::Value>,
    ) -> Result<serde_json::Value> {
        Err(Error::unsupported(
            method,
            "this runtime does not provide the operation",
        ))
    }
    async fn list_models_result(
        &self,
        i: &Installation,
        o: &QueryOptions,
    ) -> Result<ListModelsResult> {
        ListModelsResult::values(self.list_models(i, &o.session()).await?)
    }
    async fn list_models(
        &self,
        _i: &Installation,
        _o: &SessionOptions,
    ) -> Result<Vec<serde_json::Value>> {
        Err(Error::unsupported(
            "listModels",
            "runtime does not expose a model catalog",
        ))
    }
}
#[derive(Clone)]
pub struct Runtime {
    info: Arc<RuntimeInfo>,
    pub(crate) backend: Option<Arc<dyn RuntimeBackend>>,
    placement: PlacementRequest,
    policy: Option<RuntimePlacementOptions>,
    config: Option<Arc<dyn std::any::Any + Send + Sync>>,
}
impl std::fmt::Debug for Runtime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Runtime")
            .field("id", &self.id)
            .field("placement", &self.placement)
            .finish_non_exhaustive()
    }
}
impl Deref for Runtime {
    type Target = RuntimeInfo;
    fn deref(&self) -> &Self::Target {
        &self.info
    }
}
impl Runtime {
    pub fn builtin(id: &str) -> Result<Self> {
        if id == "pi" {
            return create_pi_runtime(PiRuntimeOptions::default());
        }
        let info = catalog()
            .runtimes
            .get(id)
            .ok_or_else(|| Error::UnknownRuntime(id.to_owned()))?;
        Ok(Self {
            info: Arc::new(info.clone()),
            backend: None,
            placement: PlacementRequest::Auto,
            policy: None,
            config: None,
        })
    }
    pub fn custom(info: RuntimeInfo, backend: impl RuntimeBackend) -> Self {
        Self {
            info: Arc::new(info),
            backend: Some(Arc::new(backend)),
            placement: PlacementRequest::Auto,
            policy: None,
            config: None,
        }
    }
    pub(crate) fn configured(info: RuntimeInfo, options: impl std::any::Any + Send + Sync) -> Self {
        Self {
            info: Arc::new(info),
            policy: None,
            config: Some(Arc::new(options)),
            backend: None,
            placement: PlacementRequest::Auto,
        }
    }
    pub(crate) fn config<T: std::any::Any>(&self) -> Option<&T> {
        self.config.as_ref()?.downcast_ref()
    }
    pub fn info(&self) -> &RuntimeInfo {
        &self.info
    }
    pub fn placement_request(&self) -> PlacementRequest {
        self.placement
    }
    #[must_use]
    pub fn with_placement(&self, placement: PlacementRequest) -> Self {
        Self {
            placement,
            policy: self.policy.as_ref().map(RuntimePlacementOptions::fresh),
            ..self.clone()
        }
    }
    pub fn brand(&self) -> RuntimeBrand {
        self.backend
            .as_ref()
            .and_then(|b| b.brand())
            .unwrap_or_else(|| self.info.brand())
    }
    pub fn session_capabilities(
        &self,
        installation: &Installation,
    ) -> SessionCapabilityDeclaration {
        let mut declared = self
            .backend
            .as_ref()
            .and_then(|b| b.capabilities(installation))
            .unwrap_or_else(|| self.capabilities_for(installation.version()).clone());
        let mut merged = self.refused_session_options.clone();
        merged.extend(declared.refused_session_options);
        declared.refused_session_options = merged;
        if declared.manual_compaction.is_none() {
            declared.manual_compaction = self.capabilities.manual_compaction.clone()
        }
        declared
    }
    pub fn supports(&self, operation: &str) -> bool {
        self.operations.iter().any(|s| s == operation)
    }
    pub async fn installation(&self) -> Result<Installation> {
        self.probe(&ProbeOptions::default()).await
    }
    pub async fn probe(&self, o: &ProbeOptions) -> Result<Installation> {
        if let Some(custom) = &self.backend {
            return custom.installation(o).await;
        }
        match self.id.as_str() {
            "pi" => runtimes::pi::probe(self, o).await,
            "dsh" => match runtimes::dsh::bridge_path(&o.env) {
                Err(e) => Ok(Installation::missing(e.to_string())),
                Ok(_) => probe_installation("dsh", o).await,
            },
            "bottega" => runtimes::bottega::probe(self, o).await,
            "pi-durable" | "cursor" => Ok(Installation::missing(format!(
                "{} requires a host-provided SDK",
                self.id
            ))),
            "cybion" => Ok(Installation::missing(
                "Cybion requires a configured service endpoint",
            )),
            _ => probe_installation(&self.id, o).await,
        }
    }
    pub async fn open(&self, options: SessionOptions) -> Result<Session> {
        self.check_approvals(&options)?;
        let i = self
            .probe(&ProbeOptions {
                env: options.env.clone(),
                ..Default::default()
            })
            .await
            .map_err(|error| {
                let redactor = Redactor::from_options(&options);
                redactor.remember_runtime(&self.id, &options.env);
                redactor.error(error)
            })?;
        self.session(&i, options).await
    }
    pub async fn session(
        &self,
        installation: &Installation,
        options: SessionOptions,
    ) -> Result<Session> {
        let redactor = Redactor::from_options(&options);
        redactor.remember_runtime(&self.id, &options.env);
        self.open_selected(installation, options)
            .await
            .map_err(|error| redactor.error(error))
    }
    async fn open_selected(
        &self,
        installation: &Installation,
        options: SessionOptions,
    ) -> Result<Session> {
        options.validate()?;
        self.check_approvals(&options)?;
        if !installation.is_available() {
            return Err(Error::Unavailable(match installation {
                Installation::Unsupported { reason, .. } => reason.clone(),
                _ => format!("{} was not found", self.id),
            }));
        }
        let requested = self.placement;
        if let Some(custom) = &self.backend {
            if let Some(policy) = &self.policy {
                let open_started_at = options
                    .on_open_step
                    .as_ref()
                    .map(|_| std::time::Instant::now());
                let (placement, opener) = policy.select(installation, requested, custom)?;
                let context = SessionOpenContext {
                    requested,
                    placement,
                    open_started_at,
                };
                return opener
                    .session_with_context(installation, options, context)
                    .await;
            }
            return custom.session(installation, options, requested).await;
        }
        self.session_capabilities(installation).validate(&options)?;
        let runtime = self.id.as_str();
        match runtime {
            "claude" | "qwen" | "qoder" => {
                runtimes::stream::open(runtime, installation, options, requested).await
            }
            "pi" => runtimes::pi::configured_open(self, installation, options, requested).await,
            "morph" => runtimes::morph::open(installation, options, requested).await,
            "kimi" => runtimes::kimi::open(installation, options, requested).await,
            "dsh" => runtimes::dsh::open(installation, options, requested).await,
            "muse" => runtimes::muse::open(installation, options, requested).await,
            "factory" => runtimes::factory::open(installation, options, requested).await,
            "bottega" => {
                runtimes::bottega::configured_open(self, installation, options, requested).await
            }
            "codex" => runtimes::codex::open(installation, options, requested).await,
            id if runtimes::acp::RUNTIMES.contains(&id) => {
                runtimes::acp::open(id, installation, options, requested).await
            }
            _ => Err(Error::Unavailable(format!(
                "no session backend registered for {runtime}"
            ))),
        }
    }
}
#[async_trait]
impl RuntimeBackend for testing::ScriptedRuntime {
    async fn session(
        &self,
        _: &Installation,
        o: SessionOptions,
        p: PlacementRequest,
    ) -> Result<Session> {
        if p != PlacementRequest::Auto {
            return Err(Error::unsupported(
                "placement",
                "scripted runtimes run in the host process",
            ));
        }
        self.session(o).await
    }
    async fn list_models(
        &self,
        _: &Installation,
        _: &SessionOptions,
    ) -> Result<Vec<serde_json::Value>> {
        Ok(vec![
            serde_json::json!({"id":self.model,"name":self.model,"default":true}),
        ])
    }
}
impl From<testing::ScriptedRuntime> for Runtime {
    fn from(r: testing::ScriptedRuntime) -> Self {
        let info = RuntimeInfo {
            id: r.id.clone(),
            refused_session_options: [("approvals".into(), testing::APPROVAL_REFUSAL.into())]
                .into(),
            execution: Some("in_process".into()),
            operations: vec!["installation".into(), "listModels".into(), "session".into()],
            capabilities: SessionCapabilityDeclaration {
                images: Some(true),
                steer: Some(r.steer),
                ..Default::default()
            },
            ..Default::default()
        };
        Self::custom(info, r)
    }
}
#[derive(Debug, Clone, Default)]
pub struct RuntimeRegistry {
    runtimes: IndexMap<String, Runtime>,
}
impl RuntimeRegistry {
    pub fn new(runtimes: impl IntoIterator<Item = Runtime>) -> Result<Self> {
        let mut registry = Self::default();
        for runtime in runtimes {
            registry.register(runtime)?
        }
        Ok(registry)
    }
    pub fn register(&mut self, runtime: impl Into<Runtime>) -> Result<()> {
        let runtime = runtime.into();
        if self.runtimes.contains_key(&runtime.id) {
            return Err(Error::DuplicateRuntime(runtime.id.clone()));
        }
        self.runtimes.insert(runtime.id.clone(), runtime);
        Ok(())
    }
    pub fn get(&self, id: &str) -> Option<&Runtime> {
        self.runtimes.get(id)
    }
    pub fn require(&self, id: &str) -> Result<&Runtime> {
        self.get(id)
            .ok_or_else(|| Error::UnknownRuntime(id.to_owned()))
    }
    pub fn list(&self) -> Vec<Runtime> {
        self.runtimes.values().cloned().collect()
    }
    pub fn iter(&self) -> impl ExactSizeIterator<Item = &Runtime> {
        self.runtimes.values()
    }
}
pub fn create_runtime_registry(
    runtimes: impl IntoIterator<Item = Runtime>,
) -> Result<RuntimeRegistry> {
    RuntimeRegistry::new(runtimes)
}
fn selected(ids: &[String]) -> RuntimeRegistry {
    RuntimeRegistry::new(
        ids.iter()
            .map(|id| Runtime::builtin(id).expect("registered runtime")),
    )
    .expect("unique catalog")
}
pub static DEFAULT_RUNTIMES: LazyLock<RuntimeRegistry> =
    LazyLock::new(|| selected(&catalog().defaults));
pub fn default_runtimes() -> &'static RuntimeRegistry {
    &DEFAULT_RUNTIMES
}
pub fn community_runtimes() -> RuntimeRegistry {
    selected(&catalog().community)
}
/// Standalone CLI distribution, including its installer and updater.
pub fn pi_cli_runtime() -> Runtime {
    create_pi_runtime(PiRuntimeOptions::cli("pi")).expect("valid standalone Pi options")
}
pub fn runtime(id: &str) -> Result<Runtime> {
    Runtime::builtin(id)
}
macro_rules! factory{
    ($($name:ident:$runtime:literal),+$(,)?)=>{$(pub fn $name()->Runtime{Runtime::builtin($runtime).expect("built-in runtime")})+}
}
factory!(antigravity_runtime:"antigravity",bottega_runtime:"bottega",claude_runtime:"claude",codex_runtime:"codex",
    codebuddy_runtime:"codebuddy",devin_runtime:"devin",dsh_runtime:"dsh",factory_runtime:"factory",grok_runtime:"grok",
    kimi_runtime:"kimi",muse_runtime:"muse",opencode_runtime:"opencode",pi_runtime:"pi",qwen_runtime:"qwen",qoder_runtime:"qoder",
    create_bub_runtime:"bub",create_dim_runtime:"dim",create_fx_runtime:"fx",create_minimax_code_runtime:"minimax-code",create_oi_runtime:"oi",create_vibe_runtime:"vibe",create_morph_runtime:"morph");
