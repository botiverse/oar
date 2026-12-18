use super::*;
use futures_util::future::join_all;
#[derive(Copy, Clone)]
pub(super) enum Read {
    Installation,
    Models,
    Inventory(InventoryKind),
    Status,
    Usage,
}

async fn one(runtime: &Runtime, mode: Read, query: &QueryOptions, full: bool) -> Result<Value> {
    let mut r = json!({"runtimeId":runtime.id});
    if matches!(mode, Read::Models) && !runtime.supports("listModels") {
        r["models"] = json!(ListModelsResult::unsupported(format!(
            "{} exposes no listModels capability",
            runtime.id
        )));
        return Ok(r);
    }
    if matches!(mode, Read::Usage) && !runtime.supports("accountUsage") {
        r["accountUsage"] = json!({"kind":"unsupported","reason":"capability_unavailable"});
        return Ok(r);
    }
    if !runtime.supports("installation") {
        match mode {
            Read::Installation => r["installation"] = Value::Null,
            Read::Status => {
                r["unsupported"] = format!("{} exposes no installation probe", runtime.id).into()
            }
            Read::Inventory(_) => {
                r["installation"] = Value::Null;
                r["inventory"] = Value::Null
            }
            Read::Models => {
                r["models"] = json!(ListModelsResult::unsupported(format!(
                    "{} exposes no installation probe",
                    runtime.id
                )))
            }
            Read::Usage => {
                r["accountUsage"] = json!({"kind":"unsupported","reason":"capability_unavailable"})
            }
        }
        return Ok(r);
    }
    let ins = runtime.installation().await?;
    if !ins.is_available() || matches!(mode, Read::Installation) {
        r["installation"] = json!(ins);
        match mode {
            Read::Installation if full && ins.is_available() => {
                r["capabilities"] = json!(installed_session_capabilities(runtime, &ins))
            }
            Read::Models => r["models"] = Value::Null,
            Read::Inventory(_) => r["inventory"] = Value::Null,
            _ => {}
        }
        return Ok(r);
    }
    match mode {
        Read::Models => r["models"] = json!(runtime.list_models(&ins, query).await?),
        Read::Inventory(kind) => {
            r["inventory"] = json!(runtime.inventory(kind, &ins, query).await?)
        }
        Read::Status if !runtime.supports("authStatus") => {
            r["unsupported"] = format!("{} exposes no sign-in status query", runtime.id).into()
        }
        Read::Status => r["status"] = json!(runtime.auth_status(&ins, query).await?),
        Read::Usage => {
            r["accountUsage"] = json!(runtime.account_usage(&ins, &query.clone().into()).await?)
        }
        Read::Installation => unreachable!(),
    }
    Ok(r)
}
pub(super) async fn read(
    registry: &RuntimeRegistry,
    sel: Selection,
    cwd: Option<PathBuf>,
    mode: Read,
) -> Result<u8> {
    let runtimes = selected(registry, &sel.runtime)?;
    let mut query = QueryOptions {
        timeout: sel.output.timeout,
        ..Default::default()
    };
    if let Some(dir) = cwd {
        query.cwd = std::path::absolute(dir)?
    }
    let full = sel.output.json || matches!(mode, Read::Inventory(_));
    let reports = join_all(runtimes.into_iter().map(|runtime| {
        let query = &query;
        async move {
            Box::pin(one(runtime, mode, query, full))
                .await
                .unwrap_or_else(|err| json!({"runtimeId":runtime.id,"error":err.to_string()}))
        }
    }))
    .await;
    if full {
        emit(&reports, true)?
    } else {
        for report in &reports {
            line(&render(report, mode))?
        }
    }
    Ok(u8::from(reports.iter().any(|r| r["error"].is_string())))
}
fn render(r: &Value, mode: Read) -> String {
    let id = s(r, "runtimeId");
    if let Some(err) = r["error"].as_str() {
        let delim = if matches!(mode, Read::Models) {
            ": "
        } else {
            "\t"
        };
        return format!("{id}{delim}error: {err}");
    }
    let ins = &r["installation"];
    if matches!(mode, Read::Installation) {
        return match kind(ins) {
            "available" if ins["via"] == "bundled" => format!("{id}\tbundled with oar"),
            "available" => format!(
                "{id}\t{}\t{}",
                ins["version"].as_str().unwrap_or("unknown version"),
                s(ins, "command")
            ),
            "not_found" => format!("{id}\tnot installed"),
            "unsupported" => format!("{id}\tunsupported: {}", s(ins, "reason")),
            _ => format!("{id}\tno installation probe"),
        };
    }
    if matches!(mode, Read::Models) {
        return models(id, &r["models"], ins);
    }
    if !ins.is_null() {
        return format!("{id}\tnot available ({})", kind(ins));
    }
    if matches!(mode, Read::Usage) {
        return usage(id, &r["accountUsage"]);
    }
    account::render(r, "status")
}
fn models(id: &str, m: &Value, ins: &Value) -> String {
    match kind(m) {
        "ok" => {}
        "unsupported" => return format!("{id}: unsupported ({})", s(m, "reason")),
        "unauthenticated" => return format!("{id}: not logged in{}", suffix(m, "detail")),
        _ => {
            let detail = match kind(ins) {
                "unsupported" => format!("unsupported: {}", s(ins, "reason")),
                "" => "unknown".into(),
                k => k.into(),
            };
            return format!("{id}: not available ({detail})");
        }
    }
    let Some(entries) = m["models"].as_array().filter(|v| !v.is_empty()) else {
        return format!("{id}: no models");
    };
    entries
        .iter()
        .map(|entry| {
            let name = s(entry, "id");
            let mut parts = vec![format!("{id}\t{name}")];
            if let Some(v) = entry["resolvedId"].as_str().filter(|v| *v != name) {
                parts.push(format!("-> {v}"))
            }
            if let Some(v) = entry["displayName"].as_str().filter(|v| *v != name) {
                parts.push(format!("\"{v}\""))
            }
            for (key, default, prefix) in [
                ("effortLevels", "defaultEffort", ""),
                ("serviceTiers", "defaultServiceTier", "tiers "),
            ] {
                if let Some(values) = entry[key].as_array().filter(|v| !v.is_empty()) {
                    let list = values
                        .iter()
                        .filter_map(Value::as_str)
                        .map(|v| {
                            if entry[default] == v {
                                format!("{v}*")
                            } else {
                                v.to_owned()
                            }
                        })
                        .collect::<Vec<_>>();
                    parts.push(format!("{prefix}[{}]", list.join(",")))
                }
            }
            if entry["default"] == true {
                parts.push("(default)".into())
            }
            if let Some(reason) = entry["disabled"]["reason"].as_str() {
                parts.push(format!("(disabled: {reason})"))
            }
            parts.join(" ")
        })
        .collect::<Vec<_>>()
        .join("\n")
}
fn usage(id: &str, v: &Value) -> String {
    let reason = suffix(v, "reason");
    match kind(v) {
        "available" => {}
        "reauth_required" => return format!("{id}\tsign in again{reason}"),
        "unsupported" => return format!("{id}\tno usage{reason}"),
        "unavailable" => {
            return format!("{id}\tusage temporarily unavailable{reason}; no sign-in required");
        }
        _ => return format!("{id}\tno result"),
    }
    let mut who = [
        v["email"].as_str().or_else(|| v["displayName"].as_str()),
        v["plan"].as_str(),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join(", ");
    if who.is_empty() {
        who = "signed in".into()
    }
    if v["rateLimited"] == true {
        who.push_str(", rate limited now")
    }
    let mut lines = vec![format!("{id}\t{who}")];
    for w in v["windows"].as_array().into_iter().flatten() {
        let label = s(w, "label");
        let scope = if let Some(name) = w["scope"]["name"].as_str().filter(|n| !label.contains(n)) {
            format!(" ({name})")
        } else {
            String::new()
        };
        let reset = w["resetsAt"]
            .as_str()
            .map(|v| format!(", resets {v}"))
            .unwrap_or_default();
        let percent = (w["usedRatio"].as_f64().unwrap_or(0.) * 100.).round();
        lines.push(format!("  {label}{scope}: {percent}% used{reset}"))
    }
    if let Some(n) = v["limitResets"]["available"].as_u64() {
        lines.push(format!("  limit resets available: {n}"))
    }
    lines.join("\n")
}

pub(super) async fn dictation(
    runtime: &Runtime,
    wav: Option<PathBuf>,
    source: Option<String>,
    location: Option<String>,
) -> Result<u8> {
    use tokio::io::AsyncReadExt;
    if !runtime.supports("dictation") {
        return Err(Error::unsupported(
            "dictation",
            "This runtime has no standalone dictation",
        ));
    }
    if wav.is_none() && (source.is_some() || location.is_some()) {
        return Err(Error::invalid(
            "Provide a WAV file with --source and --location",
        ));
    }
    let ins = runtime.installation().await?;
    if !ins.is_available() {
        return Err(Error::Unavailable("This runtime is unavailable".into()));
    }
    let query = QueryOptions::default();
    let catalog = runtime.dictation_sources(&ins, &query).await?;
    let DictationCatalog::Ok {
        max_audio_bytes, ..
    } = catalog
    else {
        emit(&catalog, false)?;
        return Ok(1);
    };
    let Some(path) = wav else {
        emit(&catalog, false)?;
        return Ok(0);
    };
    let (Some(id), Some(loc)) = (source.filter(|s| !s.is_empty()), location) else {
        return Err(Error::invalid(
            "Transcription requires both --source and --location",
        ));
    };
    let processing: DictationLocation = serde_json::from_value(loc.into())?;
    let mut opts = tokio::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    opts.custom_flags(nix::libc::O_NONBLOCK);
    let file = opts.open(path).await?;
    let meta = file.metadata().await?;
    if !meta.is_file() || meta.len() > max_audio_bytes {
        return Err(Error::invalid(
            "Expected a regular WAV file within the reported size limit",
        ));
    }
    let mut audio = Vec::new();
    file.take(meta.len() + 1).read_to_end(&mut audio).await?;
    if audio.len() as u64 != meta.len() {
        return Err(Error::invalid("Incomplete WAV file"));
    }
    let result = runtime
        .transcribe(&ins, &query, &id, processing, &audio)
        .await?;
    emit(&result, false)?;
    Ok(u8::from(!matches!(result, DictationResult::Ok { .. })))
}
