use super::wire::{Codec, Wire, WireOptions};
use super::*;
use crate::process::Launch;
use InventoryKind::*;
use InventoryUnavailable::*;
use InventoryUnsupported::*;
use InventoryView::*;
use SkillScope::*;
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    time::Duration,
};
mod file;
mod remote;
mod skills;
type Snapshot = InventoryResult<Value>;
fn ok<T: Serialize>(
    o: &SessionOptions,
    view: InventoryView,
    items: Vec<T>,
    partial: bool,
) -> Result<Snapshot> {
    Ok(InventoryResult::Ok {
        scope: InventoryScope::Workspace { cwd: o.cwd.clone() },
        observed_at: observed_now(),
        view,
        items: items
            .into_iter()
            .map(serde_json::to_value)
            .collect::<serde_json::Result<_>>()?,
        partial,
    })
}
fn unsupported(code: InventoryUnsupported, why: &str) -> Result<Snapshot> {
    Ok(Snapshot::unsupported(code, why))
}
fn missing() -> Result<Snapshot> {
    unsupported(
        TransportUnavailable,
        "The selected runtime interface does not expose this inventory",
    )
}
fn version(current: &str, required: Option<&str>) -> Result<Snapshot> {
    Ok(Snapshot::Unsupported {
        code: VersionUnsupported,
        installed_version: Some(current.into()),
        required_version: required.map(String::from),
        reason: "This version does not expose a verified inventory interface".into(),
    })
}
fn malformed() -> Error {
    Error::protocol("invalid native inventory response")
}
fn rows(v: &Value) -> Result<&[Value]> {
    v.as_array()
        .filter(|a| a.iter().all(Value::is_object))
        .map(Vec::as_slice)
        .ok_or_else(malformed)
}
fn name(v: &Value) -> Result<String> {
    text(v, "name").ok_or_else(malformed)
}
fn strings(v: &Value, field: &str) -> Result<Option<Vec<String>>> {
    v.get(field)
        .map(|a| {
            a.as_array()
                .ok_or_else(malformed)?
                .iter()
                .map(|s| s.as_str().map(String::from).ok_or_else(malformed))
                .collect()
        })
        .transpose()
}
fn flag(v: &Value, field: &str) -> Result<Option<bool>> {
    v.get(field)
        .map(|b| b.as_bool().ok_or_else(malformed))
        .transpose()
}
fn scope(source: Option<&str>) -> Option<SkillScope> {
    Some(match source? {
        "system" | "bundled" | "builtin" | "Builtin" | "built-in" => Builtin,
        "user" | "personal" | "userSettings" | "user-dsh" | "user-agents" => User,
        "project" | "repo" | "localSettings" | "projectSettings" | "project-dsh"
        | "project-agents" => Project,
        "admin" | "policySettings" => Managed,
        "temporary" | "plugin" | "flagSettings" | "memoryStore" | "syncedSkills" | "extra"
        | "server" | "configToml" | "custom" | "runtime" | "extension" | "automation" => Other,
        _ => return None,
    })
}
async fn json_cli(ins: &Installation, o: &SessionOptions, args: &[&str]) -> Result<Value> {
    let out = Launch::new(ins.command()?)
        .with_options(o)
        .args(args.iter().copied())
        .capture(Duration::from_secs(60), None)
        .await?;
    if !out.success {
        return Err(malformed());
    }
    Ok(serde_json::from_str(&out.stdout)?)
}
impl Runtime {
    pub async fn inventory(
        &self,
        kind: InventoryKind,
        ins: &Installation,
        q: &QueryOptions,
    ) -> Result<InventoryResult> {
        let id = self.id.as_str();
        if !self.supports(kind.as_str()) {
            return missing();
        }
        let mut o = q.session();
        o.cwd = std::path::absolute(&q.cwd)?;
        let result = q
            .run(
                "native inventory",
                if id == "qwen" { 30 } else { 15 },
                async {
                    if id == "cursor" && kind == Skills {
                        return file::cursor(&o).await;
                    }
                    if let Some(b) = &self.backend {
                        let (tx, _) = tokio::sync::mpsc::unbounded_channel();
                        return match b
                            .operation(kind.as_str(), q, json!({"installation":ins}), tx)
                            .await
                        {
                            Ok(v) => Ok(serde_json::from_value(v)?),
                            Err(Error::UnsupportedOption { .. }) => missing(),
                            Err(e) => Err(e),
                        };
                    }
                    if id == "pi" && kind != McpServers {
                        return remote::pi_rpc(&pi::settings(self), ins, &o, kind).await;
                    }
                    if ins.command().is_err() {
                        return unsupported(
                            InstallationUnsupported,
                            "This inventory requires an executable",
                        );
                    }
                    match (id, kind) {
                        ("claude", _) => remote::claude(ins, &o, kind).await,
                        ("codex", Skills | McpServers | Tools) => {
                            remote::codex(ins, &o, kind).await
                        }
                        ("grok", McpServers) => {
                            let v = json_cli(ins, &o, &["inspect", "--json"]).await?;
                            let items = rows(&v["mcpServers"])?
                                .iter()
                                .map(|r| {
                                    Ok(McpServerEntry {
                                        name: name(r)?,
                                        id: name(r)?,
                                        source: text(r, "source"),
                                        ..Default::default()
                                    })
                                })
                                .collect::<Result<_>>()?;
                            ok(&o, Discovered, items, false)
                        }
                        (_, Skills) => skills::read(id, ins, &o).await,
                        _ => missing(),
                    }
                },
            )
            .await;
        match result {
            Ok(r) => Ok(r),
            Err(e @ (Error::Cancelled | Error::Invalid(_))) => Err(e),
            Err(Error::Timeout(_)) => Ok(Snapshot::unavailable(
                Timeout,
                "Native inventory query timed out",
            )),
            Err(Error::RuntimeFailure {
                failure: FailureClass::Auth,
                ..
            }) => Ok(Snapshot::unavailable(
                NotAuthenticated,
                "The runtime requires authentication",
            )),
            Err(_) => Ok(Snapshot::unavailable(
                QueryFailed,
                "Native inventory query failed",
            )),
        }
    }
}
