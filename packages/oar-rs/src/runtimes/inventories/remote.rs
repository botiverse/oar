use super::*;
pub(super) async fn codex(
    ins: &Installation,
    o: &SessionOptions,
    kind: InventoryKind,
) -> Result<Snapshot> {
    let w = discovery::codex_client(ins, o, "oar-inventory").await?;
    if kind == Skills {
        let v = w.call("skills/list", json!({"cwds":[o.cwd]})).await?;
        w.close().await?;
        let mut items = vec![];
        let mut partial = false;
        for result in rows(&v["data"])? {
            partial |= !list(&result["errors"]).is_empty();
            for skill in rows(&result["skills"])? {
                items.push(SkillEntry {
                    name: name(skill)?,
                    description: text(skill, "description"),
                    path: text(skill, "path"),
                    source: text(skill, "scope"),
                    scope: scope(skill["scope"].as_str()),
                    plugin: text(skill, "pluginId"),
                    enabled: skill["enabled"].as_bool(),
                    ..Default::default()
                })
            }
        }
        return ok(o, Discovered, items, partial);
    }
    let mut cursor = Value::Null;
    let mut seen = HashSet::new();
    let mut servers = vec![];
    loop {
        let page = w
            .call(
                "mcpServerStatus/list",
                json!({"detail":"full","limit":100,"cursor":cursor}),
            )
            .await?;
        servers.extend_from_slice(rows(&page["data"])?);
        match page.get("nextCursor") {
            Some(Value::Null) => break,
            Some(Value::String(s)) if seen.len() < 100 && seen.insert(s.clone()) => {
                cursor = json!(s)
            }
            _ => return Err(malformed()),
        }
    }
    w.close().await?;
    server_catalog(o, kind, &servers, true)
}
fn server_catalog(
    o: &SessionOptions,
    kind: InventoryKind,
    rows_in: &[Value],
    codex: bool,
) -> Result<Snapshot> {
    let mut servers = vec![];
    let mut tools = vec![];
    let mut partial = false;
    for s in rows_in {
        let id = name(s)?;
        let failed = if codex {
            !s["toolsError"].is_null()
        } else {
            !s["error"].is_null()
        };
        partial |= if codex {
            failed
        } else {
            matches!(key(s, "status"), "pending" | "failed")
        };
        if kind == McpServers {
            servers.push(McpServerEntry {
                id: id.clone(),
                name: id,
                status: text(s, if codex { "runtimeStatus" } else { "status" }),
                source: if codex { None } else { text(s, "scope") },
                auth_status: if codex { text(s, "authStatus") } else { None },
                tool_count: if codex {
                    s["tools"].as_object().map(|m| m.len())
                } else {
                    s["tools"].as_array().map(Vec::len)
                },
                error: failed.then(|| {
                    if codex {
                        "Native tool discovery failed".into()
                    } else {
                        "Native MCP connection failed".into()
                    }
                }),
                ..Default::default()
            });
        } else {
            let data: Vec<&Value> = if codex {
                s["tools"]
                    .as_object()
                    .into_iter()
                    .flat_map(|m| m.values())
                    .collect()
            } else if let Some(v) = s.get("tools") {
                rows(v)?.iter().collect()
            } else {
                vec![]
            };
            for t in data {
                tools.push(ToolEntry {
                    name: name(t)?,
                    mcp_server_id: Some(id.clone()),
                    source: Some("mcp".into()),
                    description: text(t, "description"),
                    input_schema: (codex && t["inputSchema"].is_object())
                        .then(|| t["inputSchema"].clone()),
                    ..Default::default()
                })
            }
        }
    }
    if kind == McpServers {
        ok(o, Discovered, servers, partial)
    } else {
        ok(o, McpOnly, tools, partial)
    }
}
fn unlabel(s: &str, scope: Option<SkillScope>) -> &str {
    match scope {
        Some(Project) => s.strip_suffix(" (project)"),
        Some(User) => s.strip_suffix(" (user)"),
        _ => None,
    }
    .unwrap_or(s)
}
fn label(s: &str) -> Option<SkillScope> {
    if s.ends_with(" (project)") {
        Some(Project)
    } else if s.ends_with(" (user)") {
        Some(User)
    } else {
        None
    }
}
async fn belongs(skill: &SkillEntry, cmd: &Value) -> bool {
    if cmd["builtin"] == true {
        return skill.scope == Some(Builtin);
    }
    let aliases: Vec<_> = list(&cmd["aliases"])
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let Some(path) = &skill.path else {
        return aliases.is_empty();
    };
    let description = key(cmd, "description");
    if label(description).is_some_and(|s| Some(s) != skill.scope) {
        return false;
    }
    let Some((_, meta)) = file::header(Path::new(path)).await else {
        return false;
    };
    if meta["user-invocable"] == false
        || discovery::trimmed(&meta, "description").as_deref()
            != Some(unlabel(description, skill.scope))
    {
        return false;
    }
    let mut parts = path.rsplit(['/', '\\']);
    let stem = match parts.next() {
        Some("SKILL.md") => parts.next().unwrap_or(""),
        Some(name) => name.strip_suffix(".md").unwrap_or(name),
        None => return false,
    };
    if aliases.is_empty() {
        skill.name.rsplit(':').next() == Some(stem)
    } else {
        aliases.contains(&stem)
    }
}
async fn skill_join(o: &SessionOptions, init: &Value, usage: &Value) -> Result<Snapshot> {
    let catalog = &usage["skills"];
    let partial = catalog["includedSkills"]
        .as_u64()
        .zip(catalog["totalSkills"].as_u64())
        .is_some_and(|(a, b)| a < b);
    let mut commands = indexmap::IndexMap::<String, Option<&Value>>::new();
    for cmd in rows(&init["commands"])? {
        if let Some(name) = text(cmd, "name") {
            commands
                .entry(name)
                .and_modify(|v| *v = None)
                .or_insert(Some(cmd));
        }
    }
    let mut counts = HashMap::new();
    let mut items = vec![];
    for r in rows(&catalog["skillFrontmatter"])? {
        let name = name(r)?;
        *counts.entry(name.clone()).or_insert(0usize) += 1;
        items.push(SkillEntry {
            name,
            source: text(r, "source"),
            scope: scope(r["source"].as_str()),
            plugin: text(r, "pluginName"),
            path: text(r, "path"),
            ..Default::default()
        })
    }
    for item in &mut items {
        if counts[&item.name] != 1 {
            continue;
        }
        match commands.get(&item.name) {
            Some(Some(cmd)) if belongs(item, cmd).await => {
                let description = unlabel(key(cmd, "description"), item.scope);
                if !description.is_empty() {
                    item.description = Some(description.to_owned())
                }
                item.user_invocable = Some(true);
            }
            None if matches!(
                item.source.as_deref(),
                Some("userSettings" | "projectSettings")
            ) =>
            {
                item.user_invocable = Some(false)
            }
            _ => {}
        }
    }
    for (name, cmd) in commands {
        let Some(cmd) = cmd.filter(|v| v["builtin"] != true && !counts.contains_key(&name)) else {
            continue;
        };
        let desc = key(cmd, "description");
        if let Some(scope) = label(desc) {
            let plain = unlabel(desc, Some(scope));
            items.push(SkillEntry {
                name,
                scope: Some(scope),
                description: (!plain.is_empty()).then(|| plain.into()),
                user_invocable: Some(true),
                ..Default::default()
            })
        }
    }
    ok(o, Discovered, items, partial)
}
async fn control(w: &Wire, method: &str, params: Value) -> Result<Value> {
    match w.call(method, params).await {
        Ok(mut v) => Ok(v["response"]["response"].take()),
        Err(e)
            if ["unsupported", "not supported", "unknown control"]
                .iter()
                .any(|s| e.message.to_lowercase().contains(s)) =>
        {
            Err(Error::unsupported(
                "inventory",
                "This Claude build does not expose the inventory query",
            ))
        }
        Err(e) => Err(e.into()),
    }
}
pub(super) async fn claude(
    ins: &Installation,
    o: &SessionOptions,
    kind: InventoryKind,
) -> Result<Snapshot> {
    let mut launch = Launch::new(ins.command()?).with_options(o).args([
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--no-session-persistence",
    ]);
    launch.env = stream::claude_env(o);
    let w = Wire::open(launch, WireOptions::new(Codec::Stream))?;
    let r = async {
        let init = control(&w, "initialize", json!({})).await?;
        match kind {
            Skills => {
                skill_join(
                    o,
                    &init,
                    &control(&w, "get_context_usage", json!({"detail":"summary"})).await?,
                )
                .await
            }
            Commands => {
                let items = rows(&init["commands"])?
                    .iter()
                    .map(|c| {
                        Ok(CommandEntry {
                            name: name(c)?,
                            description: text(c, "description"),
                            argument_hint: first_string(c, &["argumentHint"]),
                            source: (c["builtin"] == true).then(|| "builtin".into()),
                            aliases: strings(c, "aliases")?,
                        })
                    })
                    .collect::<Result<_>>()?;
                ok(o, Discovered, items, false)
            }
            Tools | McpServers => {
                for attempt in 0..=10 {
                    let payload = control(&w, "mcp_status", json!({})).await?;
                    let servers = rows(&payload["mcpServers"])?;
                    if attempt == 10 || !servers.iter().any(|s| s["status"] == "pending") {
                        return server_catalog(o, kind, servers, false);
                    }
                    tokio::time::sleep(Duration::from_millis(200)).await
                }
                Err(malformed())
            }
        }
    }
    .await;
    w.close().await?;
    match r {
        Err(Error::UnsupportedOption { reason, .. }) => {
            unsupported(NativeQueryUnavailable, &reason)
        }
        other => other,
    }
}
pub(super) async fn pi_rpc(
    config: &pi::PiRuntimeOptions,
    ins: &Installation,
    o: &SessionOptions,
    kind: InventoryKind,
) -> Result<Snapshot> {
    if let Some(v) = ins.version()
        && (!version_at_least(Some(v), "1.4.0") || v.contains('-'))
    {
        return version(v, Some("1.4.0"));
    }
    if let Err(e) = config.check_installation(ins) {
        return unsupported(InstallationUnsupported, &e.to_string());
    }
    if kind == Tools {
        return unsupported(
            InstallationUnsupported,
            "Pi RPC with an explicit command has no native tools query",
        );
    }
    let p = pi::connect(config, ins, o, true).await?;
    let v = p.wire.call("get_commands", json!({})).await?;
    p.wire.close().await?;
    if v["command"] != "get_commands" || v["success"] != true {
        return Err(malformed());
    }
    let mut skills = vec![];
    let mut commands = vec![];
    for c in rows(&v["data"]["commands"])? {
        let name = name(c)?;
        let description = text(c, "description");
        if c["source"] == "skill" {
            let src = &c["sourceInfo"];
            skills.push(SkillEntry {
                name: name.strip_prefix("skill:").unwrap_or(&name).into(),
                description,
                source: text(src, "source"),
                scope: scope(src["scope"].as_str()),
                plugin: if src["origin"] == "package" {
                    text(src, "source")
                } else {
                    None
                },
                path: text(src, "path"),
                user_invocable: Some(true),
                ..Default::default()
            })
        } else {
            commands.push(CommandEntry {
                name,
                description,
                source: text(c, "source"),
                ..Default::default()
            })
        }
    }
    if kind == Skills {
        ok(o, Discovered, skills, false)
    } else {
        ok(o, Discovered, commands, false)
    }
}
