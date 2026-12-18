#![cfg(unix)]
mod common;
use oar::*;
use serde_json::{Value, json};
use std::{fs, time::Duration};
fn mock(
    runtime_id: &str,
    settings: Value,
) -> (tempfile::TempDir, Runtime, Installation, QueryOptions) {
    let d = tempfile::tempdir().unwrap();
    let p = d.path().to_string_lossy().into_owned();
    let name = if runtime_id == "antigravity" {
        "agy"
    } else {
        runtime_id
    };
    let q = QueryOptions::new(d.path())
        .env("HOME", &p)
        .env("CLAUDE_CONFIG_DIR", &p)
        .env("KIMI_CODE_HOME", &p)
        .unset("CODEBUDDY_API_KEY")
        .unset("WINDSURF_API_KEY")
        .unset("GEMINI_HOME")
        .timeout(Duration::from_secs(12));
    fs::write(d.path().join("state.json"), settings.to_string()).unwrap();
    let version = match runtime_id {
        "codex" => "0.160.1",
        "claude" => "2.1.292",
        "antigravity" => "1.5.5",
        "kimi" => "2.3.3",
        _ => "2.188.0",
    };
    let ins = common::fixture(
        d.path(),
        &format!("fake-{name}-login.mjs"),
        "state.json",
        version,
    );
    (d, runtime(runtime_id).unwrap(), ins, q)
}
fn state(d: &tempfile::TempDir) -> Value {
    serde_json::from_slice(&fs::read(d.path().join("state.json")).unwrap()).unwrap()
}
#[test]
fn auth_projections_do_not_infer_subscription_from_keys() {
    let s = project_claude_auth_status(
        r#"{"loggedIn":true,"authMethod":"api_key","apiKey":"private"}"#,
    );
    assert_eq!(s.account().unwrap().credential, Some(Credential::ApiKey));
    assert_eq!(s.account().unwrap().metering, None);
    assert!(!serde_json::to_string(&s).unwrap().contains("private"));
    assert!(matches!(
        project_codex_login_status(Some(1), "unable to read config"),
        AuthStatus::Unknown { .. }
    ));
    assert!(matches!(
        project_factory_auth_status(
            &json!({"state":"authenticated","accounts":[{"label":"Factory API key","active":true}]})
        ),
        AuthStatus::Unknown { .. }
    ));
    let d = parse_devin_auth_status(
        "Logged in (via Devin).\nUser:\n  Email: a@example.invalid\nAccount:\n  Plan: Plus",
    );
    assert_eq!(d.account().unwrap().plan.as_deref(), Some("Plus"));
}
#[tokio::test]
async fn local_config_queries_only_report_sources() {
    let d = tempfile::tempdir().unwrap();
    let p = d.path().to_str().unwrap();
    let q = QueryOptions::new(p)
        .env("HOME", p)
        .env("QWEN_HOME", p)
        .env("VIBE_HOME", p)
        .env("QWEN_CODE_SYSTEM_SETTINGS_PATH", format!("{p}/disabled"))
        .unset("MISTRAL_API_KEY");
    fs::write(
        d.path().join(".env"),
        "TEST_CONFIGURED_KEY=not-for-output\n",
    )
    .unwrap();
    fs::write(
        d.path().join("config.toml"),
        "api_key_env_var = 'TEST_CONFIGURED_KEY'\ncredential_command = ['touch', 'invoked']\n",
    )
    .unwrap();
    fs::write(
        d.path().join("settings.json"),
        r#"{
        // Ignore this comment
        "security":{"auth":{"apiKey":"not-for-output"}},
        "modelProviders":{"openai":[{"envKey":"TEST_CONFIGURED_KEY"}]}
    }"#,
    )
    .unwrap();
    for id in ["qwen", "vibe"] {
        let status = runtime(id)
            .unwrap()
            .auth_status(&Installation::bundled(), &q)
            .await
            .unwrap();
        let json = serde_json::to_string(&status).unwrap();
        assert!(
            matches!(
                status,
                AuthStatus::Unknown {
                    configured: Some(_),
                    ..
                }
            ),
            "{id}"
        );
        assert!(json.contains("TEST_CONFIGURED_KEY"));
        assert!(!json.contains("not-for-output"));
        assert!(!d.path().join("invoked").exists());
    }
}
#[tokio::test]
async fn claude_profile_uses_identity_and_verified_logout() {
    let (d, r, i, q) = mock(
        "claude",
        json!({"loggedIn":true,"email":"x@example.invalid","logoutMode":"fail_after_clear"}),
    );
    let path = d.path().join(".claude.json");
    let profile = |email: &str| {
        json!({"oauthAccount":{"emailAddress":email,"planDisplayName":"Plan 1","accountUuid":"id1","displayName":"Name"}}).to_string()
    };
    fs::write(&path, profile("other@example.invalid")).unwrap();
    assert_eq!(
        r.auth_status(&i, &q)
            .await
            .unwrap()
            .account()
            .unwrap()
            .account_id,
        None
    );
    fs::write(&path, profile("X@example.invalid")).unwrap();
    let account = r
        .auth_status(&i, &q)
        .await
        .unwrap()
        .account()
        .unwrap()
        .clone();
    assert_eq!(account.account_id.as_deref(), Some("id1"));
    assert_eq!(account.plan.as_deref(), Some("Plan 1"));
    assert_eq!(r.logout(&i, &q).await.unwrap(), LogoutResult::LoggedOut);
    assert!(matches!(
        r.auth_status(&i, &q).await.unwrap(),
        AuthStatus::LoggedOut {
            last_account: Some(_),
            ..
        }
    ));
}
#[tokio::test]
async fn sticky_logins_are_detected_after_native_success() {
    for (id, config) in [
        ("claude", json!({"loggedIn":true,"envKey":true})),
        ("codex", json!({"loggedIn":true,"logoutMode":"keeps"})),
        ("codebuddy", json!({"loggedIn":true,"mode":"sticky"})),
    ] {
        let (_d, r, i, q) = mock(id, config);
        assert!(r.auth_status(&i, &q).await.unwrap().logged_in(), "{id}");
        let result = r.logout(&i, &q).await.unwrap();
        assert!(
            matches!(
                result,
                LogoutResult::Failed {
                    reason: LogoutFailureReason::StillLoggedIn,
                    ..
                }
            ),
            "{id} {result:?}"
        )
    }
}
#[tokio::test]
async fn kimi_checks_auth_without_creating_a_session() {
    let (d, r, i, q) = mock("kimi", json!({"loggedIn":true}));
    assert!(r.auth_status(&i, &q).await.unwrap().logged_in());
    assert_eq!(r.logout(&i, &q).await.unwrap(), LogoutResult::LoggedOut);
    assert_eq!(
        state(&d)["methods"],
        json!([
            "initialize",
            "authenticate",
            "initialize",
            "logout",
            "initialize",
            "authenticate"
        ])
    );
    assert_eq!(state(&d)["authParams"], json!({"methodId":"login"}));
}
#[tokio::test]
async fn unsupported_or_overridden_mutation_does_not_start_process() {
    let d = tempfile::tempdir().unwrap();
    let i = Installation::executable(
        common::executable(d.path(), "mock", "touch invoked"),
        Some("0.1.0".into()),
    );
    let q = QueryOptions::new(d.path()).env("WINDSURF_API_KEY", "test");
    assert!(matches!(
        runtime("codex").unwrap().logout(&i, &q).await.unwrap(),
        LogoutResult::Unsupported { .. }
    ));
    let i = Installation::executable(i.command().unwrap(), Some("3000.12.60".into()));
    assert!(matches!(
        runtime("devin").unwrap().logout(&i, &q).await.unwrap(),
        LogoutResult::Failed {
            reason: LogoutFailureReason::Rejected,
            ..
        }
    ));
    assert!(!d.path().join("invoked").exists());
}

use std::sync::Mutex;
use tokio_util::sync::CancellationToken;
#[derive(Default)]
struct Host {
    events: Mutex<Vec<ProviderLoginEvent>>,
    answers: Mutex<std::collections::VecDeque<String>>,
    signal: CancellationToken,
    prompts: Mutex<Vec<CancellationToken>>,
    mounted: Option<std::path::PathBuf>,
    stop: bool,
    fail: bool,
}
impl Host {
    fn answers(a: &[&str]) -> Self {
        Self {
            answers: Mutex::new(a.iter().map(|s| s.to_string()).collect()),
            ..Default::default()
        }
    }
}
#[async_trait::async_trait]
impl LoginInteraction for Host {
    fn signal(&self) -> Option<CancellationToken> {
        Some(self.signal.clone())
    }
    async fn on_event(&self, e: ProviderLoginEvent) -> Result<()> {
        self.events.lock().unwrap().push(e);
        if self.stop {
            self.signal.cancel()
        }
        if self.fail {
            return Err(Error::protocol("private UI error"));
        }
        Ok(())
    }
    async fn prompt_with_signal(
        &self,
        p: ProviderLoginPrompt,
        signal: CancellationToken,
    ) -> Result<String> {
        self.prompts.lock().unwrap().push(signal);
        if let Some(path) = &self.mounted {
            fs::write(path, "ready").unwrap();
        }
        self.prompt(p).await
    }
    async fn prompt(&self, p: ProviderLoginPrompt) -> Result<String> {
        assert!(matches!(p, ProviderLoginPrompt::ManualCode { .. }));
        let answer = self.answers.lock().unwrap().pop_front();
        if let Some(answer) = answer {
            return Ok(answer);
        }
        std::future::pending().await
    }
}
fn opts(q: QueryOptions) -> LoginOptions {
    LoginOptions {
        query: q,
        open_browser: Some(false),
        region: None,
    }
}
#[tokio::test]
async fn claude_osc_hyperlink_manual_paste_and_retry() {
    let (d, r, i, q) = mock(
        "claude",
        json!({"code":"test#state","email":"private@example.invalid"}),
    );
    let host = Host::answers(&[" ", "incomplete", " test #state \n"]);
    let result = r
        .login(&i, &host, &opts(q.env("CLAUDECODE", "1")))
        .await
        .unwrap();
    assert!(
        matches!(result, LoginResult::LoggedIn { account: Some(_) }),
        "{result:?}"
    );
    let settings = state(&d);
    assert_eq!(settings["browser"], "true");
    assert_eq!(settings["received"], json!(["incomplete", "test#state"]));
    assert_eq!(settings["sawClaudeCode"], false);
    assert_eq!(host.events.lock().unwrap().len(), 1);
}
#[tokio::test]
async fn claude_browser_can_finish_while_prompt_is_pending() {
    let (_d, r, i, q) = mock("claude", json!({"mode":"browser"}));
    assert!(matches!(
        r.login(&i, &Host::default(), &q.into()).await.unwrap(),
        LoginResult::LoggedIn { .. }
    ));
    let (d, r, i, q) = mock("claude", json!({"url":"https://other.invalid/random"}));
    let host = Host::answers(&["not-sent"]);
    assert!(matches!(
        r.login(&i, &host, &opts(q)).await.unwrap(),
        LoginResult::Failed {
            reason: LoginFailureReason::ProcessFailed,
            ..
        }
    ));
    assert_eq!(state(&d)["received"], json!([]));
    assert!(host.events.lock().unwrap().is_empty());
}
#[tokio::test]
async fn code_and_native_diagnostics_do_not_leak() {
    for (id, mode) in [
        ("claude", "reject"),
        ("codebuddy", "auth_failed"),
        ("antigravity", "rejected"),
        ("qoder", "failure"),
        ("kimi", "failure"),
    ] {
        let (_d, r, i, q) = mock(id, json!({"mode":mode}));
        let host = Host::answers(&["private#state"]);
        let result = r.login(&i, &host, &opts(q)).await.unwrap();
        assert!(
            matches!(
                result,
                LoginResult::Failed {
                    reason: LoginFailureReason::Rejected | LoginFailureReason::ProcessFailed,
                    ..
                }
            ),
            "{id} {result:?}"
        );
        assert!(!serde_json::to_string(&result).unwrap().contains("private"));
    }
}
#[tokio::test]
async fn codex_device_flow_accepts_early_completion_and_rechecks_account() {
    for mode in [
        "success",
        "early",
        "unverified",
        "read_error",
        "failure",
        "crash",
        "start_error",
    ] {
        let (d, r, i, q) = mock(
            "codex",
            json!({"mode":mode,"email":"account@example.invalid"}),
        );
        let host = Host::default();
        let result = r.login(&i, &host, &opts(q)).await.unwrap();
        assert_eq!(
            state(&d)["startParams"],
            json!({"type":"chatgptDeviceCode"})
        );
        assert!(
            match mode {
                "success" | "early" =>
                    matches!(&result,LoginResult::LoggedIn{account:Some(a)} if a.plan.as_deref()==Some("plus")),
                "read_error" => matches!(result, LoginResult::LoggedIn { account: None }),
                "unverified" => matches!(
                    result,
                    LoginResult::Failed {
                        reason: LoginFailureReason::NotLoggedIn,
                        ..
                    }
                ),
                "crash" => matches!(
                    result,
                    LoginResult::Failed {
                        reason: LoginFailureReason::ProcessFailed,
                        ..
                    }
                ),
                _ => matches!(
                    result,
                    LoginResult::Failed {
                        reason: LoginFailureReason::Rejected,
                        ..
                    }
                ),
            },
            "{mode} {result:?}"
        );
        if mode == "success" {
            assert_eq!(host.events.lock().unwrap().len(), 2)
        }
        if mode == "early" {
            assert!(host.events.lock().unwrap().is_empty())
        }
    }
}
#[tokio::test]
async fn terminal_and_control_protocols_require_native_confirmation() {
    for id in ["codebuddy", "antigravity", "kimi", "qoder", "grok"] {
        for mode in ["success", "false-success"] {
            let (_d, r, i, q) = mock(id, json!({"mode":mode,"loggedIn":false}));
            let host = Host::answers(&["", "synthetic"]);
            let result = r.login(&i, &host, &opts(q)).await.unwrap();
            assert_eq!(
                host.events.lock().unwrap().len(),
                1,
                "{id} {mode} {result:?}"
            );
            if mode == "success" {
                assert!(
                    matches!(result, LoginResult::LoggedIn { .. }),
                    "{id} {result:?}"
                )
            } else {
                assert!(
                    matches!(
                        result,
                        LoginResult::Failed {
                            reason: LoginFailureReason::NotLoggedIn,
                            ..
                        }
                    ),
                    "{id} {result:?}"
                )
            }
        }
    }
}
#[tokio::test]
async fn replacement_device_codes_and_region_selection() {
    let (d, r, i, q) = mock("kimi", json!({"mode":"reissue"}));
    let host = Host::default();
    let mut o = opts(q);
    o.region = Some("mainland-cn".into());
    assert!(matches!(
        r.login(&i, &host, &o).await.unwrap(),
        LoginResult::LoggedIn { .. }
    ));
    assert_eq!(host.events.lock().unwrap().len(), 2);
    assert_eq!(
        state(&d)["calls"][0],
        json!(["login", "--region", "mainland-cn"])
    );
    assert!(!std::path::Path::new(state(&d)["browserPath"].as_str().unwrap()).exists());
}
#[tokio::test]
async fn cancellation_and_interaction_error_have_distinct_results() {
    for fail in [false, true] {
        let (_d, r, i, q) = mock("codex", json!({"mode":"hang"}));
        let host = Host {
            stop: !fail,
            fail,
            ..Default::default()
        };
        let result = r.login(&i, &host, &opts(q)).await.unwrap();
        if fail {
            assert!(matches!(
                result,
                LoginResult::Failed {
                    reason: LoginFailureReason::InteractionFailed,
                    ..
                }
            ));
            assert!(!format!("{result:?}").contains("private"))
        } else {
            assert_eq!(result, LoginResult::Cancelled)
        }
    }
}
#[tokio::test]
async fn factory_accepts_a_url_elicitation_then_checks_status() {
    let d = tempfile::tempdir().unwrap();
    fs::write(d.path().join("dialog.cjs"),r#"const emit=v=>console.log(JSON.stringify(v));let auth;
require("readline").createInterface({input:process.stdin}).on("line",l=>{
let {id,method,params,result}=JSON.parse(l);
if(method==="initialize"&&params.clientCapabilities.elicitation.url)emit({id,result:{authMethods:[{id:"device-pairing"}]}});
if(method==="authenticate"){auth=id;emit({method:"elicitation/create",id:8,params:{mode:"url",url:"https://example.invalid/device"}})}
if(id===8&&result.action==="accept")emit({id:auth,result:{}});
if(method==="auth/status")emit({id,result:{state:"authenticated",accounts:[{active:true,email:"ok@example.invalid"}]}})
})"#).unwrap();
    let i = Installation::executable(
        common::executable(d.path(), "mock", "exec node ./dialog.cjs"),
        None,
    );
    let host = Host::default();
    let q = QueryOptions::new(d.path()).timeout(Duration::from_secs(8));
    let result = runtime("factory")
        .unwrap()
        .login(&i, &host, &opts(q))
        .await
        .unwrap();
    assert!(matches!(result, LoginResult::LoggedIn { account: Some(_) }));
    assert_eq!(host.events.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn synchronous_login_cancellation_beats_callback_failure_and_never_prompts() {
    for id in ["claude", "antigravity"] {
        for (stop, fail) in [(true, false), (true, true), (false, true)] {
            let (_d, r, i, q) = mock(id, json!({}));
            let host = Host {
                stop,
                fail,
                ..Default::default()
            };
            let result = r.login(&i, &host, &opts(q)).await.unwrap();
            assert!(host.prompts.lock().unwrap().is_empty(), "{id}");
            if stop {
                assert_eq!(result, LoginResult::Cancelled, "{id}");
            } else {
                assert!(
                    matches!(
                        result,
                        LoginResult::Failed {
                            reason: LoginFailureReason::InteractionFailed,
                            ..
                        }
                    ),
                    "{id}: {result:?}"
                );
            }
        }
    }
}

#[tokio::test]
async fn pending_login_prompts_receive_dismissal_on_success_exit_and_timeout() {
    // The child waits for the prompt to mount before finishing. No ordering
    // assumptions about startup or the relative speed of UI and subprocess.
    for mode in ["browser", "exit", "timeout"] {
        let id = if mode == "exit" {
            "antigravity"
        } else {
            "claude"
        };
        let (dir, r, i, q) = mock(id, json!({}));
        let script = r#"
if [ "$1 $2" = "auth status" ]; then
    echo '{"loggedIn":true,"authMethod":"claude.ai","email":"user@example.invalid"}'
    exit 0
fi
if [ "$LOGIN_MODE" = exit ]; then
    printf 'https://accounts.google.com/o/oauth2/auth?state=fixture\nThen paste the authorization code\n'
else
    printf 'https://claude.com/cai/oauth/authorize?code=true&client_id=fixture&state=fixture-state&response_type=code&redirect_uri=https%%3A%%2F%%2Fplatform.claude.com%%2Foauth%%2Fcode%%2Fcallback&code_challenge_method=S256&code_challenge=fixture-challenge\nPaste code here if prompted >'
fi
while [ ! -f mounted ]; do /bin/sleep 0.02; done
case "$LOGIN_MODE" in
    browser) echo 'Login successful.' ;;
    exit) exit 1 ;;
    *) exec /bin/sleep 10 ;;
esac
"#;
        let peer = common::executable(dir.path(), "login-peer", script);
        let ins = Installation::executable(peer, i.version().map(String::from));
        let host = Host {
            mounted: Some(dir.path().join("mounted")),
            ..Default::default()
        };
        let mut q = q.env("LOGIN_MODE", mode);
        if mode == "timeout" {
            q = q.timeout(Duration::from_secs(2));
        }
        let result = r.login(&ins, &host, &opts(q)).await.unwrap();
        let signals = host.prompts.lock().unwrap();
        assert_eq!(signals.len(), 1, "{mode}: {result:?}");
        assert!(signals[0].is_cancelled());
        assert!(!host.signal.is_cancelled());
        match mode {
            "browser" => assert!(matches!(result, LoginResult::LoggedIn { .. }), "{result:?}"),
            "exit" => assert!(
                matches!(
                    result,
                    LoginResult::Failed {
                        reason: LoginFailureReason::Rejected,
                        ..
                    }
                ),
                "{result:?}"
            ),
            _ => assert!(
                matches!(
                    result,
                    LoginResult::Failed {
                        reason: LoginFailureReason::TimedOut,
                        ..
                    }
                ),
                "{result:?}"
            ),
        }
    }
}
