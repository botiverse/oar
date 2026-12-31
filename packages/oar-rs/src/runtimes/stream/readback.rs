use super::*;
use std::path::Path;
pub fn context_breakdown(v: &Value) -> Result<Value> {
    let tokens = v["totalTokens"]
        .as_i64()
        .ok_or_else(|| Error::protocol("missing context total"))?;
    let window = v["maxTokens"]
        .as_i64()
        .ok_or_else(|| Error::protocol("missing context window"))?;
    let cats = list(&v["categories"]);
    let split = ["MCP tools", "MCP tools (deferred)"]
        .iter()
        .all(|n| cats.iter().any(|c| c["name"] == *n));
    let categories: Vec<_> = cats
        .iter()
        .filter_map(|c| {
            let name = c["name"].as_str()?;
            let count = c["tokens"].as_i64()?;
            let kind = match key(c, "kind") {
                "buffer" => "reserved",
                s @ ("used" | "deferred" | "free") => s,
                _ => "unknown",
            };
            let mut cat = json!({"name":name,"tokens":count,"kind":kind});
            let (items, field) = match name {
                "Memory files" => (&v["memoryFiles"], "path"),
                "Skills" => (&v["skills"]["skillFrontmatter"], "name"),
                "Custom agents" => (&v["agents"], "agentType"),
                "MCP tools" | "MCP tools (deferred)" => (&v["mcpTools"], "name"),
                _ => return Some(cat),
            };
            let entries: Vec<_> = list(items)
                .iter()
                .filter(|item| {
                    !split
                        || !name.starts_with("MCP tools")
                        || (name == "MCP tools") == (item["isLoaded"] == true)
                })
                .filter_map(|item| {
                    Some(json!({"name":item[field].as_str()?,"tokens":item["tokens"].as_i64()?}))
                })
                .collect();
            if !entries.is_empty() {
                cat["items"] = entries.into()
            }
            Some(cat)
        })
        .collect();
    Ok(json!({"tokens":tokens,"contextWindow":window,"categories":categories}))
}
fn filename(s: &str, suffix: &str) -> bool {
    s.strip_suffix(suffix).is_some_and(|name| {
        !name.is_empty()
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    })
}
fn plain(path: &Path) -> Result<(String, std::time::SystemTime)> {
    let meta = path.symlink_metadata()?;
    if !meta.is_file() || meta.len() > 64 * 1024 * 1024 {
        return Err(Error::invalid("invalid request capture"));
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        if meta.nlink() != 1 {
            return Err(Error::invalid("request capture has multiple links"));
        }
        opts.custom_flags(nix::libc::O_NOFOLLOW);
    }
    let mut handle = opts.open(path)?;
    let mut data = String::new();
    std::io::Read::read_to_string(&mut handle, &mut data)?;
    Ok((data, meta.modified()?))
}
fn latest(
    dir: &Path,
    id: &str,
    expected: Option<&str>,
    provider: Option<&str>,
) -> Result<Option<Value>> {
    let path = dir.join("index.jsonl");
    if !path.exists() {
        return Ok(None);
    }
    let (index, _) = plain(&path)?;
    let mut rows = index
        .split_terminator('\n')
        .filter_map(|row| serde_json::from_str::<Value>(row).ok())
        .filter(|r| {
            r["session_id"] == id
                && r["query_source"] == "sdk"
                && r["message_id"].is_string()
                && filename(key(r, "response_file"), ".response.json")
        })
        .collect::<Vec<_>>();
    rows.sort_by(|a, b| key(a, "timestamp").cmp(key(b, "timestamp")));
    let Some(row) = rows.last() else {
        return Ok(None);
    };
    if expected.is_some_and(|s| row["message_id"] != s) {
        return Ok(None);
    }
    let request = row["request_file"].as_str();
    if request.is_some_and(|s| !filename(s, ".request.json")) {
        return Err(Error::invalid("invalid request capture filename"));
    }
    let name = request.unwrap_or_else(|| key(row, "response_file"));
    let (data, mtime) = plain(&dir.join(name))?;
    let body: Value = serde_json::from_str(&data)?;
    if !body.is_object() {
        return Err(Error::protocol("incomplete request capture"));
    }
    let mut result = json!({"at":chrono::DateTime::<chrono::Utc>::from(mtime).to_rfc3339_opts(chrono::SecondsFormat::Millis,true),"format":"anthropic.messages"});
    set(&mut result, "provider", provider);
    set(
        &mut result,
        "model",
        text(&body, "model").or_else(|| text(row, "model")),
    );
    if request.is_none() {
        result["withheld"] = json!(["not_captured"])
    } else if body.get("not_recorded").is_some() {
        result["withheld"] = json!(["body"])
    } else {
        if list(&body["messages"]).iter().any(|m| {
            list(&m["content"])
                .iter()
                .any(|p| p["type"] == "thinking" && p["thinking"] == "<REDACTED>")
        }) {
            result["withheld"] = json!(["thinking"])
        }
        result["body"] = body;
    }
    Ok(Some(result))
}
pub(super) async fn last_request(
    dir: &Path,
    k: &SessionKernel,
    provider: Option<&str>,
) -> Result<Option<Value>> {
    let expected = k
        .records()
        .iter()
        .rev()
        .filter(|r| r.is_root(k.id()))
        .find_map(|r| {
            if let Record::Frame { body } = &r.record
                && body.ty == "assistant"
                && body.native["session_id"] == k.id()
                && body.native["message"]["model"] != "<synthetic>"
                && body.native["is_api_error_message"] != true
            {
                text(&body.native["message"], "id")
            } else {
                None
            }
        });
    let start = tokio::time::Instant::now();
    loop {
        if k.unreachable().is_some() {
            return Ok(None);
        }
        match latest(dir, k.id(), expected.as_deref(), provider) {
            Ok(Some(v)) => return Ok(Some(v)),
            Ok(None) if expected.is_none() => return Ok(None),
            _ => {}
        }
        if start.elapsed() > Duration::from_secs(2) {
            return Err(Error::timeout("complete, attributed Claude model request"));
        }
        tokio::time::sleep(Duration::from_millis(10)).await
    }
}
