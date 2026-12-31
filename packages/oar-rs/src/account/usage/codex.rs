use super::*;
pub fn project_limit_resets(v: &Value) -> Option<AccountLimitResets> {
    let available = v["availableCount"].as_u64()?;
    let resets = v["credits"].as_array().map(|credits| {
        credits
            .iter()
            .filter_map(|c| {
                let id = text(c, "id")?;
                if id.is_empty() || c["resetType"] != "codexRateLimits" {
                    return None;
                }
                use AccountLimitResetStatus::*;
                let status = match key(c, "status") {
                    "available" => Available,
                    "redeeming" => Redeeming,
                    "redeemed" => Redeemed,
                    _ => Unknown,
                };
                Some(AccountLimitReset {
                    id,
                    status,
                    granted_at: epoch(&c["grantedAt"]),
                    expires_at: epoch(&c["expiresAt"]),
                    title: text(c, "title"),
                    description: text(c, "description"),
                })
            })
            .collect()
    });
    Some(AccountLimitResets { available, resets })
}
pub fn project_limit_reset_outcome(v: &Value) -> Result<LimitResetResult> {
    use LimitResetOutcome::*;
    Ok(match key(v, "outcome") {
        "reset" => Reset,
        "nothingToReset" => NothingToReset,
        "noCredit" => NoReset,
        "alreadyRedeemed" => AlreadyRedeemed,
        _ => {
            return Err(Error::protocol(
                "Codex did not report a known reset outcome",
            ));
        }
    }
    .into())
}
fn credits(v: &Value) -> Option<AccountCredits> {
    let has = v["hasCredits"].as_bool();
    let unlimited = v["unlimited"].as_bool();
    if has.is_none() && unlimited != Some(true) {
        return None;
    }
    Some(AccountCredits {
        available: has == Some(true) || unlimited == Some(true),
        unlimited,
        balance: text(v, "balance"),
    })
}
pub fn project_codex_usage(v: &Value, email: Option<String>) -> Result<Snapshot> {
    let historical = &v["rateLimits"];
    let indexed = &v["rateLimitsByLimitId"];
    let primary = short(historical, "limitId");
    let mut buckets = vec![];
    if historical.is_object() {
        buckets.push(historical)
    }
    if let Some(map) = indexed.as_object() {
        for (k, bucket) in map {
            if !bucket.is_object()
                || primary
                    .as_ref()
                    .is_some_and(|s| s == k || Some(s) == short(bucket, "limitId").as_ref())
            {
                continue;
            }
            buckets.push(bucket)
        }
    }
    let account = buckets
        .iter()
        .copied()
        .find(|b| b["limitId"] == "codex")
        .or_else(|| {
            (historical.is_object()
                && primary.is_none()
                && short(historical, "limitName").is_none())
            .then_some(historical)
        })
        .unwrap_or(&indexed["codex"]);
    let credits = credits(&account["credits"]);
    let rate_limited = !account["rateLimitReachedType"].is_null()
        && !credits.as_ref().is_some_and(|v| v.available);
    let mut windows = vec![];
    let mut plan = None;
    for b in buckets {
        let id = short(b, "limitId");
        let model = short(b, "limitName");
        let label = model.as_deref().or_else(|| {
            id.as_deref()
                .map(|s| if s == "codex" { "Codex" } else { s })
        });
        if plan.is_none() {
            plan = short(b, "planType")
        }
        for kind in ["primary", "secondary"] {
            let c = &b[kind];
            let Some(used) = c["usedPercent"]
                .as_f64()
                .filter(|n| (0.0..=100.).contains(n))
            else {
                continue;
            };
            let minutes = c["windowDurationMins"].as_f64();
            let period = minute_label(minutes, true);
            let label = label.map(|s| format!("{s} · {period}")).unwrap_or(period);
            let scope = model.clone().map(|name| Scope::Model { name }).or_else(|| {
                (id.as_deref() == Some("codex") || std::ptr::eq(b, account))
                    .then_some(Scope::Account)
            });
            windows.push(Window {
                id: id.as_ref().map(|s| format!("{s}:{kind}")),
                label,
                scope,
                used_ratio: used_ratio_from_percent(used),
                duration_ms: duration(minutes),
                resets_at: epoch(&c["resetsAt"]),
            });
        }
    }
    if windows.is_empty() {
        return Err(Error::protocol(
            "Codex returned no usable account usage windows",
        ));
    }
    Ok(Snapshot::Available(AvailableUsage {
        windows,
        plan,
        email,
        rate_limited,
        credits,
        limit_resets: project_limit_resets(&v["rateLimitResetCredits"]),
        ..Default::default()
    }))
}
pub(crate) enum Answer {
    Data(Value, Option<String>),
    Auth,
    Mode,
    Missing,
}
pub(crate) async fn request(
    ins: &Installation,
    q: &QueryOptions,
    method: &str,
    params: Value,
    legacy: bool,
) -> Result<Answer> {
    let w = runtimes::discovery::codex_client(ins, &q.session(), "oar").await?;
    let account = w.call("account/read", json!({})).await.unwrap_or_default();
    let kind = key(&account["account"], "type");
    if matches!(kind, "apiKey" | "amazonBedrock") || account["requiresOpenaiAuth"] == false {
        return Ok(Answer::Mode);
    }
    let email = if kind == "chatgpt" {
        text(&account["account"], "email")
    } else {
        None
    };
    let mut reply = w.call(method, params).await;
    if legacy
        && reply.as_ref().is_err_and(|e| {
            !e.native.is_null() && e.message.to_lowercase().contains("expected unit")
        })
    {
        reply = w.call(method, json!({})).await
    }
    w.stop();
    match reply {
        Ok(data) => Ok(Answer::Data(data, email)),
        Err(e) if !e.native.is_null() => {
            let message = e.message.to_lowercase();
            if message.contains("chatgpt authentication required for rate limit reset") {
                return Ok(Answer::Mode);
            }
            if message.contains("authentication required") {
                return Ok(Answer::Auth);
            }
            if e.native["code"] == -32601
                || message.contains("method not found")
                || message.contains("unknown variant") && message.contains(&method.to_lowercase())
            {
                return Ok(Answer::Missing);
            }
            Err(Error::protocol("Codex refused the account request"))
        }
        Err(_) => Err(Error::protocol("Codex closed the account request")),
    }
}
pub(super) async fn usage(ins: &Installation, o: &AccountUsageReadOptions) -> Result<Snapshot> {
    let params = if o.limit_reset_details {
        json!({})
    } else {
        json!({"excludeResetCreditDetails":true})
    };
    Ok(
        match request(ins, &o.query, "account/rateLimits/read", params, true).await? {
            Answer::Data(data, email) => project_codex_usage(&data, email)?,
            Answer::Auth => Snapshot::reauth(Reauth::NotAuthenticated),
            Answer::Mode => Snapshot::unsupported(Unsupported::UnsupportedAuthMode),
            Answer::Missing => Snapshot::unsupported(Unsupported::EndpointUnavailable),
        },
    )
}
pub(super) async fn redeem(ins: &Installation, o: &LimitResetOptions) -> Result<LimitResetResult> {
    let mut params = json!({"idempotencyKey":o.idempotency_key});
    if let Some(id) = &o.reset_id {
        params["creditId"] = json!(id)
    }
    let request = request(
        ins,
        &o.query,
        "account/rateLimitResetCredit/consume",
        params,
        false,
    );
    let answer = o.query.run("Codex limit reset", 20, request).await;
    Ok(match answer {
        Ok(Answer::Data(data, _)) => return project_limit_reset_outcome(&data),
        Ok(Answer::Auth) => LimitResetOutcome::ReauthRequired {
            reason: Reauth::NotAuthenticated,
        },
        Ok(Answer::Mode) => LimitResetOutcome::Unsupported {
            reason: LimitResetUnsupportedReason::UnsupportedAuthMode,
        },
        Ok(Answer::Missing) => LimitResetOutcome::Unsupported {
            reason: LimitResetUnsupportedReason::EndpointUnavailable,
        },
        Err(e @ Error::Invalid(_)) => return Err(e),
        Err(_) => {
            return Err(Error::protocol(
                "Codex reset outcome unknown. Retry only with the same idempotency key.",
            ));
        }
    }
    .into())
}
