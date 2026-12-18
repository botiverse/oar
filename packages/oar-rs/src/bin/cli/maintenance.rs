use super::*;
mod install_progress;
fn tail(v: &Value) -> String {
    let lines = s(v, "output")
        .trim()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .collect::<Vec<_>>();
    lines
        .iter()
        .skip(lines.len().saturating_sub(20))
        .map(|v| format!("\n  {v}"))
        .collect()
}
fn exit(v: &Value) -> String {
    v["exitCode"]
        .as_i64()
        .map(|n| n.to_string())
        .unwrap_or_else(|| "none".into())
}
fn steps(v: &Value) -> String {
    let mut text = String::new();
    for (index, step) in v["steps"].as_array().into_iter().flatten().enumerate() {
        if let Some(label) = step["label"].as_str() {
            text.push_str(&format!("\n  {}. {label}", index + 1));
            if let Some(reason) = step["reason"].as_str() {
                text.push_str(&format!(" ({reason})"));
            }
            text.push_str(&format!("\n     {}", s(step, "display")));
        } else {
            text.push_str(&format!("\n  {}", s(step, "display")));
        }
    }
    if let Some(source) = v["source"].as_str() {
        text.push_str(&format!("\n  ({source})"))
    }
    text
}
fn render_install(runtime: &Runtime, r: &Value) -> String {
    if let Some(message) = r["error"].as_str() {
        return format!("error: {message}");
    }
    if let Some(message) = r["unsupported"].as_str() {
        return message.into();
    }
    let v = r.get("plan").unwrap_or(&r["install"]);
    let ins = &v["installation"];
    let version = if ins["via"] == "bundled" {
        "bundled"
    } else {
        ins["version"].as_str().unwrap_or("unknown version")
    };
    match kind(v) {
        "plan" if v["steps"].as_array().is_some_and(|steps| steps.len() > 1) => {
            format!(
                "would run ({} stages):{}",
                v["steps"].as_array().unwrap().len(),
                steps(v)
            )
        }
        "plan" => format!("would run:{}", steps(v)),
        "installed" => format!("installed {version}{}", suffix(v, "line")),
        "already_installed" => format!("already installed: {version}"),
        "unsupported" => {
            let reason = s(v, "reason");
            let detail = v["detail"]
                .as_str()
                .map(|d| format!(": {d}"))
                .unwrap_or_default();
            let mut text = format!("cannot install ({reason}){detail}");
            if reason == "line_required"
                && let Some(lines) = &runtime.install_lines
            {
                let names = lines
                    .iter()
                    .filter_map(|v| v["line"].as_str())
                    .collect::<Vec<_>>()
                    .join(", ");
                text.push_str(&format!("\n  choose one with --line: {names}"))
            } else if v["steps"].is_array() && v["source"].is_string() {
                text.push_str(&format!("\n  run it yourself:{}", steps(v)))
            }
            text
        }
        "failed" => {
            let mut why = s(v, "reason").to_string();
            if !why.is_empty() {
                if let Some(probe) = v["probeCode"].as_str() {
                    why.push_str(&format!(":{probe}"))
                }
                why.push_str(", ");
            }
            format!(
                "install failed ({why}exit {}); its output:{}",
                exit(v),
                tail(v)
            )
        }
        _ => "no result".into(),
    }
}
pub(super) async fn install(
    runtime: &Runtime,
    plan: bool,
    release: Option<String>,
    output: Output,
) -> Result<u8> {
    let id = &runtime.id;
    let mut opts = InstallOptions {
        line: release,
        timeout: output.timeout,
        ..Default::default()
    };
    if !plan && !output.json {
        opts.on_progress = Some(install_progress::observer());
    }
    let result = if !runtime.supports("installPlan") || !runtime.supports("install") {
        Ok(json!({"runtimeId":id,"unsupported":format!("{id} has no installer oar can run")}))
    } else if plan {
        runtime
            .install_plan(&opts)
            .await
            .map(|v| json!({"runtimeId":id,"plan":v}))
    } else {
        runtime
            .install(&opts)
            .await
            .map(|v| json!({"runtimeId":id,"install":v}))
    };
    let r = result.unwrap_or_else(|err| json!({"runtimeId":id,"error":err.to_string()}));
    if output.json {
        emit(&r, true)?
    } else {
        line(&format!("{id}\t{}", render_install(runtime, &r)))?
    }
    Ok(u8::from(
        r["error"].is_string()
            || r["unsupported"].is_string()
            || matches!(kind(&r["install"]), "failed" | "unsupported"),
    ))
}
async fn update(runtime: &Runtime, check: bool, q: &QueryOptions) -> Result<Value> {
    let id = &runtime.id;
    if !runtime.supports("installation") {
        return Ok(
            json!({"runtimeId":id,"unsupported":format!("{id} exposes no installation probe")}),
        );
    }
    let ins = runtime.installation().await?;
    if !ins.is_available()
        && !matches!(
            ins,
            Installation::Unsupported {
                code: InstallationCode::VersionUnsupported,
                ..
            }
        )
    {
        return Ok(json!({"runtimeId":id,"installation":ins}));
    }
    if !check && runtime.supports("upgrade") {
        return Ok(json!({"runtimeId":id,"upgrade":runtime.upgrade(&ins,q).await?}));
    }
    if !runtime.supports("checkUpdate") {
        let why = if matches!(
            ins,
            Installation::Available {
                via: InstallationVia::Bundled,
                ..
            }
        ) {
            format!("{id} is bundled with oar and moves with the oar version")
        } else {
            format!("{id} exposes no update check")
        };
        return Ok(json!({"runtimeId":id,"unsupported":why}));
    }
    let mut r = json!({"runtimeId":id,"check":runtime.check_update(&ins,q).await?});
    if !check {
        r["unsupported"] = format!("{id} has no updater oar can run").into()
    }
    Ok(r)
}
fn describe(v: &Value) -> String {
    if kind(v) == "unavailable" {
        return format!(
            "check unavailable: {}{}",
            s(v, "reason"),
            suffix(v, "detail")
        );
    }
    let mut notes = vec![];
    if let Some(c) = v["channel"].as_str() {
        notes.push(format!("{c} channel"))
    }
    notes.push(s(v, "source").into());
    let (installed, latest) = (s(v, "installed"), s(v, "latest"));
    let state = if v["updateAvailable"] == true {
        format!("{installed} -> {latest} available")
    } else if installed != latest {
        notes.insert(0, format!("source lists {latest}"));
        format!("{installed}, no update")
    } else {
        format!("{installed} current")
    };
    format!("{state} ({})", notes.join(", "))
}
fn render_update(r: &Value) -> Result<()> {
    let id = s(r, "runtimeId");
    if let Some(err) = r["error"].as_str() {
        return line(&format!("{id}\terror: {err}"));
    }
    if let Some(ins) = r.get("installation") {
        return line(&format!("{id}\tnot available ({})", kind(ins)));
    }
    if let Some(check) = r.get("check") {
        line(&format!("{id}\t{}", describe(check)))?
    }
    if let Some(v) = r.get("upgrade") {
        let text = match kind(v) {
            "upgraded" => format!("upgraded {} -> {}", s(v, "from"), s(v, "to")),
            "current" => describe(&v["check"]),
            "unchanged" => format!(
                "still {} after the updater ran; its output:{}",
                s(v, "version"),
                tail(v)
            ),
            "failed" => format!("upgrade failed (exit {}); its output:{}", exit(v), tail(v)),
            _ => format!(
                "upgrade unsupported: {}{}",
                s(v, "reason"),
                suffix(v, "detail")
            ),
        };
        line(&format!("{id}\t{text}"))?
    }
    if let Some(reason) = r["unsupported"].as_str() {
        line(&format!("{id}\t{reason}"))?
    }
    Ok(())
}
pub(super) async fn upgrade(runtimes: Vec<&Runtime>, check: bool, output: Output) -> Result<u8> {
    let query = QueryOptions {
        timeout: output.timeout,
        ..Default::default()
    };
    let tasks = runtimes.into_iter().map(|rt| {
        let q = &query;
        async move {
            update(rt, check, q)
                .await
                .unwrap_or_else(|e| json!({"runtimeId":rt.id,"error":e.to_string()}))
        }
    });
    let reports = if check {
        futures_util::future::join_all(tasks).await
    } else {
        let mut reports = vec![];
        for task in tasks {
            reports.push(task.await)
        }
        reports
    };
    if output.json {
        emit(&reports, true)?
    } else {
        for r in &reports {
            render_update(r)?
        }
    }
    Ok(u8::from(reports.iter().any(|r| {
        r["error"].is_string() || matches!(kind(&r["upgrade"]), "failed" | "unchanged")
    })))
}
