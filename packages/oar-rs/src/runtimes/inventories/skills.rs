use super::*;

fn project(id: &str, v: &Value) -> Result<SkillEntry> {
    let mut skill = SkillEntry {
        name: name(v)?,
        description: text(v, "description"),
        ..Default::default()
    };
    match id {
        "muse" => {
            skill.description = text(v, "short_description").or(skill.description);
            skill.source = text(v, "scope");
            skill.path = text(v, "path");
            if v["activation"] == "user-invocable-only" {
                skill.disable_model_invocation = Some(true);
                skill.user_invocable = Some(true)
            }
        }
        "devin" => {
            skill.source = text(v, "provider");
            skill.path = first_string(v, &["base_dir"]);
            strings(v, "warnings")?;
            strings(v, "errors")?;
            if let Some(triggers) = strings(v, "triggers")? {
                skill.disable_model_invocation = Some(!triggers.iter().any(|t| t == "model"));
                skill.user_invocable = Some(triggers.iter().any(|t| t == "user"))
            }
        }
        "grok" => {
            skill.source = text(v, "source").or_else(|| text(&v["source"], "type"));
            skill.plugin = text(&v["source"], "plugin_name");
            skill.path = text(&v["source"], "path");
            skill.user_invocable = v["userInvocable"].as_bool();
        }
        "kimi" => {
            skill.path = text(v, "path");
            skill.source = text(v, "source");
            skill.disable_model_invocation = v["disable_model_invocation"].as_bool();
        }
        "dsh" => {
            skill.path = text(v, "path");
            skill.source = text(v, "source");
            skill.disable_model_invocation =
                v["invocation"]["modelInvocable"].as_bool().map(|b| !b);
            skill.user_invocable = v["invocation"]["userInvocable"].as_bool()
        }
        "qwen" => {
            if v["kind"] != "skill"
                || !matches!(key(v, "status"), "ok" | "disabled")
                || !v["level"].is_string()
                || !v["modelInvocable"].is_boolean()
            {
                return Err(malformed());
            }
            skill.path = text(v, "installedPath");
            skill.source = text(v, "level");
            skill.plugin = text(v, "extensionName");
            skill.user_invocable = v["userInvocable"].as_bool();
            skill.enabled = Some(v["status"] == "ok");
            skill.disable_model_invocation = Some(v["modelInvocable"] == false)
        }
        "factory" => {
            skill.path = text(v, "filePath");
            skill.source = text(v, "location");
            skill.plugin = text(v, "pluginId");
            skill.enabled = v["enabled"].as_bool();
            skill.user_invocable = v["userInvocable"].as_bool()
        }
        "antigravity" => {
            skill.path = text(v, "path");
            skill.plugin = text(v, "plugin");
            skill.user_invocable = Some(true);
            skill.disable_model_invocation = flag(v, "model_invocable")?.map(|b| !b);
            skill.scope = flag(v, "builtin")?.filter(|b| *b).map(|_| Builtin)
        }
        _ => return Err(malformed()),
    }
    if skill.scope.is_none() {
        skill.scope = scope(skill.source.as_deref())
    }
    Ok(skill)
}
async fn kimi_catalog(ins: &Installation, o: &SessionOptions) -> Result<Value> {
    let mut web = kimi::Web::start(ins, o, false)
        .await?
        .ok_or_else(malformed)?;
    let api = &web.endpoint;
    let result = async {
        let catalog = api.get("/workspaces").await?;
        let ids = rows(&catalog["items"])?
            .iter()
            .map(|v| first_string(v, &["id"]).ok_or_else(malformed))
            .collect::<Result<HashSet<_>>>()?;
        let active = api.post("/workspaces", &json!({"root":o.cwd})).await?;
        let id = first_string(&active, &["id"]).ok_or_else(malformed)?;
        if matches!(id.as_str(), "." | "..") {
            return Err(malformed());
        }
        let data = api
            .get(&format!("/workspaces/{}/skills", segment(&id)))
            .await;
        if !ids.contains(&id) {
            api.remove_workspace(&id).await
        }
        Ok(data?)
    }
    .await;
    web.shutdown().await?;
    result
}
async fn opencode_catalog(ins: &Installation, o: &SessionOptions) -> Result<Snapshot> {
    let version_line = opencode::version(ins, o).await?;
    let release = extract_semver(&version_line).ok_or_else(malformed)?;
    if release.major > 2 || release.major == 2 && release.minor >= 4 {
        return version(&version_line, None);
    }
    if release.major == 2 && (release.minor, release.patch) < (2, 7) {
        return version(&version_line, Some("2.2.7"));
    }
    let (data, partial) = match release.major {
        1 => {
            let v = json_cli(ins, o, &["debug", "skill"]).await?;
            (rows(&v)?.to_vec(), false)
        }
        2 => {
            let server = opencode::Server::open(ins, o, false).await?;
            server.rows("/api/provider").await?;
            let mut failed = false;
            for plugin in server.rows("/api/plugin").await? {
                match key(&plugin["state"], "status") {
                    "active" => {}
                    "failed" => failed = true,
                    _ => return Err(malformed()),
                }
            }
            let data = server.rows("/api/skill").await?;
            server.close().await?;
            (data, failed)
        }
        _ => return Err(malformed()),
    };
    let roots = file::opencode_roots(o, release.major).await;
    let mut skills = vec![];
    for r in &data {
        let path = first_string(
            r,
            &[if release.major == 1 {
                "location"
            } else {
                "path"
            }],
        )
        .ok_or_else(malformed)?;
        let builtin = path == "<built-in>";
        let mut skill = SkillEntry {
            name: name(r)?,
            description: text(r, "description"),
            path: (!builtin).then(|| path.clone()),
            source: builtin.then(|| "builtin".into()),
            disable_model_invocation: r["autoinvoke"].as_bool().map(|v| !v),
            ..Default::default()
        };
        if builtin
            || matches!(release.to_string().as_str(), "2.2.7" | "2.3.0")
                && matches!(
                    path.as_str(),
                    "skill://opencode/SKILL.md" | "skill://report/SKILL.md"
                )
        {
            skill.scope = Some(Builtin)
        } else if Path::new(&path).is_absolute()
            && let Ok(path) = tokio::fs::canonicalize(&path).await
        {
            let mut candidates = roots
                .iter()
                .filter(|(p, _)| path.starts_with(p) && path != *p)
                .map(|(_, s)| *s);
            if let Some(s) = candidates.next()
                && candidates.all(|c| c == s)
            {
                skill.scope = Some(s)
            }
        }
        skills.push(skill)
    }
    ok(o, Discovered, skills, partial)
}
pub(super) async fn read(id: &str, ins: &Installation, o: &SessionOptions) -> Result<Snapshot> {
    let (v, partial) = match id {
        "grok" => (json_cli(ins, o, &["inspect", "--json"]).await?, false),
        "muse" => {
            let v = json_cli(
                ins,
                o,
                &[
                    "skills",
                    "list",
                    "--enabled-only",
                    "--workspace",
                    &o.cwd.to_string_lossy(),
                    "--trust-workspace",
                    "--json",
                ],
            )
            .await?;
            let partial = !list(&v["diagnostics"]).is_empty();
            (v, partial)
        }
        "devin" => {
            let data = json_cli(ins, o, &["skills", "list", "--json"]).await?;
            let partial = rows(&data)?.iter().any(|v| !list(&v["errors"]).is_empty());
            (json!({"skills":data}), partial)
        }
        "dsh" => {
            let ver = dsh::version(ins, o).await?;
            if !version_at_least(Some(&ver), "0.2.1-rc.5") {
                return version(&ver, Some("0.2.1-rc.5"));
            }
            let c = dsh::connect(ins, o, false).await?;
            let reply = c.wire.call("skills", json!({"cwd":o.cwd})).await;
            c.close().await?;
            if reply
                .as_ref()
                .is_err_and(|e| e.native["code"] == "native_method_unavailable")
            {
                return unsupported(
                    NativeQueryUnavailable,
                    "This DSH does not expose a native skill snapshot",
                );
            }
            let v = reply?;
            let complete = flag(&v, "complete")?.ok_or_else(malformed)?;
            (v, !complete)
        }
        "factory" | "qwen" => {
            let (w, method, p) = if id == "factory" {
                (
                    Wire::open(factory::launch(ins, o)?, WireOptions::new(Codec::Droid))?,
                    "droid.list_skills",
                    json!({"includeContent":false}),
                )
            } else {
                let w = Wire::open(
                    Launch::new(ins.command()?).args(["--acp"]).with_options(o),
                    WireOptions::new(Codec::Rpc),
                )?;
                w.call("initialize",json!({"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false}})).await?;
                (w, "qwen/status/workspace/skills", json!({}))
            };
            let reply = w.call(method, p).await;
            if id == "qwen" {
                w.close_session(true).await?;
            } else {
                w.close().await?;
            }
            if reply.as_ref().is_err_and(|e| e.native["code"] == -32601) {
                return unsupported(
                    NativeQueryUnavailable,
                    "This runtime version has no native skill query",
                );
            }
            let v = reply?;
            let partial = if id == "factory" {
                flag(&v, "projectAvailable")? == Some(false)
            } else {
                if v["v"] != 1 || v["initialized"] != true || !v["workspaceCwd"].is_string() {
                    return Err(malformed());
                }
                v.get("errors")
                    .map(rows)
                    .transpose()?
                    .is_some_and(|a| !a.is_empty())
            };
            (v, partial)
        }
        "kimi" => (kimi_catalog(ins, o).await?, false),
        "opencode" => return opencode_catalog(ins, o).await,
        "antigravity" => {
            if !discovery::default_state(o) {
                return unsupported(
                    ScopeUnavailable,
                    "agy cannot select a separate GEMINI_HOME for skill discovery",
                );
            }
            let mut o = o.clone();
            o.env
                .insert("AGY_CLI_DISABLE_AUTO_UPDATE".into(), Some("true".into()));
            let ver = opencode::version(ins, &o).await?;
            if !version_at_least(Some(&ver), "1.5.0")
                || semver::Version::parse(&ver).is_err()
                || ver.contains(['-', '+'])
            {
                return version(&ver, Some("1.5.0"));
            }
            if cfg!(any(target_os = "macos", target_os = "linux"))
                && version_at_least(ins.version(), "1.5.10")
            {
                return file::antigravity(&o, &ver).await;
            }
            let out = Launch::new(ins.command()?)
                .with_options(&o)
                .args(["models"])
                .capture(Duration::from_secs(30), None)
                .await?;
            if !out.success {
                if out.code == Some(1)
                    && format!("{}\n{}", out.stdout, out.stderr)
                        .to_lowercase()
                        .contains("please sign in")
                {
                    return Ok(Snapshot::unavailable(
                        NotAuthenticated,
                        "Sign in to Antigravity to read its skills.",
                    ));
                }
                return Err(malformed());
            }
            let v = json_cli(ins, &o, &["--output-format", "json", "--print=/skills"]).await?;
            if v["status"] != "SUCCESS"
                || v["conversation_id"] != ""
                || v["num_turns"] != 0
                || v["command"]["name"] != "skills"
            {
                return Err(malformed());
            }
            (v["command"]["data"].clone(), false)
        }
        _ => return missing(),
    };
    let items = rows(&v["skills"])?
        .iter()
        .map(|s| project(id, s))
        .collect::<Result<Vec<_>>>()?;
    ok(o, Discovered, items, partial)
}
