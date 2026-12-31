//! A response is a receipt. Some ACP agents separately report the applied
//! setting, sometimes *before* the receipt, sometimes much later.
use super::*;

pub(super) fn model_options(v: &Value) -> &[Value] {
    list(&v["configOptions"])
        .iter()
        .find(|o| o["id"] == "model")
        .map_or(&[], |m| list(&m["options"]))
}
fn selectors(v: &Value) -> Option<Vec<String>> {
    let menu = list(&v["configOptions"])
        .iter()
        .find(|o| o["id"] == "model");
    if let Some(rows) = menu.and_then(|m| m["options"].as_array()) {
        return Some(rows.iter().filter_map(|o| text(o, "value")).collect());
    }
    v["models"]["availableModels"]
        .as_array()
        .map(|rows| rows.iter().filter_map(|m| text(m, "modelId")).collect())
}
pub(super) fn levels(v: &Value) -> Vec<String> {
    thought_option(v).map_or_else(Vec::new, |opt| {
        list(&opt["options"])
            .iter()
            .filter_map(|o| first_string(o, &["value"]))
            .collect()
    })
}
pub(super) fn vibe_levels(v: &Value, model: &str) -> Vec<String> {
    let menu: Vec<_> = model_options(v)
        .iter()
        .filter(|m| m["value"] == model)
        .flat_map(|m| list(&m["_meta"]["thinking_levels"]))
        .filter_map(|l| l.as_str().filter(|v| !v.is_empty()).map(String::from))
        .collect();
    if menu.is_empty() && acp_model(v).as_deref() == Some(model) {
        levels(v)
    } else {
        menu
    }
}
fn current<'a>(v: &'a Value, option: &str) -> Option<&'a str> {
    list(&v["configOptions"])
        .iter()
        .find(|m| m["id"] == option)?
        .get("currentValue")?
        .as_str()
}
async fn set_option(
    runtime: &str,
    c: &Connection,
    k: &SessionKernel,
    option: &str,
    value: &str,
    confirm: bool,
) -> Result<Value> {
    const METHOD: &str = "session/set_config_option";
    let budget = Duration::from_secs(30);
    let params = json!({"sessionId":k.id(),"configId":option,"value":value});
    let map = |e| {
        if option == "model" {
            open_error(runtime, METHOD, e)
        } else {
            Error::from(e)
        }
    };
    if !confirm {
        return c
            .wire
            .request(METHOD, params, true, None, budget)
            .await
            .map_err(map);
    }
    // Subscribe before issuing the request. A previous matching value must
    // never count as confirmation for this operation.
    let mut events = k.raw_events(None)?;
    let started = std::time::Instant::now();
    let response = c
        .wire
        .request_untraced(METHOD, params, true, None, budget, None)
        .await;
    let answered = std::time::Instant::now();
    let mut observed = None;
    let mut catalog = None;
    let result = async {
        let answer = response.map_err(map)?;
        let mut confirmed = None;
        loop {
            let next = match events.try_recv() {
                Ok(next) => next,
                Err(_) if confirmed.is_some() => break,
                Err(_) => {
                    let remaining = budget.saturating_sub(started.elapsed());
                    match tokio::time::timeout(remaining, events.recv()).await {
                        Ok(Some(r)) => r,
                        Ok(None) => {
                            return Err(Error::Unavailable(
                                "ACP exited before confirming configuration".into(),
                            ));
                        }
                        Err(_) if observed.is_some() && option == "model" => {
                            return Err(Error::unconfirmed_model(value, observed, catalog));
                        }
                        Err(_) if observed.is_some() => {
                            return Err(Error::unsupported(
                                "effort",
                                format!("ACP did not apply {option}={value}"),
                            ));
                        }
                        Err(_) => return Err(Error::timeout(format!("ACP {option} confirmation"))),
                    }
                }
            };
            if !next.is_root(k.id()) {
                continue;
            }
            if matches!(next.response(), Some(ResponseBody::Exited { .. })) {
                return Err(Error::Unavailable(
                    "ACP exited before confirming configuration".into(),
                ));
            }
            if let Record::Frame { body } = &next.record
                && body.ty == "config_option_update"
                && body.native["sessionId"] == k.id()
            {
                let update = &body.native["update"];
                if let Some(actual) = current(update, option) {
                    observed = Some(actual.to_owned());
                    if let Some(ids) = selectors(update) {
                        catalog = Some(ids);
                    }
                    confirmed = (actual == value).then(|| update.clone())
                }
            }
        }
        Ok(if current(&answer, option) == Some(value) {
            answer
        } else {
            confirmed.unwrap_or(answer)
        })
    }
    .await;
    crate::telemetry::confirmation(METHOD, started, answered, budget, &result);
    result
}
pub(super) async fn apply(
    runtime: &str,
    c: &Connection,
    id: &str,
    opened: &Value,
    o: &SessionOptions,
    k: &SessionKernel,
) -> Result<()> {
    let mut menu = opened.clone();
    let mut model = o.model.as_deref();
    let mut effort = o.effort.as_deref();
    let mut combined = false;
    if let Some(requested) = model
        && runtime == "antigravity"
    {
        let choices: HashSet<_> = model_options(opened)
            .iter()
            .filter_map(|o| o["value"].as_str())
            .collect();
        if !choices.contains(requested) {
            let mut candidates = choices.iter().filter_map(|&m| {
                requested
                    .strip_prefix(m)?
                    .strip_prefix('-')
                    .filter(|s| !s.is_empty())
                    .map(|s| (m, s))
            });
            let Some((family, level)) = candidates.next() else {
                return Err(Error::unconfirmed_model(
                    requested,
                    acp_model(opened),
                    selectors(opened),
                ));
            };
            if candidates.next().is_some() {
                return Err(Error::unconfirmed_model(
                    requested,
                    acp_model(opened),
                    selectors(opened),
                ));
            }
            if effort.is_some_and(|e| e != level) {
                return Err(Error::unsupported(
                    "effort",
                    "explicit effort conflicts with the model selector",
                ));
            }
            model = Some(family);
            effort = Some(level);
            combined = true
        }
    }
    if runtime == "vibe"
        && let Some(level) = effort
    {
        let target = model
            .map(str::to_owned)
            .or_else(|| acp_model(opened))
            .unwrap_or_default();
        if !vibe_levels(opened, &target).iter().any(|l| l == level) {
            return Err(Error::unsupported(
                "effort",
                "selected Vibe model does not offer this thinking level",
            ));
        }
    }
    let confirm = matches!(runtime, "antigravity" | "dim");
    if let Some(model) = model {
        if runtime == "dim"
            && !list(&opened["configOptions"])
                .iter()
                .any(|o| o["id"] == "model")
        {
            return Err(Error::unsupported(
                "model",
                "Dim does not advertise a model catalog",
            ));
        }
        let reply = if matches!(runtime, "grok" | "kimi" | "minimax-code") {
            c.wire
                .step("session/set_model", json!({"sessionId":id,"modelId":model}))
                .await
                .map_err(|e| open_error(runtime, "session/set_model", e))?
        } else {
            set_option(runtime, c, k, "model", model, confirm).await?
        };
        if matches!(runtime, "antigravity" | "dim" | "bub" | "vibe")
            && acp_model(&reply).as_deref() != Some(model)
        {
            return Err(Error::unconfirmed_model(
                o.model.as_deref().unwrap_or(model),
                acp_model(&reply),
                selectors(&reply).or_else(|| selectors(opened)),
            ));
        }
        if reply["configOptions"].is_array() {
            menu = reply
        }
    }
    if let Some(level) = effort {
        if (combined || runtime == "vibe") && !levels(&menu).iter().any(|v| v == level) {
            return Err(Error::unsupported(
                "effort",
                "model menu does not offer the requested effort",
            ));
        }
        let option = thought_option(&menu)
            .and_then(|m| first_string(m, &["id"]))
            .ok_or_else(|| {
                Error::unsupported("effort", "ACP agent did not advertise thought_level")
            })?;
        let reply = set_option(runtime, c, k, &option, level, confirm).await?;
        if thought_option(&reply)
            .and_then(|m| text(m, "currentValue"))
            .as_deref()
            != Some(level)
        {
            return Err(Error::unsupported(
                "effort",
                "native reasoning effort was not confirmed",
            ));
        }
        if combined && acp_model(&reply).as_deref() != model {
            return Err(Error::unconfirmed_model(
                o.model.as_deref().unwrap_or_default(),
                acp_model(&reply),
                selectors(&reply).or_else(|| selectors(&menu)),
            ));
        }
    }
    Ok(())
}
