use super::*;
use crate::installation::env_value;
use std::path::PathBuf;
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BottegaChildProcess {
    pub command: PathBuf,
    pub args: Vec<String>,
}
#[derive(Clone, Default)]
pub struct BottegaRuntimeOptions {
    /// Lazy child recipe for a Bottega carried by the application.
    pub carried: Option<Arc<dyn Fn() -> Result<BottegaChildProcess> + Send + Sync>>,
}
pub fn create_bottega_runtime(options: BottegaRuntimeOptions) -> Runtime {
    Runtime::configured(catalog().runtimes["bottega"].clone(), options)
}
pub(crate) async fn probe(runtime: &Runtime, o: &ProbeOptions) -> Result<Installation> {
    if env_value(&o.env, "OAR_BOTTEGA_BIN").is_some_and(|s| !s.is_empty()) {
        return probe_installation("bottega", o).await;
    }
    if runtime
        .config::<BottegaRuntimeOptions>()
        .is_some_and(|c| c.carried.is_some())
    {
        return Ok(Installation::bundled());
    }
    probe_installation("bottega", o).await
}
pub(super) fn command(runtime: &Runtime, ins: &Installation, o: &SessionOptions) -> Result<Launch> {
    let child = match ins {
        Installation::Available {
            via: InstallationVia::Bundled,
            ..
        } => {
            let carried = runtime
                .config::<BottegaRuntimeOptions>()
                .and_then(|c| c.carried.as_ref())
                .ok_or_else(|| {
                    Error::Unavailable(
                        "An executable or an explicit Bottega child recipe is required".into(),
                    )
                })?;
            carried()?
        }
        _ => BottegaChildProcess {
            command: ins.command()?.into(),
            args: vec![],
        },
    };
    let launch = Launch::new(child.command).args(child.args).with_options(o);
    launch.redactor.remember_runtime("bottega", &launch.env);
    Ok(launch)
}
pub(crate) async fn models(
    runtime: &Runtime,
    ins: &Installation,
    o: &SessionOptions,
) -> Result<ListModelsResult> {
    let launch = command(runtime, ins, o)?.args(["models", "--json", "--stale"]);
    let out = launch.capture(Duration::from_secs(30), None).await?;
    if !out.success {
        let code = out.code.map(|n| format!(" ({n})")).unwrap_or_default();
        let detail = out
            .stderr
            .trim()
            .lines()
            .next_back()
            .map(|l| format!(": {l}"))
            .unwrap_or_default();
        return Ok(ListModelsResult::unsupported(format!(
            "bottega models --json failed{code}{detail}"
        )));
    }
    let mut v = serde_json::from_str::<Value>(&out.stdout).unwrap_or_default();
    if !v["models"].is_array() {
        return Ok(ListModelsResult::unsupported(
            "bottega models --json printed no model list",
        ));
    }
    launch.redactor.value(&mut v);
    let models = discovery::project_bottega_models(&v);
    Ok(if models.is_empty() {
        ListModelsResult::Unauthenticated{detail:Some("No bottega provider has credentials: set a provider's API key (OPENROUTER_API_KEY, ANTHROPIC_API_KEY, ...) or add one with bottega's key file.".into())}
    } else {
        ListModelsResult::Ok { models }
    })
}
