use oar::*;
use serde_json::{Value, json};
#[test]
fn account_usage_matches_the_checkout() {
    let cases: Vec<Value> = serde_json::from_str(include_str!("fixtures/usage.json")).unwrap();
    for (i, row) in cases.iter().enumerate() {
        let v = &row["input"];
        let a = &row["args"];
        let s = |i: usize| a[i].as_str().map(String::from);
        let result = match row["method"].as_str().unwrap() {
            "projectCodexUsage" => project_codex_usage(v, s(0)).unwrap(),
            "projectClaudeUsage" => project_claude_usage(v, s(0)).unwrap(),
            "projectGrokUsage" => project_grok_usage(v, s(0)).unwrap(),
            "projectMuseUsage" => project_muse_usage(v),
            "projectFactoryUsage" => project_factory_usage(v, a[0].as_i64().unwrap()).unwrap(),
            "projectKimiUsage" => project_kimi_usage(v, s(0), s(1), s(2)).unwrap(),
            "projectKimiNativeUsage" => project_kimi_native_usage(v).unwrap(),
            "projectMiniMaxCodeUsage" => project_minimax_code_usage(v).unwrap(),
            "projectAntigravityUsage" => project_antigravity_usage(
                v,
                a[0].as_f64(),
                Some(&serde_json::from_value(a[1].clone()).unwrap()),
            )
            .unwrap(),
            x => panic!("unexpected {x}"),
        };
        assert_eq!(json!(result), row["output"], "case {i} {}", row["id"]);
        assert_eq!(
            result,
            serde_json::from_value(row["output"].clone()).unwrap()
        );
    }
}
#[test]
fn quota_ratios_never_round_up_to_exhausted() {
    assert_eq!(used_ratio_of(f64::NAN), 0.);
    assert_eq!(used_ratio_of(0.999999999), 0.999999);
    assert_eq!(used_ratio_from_remaining(1.0e-17), 0.999999);
    assert_eq!(used_ratio_from_counts(1., 0.), 0.);
    assert_eq!(used_ratio_from_counts(500., 10.), 1.);
    assert_eq!(used_ratio_from_percent(100.01), 1.);
}
#[test]
fn malformed_windows_are_not_zero_quota() {
    for answer in [
        project_kimi_native_usage(&json!({"usages":{"unknown":{}}})),
        project_grok_usage(&json!({"config":{"creditUsagePercent":-3}}), None),
        project_factory_usage(
            &json!({"limits":{"standard":{"weekly":{"windowEnd":"not an instant","usedPercent":9}}}}),
            0,
        ),
        project_claude_usage(
            &json!({"rate_limits_available":true,"rate_limits":{}}),
            None,
        ),
        project_codex_usage(&json!({"rateLimits":{"primary":{"usedPercent":120}}}), None),
    ] {
        assert!(answer.is_err())
    }
}
#[cfg(unix)]
mod common;
#[cfg(unix)]
mod integration {
    use super::*;
    use common::*;
    use std::{fs, time::Duration};
    fn js(source: &str) -> (tempfile::TempDir, Installation, QueryOptions) {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join("cli.cjs"), source).unwrap();
        let i = Installation::executable(
            executable(d.path(), "usage", "exec node ./cli.cjs \"$@\""),
            Some("2.1.336".into()),
        );
        let q = QueryOptions::new(d.path())
            .env("HOME", d.path().to_str().unwrap())
            .env("CLAUDE_CONFIG_DIR", d.path().to_str().unwrap())
            .timeout(Duration::from_secs(15));
        (d, i, q)
    }
    #[tokio::test]
    async fn codex_account_mode_and_idempotency() {
        let (d, i, q) = js(r#"const fs=require("fs");let legacy=true;
require("readline").createInterface({input:process.stdin}).on("line",l=>{
const {id,method,params}=JSON.parse(l);if(!id)return;fs.appendFileSync("calls",JSON.stringify({method,params})+"\n");
const ok=result=>console.log(JSON.stringify({id,result}));
if(method==="account/read")ok({account:{type:process.env.MODE,email:"user@example.invalid"}});
else if(method==="account/rateLimits/read"){
  if(legacy){legacy=false;console.log(JSON.stringify({id,error:{code:-32602,message:"expected unit"}}));return}
  ok({rateLimits:{primary:{usedPercent:3}}})
}else if(method==="account/rateLimitResetCredit/consume")ok({outcome:"alreadyRedeemed"});
else ok({})
})"#);
        let r = runtime("codex").unwrap();
        let state = r
            .account_usage(&i, &q.clone().env("MODE", "apiKey").into())
            .await
            .unwrap();
        assert!(matches!(
            state,
            AccountUsageSnapshot::Unsupported {
                reason: Some(AccountUsageUnsupportedReason::UnsupportedAuthMode),
                ..
            }
        ));
        assert!(
            !fs::read_to_string(d.path().join("calls"))
                .unwrap()
                .contains("rateLimits")
        );
        let q = q.env("MODE", "chatgpt");
        let result = r
            .account_usage(
                &i,
                &AccountUsageReadOptions {
                    query: q.clone(),
                    limit_reset_details: false,
                },
            )
            .await
            .unwrap();
        assert_eq!(
            result.available().unwrap().email.as_deref(),
            Some("user@example.invalid")
        );
        let reset = LimitResetOptions {
            query: q,
            reset_id: Some("grant".into()),
            ..LimitResetOptions::new("same-key")
        };
        assert_eq!(
            json!(r.redeem_limit_reset(&i, &reset).await.unwrap()),
            json!({"kind":"already_redeemed"})
        );
        let calls = fs::read_to_string(d.path().join("calls")).unwrap();
        assert_eq!(calls.matches("rateLimits/read").count(), 2);
        assert_eq!(calls.matches("excludeResetCreditDetails").count(), 1);
        assert_eq!(calls.matches("Credit/consume").count(), 1);
        assert_eq!(
            serde_json::from_str::<Value>(calls.lines().last().unwrap()).unwrap()["params"],
            json!({"idempotencyKey":"same-key","creditId":"grant"})
        )
    }
    #[tokio::test]
    async fn claude_only_reads_usage_in_safe_mode() {
        let (_d, i, q) = js(
            r#"if(process.argv.includes("--help")){console.log("--safe-mode");process.exit()}
if(!process.argv.includes("--safe-mode")||!process.argv.includes("--no-session-persistence"))process.exit(3);
require("readline").createInterface({input:process.stdin}).on("line",l=>{
const {request_id,request}=JSON.parse(l);
const response=request.subtype==="initialize"?{account:{email:"test@example.invalid"}}:request.skip_behaviors?{rate_limits_available:true,rate_limits:{five_hour:{utilization:100}}}:{};
console.log(JSON.stringify({type:"control_response",response:{request_id,subtype:"success",response}}))
})"#,
        );
        let r = runtime("claude").unwrap();
        let usage = r.account_usage(&i, &q.into()).await.unwrap();
        assert_eq!(claude_five_hour_limit_of(&usage), Some(true));
        assert_eq!(
            usage.available().unwrap().email.as_deref(),
            Some("test@example.invalid")
        );
    }
    #[tokio::test]
    async fn claude_refuses_ambiguous_and_unconsented_reset_before_spawn() {
        let (d, i, q) = js("require('fs').writeFileSync('invoked','bad')");
        let r = runtime("claude").unwrap();
        for (id, reason) in [
            (None, "reset_id_required"),
            (Some("5-hour"), "reset_id_required"),
            (Some("weekly"), "consent_required"),
        ] {
            let opts = LimitResetOptions {
                reset_id: id.map(String::from),
                query: q.clone(),
                ..LimitResetOptions::new("key")
            };
            let result = r.redeem_limit_reset(&i, &opts).await.unwrap();
            assert_eq!(json!(result), json!({"kind":"unsupported","reason":reason}))
        }
        assert!(!d.path().join("invoked").exists())
    }
    #[tokio::test]
    async fn factory_request_uses_local_host_and_handles_rejection() {
        use axum::{
            Json, Router,
            http::{HeaderMap, StatusCode},
            routing::get,
        };
        let app=Router::new().route("/api/billing/limits",get(|h:HeaderMap|async move{
        assert_eq!(h["x-factory-client"],"cli");
        if h["authorization"]=="Bearer synthetic"{
            (StatusCode::OK,Json(json!({"limits":{"standard":{"weekly":{"usedPercent":10,"windowEnd":"2080-10-10T12:00:00Z"}}}})))
        }else{(StatusCode::UNAUTHORIZED,Json(json!({"message":"synthetic-access-denied"})))}
    }));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let (_d, i, q) = js("process.exit(1)");
        let r = runtime("factory").unwrap();
        let q = q
            .env("FACTORY_API_BASE_URL", format!("http://{addr}"))
            .unset("FACTORY_HOME_OVERRIDE");
        let read = r
            .account_usage(&i, &q.clone().env("FACTORY_API_KEY", "synthetic").into())
            .await
            .unwrap();
        assert_eq!(read.available().unwrap().windows[0].used_ratio, 0.1);
        let denied = r
            .account_usage(&i, &q.clone().env("FACTORY_API_KEY", "different").into())
            .await
            .unwrap();
        assert_eq!(
            json!(denied),
            json!({"kind":"reauth_required","reason":"credentials_rejected"})
        );
        let overlay = q.env("HTTPS_PROXY", "http://127.0.0.1:1");
        assert!(matches!(
            r.account_usage(&i, &overlay.into()).await,
            Err(Error::UnsupportedOption { .. })
        ));
        task.abort();
    }
    #[tokio::test]
    async fn kimi_native_profile_and_quota_without_side_effects() {
        let (d, i, q) = js(
            r#"if(process.argv[2]==="provider"){console.log(JSON.stringify({providers:{"managed:kimi-code":{type:"kimi"}}}));process.exit()}
const server=require("http").createServer((req,res)=>{
if(req.headers.authorization!=="Bearer ephemeral"){res.writeHead(401);res.end();return}
let data={kind:"ok"};
if(req.url.endsWith("/usage"))data.quota={usages:{limit7d:{usedRatio:0.12}}};
if(req.url.endsWith("userinfo"))data.userInfo={nickname:"User",userLevelName:"Pro"};
res.end(JSON.stringify({code:0,data}));
if(req.url.endsWith("/shutdown"))server.close(()=>process.exit(0));
});server.listen(0,"127.0.0.1",()=>console.log("http://127.0.0.1:"+server.address().port+"/#token=ephemeral"))"#,
        );
        fs::create_dir(d.path().join("credentials")).unwrap();
        let path = d.path().join("credentials/kimi-code.json");
        let fake = r#"{"access_token":"test-only","refresh_token":"dummy","expires_at":100}"#;
        fs::write(&path, fake).unwrap();
        let q = q
            .env("KIMI_CODE_HOME", d.path().to_str().unwrap())
            .unset("KIMI_CODE_BASE_URL")
            .unset("KIMI_CODE_OAUTH_HOST")
            .unset("KIMI_OAUTH_HOST")
            .unset("KIMI_DISABLE_OAUTH_LOCK");
        let r = runtime("kimi").unwrap();
        let read = r.account_usage(&i, &q.clone().into()).await.unwrap();
        assert_eq!(
            read.available().unwrap().display_name.as_deref(),
            Some("User")
        );
        let expired = r
            .account_usage(&i, &q.env("KIMI_DISABLE_OAUTH_LOCK", "1").into())
            .await
            .unwrap();
        assert_eq!(
            json!(expired),
            json!({"kind":"unavailable","reason":"access_token_expired"})
        );
        assert_eq!(fs::read_to_string(path).unwrap(), fake)
    }
    #[tokio::test]
    async fn minimax_ignores_unsafe_profiles_and_unsettled_access() {
        let (d, i, q) = js("process.exit(1)");
        let q = q
            .env("MINIMAX_DATA_DIR", d.path().to_str().unwrap())
            .env("MAVIS_REGION", "cn");
        assert!(minimax_data_directory(&q.clone().env("MINIMAX_PROFILE", "../unsafe")).is_none());
        let r = runtime("minimax-code").unwrap();
        let root = d.path().join("auth/prod/cn/mcode-public");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("auth-state.json"),json!({"schemaVersion":2,"generation":1,"clientId":"mcode-public","audience":"agent-backend","scopes":["agent.default"],"region":"cn","buildEnv":"prod","storeKind":"file","status":"refreshing"}).to_string()).unwrap();
        let state = r
            .account_usage(&i, &q.unset("MINIMAX_PROFILE").into())
            .await
            .unwrap();
        assert_eq!(
            json!(state),
            json!({"kind":"unavailable","reason":"access_token_expired"})
        )
    }
}
