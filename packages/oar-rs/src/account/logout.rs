use super::*;
use LogoutFailureReason as Failure;

fn failed(reason: Failure, detail: impl Into<String>) -> LogoutResult {
    LogoutResult::Failed {
        reason,
        detail: Some(detail.into()),
    }
}
fn confirm(native: LogoutResult, status: &AuthStatus) -> LogoutResult {
    if status.logged_out() {
        return LogoutResult::LoggedOut;
    }
    if status.logged_in() && matches!(native, LogoutResult::LoggedOut) {
        let method = status
            .account()
            .and_then(|a| a.method.as_deref())
            .filter(|s| matches!(*s, "api_key" | "apiKey" | "envKey"));
        let note = if method.is_some() {
            " Check environment variables and configured API key sources."
        } else {
            ""
        };
        return failed(
            Failure::StillLoggedIn,
            format!("The runtime still reports an active login after logout.{note}"),
        );
    }
    native
}
async fn native(
    id: &str,
    ins: &Installation,
    q: &QueryOptions,
    limit: Duration,
) -> Result<LogoutResult> {
    use status::*;
    if matches!(id, "codebuddy" | "kimi" | "factory" | "antigravity") {
        let w = if id == "codebuddy" {
            codebuddy(ins, q)?
        } else {
            let mut launch = acp_auth_launch(id, ins, q)?;
            if id == "antigravity" {
                antigravity_env(&mut launch);
            }
            let w = Wire::open(launch, WireOptions::new(Codec::Rpc))?;
            let init = w.call("initialize", acp_init(false)).await?;
            if init["agentCapabilities"]["auth"].get("logout").is_none() {
                if matches!(id, "kimi" | "antigravity") {
                    w.close_session(true).await?;
                } else {
                    w.close().await?;
                }
                if id == "factory" {
                    return Ok(failed(
                        Failure::ProcessFailed,
                        "Droid did not declare logout",
                    ));
                }
                return Ok(LogoutResult::Unsupported {
                    reason: LoginUnsupportedReason::VersionUnsupported,
                    detail: Some(format!("{id} does not declare ACP logout")),
                });
            }
            w
        };
        let result = match w.request("logout", json!({}), false, None, limit).await {
            Ok(_) => LogoutResult::LoggedOut,
            Err(e) if !e.native.is_null() => {
                failed(Failure::Rejected, "The runtime refused logout")
            }
            Err(_) => failed(
                Failure::ProcessFailed,
                "The runtime closed before replying to logout",
            ),
        };
        let answer = if id == "factory"
            && let Ok(s) = w.call("auth/status", json!({})).await
        {
            confirm(result, &project_factory_auth_status(&s))
        } else {
            result
        };
        if matches!(id, "kimi" | "antigravity") {
            w.close_session(true).await?;
        } else {
            w.close().await?;
        }
        return Ok(answer);
    }
    let mut launch = query_launch(ins, q)?;
    if matches!(id, "claude" | "devin") {
        launch.args.push("auth".into())
    }
    if id == "claude" {
        launch.env = runtimes::stream::claude_env(&q.session())
    }
    let result = launch.args(["logout"]).capture(limit, None).await?;
    Ok(match result.code {
        Some(0) => LogoutResult::LoggedOut,
        Some(1) if id != "devin" && !result.stderr.trim().is_empty() => {
            failed(Failure::Rejected, format!("{id} refused logout"))
        }
        _ => failed(Failure::ProcessFailed, format!("{id} logout failed")),
    })
}
impl Runtime {
    /// Ask the runtime to remove its managed login and check the resulting
    /// state. Credentials provided through the environment may remain active.
    pub async fn logout(&self, ins: &Installation, q: &LogoutOptions) -> Result<LogoutResult> {
        if !self.supports("logout") {
            return Err(Error::unsupported(
                "logout",
                "this runtime does not support logout",
            ));
        }
        let id = self.id.as_str();
        let default = if matches!(id, "factory" | "muse" | "devin") {
            30
        } else {
            60
        };
        if let Some(b) = &self.backend {
            return q
                .run(
                    "logout",
                    default,
                    custom(&**b, "logout", q, json!({"installation":ins})),
                )
                .await;
        }
        if let Some((reason, detail)) = account_target(id, ins, false) {
            return Ok(LogoutResult::Unsupported {
                reason,
                detail: Some(detail),
            });
        }
        if id == "devin" && configured(q, "WINDSURF_API_KEY") {
            return Ok(failed(Failure::Rejected, DEVIN_OVERRIDE));
        }
        let start = std::time::Instant::now();
        let limit = q.timeout.unwrap_or(Duration::from_secs(default));
        let result = match q.run("logout", default, native(id, ins, q, limit)).await {
            Ok(r) => r,
            Err(e @ (Error::Invalid(_) | Error::Cancelled)) => return Err(e),
            Err(Error::Timeout(_)) => failed(Failure::TimedOut, "The native logout timed out"),
            Err(_) => {
                return Ok(failed(
                    Failure::ProcessFailed,
                    "Could not run the native logout",
                ));
            }
        };
        if id == "factory" || matches!(result, LogoutResult::Unsupported { .. }) {
            return Ok(result);
        }
        let check = QueryOptions {
            timeout: q.timeout.map(|d| {
                d.saturating_sub(start.elapsed())
                    .max(Duration::from_secs(1))
            }),
            ..q.clone()
        };
        Ok(confirm(result, &self.auth_status(ins, &check).await?))
    }
}
