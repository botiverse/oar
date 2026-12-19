use super::*;

pub fn project_codex_models(page: &Value) -> Vec<ModelEntry> {
    list(&page["data"])
        .iter()
        .filter(|m| m["hidden"] != true)
        .filter_map(|m| {
            let mut model = ModelEntry::new(trimmed(m, "model")?);
            model.display_name = trimmed(m, "displayName");
            model.default = (m["isDefault"] == true).then_some(true);
            model.default_effort = trimmed(m, "defaultReasoningEffort");
            model.default_service_tier = trimmed(m, "defaultServiceTier");
            if let Some(levels) = m["supportedReasoningEfforts"].as_array() {
                let details: Vec<_> = levels
                    .iter()
                    .filter_map(|l| {
                        Some(ModelOptionDetail {
                            id: trimmed(l, "reasoningEffort")?,
                            display_name: trimmed(l, "displayName"),
                            description: text(l, "description").filter(|d| !d.trim().is_empty()),
                        })
                    })
                    .collect();
                model.effort_levels = Some(details.iter().map(|d| d.id.clone()).collect());
                if details
                    .iter()
                    .any(|d| d.display_name.is_some() || d.description.is_some())
                {
                    model.effort_details = Some(details)
                }
            }
            if let Some(tiers) = m["serviceTiers"].as_array() {
                let mut seen = HashSet::new();
                let details: Vec<_> = tiers
                    .iter()
                    .filter_map(|t| {
                        let id = trimmed(t, "id")?;
                        seen.insert(id.clone()).then(|| ModelOptionDetail {
                            id,
                            display_name: trimmed(t, "name"),
                            description: trimmed(t, "description"),
                        })
                    })
                    .collect();
                model.service_tiers = Some(details.iter().map(|d| d.id.clone()).collect());
                model.service_tier_details = Some(details)
            }
            Some(model)
        })
        .collect()
}
pub(super) async fn codex_catalog(
    ins: &Installation,
    o: &SessionOptions,
) -> Result<ListModelsResult> {
    let w = codex_client(ins, o, "oar-models").await?;
    let mut seen = HashSet::new();
    let mut params = json!({});
    let mut models = vec![];
    loop {
        let page = w.call("model/list", params).await?;
        if !page["data"].is_array() {
            return Err(Error::protocol("codex model/list returned no data array"));
        }
        models.extend(project_codex_models(&page));
        let Some(next) = trimmed(&page, "nextCursor") else {
            break;
        };
        if !seen.insert(next.clone()) {
            return Err(Error::protocol(
                "codex model/list repeated a pagination cursor",
            ));
        }
        params = json!({"cursor":next})
    }
    let config = w
        .call(
            "config/read",
            json!({"cwd":std::path::absolute(&o.cwd)?,"includeLayers":false}),
        )
        .await?;
    w.close().await?;
    let model = trimmed(&config["config"], "model");
    let level = trimmed(&config["config"], "model_reasoning_effort");
    for m in &mut models {
        if let Some(id) = &model {
            m.default = (*id == m.id).then_some(true)
        }
        if let Some(e) = &level {
            m.default_effort = m
                .effort_levels
                .as_ref()
                .is_some_and(|levels| levels.contains(e))
                .then(|| e.clone())
        }
    }
    Ok(ready(models))
}

pub fn project_claude_models(v: &Value) -> Vec<ModelEntry> {
    list(&v["models"])
        .iter()
        .filter_map(|m| {
            Some(ModelEntry {
                id: trimmed(m, "value")?,
                resolved_id: trimmed(m, "resolvedModel"),
                display_name: trimmed(m, "displayName"),
                effort_levels: efforts(&m["supportedEffortLevels"]),
                service_tiers: (m["supportsFastMode"] == true).then(|| vec!["fast".into()]),
                disabled: (m["disabled"] == true).then(|| DisabledModel {
                    reason: trimmed(m, "description")
                        .unwrap_or_else(|| "disabled by claude".into()),
                }),
                ..Default::default()
            })
        })
        .collect()
}
pub fn project_qwen_models(v: &Value) -> Vec<ModelEntry> {
    list(&v["models"])
        .iter()
        .filter_map(|m| {
            let r = &m["capabilities"]["reasoning"];
            Some(ModelEntry {
                id: first_string(m, &["id"])?,
                display_name: text(m, "label"),
                effort_levels: efforts(&r["efforts"]),
                default_effort: text(r, "defaultEffort"),
                ..Default::default()
            })
        })
        .collect()
}
pub fn project_qoder_models(v: &Value, version: Option<&str>) -> Vec<ModelEntry> {
    let all = list(&v["models"]);
    all.iter()
        .filter_map(|m| {
            let id = first_string(m, &["value"])?;
            let resolved_id = stream::qoder_model_name(m, all, version_at_least(version, "1.1.82"))
                .filter(|s| s != &id);
            Some(ModelEntry {
                id,
                resolved_id,
                display_name: text(m, "displayName"),
                effort_levels: efforts(&m["efforts"]),
                default_effort: text(m, "defaultEffort"),
                default: (m["isDefault"] == true).then_some(true),
                disabled: (m["isEnabled"] == false).then(|| DisabledModel {
                    reason: "Qoder reports this model disabled".into(),
                }),
                ..Default::default()
            })
        })
        .collect()
}
pub(super) async fn streams(
    id: &str,
    ins: &Installation,
    o: &SessionOptions,
) -> Result<ListModelsResult> {
    if id == "claude" {
        let w = claude_client(ins, o)?;
        let reply = w.call("list_models", json!({})).await;
        w.close().await?;
        return match reply {
            Ok(v) => Ok(ready(project_claude_models(&v["response"]["response"]))),
            Err(e) if auth_error(&e.message) => Ok(unauth(e.message)),
            Err(e) => Err(e.into()),
        };
    }
    if id == "qoder" {
        let status = Launch::new(ins.command()?)
            .with_options(o)
            .args(["status", "--output", "json"])
            .capture(Duration::from_secs(30), None)
            .await?;
        if status.success
            && serde_json::from_str::<Value>(&status.stdout).is_ok_and(|v| v["logged_in"] == false)
        {
            return Ok(ListModelsResult::Unauthenticated { detail: None });
        }
    }
    let mut v = match stream::read_models(id, ins, o).await {
        Ok(v) => v,
        Err(Error::RuntimeFailure {
            failure: FailureClass::Auth,
            reason,
            ..
        }) => return Ok(unauth(reason)),
        Err(e) => return Err(e),
    };
    Redactor::from_options(o).value(&mut v);
    Ok(ready(if id == "qwen" {
        project_qwen_models(&v)
    } else {
        project_qoder_models(&v, ins.version())
    }))
}

pub fn project_factory_models(v: &Value) -> Vec<ModelEntry> {
    list(&v["models"])
        .iter()
        .filter_map(|m| {
            Some(ModelEntry {
                id: first_string(m, &["id"])?,
                display_name: text(m, "displayName"),
                effort_levels: efforts(&m["supportedReasoningEfforts"]),
                default_effort: effort(&m["defaultReasoningEffort"]),
                disabled: (m["disabled"] == true).then(|| DisabledModel {
                    reason: text(m, "disabledReason")
                        .unwrap_or_else(|| "droid reports this model disabled".into()),
                }),
                ..Default::default()
            })
        })
        .collect()
}
pub fn project_muse_models(v: &Value) -> Vec<ModelEntry> {
    list(&v["models"])
        .iter()
        .filter_map(|m| {
            let unknown = m["variants"] == "unknown";
            let levels = if unknown {
                None
            } else {
                efforts(&m["variants"]).or_else(|| {
                    m["reasoningEffortVariants"].as_array().map(|a| {
                        a.iter()
                            .filter_map(|l| first_string(l, &["tier", "effort", "level", "id"]))
                            .collect()
                    })
                })
            };
            let default_effort = trimmed(m, "defaultReasoningEffort")
                .filter(|d| levels.as_ref().is_none_or(|a| a.contains(d)));
            Some(ModelEntry {
                id: trimmed(m, "modelId")?,
                display_name: trimmed(m, "displayLabel"),
                effort_levels: levels,
                effort_unavailable_reason: unknown.then(|| {
                    "Muse model catalog reported unknown reasoning effort variants".into()
                }),
                default_effort,
                default: (m["isDefault"] == true).then_some(true),
                ..Default::default()
            })
        })
        .collect()
}
pub fn project_bottega_models(v: &Value) -> Vec<ModelEntry> {
    list(&v["models"])
        .iter()
        .filter_map(|m| {
            let p = text(m, "provider")?;
            let id = text(m, "id")?;
            let levels: Vec<_> = list(&m["thinking"])
                .iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect();
            Some(ModelEntry {
                id: format!("{p}/{id}"),
                display_name: Some(trimmed(m, "name").unwrap_or(id)),
                provider: Some(ModelProvider {
                    id: p,
                    display_name: text(m, "providerName"),
                }),
                effort_levels: (levels.len() > 1).then_some(levels),
                default: (m["default"] == true).then_some(true),
                ..Default::default()
            })
        })
        .collect()
}
pub fn project_dsh_models(v: &Value) -> ListModelsResult {
    let selected = &v["default"];
    let mut failures = vec![];
    let mut missing = None;
    let mut models = vec![];
    for p in list(&v["providers"]) {
        let Some(provider) = text(p, "id") else {
            continue;
        };
        if let Some(message) = text(p, "failure") {
            failures.push(format!("{provider}: {message}"))
        } else if selected["provider"] == provider && list(&p["models"]).is_empty() {
            missing = Some(provider.clone())
        }
        for m in list(&p["models"]) {
            let Some(id) = text(m, "id") else { continue };
            let r = &m["reasoning"];
            models.push(ModelEntry {
                id: format!("{provider}/{id}"),
                display_name: text(m, "name"),
                provider: Some(ModelProvider {
                    id: provider.clone(),
                    display_name: text(p, "name"),
                }),
                effort_levels: r.is_object().then(|| {
                    list(&r["efforts"])
                        .iter()
                        .filter_map(|e| text(e, "id"))
                        .collect()
                }),
                default_effort: text(r, "defaultEffort"),
                default: (selected["provider"] == provider && selected["model"] == id)
                    .then_some(true),
                ..Default::default()
            })
        }
    }
    if models.is_empty() {
        if let Some(p) = missing {
            let model = trimmed(selected, "model")
                .map(|m| format!(" ({p}/{m})"))
                .unwrap_or_default();
            return unauth(format!(
                "DSH default provider \"{p}\"{model} listed no models. Configure credentials for {p}."
            ));
        }
        if !failures.is_empty() {
            return unsupported(format!(
                "DSH could not list any provider's models: {}",
                failures.join("; ")
            ));
        }
    }
    ready(models)
}
pub(super) async fn local(
    runtime: &Runtime,
    ins: &Installation,
    o: &SessionOptions,
) -> Result<ListModelsResult> {
    match runtime.id.as_str() {
        "pi" => {
            let config = pi::settings(runtime);
            if let Some(v) = ins.version()
                && !pi::stable(Some(v), (1, 4, 0))
            {
                return Ok(version_error(v, pi::PI_RPC_MINIMUM_VERSION));
            }
            if let Err(e) = config.check_installation(ins) {
                return Ok(unsupported(e.to_string()));
            }
            let data = {
                let opened = pi::connect(&config, ins, o, true).await?;
                let reply = opened.wire.call("get_available_models", json!({})).await?;
                opened.wire.close().await?;
                if reply["command"] != "get_available_models" {
                    return Err(Error::protocol("Pi replied to the wrong model command"));
                }
                reply["data"].clone()
            };
            let models = data["models"]
                .as_array()
                .ok_or_else(|| Error::protocol("Pi returned no available models array"))?;
            let saved = data.get("savedDefault");
            if models.is_empty() && data["total"].as_u64().is_some_and(|n| n > 0) {
                let note = saved
                    .and_then(|v| {
                        Some(format!(
                            " (default is {}/{})",
                            v["provider"].as_str()?,
                            v["id"].as_str()?
                        ))
                    })
                    .unwrap_or_default();
                return Ok(unauth(format!(
                    "No Pi provider has configured credentials{note}. Configure an API key or sign in."
                )));
            }
            Ok(ready(pi_models(models, saved)))
        }
        "dsh" => {
            let version = dsh::version(ins, o).await?;
            if !version_at_least(Some(&version), "0.2.1-rc.5") {
                return Ok(version_error(&version, "0.2.1-rc.5"));
            }
            let c = dsh::connect(ins, o, false).await?;
            let v = c.wire.call("models", json!({})).await?;
            c.close().await?;
            Ok(project_dsh_models(&v))
        }
        "muse" => {
            let w = muse_client(ins, o, "oar_models").await?;
            let v = w.call("model/list", json!({})).await?;
            w.close().await?;
            if !v["models"].is_array() {
                return Err(Error::protocol("muse model/list returned no models array"));
            }
            Ok(ready(project_muse_models(&v)))
        }
        _ => {
            let w = Wire::open(factory::launch(ins, o)?, WireOptions::new(Codec::Droid))?;
            let v = w.call("droid.list_models", json!({})).await?;
            w.close().await?;
            Ok(ready(project_factory_models(&v)))
        }
    }
}
