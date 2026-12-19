use super::*;
pub(super) async fn ask(
    ui: &dyn ProviderLoginInteraction,
    p: ProviderLoginPrompt,
    cancel: &CancellationToken,
) -> Result<String> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(Error::Cancelled),
        answer = scoped_prompt(ui, p) => {
            if cancel.is_cancelled() {
                return Err(Error::Cancelled);
            }
            answer.map_err(|_| Error::protocol("provider login interaction failed"))
        }
    }
}
fn fields(m: &Value) -> impl Iterator<Item = &Value> {
    list(&m["form"])
        .iter()
        .filter(|v| !key(v, "key").is_empty() && !key(v, "type").is_empty())
}
fn defaults(m: &Value) -> Value {
    let mut data = json!({});
    for field in fields(m) {
        if let Some(v) = field.get("default") {
            data[key(field, "key")] = v.clone()
        }
    }
    data
}
fn needed(field: &Value, known: &Value) -> bool {
    field["required"] == true
        && field["hidden"] != true
        && field["type"] != "external"
        && list(&field["when"]).iter().all(|c| {
            let k = key(c, "key");
            k.is_empty() || ((c["op"] == "neq") != (known.get(k) == c.get("value")))
        })
}
pub(super) fn requires_answers(m: &Value) -> bool {
    let data = defaults(m);
    fields(m).any(|f| needed(f, &data) && f.get("default").is_none())
}
fn prompt(f: &Value) -> ProviderLoginPrompt {
    let message = trimmed(f, "title").unwrap_or_else(|| key(f, "key").into());
    let options: Vec<_> = if f["type"] == "boolean" {
        [("true", "Yes"), ("false", "No")]
            .into_iter()
            .map(|(id, label)| ProviderChoice {
                id: id.into(),
                label: label.into(),
                description: None,
            })
            .collect()
    } else if f["type"] != "multiselect" && f["custom"] != true {
        list(&f["options"])
            .iter()
            .filter_map(|v| {
                let id = trimmed(v, "value")?;
                let label = trimmed(v, "label").unwrap_or_else(|| id.clone());
                Some(ProviderChoice {
                    id,
                    label,
                    description: None,
                })
            })
            .collect()
    } else {
        vec![]
    };
    if !options.is_empty() {
        return ProviderLoginPrompt::Select { message, options };
    }
    ProviderLoginPrompt::Text {
        message,
        placeholder: trimmed(f, "placeholder").or_else(|| text(f, "default")),
    }
}
pub(super) async fn answers(
    ui: &dyn ProviderLoginInteraction,
    m: &Value,
    signal: &CancellationToken,
) -> Result<Value> {
    let mut known = defaults(m);
    let mut answers = json!({});
    for field in fields(m) {
        if !needed(field, &known) {
            continue;
        }
        let raw = ask(ui, prompt(field), signal).await?;
        let s = raw.trim();
        let answer = if s.is_empty() {
            let v = &field["default"];
            if !v.is_boolean() && !v.is_string() && !v.is_number() {
                continue;
            }
            v.clone()
        } else {
            match key(field, "type") {
                "boolean" => json!(s == "true"),
                "number" | "integer" => serde_json::from_str::<Value>(s)
                    .ok()
                    .filter(Value::is_number)
                    .unwrap_or(Value::Null),
                "multiselect" => json!(
                    s.split(',')
                        .map(str::trim)
                        .filter(|x| !x.is_empty())
                        .collect::<Vec<_>>()
                ),
                _ => s.into(),
            }
        };
        let name = key(field, "key");
        known[name] = answer.clone();
        answers[name] = answer;
    }
    Ok(answers)
}
