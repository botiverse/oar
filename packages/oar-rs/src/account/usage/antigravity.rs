use super::*;
pub fn project_antigravity_credits(v: &Value) -> Option<f64> {
    if v["status"] != "SUCCESS" || v["command"]["name"] != "credits" {
        return None;
    }
    v["command"]["data"]["remaining_credits"].as_f64()
}
fn usage_windows(v: &Value) -> Result<(Vec<Window>, bool)> {
    if v["status"] != "SUCCESS" || v["command"]["name"] != "usage" {
        return Err(Error::protocol("Invalid Antigravity usage response"));
    }
    let mut windows = vec![];
    let mut exhausted = true;
    for group in list(&v["command"]["data"]["groups"])
        .iter()
        .filter(|v| v.is_object())
    {
        let mut empty = false;
        let group_name = trimmed(group, "name");
        for row in list(&group["buckets"]) {
            let Some(left) = row["remaining_fraction"]
                .as_f64()
                .filter(|n| (0.0..=1.).contains(n))
            else {
                continue;
            };
            let name = key(row, "name").trim();
            let name = if name.eq_ignore_ascii_case("remaining") {
                ""
            } else if name.to_lowercase().ends_with(" remaining") {
                name[..name.len() - 10].trim()
            } else {
                name
            };
            let name = if name.is_empty() { "Limit" } else { name };
            let label = group_name
                .as_ref()
                .map(|g| format!("{g} · {name}"))
                .unwrap_or_else(|| name.into());
            let duration_ms = match key(row, "window") {
                "5h" => Some(HOUR * 5),
                "weekly" => Some(WEEK),
                _ => None,
            };
            empty |= left == 0.;
            windows.push(Window {
                label,
                duration_ms,
                used_ratio: used_ratio_from_remaining(left),
                id: text(row, "id").filter(|s| !s.is_empty()),
                resets_at: instant(&row["reset_time"]),
                scope: group_name.clone().map(|name| Scope::Models { name }),
            })
        }
        exhausted &= empty
    }
    if windows.is_empty() {
        return Err(Error::protocol(
            "Antigravity reported no usable quota buckets",
        ));
    }
    Ok((windows, exhausted))
}
pub fn project_antigravity_usage(
    v: &Value,
    remaining: Option<f64>,
    account: Option<&LoginAccount>,
) -> Result<Snapshot> {
    let (windows, exhausted) = usage_windows(v)?;
    let clean = |s: &Option<String>| {
        s.as_ref()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
    };
    Ok(Snapshot::Available(AvailableUsage {
        plan: account.and_then(|a| clean(&a.plan)),
        email: account.and_then(|a| clean(&a.email)),
        rate_limited: exhausted && remaining.is_some_and(|n| n <= 0.),
        windows,
        credits: remaining.map(|n| AccountCredits {
            available: n > 0.,
            balance: Some(n.to_string()),
            unlimited: None,
        }),
        ..Default::default()
    }))
}
pub(super) async fn usage(r: &Runtime, ins: &Installation, q: &QueryOptions) -> Result<Snapshot> {
    if !runtimes::discovery::default_state(&q.session()) {
        return Ok(Snapshot::unsupported(Unsupported::UnsupportedAuthStorage));
    }
    let account = match r.auth_status(ins, q).await? {
        AuthStatus::LoggedIn { account, .. } => account,
        AuthStatus::LoggedOut { last_account, .. } => {
            return Ok(Snapshot::ReauthRequired {
                reason: Some(Reauth::NotAuthenticated),
                last_account,
            });
        }
        AuthStatus::Unknown {
            code: Some(code),
            installed_version,
            required_version,
            ..
        } if code == "version_unsupported" => {
            return Ok(Snapshot::Unsupported {
                reason: Some(Unsupported::VersionUnsupported),
                installed_version,
                required_version,
            });
        }
        _ => return Err(Error::protocol("Antigravity did not confirm a login")),
    };
    let mut launch = query_launch(ins, q)?;
    antigravity_env(&mut launch);
    let limit = q.timeout.unwrap_or(Duration::from_secs(30));
    let usage = launch
        .clone()
        .args(["-p", "/usage", "--output-format", "json"])
        .capture(limit, None)
        .await?;
    let v = json_body(&usage.stdout);
    let remaining = if usage_windows(&v)?.1 {
        let reply = launch
            .args(["-p", "/credits", "--output-format", "json"])
            .capture(limit, None)
            .await?;
        project_antigravity_credits(&json_body(&reply.stdout))
    } else {
        None
    };
    project_antigravity_usage(&v, remaining, account.as_ref())
}
pub fn project_antigravity_tier(v: &Value) -> Option<String> {
    trimmed(&v["_meta"]["antigravity"]["tier"], "name")
}
pub fn project_antigravity_token_email(v: &Value) -> Option<String> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    if let Some(email) = trimmed(v, "id_token_email").filter(|v| v.contains('@')) {
        return Some(email);
    }
    for token in [&v["id_token"], &v["token"]["id_token"]] {
        let Some(s) = token.as_str() else { continue };
        let parts = s.split('.').collect::<Vec<_>>();
        if parts.len() == 3
            && let Ok(bytes) = URL_SAFE_NO_PAD.decode(parts[1].trim_end_matches('='))
            && let Ok(payload) = serde_json::from_slice::<Value>(&bytes)
            && let Some(email) = trimmed(&payload, "email").filter(|v| v.contains('@'))
        {
            return Some(email);
        }
    }
    None
}
#[cfg(target_os = "linux")]
async fn authoritative(q: &QueryOptions) -> bool {
    let runtime = env_value(&q.env, "XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(format!("/run/user/{}", nix::unistd::getuid())));
    if !configured(q, "DBUS_SESSION_BUS_ADDRESS") && !runtime.join("bus").exists() {
        return true;
    }
    let mut probe = Launch::new("dbus-send").args([
        "--session",
        "--print-reply=literal",
        "--dest=org.freedesktop.DBus",
        "/org/freedesktop/DBus",
    ]);
    probe.clean = true;
    for k in ["PATH", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"] {
        probe.env.insert(
            k.into(),
            env_value(&q.env, k).and_then(|v| v.into_string().ok()),
        );
    }
    let owning = probe.clone().args([
        "org.freedesktop.DBus.NameHasOwner",
        "string:org.freedesktop.secrets",
    ]);
    let activatable = probe.args(["org.freedesktop.DBus.ListActivatableNames"]);
    let wait = Duration::from_secs(1);
    let (a, b) = tokio::join!(owning.capture(wait, None), activatable.capture(wait, None));
    a.is_ok_and(|o| o.success && o.stdout.trim() == "boolean false")
        && b.is_ok_and(|o| o.success && !o.stdout.contains("org.freedesktop.secrets"))
}
pub(in crate::account) async fn email(q: &QueryOptions) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        if !authoritative(q).await {
            return None;
        }
        let data = read_json(
            home(&q.env)
                .ok()?
                .join(".gemini/antigravity-cli/antigravity-oauth-token"),
        )
        .await
        .ok()??;
        project_antigravity_token_email(&data)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = q;
        None
    }
}
pub(in crate::account) async fn plan(ins: &Installation, q: &QueryOptions) -> Option<String> {
    let state = read_json(
        home(&q.env)
            .ok()?
            .join(".gemini/antigravity-cli/cache/acp-auth-state.json"),
    )
    .await
    .ok()??;
    let persisted = key(&state, "methodId");
    let mut launch = status::acp_auth_launch("antigravity", ins, q).ok()?;
    antigravity_env(&mut launch);
    for var in ["DISPLAY", "WAYLAND_DISPLAY"] {
        launch.env.insert(var.into(), None);
    }
    let mut _browser = None;
    let method = match persisted {
        "oauth-personal" => "terminal-login",
        "oauth-business" => {
            if !["SSH_TTY", "SSH_CONNECTION", "SSH_CLIENT"]
                .iter()
                .any(|k| configured(q, k))
            {
                _browser = login::terminal::suppress("antigravity", &mut launch, q).ok()?;
            }
            persisted
        }
        _ => return None,
    };
    let w = Wire::open(launch, WireOptions::new(Codec::Rpc)).ok()?;
    let init = w.call("initialize", status::acp_init(false)).await.ok()?;
    if init["agentCapabilities"]["_meta"]["antigravity"]["tier"] != true
        || !list(&init["authMethods"])
            .iter()
            .any(|v| v["id"] == persisted)
    {
        return None;
    }
    let response = w
        .call("authenticate", json!({"methodId":method}))
        .await
        .ok()?;
    w.stop();
    project_antigravity_tier(&response)
}
