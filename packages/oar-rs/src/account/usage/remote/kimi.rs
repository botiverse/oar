use super::*;
fn amount(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str()?.trim().parse().ok())
        .filter(|n| n.is_finite() && *n >= 0.)
        .map(f64::trunc)
}
fn label(v: &Value) -> Option<String> {
    let unit = key(v, "timeUnit");
    let n = amount(&v["duration"]).filter(|n| *n > 0.)?;
    Some(match unit {
        "TIME_UNIT_WEEK" => "Weekly limit".into(),
        "TIME_UNIT_DAY" => format!("{n}d limit"),
        "TIME_UNIT_HOUR" => format!("{n}h limit"),
        "TIME_UNIT_MINUTE" if n % 60. == 0. => format!("{}h limit", n / 60.),
        "TIME_UNIT_MINUTE" => format!("{n}m limit"),
        _ => return None,
    })
}
fn row(v: &Value, name: Option<String>, period: Option<String>) -> Option<Window> {
    let limit = amount(&v["limit"]).filter(|n| *n > 0.)?;
    let used = if v.get("used").is_none() {
        0.
    } else {
        amount(&v["used"])?
    };
    let scope = period.as_ref().map(|_| Scope::Account);
    Some(Window {
        label: period
            .or(name)
            .or_else(|| trimmed(v, "name"))
            .unwrap_or_else(|| "Limit".into()),
        used_ratio: used_ratio_from_counts(used, limit),
        resets_at: instant(&v["resetTime"]),
        scope,
        ..Default::default()
    })
}
fn wallet(v: &Value) -> Option<(f64, Option<f64>, f64)> {
    let b = &v["balance"];
    if b["type"] != "BOOSTER"
        || amount(&b["amount"])? <= 0.
        || v.get("monthlyChargeLimitEnabled")
            .is_some_and(|x| !x.is_boolean())
    {
        return None;
    }
    let left = if b.get("amountLeft").is_some() {
        amount(&b["amountLeft"])?
    } else {
        0.
    };
    let used = if v.get("monthlyUsed").is_some() {
        amount(&v["monthlyUsed"]["priceInCents"])?
    } else {
        0.
    };
    let cap = if v["monthlyChargeLimitEnabled"] == true {
        Some(amount(&v["monthlyChargeLimit"]["priceInCents"])?).filter(|n| *n > 0.)
    } else {
        None
    };
    Some((left, cap, used))
}
fn extra_window(used: f64, cap: f64) -> Window {
    Window {
        label: "Extra Usage monthly limit".into(),
        used_ratio: used_ratio_from_counts(used, cap),
        scope: Some(Scope::Account),
        ..Default::default()
    }
}
fn no_native(v: &Value) -> bool {
    v.get("usages")
        .is_none_or(|v| v.as_object().is_some_and(|m| m.is_empty()))
}
pub fn project_kimi_usage(
    v: &Value,
    email: Option<String>,
    plan: Option<String>,
    display_name: Option<String>,
) -> Result<Snapshot> {
    if !v.is_object() {
        return Err(Error::protocol("Expected Kimi usage object"));
    }
    let mut windows = vec![];
    windows.extend(row(&v["usage"], None, Some("Weekly limit".into())));
    for limit in list(&v["limits"]) {
        windows.extend(row(
            &limit["detail"],
            trimmed(limit, "name"),
            label(&limit["window"]),
        ))
    }
    let mut rate_limited = windows.iter().any(|w| w.used_ratio == 1.);
    if let Some((left, cap, used)) = wallet(&v["boosterWallet"]) {
        if let Some(cap) = cap {
            windows.push(extra_window(used, cap))
        }
        if left > 0. && cap.is_none_or(|n| used < n) {
            rate_limited = false
        }
    }
    if windows.is_empty() {
        if no_native(v)
            && v.get("usage").is_none()
            && v.get("limits")
                .is_none_or(|v| v.as_array().is_some_and(Vec::is_empty))
        {
            return Ok(Snapshot::unsupported(Unsupported::QuotaUnavailable));
        }
        return Err(Error::protocol("Kimi returned no usable quota windows"));
    }
    Ok(Snapshot::Available(AvailableUsage {
        email,
        plan,
        display_name,
        windows,
        rate_limited,
        ..Default::default()
    }))
}
pub fn project_kimi_native_usage(v: &Value) -> Result<Snapshot> {
    if no_native(v) {
        return Ok(Snapshot::unsupported(Unsupported::QuotaUnavailable));
    }
    let mut windows = vec![];
    for (k, label) in [
        ("limit5h", "5h limit"),
        ("limit7d", "Weekly limit"),
        ("monthTotal", "Monthly limit"),
        ("monthCode", "Monthly code limit"),
    ] {
        let row = &v["usages"][k];
        if let Some(ratio) = row["usedRatio"].as_f64() {
            windows.push(Window {
                label: label.into(),
                scope: Some(Scope::Account),
                resets_at: instant(&row["resetAt"]),
                used_ratio: used_ratio_of(ratio),
                ..Default::default()
            })
        }
    }
    if windows.is_empty() {
        return Err(Error::protocol(
            "Kimi returned no usable native quota windows",
        ));
    }
    let exhausted = windows.iter().any(|w| w.used_ratio >= 1.);
    let extra = &v["extraUsage"];
    let enabled = &extra["monthlyChargeLimitEnabled"];
    let cap = extra["monthlyChargeLimitCents"]
        .as_f64()
        .filter(|n| *n > 0. && enabled == true);
    let used = extra["monthlyUsedCents"].as_f64().filter(|n| *n >= 0.);
    if let Some((cap, used)) = cap.zip(used) {
        windows.push(extra_window(used, cap))
    }
    let headroom = extra["balanceCents"].as_f64().is_some_and(|n| n > 0.)
        && (enabled == false || cap.zip(used).is_some_and(|(cap, used)| used < cap));
    Ok(Snapshot::Available(AvailableUsage {
        windows,
        rate_limited: exhausted && !headroom,
        ..Default::default()
    }))
}
async fn native(ins: &Installation, q: &QueryOptions, token_file: &Path) -> Result<Snapshot> {
    let mut web = runtimes::kimi::Web::start(ins, &q.session(), false)
        .await?
        .ok_or_else(|| Error::protocol("No Kimi Web server"))?;
    let read = async {
        let payload = web
            .endpoint
            .get("/oauth/usage")
            .await
            .map_err(|_| Error::protocol("Kimi Web usage failed"))?;
        if payload["kind"] == "error" {
            if matches!(payload["status"].as_i64(), Some(401 | 403)) {
                return Ok(Snapshot::reauth(Reauth::CredentialsRejected));
            }
            if payload["status"] == 404 {
                return Ok(Snapshot::unsupported(Unsupported::EndpointUnavailable));
            }
            let Some(record) = read_json(token_file).await? else {
                return Ok(Snapshot::reauth(Reauth::CredentialsMissing));
            };
            if revoked(&record) {
                return Ok(Snapshot::reauth(Reauth::CredentialsRejected));
            }
            return Err(Error::protocol("Kimi usage query failed"));
        }
        if payload["kind"] != "ok" || !payload["quota"].is_object() {
            return Err(Error::protocol("Invalid Kimi usage envelope"));
        }
        let mut result = project_kimi_native_usage(&payload["quota"])?;
        if let Snapshot::Available(ref mut data) = result
            && let Ok(info) = web.endpoint.get("/oauth/userinfo").await
            && info["kind"] == "ok"
        {
            let user = &info["userInfo"];
            data.email = trimmed(user, "email");
            data.plan = trimmed(user, "userLevelName");
            data.display_name = trimmed(user, "nickname")
        }
        Ok(result)
    }
    .await;
    let _ = web.shutdown().await;
    read
}
fn revoked(v: &Value) -> bool {
    v["access_token"] == "" && v["refresh_token"] == "" && v["expires_at"] == 0
}
pub(super) async fn usage(ins: &Installation, q: &QueryOptions) -> Result<Snapshot> {
    let result = query_launch(ins, q)?
        .args(["provider", "list", "--json"])
        .capture(q.timeout.unwrap_or(Duration::from_secs(30)), None)
        .await?;
    let v = json_body(&result.stdout);
    let p = &v["providers"]["managed:kimi-code"];
    let oauth = &p["oauth"];
    if !result.success || p["type"] != "kimi" {
        return Ok(unresolved());
    }
    const BASE: &str = "https://api.kimi.com/coding/v1";
    const HOST: &str = "https://auth.kimi.com";
    let env_base = setting(q, "KIMI_CODE_BASE_URL");
    let env_host = setting(q, "KIMI_CODE_OAUTH_HOST").or_else(|| setting(q, "KIMI_OAUTH_HOST"));
    let detached = env_base.is_some() || env_host.is_some();
    let base = env_base
        .or_else(|| trimmed(p, "baseUrl"))
        .unwrap_or_else(|| BASE.into());
    let base = base.trim_end_matches('/');
    let host = env_host
        .or_else(|| trimmed(oauth, "oauthHost"))
        .unwrap_or_else(|| HOST.into());
    let host = host.trim_end_matches('/');
    let slot = if base == BASE && host == HOST {
        "kimi-code".to_owned()
    } else {
        let digest = format!(
            "{:x}",
            Sha256::digest(
                json!({"oauthHost":host,"baseUrl":base})
                    .to_string()
                    .as_bytes()
            )
        );
        format!("kimi-code-env-{}", &digest[..16])
    };
    if !detached
        && oauth["key"] == format!("oauth/{slot}")
        && trimmed(oauth, "storage").is_some_and(|s| s != "file")
    {
        return Ok(Snapshot::unsupported(Unsupported::UnsupportedAuthStorage));
    }
    let token_file = dir(q, "KIMI_CODE_HOME", ".kimi-code")?
        .join("credentials")
        .join(format!("{slot}.json"));
    let Some(record) = read_json(&token_file).await? else {
        return Ok(Snapshot::reauth(Reauth::CredentialsMissing));
    };
    if revoked(&record) {
        return Ok(Snapshot::reauth(Reauth::CredentialsRejected));
    }
    let invalid = || Error::protocol("Kimi did not supply a usable login");
    let token = Zeroizing::new(trimmed(&record, "access_token").ok_or_else(invalid)?);
    let expired = record["expires_at"]
        .as_f64()
        .is_some_and(|t| t <= now_ms() as f64 / 1000.);
    if expired && trimmed(&record, "refresh_token").is_none() {
        return Ok(Snapshot::reauth(Reauth::CredentialsMissing));
    }
    if cfg!(any(target_os = "macos", target_os = "linux"))
        && setting(q, "KIMI_DISABLE_OAUTH_LOCK").as_deref() != Some("1")
    {
        return native(ins, q, &token_file).await;
    }
    if expired {
        return Ok(unavailable());
    }
    let http = client()?;
    let (reply, profile) = tokio::join!(
        send(request(&http, base, "/usages", &token)?),
        send(request(&http, base, "/me", &token)?)
    );
    let user = match profile {
        Ok(Reply::Data(v)) if trimmed(&v, "user_id").is_some() => v,
        _ => Value::Null,
    };
    match reply? {
        Reply::State(state) => Ok(state),
        Reply::Data(data) => project_kimi_usage(
            &data,
            trimmed(&user, "email"),
            trimmed(&user, "user_level_name"),
            trimmed(&user, "nickname"),
        ),
    }
}
