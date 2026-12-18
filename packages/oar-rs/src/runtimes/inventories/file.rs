//! Only read declared metadata. Do not evaluate frontmatter, load plugin
//! modules, or include skill bodies in records or diagnostics.
use super::*;
use crate::installation::{env_value, home};
use tokio::fs;
use tokio::io::AsyncReadExt;
#[path = "antigravity.rs"]
mod agy;
pub(super) use agy::antigravity;
async fn contents(path: &Path) -> Option<String> {
    let metadata = fs::metadata(path).await.ok()?;
    const MAX: u64 = 8 * 1024 * 1024;
    if !metadata.is_file() || metadata.len() > MAX {
        return None;
    }
    let mut bytes = vec![];
    fs::File::open(path)
        .await
        .ok()?
        .take(MAX + 1)
        .read_to_end(&mut bytes)
        .await
        .ok()?;
    if bytes.len() as u64 > MAX || bytes.contains(&0) {
        return None;
    }
    String::from_utf8(bytes).ok()
}
pub(super) async fn header(path: &Path) -> Option<(String, Value)> {
    let body = contents(path).await?;
    let source = body.trim_start_matches('\u{feff}').trim_start();
    let mut lines = source.lines();
    if lines.next()?.trim_end() != "---" {
        return None;
    }
    let mut front = String::new();
    for line in lines {
        if line.trim_end() == "---" {
            let v = serde_yaml_ng::from_str::<Value>(&front).ok()?;
            return if v.is_null() {
                Some((body, json!({})))
            } else if v.is_object() {
                Some((body, v))
            } else {
                None
            };
        }
        front.push_str(line);
        front.push('\n')
    }
    None
}
pub(super) async fn opencode_roots(o: &SessionOptions, major: u64) -> Vec<(PathBuf, SkillScope)> {
    let Ok(home) = home(&o.env) else {
        return vec![];
    };
    let env = |k: &str| {
        env_value(&o.env, k)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
    };
    let skill = env("OPENCODE_TEST_HOME").unwrap_or_else(|| home.clone());
    let config = if major == 2 {
        env("OPENCODE_CONFIG_DIR")
    } else {
        None
    }
    .unwrap_or_else(|| {
        env("XDG_CONFIG_HOME")
            .unwrap_or_else(|| home.join(".config"))
            .join("opencode")
    });
    let mut paths = vec![
        (skill.join(".claude/skills"), User),
        (skill.join(".agents/skills"), User),
        (config.join("skills"), User),
        (config.join("skill"), User),
    ];
    for p in o.cwd.ancestors() {
        for path in [
            ".claude/skills",
            ".agents/skills",
            ".opencode/skills",
            ".opencode/skill",
        ] {
            paths.push((p.join(path), Project))
        }
        if major == 1 && fs::try_exists(p.join(".git")).await.unwrap_or_default() {
            break;
        }
    }
    let mut roots = vec![];
    for (path, s) in paths {
        if let Ok(p) = fs::canonicalize(o.cwd.join(&path)).await
            && !roots.iter().any(|(root, _)| root == &p)
        {
            roots.push((p, s))
        }
    }
    roots
}
const BRANDS: [&str; 5] = [".cursor", ".claude", ".codex", ".grok", ".agents"];
async fn direct(root: PathBuf, partial: &mut bool) -> Vec<PathBuf> {
    let mut pending = vec![(root, 0)];
    let mut files = vec![];
    let mut seen = HashSet::new();
    while let Some((dir, depth)) = pending.pop() {
        if depth > 10 {
            continue;
        }
        let Ok(real) = fs::canonicalize(&dir).await else {
            continue;
        };
        if !seen.insert(real) {
            continue;
        }
        let Ok(mut entries) = fs::read_dir(dir).await else {
            *partial = true;
            continue;
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with('.')
                || matches!(
                    name.as_ref(),
                    "node_modules" | "__pycache__" | "dist" | "build"
                )
            {
                continue;
            }
            let Ok(info) = fs::metadata(entry.path()).await else {
                continue;
            };
            if info.is_dir() {
                pending.push((entry.path(), depth + 1))
            } else if info.is_file() && name == "SKILL.md" {
                files.push(entry.path())
            }
        }
    }
    files.sort();
    files
}
async fn nested(o: &SessionOptions, home: &Path, partial: &mut bool) -> Vec<PathBuf> {
    if o.cwd == home || o.cwd.parent().is_none() {
        return vec![];
    }
    if cfg!(target_os = "macos")
        && [
            "Desktop",
            "Documents",
            "Downloads",
            "Music",
            "Movies",
            "Pictures",
            "Library",
            ".Trash",
            "/Volumes",
        ]
        .iter()
        .any(|s| {
            let p = home.join(s);
            p != o.cwd && p.starts_with(&o.cwd)
        })
    {
        return vec![];
    }
    let git = Launch::new("git")
        .args(["-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"])
        .with_options(o)
        .capture(Duration::from_secs(5), None)
        .await;
    if !git.is_ok_and(|out| out.success) {
        return vec![];
    }
    let program = env_value(&o.env, "CURSOR_RIPGREP_PATH")
        .map(PathBuf::from)
        .or_else(|| crate::installation::resolve_bin(Path::new("rg"), &o.env));
    let Some(program) = program else {
        *partial = true;
        return vec![];
    };
    let mut launch = Launch::new(program)
        .args([
            "--files",
            "--hidden",
            "--no-require-git",
            "--no-config",
            "--color=never",
            "--threads",
            "2",
            "--follow",
        ])
        .with_options(o);
    for brand in BRANDS {
        launch
            .args
            .extend(["--iglob".into(), format!("*/**/{brand}/**")])
    }
    for name in [
        "node_modules",
        ".git",
        ".turbo",
        ".next",
        ".cache",
        ".pnpm",
        ".yarn",
        "dist",
        "build",
        "out",
        "target",
        ".vscode",
        ".idea",
        "venv",
        "__pycache__",
        "logs",
        "tmp",
        "temp",
    ] {
        launch
            .args
            .extend(["--iglob".into(), format!("!**/{name}/**")])
    }
    let Ok(out) = launch.capture(Duration::from_secs(30), None).await else {
        *partial = true;
        return vec![];
    };
    *partial |= out.stdout.len() >= 2 * 1024 * 1024 || (!out.success && out.code != Some(1));
    let allowed=regex::Regex::new(r"(?i)[/\\]\.(?:cursor[/\\]skills(?:-cursor)?|(?:claude|codex|grok|agents)[/\\]skills)[/\\](?:.*[/\\])?SKILL\.md$").unwrap();
    out.stdout
        .lines()
        .filter(|l| allowed.is_match(l))
        .map(|l| o.cwd.join(l))
        .collect()
}
async fn canonical(path: &Path) -> PathBuf {
    fs::canonicalize(path).await.unwrap_or_else(|_| path.into())
}
fn id_of(path: &Path) -> Option<String> {
    let p = path.to_string_lossy().replace('\\', "/");
    let parts: Vec<_> = p.split('/').collect();
    if let Some(k) = parts
        .windows(2)
        .position(|w| BRANDS.contains(&w[0]) && matches!(w[1], "skills" | "skills-cursor"))
    {
        if parts[k + 2..].iter().any(|s| s.starts_with('.')) {
            return None;
        }
        if parts[k] == ".codex"
            && matches!(
                parts[parts.len() - 2],
                "imagegen"
                    | "openai-docs"
                    | "opneai-docs"
                    | "plugin-creator"
                    | "skill-creator"
                    | "skill-installer"
            )
        {
            return None;
        }
    }
    for brand in BRANDS {
        if let Some(k) = p.to_ascii_lowercase().find(&format!("/{brand}/")) {
            return Some(format!("{}::{}", &p[..k], &p[k + brand.len() + 2..]));
        }
    }
    Some(p)
}
pub(super) async fn cursor(o: &SessionOptions) -> Result<Snapshot> {
    let mut partial = false;
    let home = home(&o.env)?;
    let mut files = direct(o.cwd.join(".cursor/rules"), &mut partial).await;
    for root in [&o.cwd, &home] {
        if root.as_os_str().is_empty() {
            continue;
        }
        for brand in BRANDS {
            files.extend(direct(root.join(brand).join("skills"), &mut partial).await)
        }
    }
    files.extend(nested(o, &home, &mut partial).await);
    let work = canonical(&o.cwd).await;
    let user = canonical(&home).await;
    let managed = canonical(&home.join(".cursor/skills-cursor")).await;
    let mut paths = HashSet::new();
    let mut ids = HashSet::new();
    let mut items = vec![];
    for path in files {
        let Some(id) = id_of(&path) else { continue };
        let real = canonical(&path).await;
        if !(real.starts_with(&work) || !user.as_os_str().is_empty() && real.starts_with(&user))
            || real.starts_with(&managed)
            || !paths.insert(real)
            || ids.contains(&id)
        {
            continue;
        }
        let Some((_, meta)) = header(&path).await else {
            partial = true;
            ids.insert(id);
            continue;
        };
        let surfaces = &meta["metadata"]["surfaces"];
        let allowed = match surfaces {
            Value::Array(v) => v.is_empty() || v.iter().any(|s| s == "sdk"),
            Value::String(s) => {
                s.split(',').all(|p| p.trim().is_empty()) || s.split(',').any(|p| p.trim() == "sdk")
            }
            _ => true,
        };
        if !allowed || meta["alwaysApply"] == true {
            continue;
        }
        ids.insert(id);
        let disabled = meta["disable-model-invocation"] == true;
        let mut length = 0;
        let description: String = key(&meta, "description")
            .chars()
            .take_while(|c| {
                length += c.len_utf16();
                length <= 1536
            })
            .collect();
        if description.is_empty() && !disabled {
            partial = true;
            continue;
        }
        let is_user = BRANDS
            .iter()
            .any(|b| path.starts_with(home.join(b).join("skills")));
        let name = path
            .parent()
            .and_then(Path::file_name)
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        items.push(SkillEntry {
            name,
            path: Some(path.to_string_lossy().into_owned()),
            description: Some(description),
            source: Some(if is_user { "user" } else { "workspace" }.into()),
            scope: Some(if is_user { User } else { Project }),
            disable_model_invocation: Some(disabled),
            ..Default::default()
        })
    }
    items.sort_by_key(|s| s.scope == Some(Project));
    ok(o, Discovered, items, partial)
}
