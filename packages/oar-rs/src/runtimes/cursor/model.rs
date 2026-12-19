use super::*;
pub(super) fn effort<'a>(model: &'a Value, field: &str) -> Option<&'a Value> {
    ["effort", "reasoning", "reasoning_effort", "thinking"]
        .iter()
        .find_map(|name| list(&model[field]).iter().find(|v| v["id"] == *name))
}
fn levels(p: &Value) -> Vec<String> {
    list(&p["values"])
        .iter()
        .filter_map(|v| text(v, "value"))
        .collect()
}
fn fast(model: &Value) -> Option<&Value> {
    list(&model["parameters"])
        .iter()
        .find(|v| v["id"] == "fast")
}
fn default_params(m: &Value) -> &[Value] {
    list(&m["variants"])
        .iter()
        .find(|v| v["isDefault"] == true)
        .map_or(&[], |v| list(&v["params"]))
}
pub fn project_cursor_models(models: &[Value]) -> Vec<ModelEntry> {
    models
        .iter()
        .filter_map(|m| {
            let id = text(m, "id")?;
            let display_name = first_string(m, &["displayName"]).filter(|n| *n != id);
            let default = |id: &str| {
                default_params(m)
                    .iter()
                    .find(|v| v["id"] == id)
                    .and_then(|v| text(v, "value"))
            };
            let e = effort(m, "parameters");
            let effort_levels = e.map(levels).filter(|a| !a.is_empty());
            let default_effort = e.and_then(|p| default(key(p, "id")));
            let quick = fast(m).is_some_and(|q| levels(q).iter().any(|v| v == "true"));
            Some(ModelEntry {
                id,
                display_name,
                effort_levels,
                default_effort,
                service_tiers: quick.then(|| vec!["fast".into()]),
                default_service_tier: (quick && default("fast").as_deref() == Some("true"))
                    .then(|| "fast".into()),
                ..Default::default()
            })
        })
        .collect()
}
pub fn cursor_selection(
    o: &SessionOptions,
    base: Option<&Value>,
    models: &[Value],
) -> Result<Value> {
    let tier = o.service_tier.as_deref();
    if !matches!(tier, None | Some("default" | "fast")) {
        return Err(Error::unsupported(
            "serviceTier",
            "Cursor supports default and fast",
        ));
    }
    let id = o
        .model
        .as_deref()
        .or_else(|| base?["id"].as_str())
        .unwrap_or("default");
    if o.effort.is_none() && tier.is_none() {
        return Ok(base.cloned().unwrap_or_else(|| json!({"id":id})));
    }
    let m = models
        .iter()
        .find(|v| v["id"] == id || list(&v["aliases"]).iter().any(|s| s == id))
        .ok_or_else(|| {
            Error::unconfirmed_model(
                id,
                base.and_then(|v| text(v, "id")),
                Some(models.iter().filter_map(|m| text(m, "id")).collect()),
            )
        })?;
    let mut updates = vec![];
    if let Some(level) = &o.effort {
        let p = effort(m, "parameters")
            .filter(|p| levels(p).contains(level))
            .ok_or_else(|| {
                Error::unsupported("effort", "Cursor does not list this thinking level")
            })?;
        updates.push(json!({"id":p["id"],"value":level}));
    }
    if let Some(tier) = tier {
        let value = if tier == "fast" { "true" } else { "false" };
        if let Some(param) = fast(m).filter(|p| levels(p).iter().any(|s| s == value)) {
            updates.push(json!({"id":param["id"],"value":value}))
        } else if tier == "fast" || fast(m).is_some() {
            return Err(Error::unsupported(
                "serviceTier",
                "Cursor does not offer this service tier",
            ));
        }
    }
    if updates.is_empty() {
        return Ok(base.cloned().unwrap_or_else(|| json!({"id":m["id"]})));
    }
    let before = base
        .and_then(|b| b["params"].as_array().map(Vec::as_slice))
        .unwrap_or_else(|| default_params(m));
    let mut params: Vec<_> = before
        .iter()
        .filter(|p| !updates.iter().any(|u| u["id"] == p["id"]))
        .cloned()
        .collect();
    params.extend(updates);
    Ok(json!({"id":m["id"],"params":params}))
}
pub(super) async fn options(sdk: &dyn CursorSdk, o: &SessionOptions) -> Result<Value> {
    let mut base = None;
    let mut when = i64::MIN;
    if o.model.is_none()
        && let Some(id) = &o.resume
    {
        let mut seen = std::collections::HashSet::new();
        let mut opts = json!({"runtime":"local","cwd":o.cwd});
        loop {
            let v = sdk.call("listRuns", json!([id, opts]), None).await?;
            for run in list(&v["items"]) {
                let at = run["createdAt"].as_i64().unwrap_or(0);
                if run["model"].is_object() && at >= when {
                    base = Some(run["model"].clone());
                    when = at
                }
            }
            let Some(cursor) = first_string(&v, &["nextCursor"]) else {
                break;
            };
            if !seen.insert(cursor.clone()) {
                return Err(Error::protocol("Cursor listRuns repeated a cursor"));
            }
            opts["cursor"] = cursor.into()
        }
    }
    let models = if o.effort.is_some() || o.service_tier.is_some() {
        sdk.call("models", json!([]), None).await?
    } else {
        Value::Null
    };
    let model = cursor_selection(o, base.as_ref(), list(&models))?;
    let excluded = matches!(o.user_configuration, Some(UserConfiguration::Exclude))
        || matches!(&o.user_configuration,Some(UserConfiguration::Partial{exclude})if !exclude.is_empty());
    let mut options = json!({"model":model,"local":{"cwd":o.cwd,"settingSources":if excluded{json!([])}else{json!(["project","user"])},"sandboxOptions":{"enabled":false}}});
    if !o.additional_directories.is_empty() {
        options["local"]["dirs"] = json!(
            o.additional_directories
                .iter()
                .map(|p| o.cwd.join(p))
                .collect::<Vec<_>>()
        )
    }
    if !o.disallowed_tools.is_empty() {
        options["disallowedTools"] = json!(o.disallowed_tools)
    }
    if !o.mcp_servers.is_empty() {
        options["mcpServers"] = stream::mcp_config(&o.mcp_servers, false)
    }
    Ok(options)
}
