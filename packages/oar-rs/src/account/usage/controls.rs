use super::*;

pub fn project_claude_usage(v: &Value, email: Option<String>) -> Result<Snapshot> {
    if v["rate_limits_available"] == false {
        return Ok(Snapshot::unsupported(Unsupported::QuotaUnavailable));
    }
    let limits = &v["rate_limits"];
    if v["rate_limits_available"] != true || !limits.is_object() {
        return Err(Error::protocol(
            "Claude get_usage did not report availability and rate limits",
        ));
    }
    let mut windows = vec![];
    let mut add =
        |id: &str, label: &str, row: &Value, duration_ms: Option<u64>, scope: Option<Scope>| {
            if let Some(n) = row["utilization"].as_f64().filter(|n| *n >= 0.) {
                windows.push(Window {
                    id: Some(id.into()),
                    label: label.into(),
                    used_ratio: used_ratio_from_percent(n),
                    duration_ms,
                    scope,
                    resets_at: instant(&row["resets_at"]),
                })
            }
        };
    add(
        "five_hour",
        "Current session",
        &limits["five_hour"],
        Some(5 * HOUR),
        Some(Scope::Account),
    );
    add(
        "seven_day",
        "Current week (all models)",
        &limits["seven_day"],
        Some(WEEK),
        Some(Scope::Account),
    );
    add(
        "seven_day_oauth_apps",
        "Current week (OAuth apps)",
        &limits["seven_day_oauth_apps"],
        Some(WEEK),
        None,
    );
    if let Some(scoped) = limits["model_scoped"].as_array() {
        for model in scoped {
            if let Some(name) = trimmed(model, "display_name") {
                add(
                    &format!("model_scoped:{name}"),
                    &format!("Current week ({name})"),
                    model,
                    Some(WEEK),
                    Some(Scope::Model { name }),
                )
            }
        }
    } else {
        for (id, name) in [("seven_day_opus", "Opus"), ("seven_day_sonnet", "Sonnet")] {
            add(
                id,
                &format!("Current week ({name})"),
                &limits[id],
                Some(WEEK),
                Some(Scope::Model { name: name.into() }),
            )
        }
    }
    let extra = &limits["extra_usage"];
    if extra["is_enabled"] == true {
        add(
            "extra_usage",
            "Extra usage",
            extra,
            None,
            Some(Scope::Account),
        )
    }
    let exhausted = windows.iter().any(|w| {
        w.id.as_deref() != Some("extra_usage")
            && w.scope == Some(Scope::Account)
            && w.used_ratio >= 1.
    });
    let headroom = extra["is_enabled"] == true
        && (extra.get("monthly_limit") == Some(&Value::Null) && extra["utilization"].is_null()
            || windows
                .iter()
                .any(|w| w.id.as_deref() == Some("extra_usage") && w.used_ratio < 1.));
    if windows.is_empty() {
        return Err(Error::protocol(
            "Claude get_usage returned no usable windows",
        ));
    }
    Ok(Snapshot::Available(AvailableUsage {
        windows,
        plan: trimmed(v, "subscription_type"),
        email,
        rate_limited: exhausted && !headroom,
        ..Default::default()
    }))
}
pub fn project_muse_usage(v: &Value) -> Snapshot {
    let usage = &v["usage"];
    if !usage.is_object() {
        return Snapshot::unsupported(if v["subscriptionActive"] == false {
            Unsupported::UnsupportedAuthMode
        } else {
            Unsupported::QuotaUnavailable
        });
    }
    let mut windows = vec![];
    for id in ["window", "weekly"] {
        let row = &usage[id];
        if let Some(percent) = row["usedPercent"].as_f64() {
            let minutes = row["windowDurationMins"].as_f64();
            let (duration_ms, label) = if id == "weekly" {
                (Some(WEEK), "Weekly".to_owned())
            } else {
                (duration(minutes), minute_label(minutes, false))
            };
            windows.push(Window {
                id: Some(id.into()),
                used_ratio: used_ratio_from_percent(percent),
                scope: Some(Scope::Account),
                duration_ms,
                label,
                resets_at: row["resetsAtMs"].as_f64().and_then(millis),
            });
        }
    }
    Snapshot::Available(AvailableUsage {
        plan: short(v, "tierName").or_else(|| short(usage, "tier")),
        ..available(windows)
    })
}
pub fn project_grok_usage(v: &Value, email: Option<String>) -> Result<Snapshot> {
    let config = &v["config"];
    if !config.is_object() {
        return Ok(Snapshot::unsupported(Unsupported::QuotaUnavailable));
    }
    let cents = |k: &str| config[k]["val"].as_f64();
    let used = cents("used");
    let limit = cents("monthlyLimit");
    let percent = config["creditUsagePercent"]
        .as_f64()
        .or_else(|| Some(used? / limit.filter(|n| *n > 0.)? * 100.))
        .or_else(|| {
            ["creditUsagePercent", "used", "monthlyLimit"]
                .iter()
                .all(|k| config[*k].is_null())
                .then_some(0.)
        })
        .filter(|n| *n >= 0.)
        .ok_or_else(|| Error::protocol("Grok returned no usable account usage percentage"))?;
    let period = &config["currentPeriod"];
    let resets_at = instant(if period["end"].is_null() {
        &config["billingPeriodEnd"]
    } else {
        &period["end"]
    });
    let label = text(period, "type")
        .map(|s| {
            let mut name = s
                .strip_prefix("USAGE_PERIOD_TYPE_")
                .unwrap_or(&s)
                .to_lowercase();
            if let Some(first) = name.get_mut(0..1) {
                first.make_ascii_uppercase()
            }
            format!("{name} included usage")
        })
        .unwrap_or_else(|| "Included usage".into());
    let mut windows = vec![Window {
        label,
        scope: Some(Scope::Account),
        used_ratio: used_ratio_from_percent(percent),
        resets_at: resets_at.clone(),
        ..Default::default()
    }];
    let cap = cents("onDemandCap").unwrap_or(0.);
    let demand = cents("onDemandUsed")
        .or_else(|| Some((used? - limit?).max(0.)))
        .unwrap_or(0.);
    if cap > 0. {
        windows.push(Window {
            label: "Pay-as-you-go".into(),
            used_ratio: used_ratio_from_counts(demand, cap),
            scope: Some(Scope::Account),
            resets_at,
            ..Default::default()
        })
    }
    let rate_limited = percent >= 100.
        && cents("prepaidBalance").unwrap_or(0.) == 0.
        && (cap <= 0. || demand >= cap);
    Ok(Snapshot::Available(AvailableUsage {
        rate_limited,
        windows,
        email,
        plan: trimmed(v, "subscription_tier").or_else(|| trimmed(v, "subscriptionTier")),
        ..Default::default()
    }))
}
async fn claude_refusal(
    e: runtimes::wire::NativeError,
    q: &QueryOptions,
    email: Option<String>,
) -> Result<Snapshot> {
    if e.native.is_null() {
        return Err(Error::protocol(
            "Claude ended before answering the account request",
        ));
    }
    let s = e.message.to_lowercase();
    if [
        "unsupported control request subtype",
        "unknown control request",
        "not supported in this context",
        "not available on this connection",
    ]
    .iter()
    .any(|msg| s.contains(msg))
    {
        return Ok(Snapshot::unsupported(Unsupported::EndpointUnavailable));
    }
    if [
        "not logged in",
        "authentication required",
        "please /login",
        "please run /login",
    ]
    .iter()
    .any(|msg| s.contains(msg))
    {
        let last_account = if email.is_some() {
            Some(LastAccount {
                email,
                display_name: None,
            })
        } else if let AuthStatus::LoggedOut { last_account, .. } =
            status::claude_status(r#"{"loggedIn":false}"#, q).await
        {
            last_account
        } else {
            None
        };
        return Ok(Snapshot::ReauthRequired {
            last_account,
            reason: Some(Reauth::NotAuthenticated),
        });
    }
    Err(Error::protocol("Claude refused the usage request"))
}
pub(super) async fn claude(ins: &Installation, q: &QueryOptions) -> Result<Snapshot> {
    let mut launch = query_launch(ins, q)?;
    launch.env = runtimes::stream::claude_env(&q.session());
    let help = launch
        .clone()
        .args(["--help"])
        .capture(q.timeout.unwrap_or(Duration::from_secs(30)), None)
        .await?;
    if !help.success || !help.stdout.split_whitespace().any(|s| s == "--safe-mode") {
        return Ok(Snapshot::unsupported(Unsupported::UnsupportedInstallation));
    }
    let w = Wire::open(
        launch.args([
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--no-session-persistence",
            "--safe-mode",
        ]),
        WireOptions::new(Codec::Stream),
    )?;
    let init = match w.call("initialize", json!({})).await {
        Ok(v) => v,
        Err(e) => return claude_refusal(e, q, None).await,
    };
    let account = &init["response"]["response"]["account"];
    let email = trimmed(account, "email");
    let reply = w.call("get_usage", json!({"skip_behaviors":true})).await;
    w.stop();
    let result = match reply {
        Ok(v) => v,
        Err(e) => return claude_refusal(e, q, email).await,
    };
    let mut snapshot = project_claude_usage(&result["response"]["response"], email.clone())?;
    if let Snapshot::Available(usage) = &mut snapshot {
        let identity = json!({"loggedIn":true,"authMethod":"claude.ai","email":email,"orgName":account["organization"]});
        if let Some(plan) = status::claude_status(&identity.to_string(), q)
            .await
            .account()
            .and_then(|a| a.plan.clone())
        {
            usage.plan = Some(plan)
        }
    }
    Ok(snapshot)
}
pub(super) async fn muse(ins: &Installation, q: &QueryOptions) -> Result<Snapshot> {
    let w = runtimes::discovery::muse_client(ins, &q.session(), "oar_usage").await?;
    let result = match w.call("usage/refresh", json!({})).await {
        Ok(v) => project_muse_usage(&v),
        Err(e)
            if e.native["data"]["kind"] == "usageRefreshUnavailable"
                || e.native["code"] == -32081 =>
        {
            if w.call("account/read", json!({})).await?["state"] == "loggedOut" {
                Snapshot::reauth(Reauth::NotAuthenticated)
            } else {
                Snapshot::unsupported(Unsupported::UnsupportedAuthMode)
            }
        }
        Err(_) => return Err(Error::protocol("Muse usage refresh failed")),
    };
    w.stop();
    Ok(result)
}
async fn grok_client(ins: &Installation, q: &QueryOptions) -> Result<Arc<Wire>> {
    Wire::open(
        query_launch(ins, q)?.args(["agent", "--always-approve", "--no-leader", "stdio"]),
        WireOptions::new(Codec::Rpc),
    )
}
fn grok_init() -> Value {
    let mut v = status::acp_init(false);
    v["_meta"] = json!({"clientIdentifier":"oar","clientType":"generic","startupHints":{"nonInteractive":true,"skipGitStatus":true,"skipProjectLayout":true}});
    v
}
pub(in crate::account) async fn grok_previous(
    ins: &Installation,
    q: &QueryOptions,
) -> Option<LastAccount> {
    let w = grok_client(ins, q).await.ok()?;
    w.call("initialize", grok_init()).await.ok()?;
    let info = w.call("_x.ai/auth/info", json!({})).await.ok()?;
    previous(&info)
}
fn previous(v: &Value) -> Option<LastAccount> {
    if !v["methodId"].is_null() {
        return None;
    }
    Some(LastAccount {
        email: Some(trimmed(v, "email")?),
        display_name: None,
    })
}
pub(super) async fn grok(ins: &Installation, q: &QueryOptions) -> Result<Snapshot> {
    let start = std::time::Instant::now();
    let w = grok_client(ins, q).await?;
    let mut initialized = false;
    let reply = async {
        let v = w.call("initialize", grok_init()).await?;
        initialized = true;
        let has = |m: &str| list(&v["authMethods"]).iter().any(|row| row["id"] == m);
        if let Some(method) = trimmed(&v["_meta"], "defaultAuthMethodId")
            .filter(|m| has(m))
            .or_else(|| has("cached_token").then(|| "cached_token".into()))
        {
            w.call("authenticate", json!({"methodId":method})).await?;
        }
        w.call("_x.ai/billing", json!({})).await
    }
    .await;
    let budget = q
        .timeout
        .unwrap_or(Duration::from_secs(30))
        .saturating_sub(start.elapsed() + Duration::from_millis(100));
    let info = if initialized && !budget.is_zero() {
        w.request("_x.ai/auth/info", json!({}), false, None, budget)
            .await
            .unwrap_or_default()
    } else {
        Value::Null
    };
    w.stop();
    match reply {
        Ok(v) => project_grok_usage(&v, trimmed(&info, "email")),
        Err(e) if e.native["code"] == -32000 => Ok(Snapshot::ReauthRequired {
            last_account: previous(&info),
            reason: Some(Reauth::NotAuthenticated),
        }),
        Err(e) if e.native["code"] == -32601 => {
            Ok(Snapshot::unsupported(Unsupported::EndpointUnavailable))
        }
        _ => Err(Error::protocol("Failed to read Grok usage")),
    }
}
