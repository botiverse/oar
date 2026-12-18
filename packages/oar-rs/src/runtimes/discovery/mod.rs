//! Catalog reads never submit a message or require a running OAR session.
use super::wire::{Codec, Wire, WireOptions};
use super::*;
use crate::process::Launch;
use std::{collections::HashSet, sync::Arc, time::Duration};
mod native;
mod profiles;
pub use native::{
    project_bottega_models, project_claude_models, project_codex_models, project_dsh_models,
    project_factory_models, project_muse_models, project_qoder_models, project_qwen_models,
};
pub use profiles::project_acp_models;

pub(crate) fn trimmed(v: &Value, k: &str) -> Option<String> {
    v[k].as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}
pub(crate) fn effort(v: &Value) -> Option<String> {
    v.as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| first_string(v, &["effort", "id"]))
}
pub(crate) fn efforts(v: &Value) -> Option<Vec<String>> {
    v.as_array().map(|a| {
        a.iter()
            .filter_map(|e| e.as_str().map(str::to_owned).or_else(|| effort(e)))
            .collect()
    })
}
fn ready(models: Vec<ModelEntry>) -> ListModelsResult {
    ListModelsResult::Ok { models }
}
fn unauth(detail: impl Into<String>) -> ListModelsResult {
    ListModelsResult::Unauthenticated {
        detail: Some(detail.into()),
    }
}
fn unsupported(reason: impl Into<String>) -> ListModelsResult {
    ListModelsResult::unsupported(reason)
}
fn version_error(current: &str, required: &str) -> ListModelsResult {
    ListModelsResult::Unsupported {
        reason: format!("version {current} does not meet the required version {required}"),
        code: Some("version_unsupported".into()),
        installed_version: Some(current.into()),
        required_version: Some(required.into()),
    }
}
fn auth_error(detail: &str) -> bool {
    let s = detail.to_lowercase();
    ["log in", "logged in", "login", "auth", "api key", "sign in"]
        .iter()
        .any(|p| s.contains(p))
}
impl Runtime {
    /// Ask a runtime for the models selectable in the requested project.
    /// A missing login is a result, while process or protocol failures are errors.
    pub async fn list_models(
        &self,
        ins: &Installation,
        o: &QueryOptions,
    ) -> Result<ListModelsResult> {
        let id = self.id.as_str();
        if !self.supports("listModels") {
            return Ok(unsupported(format!("{id} does not expose a model catalog")));
        }
        if let Installation::Unsupported {
            code: InstallationCode::VersionUnsupported,
            installed_version: Some(current),
            required_version: Some(required),
            ..
        } = ins
        {
            return Ok(version_error(current, required));
        }
        let seconds = match id {
            "codex" | "claude" | "muse" | "pi" => 15,
            "dsh" | "morph" => 60,
            _ => 30,
        };
        let session = o.session();
        o.run(&format!("{id} model listing"), seconds, async {
            if !ins.is_available() {
                return Ok(unsupported(format!("{id} is unavailable")));
            }
            if let Some(b) = &self.backend {
                return b.list_models_result(ins, o).await;
            }
            if id == "bottega" {
                return bottega::models(self, ins, &session).await;
            }
            if id != "pi" && ins.command().is_err() {
                return Ok(unsupported(format!(
                    "{id} model listing requires an executable or a host-supplied backend"
                )));
            }
            match id {
                "codex" => native::codex_catalog(ins, &session).await,
                "claude" | "qwen" | "qoder" => native::streams(id, ins, &session).await,
                "factory" | "muse" | "pi" | "dsh" => native::local(self, ins, &session).await,
                "morph" => {
                    if !o.env.is_empty() {
                        return Err(Error::unsupported(
                            "env",
                            "the shared Morph Console cannot use a reader-specific environment",
                        ));
                    }
                    ListModelsResult::values(morph::models(ins, &morph::state_dir(&o.env)?).await?)
                }
                _ => profiles::catalog(id, ins, &session).await,
            }
        })
        .await
    }
}
pub(crate) async fn codex_client(
    ins: &Installation,
    o: &SessionOptions,
    name: &str,
) -> Result<Arc<Wire>> {
    let launch =
        Launch::new(ins.command()?)
            .with_options(o)
            .args(["app-server", "--listen", "stdio://"]);
    launch.redactor.remember_runtime("codex", &o.env);
    let w = Wire::open(launch, WireOptions::new(Codec::Codex))?;
    w.startup(async {
        w.call(
            "initialize",
            json!({"clientInfo":{"name":name,"version":"0"},"capabilities":{"experimentalApi":true}}),
        ).await?;
        w.notify("initialized", json!({})).await
    }).await?;
    Ok(w)
}
pub(crate) async fn muse_client(
    ins: &Installation,
    o: &SessionOptions,
    name: &str,
) -> Result<Arc<Wire>> {
    let launch = Launch::new(ins.command()?).with_options(o).args([
        "serve",
        "--provider",
        "meta",
        "--disable-sandbox",
    ]);
    let w = Wire::open(launch, WireOptions::new(Codec::Rpc))?;
    muse::initialize(&w, name, json!({"experimentalApi":true})).await?;
    Ok(w)
}
pub(crate) fn claude_client(ins: &Installation, o: &SessionOptions) -> Result<Arc<Wire>> {
    let mut launch = Launch::new(ins.command()?).with_options(o).args([
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--settings",
        r#"{"disableAllHooks":true}"#,
        "--strict-mcp-config",
        "--mcp-config",
        r#"{"mcpServers":{}}"#,
    ]);
    launch.env = stream::claude_env(o);
    Wire::open(launch, WireOptions::new(Codec::Stream))
}
pub(crate) use profiles::default_state;
