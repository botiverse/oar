use super::*;
use regex::Regex;
use std::sync::LazyLock;
const CLIENT: &str = "mcode-public";
const AUDIENCE: &str = "agent-backend";
fn percent(v: &Value) -> Option<f64> {
    static PATTERN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^\s*([0-9]+(?:\.[0-9]+)?)\s*%?\s*$").unwrap());
    v.as_f64()
        .or_else(|| PATTERN.captures(v.as_str()?)?[1].parse().ok())
        .filter(|v| v.is_finite() && *v >= 0.)
}
pub fn project_minimax_code_usage(v: &Value) -> Result<Snapshot> {
    if !v.is_object() || v.get("model_remains").is_some_and(|v| !v.is_array()) {
        return Err(Error::protocol("Invalid MiniMax Code quota response"));
    }
    let Some(row) = list(&v["model_remains"])
        .iter()
        .find(|e| e["model_name"] == "general")
    else {
        return Ok(Snapshot::unsupported(Unsupported::QuotaUnavailable));
    };
    let mut windows = vec![];
    let mut unlimited = false;
    for (id, label, ms, end, remains) in [
        (
            "interval",
            "5-hour limit",
            5 * HOUR,
            "end_time",
            "remains_time",
        ),
        (
            "weekly",
            "Weekly limit",
            WEEK,
            "weekly_end_time",
            "weekly_remains_time",
        ),
    ] {
        let status = &row[format!("current_{id}_status")];
        if status == 3 {
            unlimited = true;
            continue;
        }
        let Some(used) = percent(&row[format!("current_{id}_used_percent")]) else {
            continue;
        };
        let Some(total) = row
            .get(format!("current_{id}_total_percent"))
            .map_or(Some(100.), percent)
            .filter(|v| *v > 0.)
        else {
            continue;
        };
        let used_ratio = if status == 2 {
            1.
        } else {
            used_ratio_from_counts(used, total)
        };
        let running = used_ratio > 0.
            || row[remains]
                .as_f64()
                .is_none_or(|n| n < (ms - 60_000) as f64);
        windows.push(Window {
            id: Some(id.into()),
            label: label.into(),
            duration_ms: Some(ms),
            scope: Some(Scope::Account),
            used_ratio,
            resets_at: if running { epoch(&row[end]) } else { None },
        });
    }
    if windows.is_empty() && !unlimited {
        return Err(Error::protocol(
            "MiniMax Code reported no usable quota windows",
        ));
    }
    Ok(Snapshot::Available(AvailableUsage {
        windows,
        ..Default::default()
    }))
}
pub fn minimax_data_directory(q: &QueryOptions) -> Option<PathBuf> {
    static PROFILE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][a-zA-Z0-9_.-]{0,63}$").unwrap());
    static DEVICE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$").unwrap());
    let profile = env_value(&q.env, "MINIMAX_PROFILE")
        .unwrap_or_default()
        .into_string()
        .ok()?;
    if !profile.is_empty()
        && (!PROFILE.is_match(&profile)
            || profile.contains("..")
            || profile.ends_with('.')
            || DEVICE.is_match(&profile))
    {
        return None;
    }
    if let Some(d) = setting(q, "MINIMAX_DATA_DIR").or_else(|| setting(q, "MAVIS_DATA_DIR")) {
        return Some(q.cwd.join(d));
    }
    let name = if profile.is_empty() || profile == "default" {
        ".minimax".to_owned()
    } else {
        format!(".minimax-{profile}")
    };
    Some(home(&q.env).ok()?.join(name))
}
fn namespace(root: &Path, region: &str) -> PathBuf {
    root.join("auth/prod").join(region).join(CLIENT)
}
async fn region(root: &Path, q: &QueryOptions) -> String {
    let valid = |s: &String| s == "cn" || s == "en";
    if let Some(r) = setting(q, "MAVIS_REGION").filter(valid) {
        return r;
    }
    if let Ok(Some(p)) = read_json(root.join("preferences/mcode-region.json")).await
        && p["version"] == 1
        && let Some(r) = text(&p["regions"], "prod").filter(valid)
    {
        return r;
    }
    let mut signed = vec![];
    for r in ["cn", "en"] {
        if let Ok(Some(s)) = read_json(namespace(root, r).join("auth-state.json")).await
            && s["buildEnv"] == "prod"
            && s["region"] == r
            && matches!(
                key(&s, "status"),
                "authorizing"
                    | "authenticated"
                    | "refreshing"
                    | "scope_upgrade_required"
                    | "expired"
            )
        {
            signed.push(r)
        }
    }
    if signed.len() == 1 {
        return signed[0].into();
    }
    let tz = setting(q, "TZ")
        .or_else(|| iana_time_zone::get_timezone().ok())
        .unwrap_or_default();
    if matches!(
        tz.trim_start_matches(':').to_lowercase().as_str(),
        "asia/shanghai"
            | "asia/chongqing"
            | "asia/harbin"
            | "asia/urumqi"
            | "asia/kashgar"
            | "asia/beijing"
            | "prc"
    ) {
        "cn"
    } else {
        "en"
    }
    .into()
}
fn sensitive(v: &Value) -> bool {
    static FIELD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)access[_-]?token|refresh[_-]?token|device[_-]?code|code[_-]?verifier")
            .unwrap()
    });
    match v {
        Value::Object(map) => map.iter().any(|(k, x)| FIELD.is_match(k) || sensitive(x)),
        Value::Array(a) => a.iter().any(sensitive),
        _ => false,
    }
}
fn generation(v: &Value) -> bool {
    v.as_u64().is_some_and(|n| n <= 9_007_199_254_740_991)
}
fn common(v: &Value) -> bool {
    v["clientId"] == CLIENT
        && v["audience"] == AUDIENCE
        && v["scopes"]
            .as_array()
            .is_some_and(|a| a.iter().all(Value::is_string))
        && generation(&v["generation"])
}
fn valid_state(v: &Value, region: &str) -> bool {
    common(v)
        && matches!(v["schemaVersion"].as_u64(), Some(1 | 2))
        && v["buildEnv"] == "prod"
        && v["region"] == region
        && matches!(
            key(v, "status"),
            "anonymous"
                | "authorizing"
                | "authenticated"
                | "refreshing"
                | "scope_upgrade_required"
                | "logging_out"
                | "logout_pending"
                | "expired"
                | "error"
        )
        && (v["storeKind"] == "file" || v["schemaVersion"] == 1 && v["storeKind"] == "os-keyring")
        && v.get("expiresAtMs").is_none_or(Value::is_number)
        && v.get("rotationConflictGeneration").is_none_or(generation)
        && v.get("refresh").is_none()
        && v.get("authorization").is_none()
        && !sensitive(v)
}
fn valid_record(v: &Value) -> bool {
    common(v)
        && v["schemaVersion"] == 1
        && v["tokenType"] == "Bearer"
        && !key(v, "accessToken").is_empty()
        && !key(v, "refreshToken").is_empty()
        && v["expiresAtMs"].is_number()
        && list(&v["scopes"]).iter().any(|s| s == "agent.default")
        && ["subject", "accountId", "loginEpoch"]
            .iter()
            .all(|k| v.get(k).is_none_or(Value::is_string))
}
async fn store(root: &Path, region: &str) -> Result<Reply> {
    use tokio::io::AsyncReadExt;
    let missing = || Reply::State(Snapshot::reauth(Reauth::CredentialsMissing));
    let invalid = || Reply::State(Snapshot::unsupported(Unsupported::UnsupportedAuthStorage));
    let path = namespace(root, region).join("auth.json");
    let mut options = tokio::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let mut part = root.to_owned();
        for folder in ["auth", "prod", region, CLIENT] {
            part.push(folder);
            match tokio::fs::symlink_metadata(&part).await {
                Ok(m)
                    if m.is_dir()
                        && m.uid() == nix::unistd::getuid().as_raw()
                        && m.mode() & 0o777 == 0o700 => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(missing()),
                _ => return Ok(invalid()),
            }
        }
        options.custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK);
    }
    let file = match options.open(&path).await {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(missing()),
        Err(_) => return Ok(invalid()),
    };
    let m = file.metadata().await?;
    if !m.is_file() || m.len() > 4 * 1024 * 1024 {
        return Ok(invalid());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if m.uid() != nix::unistd::getuid().as_raw() || m.mode() & 0o477 != 0o400 {
            return Ok(invalid());
        }
    }
    let mut bytes = Zeroizing::new(Vec::new());
    file.take(4 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .await?;
    let data: Value = serde_json::from_slice(&bytes)
        .map_err(|_| Error::protocol("Invalid MiniMax credential file"))?;
    let Some(map) = data["records"].as_object() else {
        return Ok(Reply::State(unresolved()));
    };
    if data["schemaVersion"] != 1 || !map.values().all(valid_record) {
        return Ok(Reply::State(unresolved()));
    }
    let digest =
        Sha256::digest(format!("{}\0{CLIENT}", root.join("auth").to_string_lossy()).as_bytes());
    let id = format!(
        "com.minimax.mcode.oauth.prod.{region}\0{}",
        URL_SAFE_NO_PAD.encode(digest)
    );
    Ok(map
        .get(&id)
        .cloned()
        .map(Reply::Data)
        .unwrap_or_else(missing))
}
pub(super) async fn usage(q: &QueryOptions) -> Result<Snapshot> {
    let Some(root) = minimax_data_directory(q) else {
        return Ok(unresolved());
    };
    let r = region(&root, q).await;
    let Some(s) = read_json(namespace(&root, &r).join("auth-state.json")).await? else {
        return Ok(Snapshot::reauth(Reauth::NotAuthenticated));
    };
    if !valid_state(&s, &r) {
        return Ok(unresolved());
    }
    if s["storeKind"] != "file" {
        return Ok(Snapshot::unsupported(Unsupported::UnsupportedAuthStorage));
    }
    match key(&s, "status") {
        "refreshing" | "scope_upgrade_required" | "expired" => return Ok(unavailable()),
        "authenticated" => {}
        _ => return Ok(Snapshot::reauth(Reauth::NotAuthenticated)),
    }
    let record = match store(&root, &r).await? {
        Reply::Data(v) => v,
        Reply::State(s) => return Ok(s),
    };
    if record["generation"] != s["generation"]
        || record["expiresAtMs"]
            .as_f64()
            .is_none_or(|n| n <= now_ms() as f64)
    {
        return Ok(unavailable());
    }
    let base = if r == "cn" {
        "https://api.minimaxi.com"
    } else {
        "https://api.minimax.io"
    };
    let req = request(
        &client()?,
        base,
        "/backend/account/token_plan/remains_percent",
        key(&record, "accessToken"),
    )?;
    match send(req).await? {
        Reply::State(s) => Ok(s),
        Reply::Data(v) => match v["base_resp"]["status_code"].as_i64() {
            Some(1004 | 1016) => Ok(Snapshot::reauth(Reauth::CredentialsRejected)),
            Some(n) if n != 0 => Err(Error::protocol(format!("MiniMax usage status {n}"))),
            _ => project_minimax_code_usage(&v),
        },
    }
}
