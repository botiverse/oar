use super::super::opencode;
use super::*;
use acp::thought_option;

fn grok(root: &Value) -> Vec<ModelEntry> {
    let state = root.get("result").unwrap_or(root);
    let current = first_string(state, &["currentModelId", "current_model_id"]);
    list(
        state
            .get("availableModels")
            .unwrap_or(&state["available_models"]),
    )
    .iter()
    .filter_map(|m| {
        if m["hidden"] == true || m["user_selectable"] == false || m["userSelectable"] == false {
            return None;
        }
        let id = first_string(m, &["modelId", "model_id", "id"])?
            .trim()
            .to_owned();
        if id.is_empty() {
            return None;
        }
        let mut entry = ModelEntry::new(&id);
        entry.display_name = ["displayName", "display_name", "name"]
            .iter()
            .find_map(|k| trimmed(m, k));
        entry.default = (current.as_deref().map(str::trim) == Some(id.as_str())).then_some(true);
        let meta = &m["_meta"];
        if meta["supportsReasoningEffort"] != false {
            entry.effort_levels = [m, meta].into_iter().find_map(|v| {
                ["reasoningEfforts", "reasoning_efforts"]
                    .iter()
                    .find_map(|k| efforts(&v[*k]))
            });
            entry.default_effort = [
                "defaultReasoningEffort",
                "default_reasoning_effort",
                "reasoningEffort",
                "reasoning_effort",
            ]
            .iter()
            .find_map(|k| effort(&m[*k]))
            .or_else(|| effort(&meta["reasoningEffort"]))
            .or_else(|| effort(&meta["reasoning_effort"]))
        }
        Some(entry)
    })
    .collect()
}
pub fn project_acp_models(runtime: &str, v: &Value) -> Option<Vec<ModelEntry>> {
    if runtime == "grok" {
        return Some(grok(v));
    }
    let model = list(&v["configOptions"])
        .iter()
        .find(|o| o["id"] == "model")?;
    let current = trimmed(model, "currentValue");
    let thought = thought_option(v).unwrap_or(&Value::Null);
    let mut entries: Vec<_> = list(&model["options"])
        .iter()
        .filter_map(|choice| {
            let id = trimmed(choice, "value")?;
            let selected = current.as_ref() == Some(&id);
            let mut levels = vec![];
            let mut default_effort = selected.then(|| trimmed(thought, "currentValue")).flatten();
            if runtime == "vibe" {
                levels = acp::reader_levels(v, &id)
            }
            if runtime == "minimax-code" {
                let thinking = &choice["_meta"]["minimax-code/model"]["thinking"];
                levels = list(&thinking["effortOptions"])
                    .iter()
                    .filter_map(|e| {
                        e.as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(String::from)
                    })
                    .collect();
                default_effort = trimmed(thinking, "defaultEffort").or(default_effort)
            }
            if selected && levels.is_empty() {
                levels = list(&thought["options"])
                    .iter()
                    .filter_map(|e| {
                        if runtime == "kimi" {
                            effort(&e["value"])
                        } else {
                            trimmed(e, "value")
                        }
                    })
                    .filter(|x| match runtime {
                        "kimi" => x != "off",
                        "codebuddy" => !matches!(x.as_str(), "enabled" | "disabled"),
                        _ => true,
                    })
                    .collect()
            }
            if runtime == "kimi" && selected {
                default_effort = effort(&thought["currentValue"]).filter(|s| s != "off")
            }
            let default_effort = default_effort
                .filter(|s| matches!(runtime, "kimi" | "devin") || levels.contains(s));
            let display_name =
                trimmed(choice, "name").filter(|name| runtime == "kimi" || name != &id);
            Some(ModelEntry {
                id,
                display_name,
                default: selected.then_some(true),
                effort_levels: (!levels.is_empty()).then_some(levels),
                default_effort,
                ..Default::default()
            })
        })
        .collect();
    if runtime == "antigravity" {
        antigravity_families(v, &mut entries)
    }
    Some(entries)
}
fn antigravity_families(v: &Value, entries: &mut Vec<ModelEntry>) {
    let mut bare = HashSet::new();
    let mut extra = vec![];
    let mut levels = std::collections::HashMap::<String, Vec<String>>::new();
    for m in list(&v["models"]["availableModels"]) {
        let Some(id) = trimmed(m, "modelId") else {
            continue;
        };
        if entries.iter().any(|e| e.id == id) {
            bare.insert(id);
            continue;
        }
        let mut candidates = entries
            .iter()
            .filter(|e| id.starts_with(&format!("{}-", e.id)) && id.len() > e.id.len() + 1);
        if let Some(family) = candidates.next()
            && candidates.next().is_none()
        {
            let menu = levels.entry(family.id.clone()).or_default();
            let level = id[family.id.len() + 1..].to_owned();
            if !menu.contains(&level) {
                menu.push(level)
            }
        } else if !extra.iter().any(|e: &ModelEntry| e.id == id) {
            extra.push(ModelEntry {
                display_name: trimmed(m, "name").filter(|s| s != &id),
                id,
                effort_unavailable_reason: Some(
                    "Native model entry could not be associated with a unique model and effort."
                        .into(),
                ),
                ..Default::default()
            })
        }
    }
    let has = !levels.is_empty() || thought_option(v).is_some();
    for entry in entries.iter_mut().filter(|e| e.effort_levels.is_none()) {
        entry.effort_levels = levels.remove(&entry.id);
        if has && entry.effort_levels.is_none() && !bare.contains(&entry.id) {
            entry.effort_unavailable_reason =
                Some("Native catalog did not expose this model's effort menu.".into())
        }
    }
    entries.extend(extra)
}
fn menu(v: &Value) -> Vec<String> {
    thought_option(v)
        .map(|t| {
            list(&t["options"])
                .iter()
                .filter_map(|l| first_string(l, &["value"]))
                .collect()
        })
        .unwrap_or_default()
}
fn selected(v: &Value, id: &str) -> bool {
    list(&v["configOptions"])
        .iter()
        .any(|o| o["id"] == "model" && o["currentValue"] == id)
}
async fn menus(w: &Wire, v: &Value, entries: &mut [ModelEntry]) -> Result<()> {
    let Some(sid) = trimmed(v, "sessionId") else {
        return Ok(());
    };
    let Some(opt) = list(&v["configOptions"])
        .iter()
        .find(|o| o["id"] == "model")
    else {
        return Ok(());
    };
    let Some(original) = first_string(opt, &["currentValue"]) else {
        return Ok(());
    };
    let ids: HashSet<_> = list(&opt["options"])
        .iter()
        .filter_map(|o| first_string(o, &["value"]))
        .collect();
    if !ids.contains(&original) {
        return Ok(());
    }
    let saved = thought_option(v).and_then(|o| first_string(o, &["currentValue"]));
    if let Some(t) = thought_option(v)
        && (key(t, "id").is_empty() || saved.as_ref().is_none_or(|e| !menu(v).contains(e)))
    {
        return Ok(());
    }
    let select = |name: &str, value: &str| {
        w.call(
            "session/set_config_option",
            json!({"sessionId":sid,"configId":name,"value":value}),
        )
    };
    let mut attempted = false;
    for entry in entries.iter_mut().filter(|e| ids.contains(&e.id)) {
        let r = select("model", &entry.id).await;
        if !attempted && r.as_ref().is_err_and(|e| e.native["code"] == -32601) {
            return Ok(());
        }
        attempted = true;
        entry.effort_levels = None;
        entry.default_effort = None;
        entry.effort_unavailable_reason = None;
        if let Ok(out) = r
            && selected(&out, &entry.id)
        {
            let levels = menu(&out);
            if !levels.is_empty() || thought_option(&out).is_none() {
                entry.default_effort = saved
                    .clone()
                    .filter(|e| original == entry.id && levels.contains(e));
                entry.effort_levels = (!levels.is_empty()).then_some(levels);
                continue;
            }
        }
        entry.effort_unavailable_reason =
            Some("Native model selection did not return a confirmed effort menu.".into())
    }
    if attempted {
        let failed = || {
            Error::protocol(
                "Antigravity model listing could not confirm restoration of the original selection",
            )
        };
        let restored = select("model", &original).await.map_err(|_| failed())?;
        if !selected(&restored, &original) {
            return Err(failed());
        }
        if let Some(e) = saved {
            let name = thought_option(&restored)
                .and_then(|o| trimmed(o, "id"))
                .filter(|_| menu(&restored).contains(&e))
                .ok_or_else(failed)?;
            let confirmed = select(&name, &e).await.map_err(|_| failed())?;
            if !selected(&confirmed, &original)
                || thought_option(&confirmed).is_none_or(|o| o["currentValue"] != e)
            {
                return Err(failed());
            }
        } else if thought_option(&restored).is_some() {
            return Err(failed());
        }
    }
    Ok(())
}
pub(crate) async fn cleanup(id: &str, w: &Wire, init: &Value, sid: &str) {
    let caps = &init["agentCapabilities"]["sessionCapabilities"];
    let has = |k: &str| caps[k].is_object() || caps[k] == true;
    let method = if matches!(id, "devin" | "vibe") && has("delete") {
        "session/delete"
    } else if has("close") || id == "kimi" {
        "session/close"
    } else {
        return;
    };
    let _ = w
        .request(
            method,
            json!({"sessionId":sid}),
            false,
            None,
            Duration::from_secs(2),
        )
        .await;
}
pub(crate) fn default_state(o: &SessionOptions) -> bool {
    installation::env_value(&o.env, "GEMINI_HOME").is_none_or(|v| {
        v.is_empty() || installation::home(&o.env).is_ok_and(|h| v == h.join(".gemini"))
    })
}
pub(crate) async fn clean_conversation(
    ins: &Installation,
    o: &SessionOptions,
    sid: &str,
    version: Option<&str>,
) {
    if sid.len() == 36
        && uuid::Uuid::parse_str(sid).is_ok()
        && default_state(o)
        && version_at_least(version, "1.5.19")
        && let Ok(path) = ins.command()
    {
        let _ = Launch::new(path)
            .with_options(o)
            .args(["conversations", "clean", "--yes", sid])
            .capture(Duration::from_secs(3), None)
            .await;
    }
}
pub(super) async fn catalog(
    id: &str,
    ins: &Installation,
    o: &SessionOptions,
) -> Result<ListModelsResult> {
    if id == "opencode" {
        return opencode::list_models(ins, o).await;
    }
    let mut version = ins.version().map(String::from);
    if id == "antigravity" {
        version = Some(opencode::version(ins, o).await?);
        let s = version.as_deref().unwrap_or("");
        if !version_at_least(Some(s), "1.5.0")
            || semver::Version::parse(s).is_err()
            || s.contains(['-', '+'])
        {
            return Ok(version_error(s, "1.5.0"));
        }
    }
    let (w, init) = match acp::reader(id, ins, o, None).await {
        Ok(c) => c,
        Err(Error::RuntimeFailure {
            failure: FailureClass::Auth,
            reason,
            ..
        }) => return Ok(unauth(reason)),
        Err(Error::Protocol(msg)) if auth_error(&msg) => return Ok(unauth(msg)),
        Err(e) => return Err(e),
    };
    let (method, params) = if id == "grok" {
        ("_x.ai/models/list", json!({}))
    } else {
        (
            "session/new",
            json!({"cwd":std::path::absolute(&o.cwd)?,"mcpServers":[]}),
        )
    };
    let v = match w.call(method, params).await {
        Ok(v) => v,
        Err(e) if e.native["code"] == -32601 => {
            return Ok(unsupported(format!(
                "this {id} build has no {method} method"
            )));
        }
        Err(e) if e.native["code"] == -32000 || auth_error(&e.message) => {
            return Ok(unauth(if id == "codebuddy" {
                "CodeBuddy requires authentication".into()
            } else {
                e.message
            }));
        }
        Err(e) => return Err(e.into()),
    };
    if id == "grok" && !v["error"].is_null() {
        return Err(Error::protocol("Grok models/list reported an error"));
    }
    let mut models = project_acp_models(id, &v);
    let result = if id == "antigravity"
        && let Some(rows) = models.as_mut()
    {
        menus(&w, &v, rows).await
    } else {
        Ok(())
    };
    let sid = trimmed(&v, "sessionId");
    if let Some(sid) = &sid {
        cleanup(id, &w, &init, sid).await
    }
    w.close_session(true).await?;
    if id == "antigravity"
        && let Some(sid) = sid
    {
        clean_conversation(ins, o, &sid, version.as_deref()).await
    }
    result?;
    let Some(models) = models else {
        return Ok(unsupported(format!(
            "this {id} build returned no model config option on session/new"
        )));
    };
    if id == "devin" && models.is_empty() {
        let status = Launch::new(ins.command()?)
            .args(["auth", "status"])
            .with_options(o)
            .capture(Duration::from_secs(15), None)
            .await?;
        if status.stdout.contains("Not logged in.")
            || status.stdout.contains("authentication required")
        {
            return Ok(unauth("Run devin auth login to authenticate."));
        }
        if !status.stdout.contains("Logged in") {
            return Ok(unsupported(
                "Devin returned an empty model catalog while authentication status is unknown",
            ));
        }
    }
    Ok(ready(models))
}
