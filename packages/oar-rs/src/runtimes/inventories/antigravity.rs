use super::*;
use std::collections::BTreeMap;

async fn projects(cwd: &Path) -> Vec<PathBuf> {
    let mut parents = vec![];
    for dir in cwd.ancestors() {
        parents.push(dir.to_owned());
        let dot = dir.join(".git");
        if fs::try_exists(dot.join("HEAD")).await.unwrap_or_default() {
            parents.reverse();
            return parents;
        }
        if let Some(s) = contents(&dot).await
            && let Some(p) = s.trim().strip_prefix("gitdir: ")
            && fs::try_exists(dir.join(p).join("HEAD"))
                .await
                .unwrap_or_default()
        {
            parents.reverse();
            return parents;
        }
    }
    vec![cwd.to_owned()]
}
async fn inside(path: &Path, root: Option<&Path>) -> bool {
    match root {
        None => true,
        Some(dir) => fs::canonicalize(path)
            .await
            .is_ok_and(|p| p.starts_with(dir)),
    }
}
async fn directories(dir: &Path, root: Option<&Path>) -> Vec<PathBuf> {
    let mut paths = vec![];
    if !inside(dir, root).await {
        return paths;
    }
    if let Ok(mut reader) = fs::read_dir(dir).await {
        while let Ok(Some(entry)) = reader.next_entry().await {
            if fs::metadata(entry.path()).await.is_ok_and(|m| m.is_dir())
                && inside(&entry.path(), root).await
            {
                paths.push(entry.path())
            }
        }
    }
    paths.sort();
    paths
}
async fn read_object(path: &Path) -> Option<Value> {
    serde_json::from_str::<Value>(&contents(path).await?)
        .ok()
        .filter(Value::is_object)
}
async fn resolve_declared(base: &Path, raw: &str, root: Option<&Path>) -> Option<PathBuf> {
    let mut path = base.join(raw);
    if let Some(root) = root
        && !fs::try_exists(&path).await.unwrap_or_default()
    {
        path = root.join(raw)
    }
    inside(&path, root).await.then_some(path)
}
fn filter_list(v: &Value, k: &str) -> Vec<String> {
    list(&v[k])
        .iter()
        .filter_map(Value::as_str)
        .map(String::from)
        .collect()
}
async fn manifest(
    file: &Path,
    base: &Path,
    root: Option<&Path>,
    seen: &mut HashSet<PathBuf>,
) -> Vec<PathBuf> {
    let mut result = vec![];
    if seen.len() >= 256 || !inside(file, root).await || !seen.insert(canonical(file).await) {
        return result;
    }
    let Some(json) = read_object(file).await else {
        return result;
    };
    for field in ["entries", "inherits"] {
        for entry in list(&json[field]) {
            let Some(raw) = text(entry, "path") else {
                continue;
            };
            let Some(path) = resolve_declared(base, &raw, root).await else {
                continue;
            };
            let only = filter_list(entry, "include_only");
            let except = filter_list(entry, "exclude");
            let paths = if field == "inherits" {
                Box::pin(manifest(&path, base, root, seen)).await
            } else if only.is_empty() {
                directories(&path, root).await
            } else {
                only.iter().map(|s| path.join(s)).collect()
            };
            for p in paths {
                let name = p.file_name().unwrap_or_default().to_string_lossy();
                let rel = if field == "inherits" {
                    name.clone()
                } else {
                    p.strip_prefix(&path).unwrap_or(&p).to_string_lossy()
                };
                if !except.iter().any(|s| *s == rel)
                    && (field != "inherits" || only.is_empty() || only.iter().any(|s| *s == name))
                    && inside(&p, root).await
                {
                    result.push(p)
                }
            }
        }
    }
    result
}
fn scalar(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.trim_end_matches('\n').to_owned()),
        Value::Number(_) | Value::Bool(_) => Some(v.to_string()),
        Value::Null => Some(String::new()),
        _ => None,
    }
}
fn boolean(v: &Value) -> Option<bool> {
    match v {
        Value::Bool(b) => Some(*b),
        Value::Null => Some(false),
        Value::String(s) => match s.to_lowercase().as_str() {
            "yes" | "on" | "y" => Some(true),
            "no" | "off" | "n" => Some(false),
            _ => None,
        },
        _ => None,
    }
}
struct Scan {
    items: BTreeMap<String, Option<SkillEntry>>,
    sources: HashSet<String>,
    config: Value,
}
impl Scan {
    async fn add(
        &mut self,
        dir: &Path,
        root: Option<&Path>,
        plugin: Option<(&str, &str)>,
        builtin: bool,
    ) {
        let path = dir.join("SKILL.md");
        if !inside(dir, root).await || !inside(&path, root).await {
            return;
        }
        let Some((source, data)) = header(&path).await else {
            return;
        };
        let (Some(mut name), Some(description), Some(disable), Some(hidden)) = (
            scalar(&data["name"]),
            scalar(&data["description"]),
            boolean(&data["disable-model-invocation"]),
            boolean(&data["disable-slash-command"]),
        ) else {
            return;
        };
        if !self.sources.insert(source) {
            return;
        }
        if name.is_empty() {
            name = dir
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        }
        if let Some((id, _)) = plugin {
            name = format!("{id}:{name}")
        }
        self.items.entry(name.clone()).or_insert_with(|| {
            (!hidden).then(|| SkillEntry {
                name,
                path: Some(path.to_string_lossy().into_owned()),
                description: (!description.is_empty()).then_some(description),
                plugin: plugin.map(|(_, label)| label.to_owned()),
                scope: builtin.then_some(Builtin),
                user_invocable: Some(true),
                disable_model_invocation: Some(disable),
                ..Default::default()
            })
        });
    }
    async fn visit(&mut self, kind: &str, paths: Vec<PathBuf>, root: Option<&Path>) {
        for path in paths {
            if kind == "skills" {
                self.add(&path, root, None, false).await;
                continue;
            }
            if !inside(&path, root).await {
                continue;
            }
            let mut meta = None;
            for relative in [
                "plugin.json",
                ".antigravity-plugin/plugin.json",
                ".gemini-plugin/plugin.json",
            ] {
                let f = path.join(relative);
                if fs::try_exists(&f).await.unwrap_or_default() {
                    if inside(&f, root).await {
                        meta = read_object(&f).await
                    }
                    break;
                }
            }
            let Some(m) = meta else { continue };
            if ["name", "version", "description"]
                .iter()
                .any(|k| !m[*k].is_null() && !m[*k].is_string())
                || !m["disabled"].is_null() && !m["disabled"].is_boolean()
            {
                continue;
            }
            let id = path.file_name().unwrap_or_default().to_string_lossy();
            let enabled = &self.config["plugins"][id.as_ref()]["enabled"];
            if enabled == false || enabled != true && m["disabled"] == true {
                continue;
            }
            let label = first_string(&m, &["name"]).unwrap_or_else(|| id.to_string());
            for sub in directories(&path.join("skills"), root).await {
                self.add(&sub, root, Some((&id, &label)), false).await
            }
        }
    }
    async fn folder(&mut self, path: &Path, root: Option<&Path>) {
        for kind in ["skills", "plugins"] {
            self.visit(kind, directories(&path.join(kind), root).await, root)
                .await
        }
    }
    async fn declared(&mut self, kind: &str, file: &Path, base: &Path, root: Option<&Path>) {
        let paths = manifest(file, base, root, &mut HashSet::new()).await;
        self.visit(kind, paths, root).await
    }
}
pub(in crate::runtimes::inventories) async fn antigravity(
    o: &SessionOptions,
    ver: &str,
) -> Result<Snapshot> {
    let current = fs::canonicalize(&o.cwd).await?;
    let projects = projects(&current).await;
    let root = projects.first().map(PathBuf::as_path);
    let home = home(&o.env)?;
    let config = home.join(".gemini/config");
    let legacy = home.join(".gemini/antigravity-cli");
    let mut scan = Scan {
        items: BTreeMap::new(),
        sources: HashSet::new(),
        config: if home.is_absolute() {
            read_object(&config.join("config.json"))
                .await
                .unwrap_or_default()
        } else {
            Value::Null
        },
    };
    for manifests in [false, true] {
        for project in &projects {
            for alias in [".agent", ".agents", "_agent", "_agents"] {
                let path = project.join(alias);
                if !manifests {
                    scan.folder(&path, root).await;
                    continue;
                }
                for kind in ["skills", "plugins"] {
                    scan.declared(kind, &path.join(format!("{kind}.json")), project, root)
                        .await
                }
            }
        }
    }
    if home.is_absolute() {
        for dir in [&legacy, &config, &home.join(".gemini")] {
            scan.folder(dir, None).await
        }
        for kind in ["skills", "plugins"] {
            let file = format!("{kind}.json");
            let chosen = if fs::try_exists(legacy.join(&file)).await.unwrap_or_default() {
                legacy.join(&file)
            } else {
                config.join(&file)
            };
            scan.declared(kind, &chosen, &config, None).await
        }
        if version_at_least(Some(ver), "1.5.16") {
            scan.visit(
                "skills",
                directories(&home.join(".agents/skills"), None).await,
                None,
            )
            .await
        }
        let builtin = legacy.join("builtin");
        for name in [
            "agy-customizations",
            "antigravity_guide",
            "automation",
            "migrate-agent-settings",
            "migrate-workflows",
            "run-workflow",
        ] {
            scan.add(&builtin.join("skills").join(name), None, None, true)
                .await
        }
        if version_at_least(Some(ver), "1.5.24") {
            let p = if version_at_least(Some(ver), "1.5.32") {
                "skills/document_deliverables"
            } else {
                "contrib/skills/document_deliverables"
            };
            scan.add(&builtin.join(p), None, None, true).await
        }
    }
    // Native built-ins may be embedded in the binary and missing from disk.
    ok(
        o,
        Discovered,
        scan.items.into_values().flatten().collect(),
        true,
    )
}
