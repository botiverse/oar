use super::*;
use std::{sync::OnceLock, time::Instant};

/// Placement for one session, after evaluating the selected installation.
#[derive(Debug, Clone, Copy)]
pub struct SessionOpenContext {
    pub requested: PlacementRequest,
    pub placement: Option<SessionPlacement>,
    pub open_started_at: Option<Instant>,
}
type Refusal = Arc<dyn Fn(&Installation) -> Option<String> + Send + Sync>;
type Factory = Arc<dyn Fn() -> Arc<dyn RuntimeBackend> + Send + Sync>;
/// Explicit opt-in to shared execution. A host must check each installation
/// and provide an opener that manages its own process and session leases.
#[derive(Clone)]
pub struct SharedPlacement {
    refusal: Refusal,
    make: Factory,
    backend: Arc<OnceLock<Arc<dyn RuntimeBackend>>>,
}
impl SharedPlacement {
    pub fn new<B: RuntimeBackend>(
        refusal: impl Fn(&Installation) -> Option<String> + Send + Sync + 'static,
        make: impl Fn() -> B + Send + Sync + 'static,
    ) -> Self {
        Self {
            refusal: Arc::new(refusal),
            make: Arc::new(move || Arc::new(make())),
            backend: Arc::default(),
        }
    }
    fn opener(&self) -> &Arc<dyn RuntimeBackend> {
        self.backend.get_or_init(|| (self.make)())
    }
}
#[derive(Clone, Default)]
pub enum RuntimePlacementOptions {
    #[default]
    Unspecified,
    InProcess,
    Process {
        shared: Option<SharedPlacement>,
    },
}
impl RuntimePlacementOptions {
    pub(super) fn fresh(&self) -> Self {
        if let Self::Process { shared: Some(s) } = self {
            Self::Process {
                shared: Some(SharedPlacement {
                    backend: Arc::default(),
                    ..s.clone()
                }),
            }
        } else {
            self.clone()
        }
    }
    pub(super) fn select<'a>(
        &'a self,
        installation: &Installation,
        requested: PlacementRequest,
        standalone: &'a Arc<dyn RuntimeBackend>,
    ) -> Result<(Option<SessionPlacement>, &'a Arc<dyn RuntimeBackend>)> {
        let unsupported = |why: &str| Error::unsupported("placement", why);
        let (placement, backend) = match self {
            Self::Unspecified if requested != PlacementRequest::Auto => {
                return Err(unsupported(
                    "This adapter does not declare process placement",
                ));
            }
            Self::InProcess if requested != PlacementRequest::Auto => {
                return Err(unsupported("This runtime runs in the host process"));
            }
            Self::Unspecified => (None, standalone),
            Self::InProcess => (Some(SessionPlacement::InProcess), standalone),
            Self::Process { .. } if requested == PlacementRequest::Isolated => {
                (Some(SessionPlacement::Isolated), standalone)
            }
            Self::Process { shared } => {
                let refusal = match shared {
                    Some(shared) => (shared.refusal)(installation),
                    None => Some(
                        "Shared placement has not been verified for this runtime version and platform"
                            .into(),
                    ),
                };
                match (shared, refusal) {
                    (_, Some(reason)) if requested == PlacementRequest::Shared => {
                        return Err(unsupported(&reason));
                    }
                    (Some(s), None) => (Some(SessionPlacement::Shared), s.opener()),
                    _ => (Some(SessionPlacement::Isolated), standalone),
                }
            }
        };
        Ok((placement, backend))
    }
}
/// Register an application-defined adapter. Shared processes are an explicit
/// process-only capability, so invalid in-process/shared combinations cannot
/// be constructed. The shared opener is initialized on its first accepted use.
pub fn define_runtime(
    mut info: RuntimeInfo,
    backend: impl RuntimeBackend,
    options: RuntimePlacementOptions,
) -> Runtime {
    info.execution = match &options {
        RuntimePlacementOptions::Unspecified => None,
        RuntimePlacementOptions::InProcess => Some("in_process".into()),
        RuntimePlacementOptions::Process { .. } => Some("process".into()),
    };
    for op in ["skills", "commands", "mcpServers", "tools", "session"] {
        if !info.operations.iter().any(|s| s == op) {
            info.operations.push(op.into())
        }
    }
    let mut runtime = Runtime::custom(info, backend);
    runtime.policy = Some(options);
    runtime
}
