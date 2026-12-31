//! Inspect installed runtimes under one deadline. The default local depth
//! skips network account checks, model discovery and all native inventories.
use crate::*;
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_with::skip_serializing_none;
use std::{collections::HashSet, future::Future};
use tokio::{
    sync::Semaphore,
    time::{Duration, Instant, sleep_until},
};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Probe<T> {
    Ok {
        value: T,
        observed_at: UtcInstant,
    },
    Failed {
        reason: String,
        observed_at: UtcInstant,
    },
    TimedOut {
        observed_at: UtcInstant,
    },
    Skipped {
        because: ProbeSkip,
    },
    Unsupported,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProbeSkip {
    NotInstalled,
    LoggedOut,
    Depth,
}
impl<T> Probe<T> {
    pub fn value(&self) -> Option<&T> {
        match self {
            Self::Ok { value, .. } => Some(value),
            _ => None,
        }
    }
    fn failed(reason: &str) -> Self {
        Self::Failed {
            reason: reason.into(),
            observed_at: observed_now(),
        }
    }
    fn timed_out() -> Self {
        Self::TimedOut {
            observed_at: observed_now(),
        }
    }
    fn flat_map<U>(self, f: impl FnOnce(T, UtcInstant) -> Probe<U>) -> Probe<U> {
        match self {
            Self::Ok { value, observed_at } => f(value, observed_at),
            Self::Failed {
                reason,
                observed_at,
            } => Probe::Failed {
                reason,
                observed_at,
            },
            Self::TimedOut { observed_at } => Probe::TimedOut { observed_at },
            Self::Skipped { because } => Probe::Skipped { because },
            Self::Unsupported => Probe::Unsupported,
        }
    }
}
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrientationDepth {
    #[default]
    Local,
    Account,
    Models,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrientationInclude {
    Customization,
}
#[derive(Clone, Default)]
pub struct OrientOptions {
    pub env: Environment,
    pub depth: OrientationDepth,
    pub runtimes: Option<Vec<String>>,
    /// Explicit opt-in. Native inventories can load configuration and connect to MCP.
    pub include: Vec<OrientationInclude>,
    pub timeout: Option<Duration>,
    pub signal: Option<CancellationToken>,
}
#[skip_serializing_none]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Customization {
    pub skills: Option<usize>,
    pub commands: Option<usize>,
    pub mcp_servers: Option<usize>,
    pub tools: Option<usize>,
}
#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeOrientation {
    pub id: String,
    pub brand: RuntimeBrand,
    pub verified_platforms: Option<Vec<String>>,
    pub credentials: Option<Value>,
    pub installation: Probe<InstallationSnapshot>,
    pub session_capabilities: Option<SessionCapabilityDeclaration>,
    pub auth: Probe<AuthStatus>,
    pub providers: Option<Probe<Vec<ProviderAuthStatus>>>,
    pub account_usage: Option<Probe<AccountUsageSnapshot>>,
    pub models: Option<Probe<Vec<ModelEntry>>>,
    pub customization: Option<Probe<Customization>>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Orientation {
    pub observed_at: UtcInstant,
    pub depth: OrientationDepth,
    pub runtimes: Vec<RuntimeOrientation>,
}

struct Budget<'a> {
    until: Instant,
    slots: &'a Semaphore,
    query: QueryOptions,
}
impl Budget<'_> {
    async fn run<T, F: Future<Output = Result<T>>>(
        &self,
        supported: bool,
        limited: bool,
        f: impl FnOnce(QueryOptions) -> F,
    ) -> Probe<T> {
        if !supported {
            return Probe::Unsupported;
        }
        let until = self.until.min(Instant::now() + Duration::from_secs(30));
        if until <= Instant::now() {
            return Probe::timed_out();
        }
        let op = async {
            let _permit = if limited {
                Some(self.slots.acquire().await.map_err(|_| Error::Cancelled)?)
            } else {
                None
            };
            let left = until.saturating_duration_since(Instant::now());
            if left.as_millis() == 0 {
                return Err(Error::timeout("orientation"));
            }
            f(self.query.clone().timeout(left)).await
        };
        tokio::select! {
            biased;
            _=sleep_until(until)=>Probe::timed_out(),
            result=Box::pin(op)=>match result{
                Ok(value)=>Probe::Ok{value,observed_at:observed_now()},
                Err(Error::UnsupportedOption{option,..}) if option=="env"=>Probe::Unsupported,
                Err(Error::Timeout(_))=>Probe::timed_out(),
                Err(_)=>Probe::failed("The runtime query failed")
            }
        }
    }
}
fn absent<T>(probe: &Probe<Installation>, supported: bool) -> Probe<T> {
    if !supported {
        return Probe::Unsupported;
    }
    probe.clone().flat_map(|value, _| {
        if matches!(value, Installation::NotFound) {
            Probe::Skipped {
                because: ProbeSkip::NotInstalled,
            }
        } else {
            Probe::Unsupported
        }
    })
}
fn customization_count(kind: InventoryKind, view: InventoryView, items: &[Value]) -> Option<usize> {
    if matches!(view, InventoryView::Context | InventoryView::McpOnly) {
        return None;
    }
    let key = if kind == InventoryKind::Skills {
        "scope"
    } else {
        "source"
    };
    let mut count = 0;
    for item in items {
        match item.get(key)?.as_str()? {
            "user" => count += 1,
            "builtin" | "project" | "local" => {}
            _ if kind == InventoryKind::Skills => {}
            _ => return None,
        }
    }
    Some(count)
}
fn summarize(results: Vec<(InventoryKind, Probe<InventoryResult>)>) -> Probe<Customization> {
    if results
        .iter()
        .any(|(_, p)| matches!(p, Probe::TimedOut { .. }))
    {
        return Probe::timed_out();
    }
    let mut value = Customization::default();
    for (kind, p) in results {
        match p {
            Probe::Failed { .. }
            | Probe::Ok {
                value:
                    InventoryResult::Unavailable { .. } | InventoryResult::Ok { partial: true, .. },
                ..
            } => return Probe::failed("A native inventory failed or was incomplete"),
            Probe::Ok {
                value: InventoryResult::Ok { view, items, .. },
                ..
            } => {
                let n = customization_count(kind, view, &items);
                match kind {
                    InventoryKind::Skills => value.skills = n,
                    InventoryKind::Tools => value.tools = n,
                    InventoryKind::Commands => value.commands = n,
                    InventoryKind::McpServers => value.mcp_servers = n,
                }
            }
            _ => {}
        }
    }
    if value == Customization::default() {
        Probe::Unsupported
    } else {
        Probe::Ok {
            value,
            observed_at: observed_now(),
        }
    }
}
async fn customization(
    runtime: &Runtime,
    ins: &Installation,
    budget: &Budget<'_>,
) -> Probe<Customization> {
    budget
        .run(true, false, |_| async {
            let temporary = tempfile::Builder::new().prefix("oar-orient-").tempdir()?;
            let cwd = temporary.path().canonicalize()?;
            let results = join_all(InventoryKind::ALL.into_iter().map(|kind| {
                let cwd = cwd.clone();
                async move {
                    let result = budget
                        .run(runtime.supports(kind.as_str()), true, |mut q| async move {
                            q.cwd = cwd;
                            runtime.inventory(kind, ins, &q).await
                        })
                        .await;
                    (kind, result)
                }
            }))
            .await;
            Ok(summarize(results))
        })
        .await
        .flat_map(|r, _| r)
}
async fn read(
    runtime: &Runtime,
    options: &OrientOptions,
    until: Instant,
    slots: &Semaphore,
) -> RuntimeOrientation {
    let local = options.depth == OrientationDepth::Local;
    let models = options.depth == OrientationDepth::Models;
    let include = options.include.contains(&OrientationInclude::Customization);
    let mut query = QueryOptions {
        signal: options.signal.clone(),
        ..Default::default()
    };
    if !runtime.refused_session_options.contains_key("env") {
        query.env = options.env.clone()
    }
    let budget = Budget {
        until: until.min(Instant::now() + Duration::from_secs(45)),
        slots,
        query,
    };
    let installation = budget
        .run(runtime.supports("installation"), false, |q| async move {
            runtime
                .probe(&ProbeOptions {
                    env: q.env,
                    timeout: q.timeout,
                })
                .await
        })
        .await;
    let mut output = RuntimeOrientation {
        id: runtime.id.clone(),
        brand: runtime.brand(),
        credentials: runtime.credentials.clone(),
        verified_platforms: runtime.verified_platforms.clone(),
        auth: absent(&installation, runtime.supports("authStatus")),
        providers: runtime
            .supports("providers")
            .then(|| absent(&installation, true)),
        account_usage: (!local).then(|| absent(&installation, runtime.supports("accountUsage"))),
        models: models.then(|| absent(&installation, runtime.supports("listModels"))),
        customization: include.then(|| absent(&installation, runtime.supports("skills"))),
        installation,
        session_capabilities: None,
    };
    let Some(ins) = output.installation.value().filter(|v| v.is_available()) else {
        return output;
    };
    output.session_capabilities = Some(installed_session_capabilities(runtime, ins));
    let auth = async {
        if local && runtime.supports("authStatus") && !runtime.local_auth_status() {
            return Probe::Skipped {
                because: ProbeSkip::Depth,
            };
        }
        budget
            .run(runtime.supports("authStatus"), false, |q| async move {
                runtime.auth_status(ins, &q).await
            })
            .await
    };
    let providers = async {
        if !runtime.supports("providers") {
            return None;
        }
        Some(
            budget
                .run(true, false, |query| async move {
                    runtime
                        .providers(
                            ins,
                            &ProviderAuthReadOptions {
                                query,
                                resolve: !local,
                            },
                        )
                        .await
                })
                .await,
        )
    };
    (output.auth, output.providers) = tokio::join!(auth, providers);
    let logged_out = output.auth.value().is_some_and(AuthStatus::logged_out);
    let usage = async {
        if local {
            return None;
        }
        if logged_out && runtime.supports("accountUsage") {
            return Some(Probe::Skipped {
                because: ProbeSkip::LoggedOut,
            });
        }
        Some(
            budget
                .run(runtime.supports("accountUsage"), false, |q| async move {
                    runtime.account_usage(ins, &q.into()).await
                })
                .await,
        )
    };
    let listing = async {
        if !models {
            return None;
        }
        if logged_out && runtime.supports("listModels") {
            return Some(Probe::Skipped {
                because: ProbeSkip::LoggedOut,
            });
        }
        let result = budget
            .run(runtime.supports("listModels"), true, |q| async move {
                runtime.list_models(ins, &q).await
            })
            .await;
        Some(result.flat_map(|v, observed_at| match v {
            ListModelsResult::Ok { models } => Probe::Ok {
                value: models,
                observed_at,
            },
            ListModelsResult::Unsupported { .. } => Probe::Unsupported,
            ListModelsResult::Unauthenticated { .. } => Probe::Skipped {
                because: ProbeSkip::LoggedOut,
            },
        }))
    };
    let inventories = async {
        if include {
            Some(customization(runtime, ins, &budget).await)
        } else {
            None
        }
    };
    (output.account_usage, output.models, output.customization) =
        tokio::join!(usage, listing, inventories);
    output
}
/// Inspect an ordered subset. Duplicate IDs are collapsed at their first
/// occurrence. Cancellation stops all probes, while timeouts are per field.
pub async fn orient(registry: &RuntimeRegistry, options: &OrientOptions) -> Result<Orientation> {
    let signal = options.signal.clone().unwrap_or_default();
    if signal.is_cancelled() {
        return Err(Error::Cancelled);
    }
    let timeout = options.timeout.unwrap_or(Duration::from_secs(60));
    if timeout.as_millis() == 0 || timeout.as_millis() > i32::MAX as u128 {
        return Err(Error::invalid(
            "orientation timeout must fit a positive timer",
        ));
    }
    let runtime_list = if let Some(ids) = &options.runtimes {
        let mut seen = HashSet::new();
        ids.iter()
            .filter(|id| seen.insert(id.as_str()))
            .map(|id| registry.require(id))
            .collect::<Result<Vec<_>>>()?
    } else {
        registry.iter().collect()
    };
    let slots = Semaphore::new(2);
    let until = Instant::now() + timeout;
    let all = join_all(
        runtime_list
            .into_iter()
            .map(|r| Box::pin(read(r, options, until, &slots))),
    );
    tokio::select! {
        biased;
        _=signal.cancelled()=>Err(Error::Cancelled),
        runtimes=all=>if signal.is_cancelled(){Err(Error::Cancelled)}else{Ok(Orientation{observed_at:observed_now(),depth:options.depth,runtimes})}
    }
}
impl RuntimeRegistry {
    pub async fn orient(&self, options: &OrientOptions) -> Result<Orientation> {
        orient(self, options).await
    }
}
impl Runtime {
    pub async fn orient(&self, options: &OrientOptions) -> Result<RuntimeOrientation> {
        let options = OrientOptions {
            runtimes: None,
            ..options.clone()
        };
        orient(&RuntimeRegistry::new([self.clone()])?, &options)
            .await?
            .runtimes
            .pop()
            .ok_or_else(|| Error::UnknownRuntime(self.id.clone()))
    }
}
