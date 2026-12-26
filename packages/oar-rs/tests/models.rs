#![cfg(unix)]
mod common;
use common::*;
use oar::{runtimes::discovery::*, *};
use serde_json::json;

#[test]
fn projection_distinguishes_unreported_and_empty_menus() {
    let models = project_codex_models(&json!({"data":[
        {"model":"  gpt ","displayName":" Test ","supportedReasoningEfforts":[{"reasoningEffort":"low","description":"fast"},{"reasoningEffort":"high"}],"serviceTiers":[{"id":"fast","name":"Fast"},{"id":"fast"}]},
        {"model":"hidden","hidden":true},{"model":"base","supportedReasoningEfforts":[]},{"model":"plain"}
    ]}));
    assert_eq!(models.len(), 3);
    assert_eq!(models[0].label(), "Test");
    assert_eq!(
        models[0].effort_details.as_ref().unwrap()[0]
            .description
            .as_deref(),
        Some("fast")
    );
    assert_eq!(models[0].service_tiers.as_ref().unwrap(), &["fast"]);
    assert_eq!(models[1].effort_levels, Some(vec![]));
    assert!(models[2].effort_levels.is_none());
    let muse = project_muse_models(
        &json!({"models":[{"modelId":"unknown","variants":"unknown"},{"modelId":"known","reasoningEffortVariants":[{"tier":"high"}],"defaultReasoningEffort":"low"}]}),
    );
    assert!(muse[0].effort_unavailable_reason.is_some());
    assert_eq!(muse[1].default_effort, None);
    let q = project_qoder_models(
        &json!({"models":[{"value":"foo","modelId":"foo","displayName":"name"},{"value":"bar","modelId":"bar","displayName":"name"}]}),
        Some("1.1.90"),
    );
    assert!(q.iter().all(|e| e.resolved_id.is_none()));
}
fn js(d: &tempfile::TempDir, source: &str) -> Installation {
    std::fs::write(d.path().join("catalog.cjs"), source).unwrap();
    Installation::executable(
        executable(d.path(), "cli", "exec node ./catalog.cjs \"$@\""),
        Some("2.3.0".into()),
    )
}
#[tokio::test]
async fn codex_pagination_and_configuration() {
    let d = tempfile::tempdir().unwrap();
    let ins = js(
        &d,
        r#"require("readline").createInterface({input:process.stdin}).on("line",s=>{
        const {id,method,params}=JSON.parse(s);if(!id)return;
        const result=method==="model/list"?(!params.cursor||process.env.REPEAT?{data:[{model:"one",isDefault:true}],nextCursor:" page "}:{data:[{model:"two",supportedReasoningEfforts:[{reasoningEffort:"medium"}]}]}):
            method==="config/read"?{config:{model:"two",model_reasoning_effort:"medium"}}:{};
        console.log(JSON.stringify({id,result}))
    })"#,
    );
    let o = QueryOptions::new(d.path());
    let r = codex_runtime().list_models(&ins, &o).await.unwrap();
    assert_eq!(r.entries().len(), 2);
    assert_eq!(r.entries()[0].default, None);
    assert_eq!(r.entries()[1].default, Some(true));
    assert_eq!(r.entries()[1].default_effort.as_deref(), Some("medium"));
    assert!(
        codex_runtime()
            .list_models(&ins, &o.env("REPEAT", "1"))
            .await
            .unwrap_err()
            .to_string()
            .contains("repeated")
    );
}
#[tokio::test]
async fn acp_model_profiles() {
    let d = tempfile::tempdir().unwrap();
    let q = QueryOptions::new(d.path()).env(
        "FAKE_ACP_AGY_EFFORT_MENUS",
        r#"{"requested-y":["tiny","big"]}"#,
    );
    for id in [
        "antigravity",
        "devin",
        "codebuddy",
        "kimi",
        "minimax-code",
        "vibe",
    ] {
        let ins = fixture(
            d.path(),
            "fake-acp-agent.mjs",
            if id == "antigravity" {
                "antigravity"
            } else {
                "session"
            },
            "1.5.32",
        );
        let r = runtime(id)
            .unwrap()
            .list_models(&ins, &q)
            .await
            .unwrap_or_else(|e| panic!("{id} {e}"));
        assert_eq!(r.entries().len(), 2, "{id}: {r:?}");
        assert_eq!(r.entries()[0].default_effort.as_deref(), Some("medium"));
        if id == "antigravity" {
            assert_eq!(
                r.entries()[1].effort_levels.as_ref().unwrap(),
                &["tiny", "big"]
            )
        }
    }
}
#[cfg(feature = "dsh-sqlite")]
#[tokio::test]
async fn dsh_catalog_and_classification() {
    let d = tempfile::tempdir().unwrap();
    let ins = fixture(d.path(), "fake-dsh.mjs", "", "0.3.0-rc.2");
    let q = QueryOptions::new(d.path())
        .env(
            "OAR_DSH_BRIDGE",
            concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/dsh-bridge.mjs"),
        )
        .env("DSH_HOME", d.path().display().to_string());
    let r = dsh_runtime().list_models(&ins, &q).await.unwrap();
    let selected = r
        .entries()
        .iter()
        .find(|m| m.default == Some(true))
        .unwrap();
    assert_eq!(selected.id, "local/thinks");
    assert_eq!(selected.effort_levels.as_ref().unwrap(), &["low", "high"]);
    for (mode, kind) in [
        ("listing-fails", "unsupported"),
        ("empty-models", "unauthenticated"),
    ] {
        let r = dsh_runtime()
            .list_models(&ins, &q.clone().env("FAKE_DSH_MODE", mode))
            .await
            .unwrap();
        assert_eq!(json!(r)["kind"], kind);
    }
}
#[tokio::test]
async fn stream_and_query_deadlines() {
    let d = tempfile::tempdir().unwrap();
    let ins = js(
        &d,
        r#"require("readline").createInterface({input:process.stdin}).on("line",s=>{
        const {request_id,request}=JSON.parse(s);
        if(process.env.NO_AUTH){console.log(JSON.stringify({type:"result",subtype:"error_during_execution",is_error:true,num_turns:0,error:{message:"No auth type is selected."}}));return}
        console.log(JSON.stringify({type:"control_response",response:{request_id,subtype:"success",response:{models:[{id:"foo",value:"foo",supportsFastMode:true,capabilities:{reasoning:{efforts:["high"]}}}]}}}))
    })"#,
    );
    let q = QueryOptions::new(d.path());
    assert_eq!(
        claude_runtime()
            .list_models(&ins, &q)
            .await
            .unwrap()
            .entries()[0]
            .service_tiers
            .as_ref()
            .unwrap(),
        &["fast"]
    );
    assert_eq!(
        qwen_runtime()
            .list_models(&ins, &q)
            .await
            .unwrap()
            .entries()[0]
            .effort_levels
            .as_ref()
            .unwrap(),
        &["high"]
    );
    assert!(matches!(
        qwen_runtime()
            .list_models(&ins, &q.clone().env("NO_AUTH", "1"))
            .await
            .unwrap(),
        ListModelsResult::Unauthenticated { .. }
    ));
    let token = tokio_util::sync::CancellationToken::new();
    token.cancel();
    assert!(matches!(
        codex_runtime()
            .list_models(
                &ins,
                &QueryOptions {
                    signal: Some(token),
                    ..q.clone()
                }
            )
            .await,
        Err(Error::Cancelled)
    ));
    assert!(matches!(
        codex_runtime()
            .list_models(&ins, &q.timeout(std::time::Duration::from_millis(10)))
            .await,
        Err(Error::Timeout(_))
    ));
}
#[tokio::test]
async fn opencode_catalogs() {
    let v1 = runtimes::opencode::project_models(
        "notice\np/foo\n{\n\"providerID\":\"p\",\"variants\":{\"default\":{},\"max\":{}}\n}\n",
    );
    assert_eq!(v1[0].effort_levels.as_ref().unwrap(), &["max"]);
    let d = tempfile::tempdir().unwrap();
    let ins = js(
        &d,
        r#"const h=require("http").createServer((req,res)=>{
        if(req.headers.authorization!=="Basic "+Buffer.from("opencode:"+process.env.OPENCODE_PASSWORD).toString("base64")){res.writeHead(401);res.end();return;}
        res.end(JSON.stringify({data:req.url==="/api/plugin"?[{}]:[{providerID:"p",id:"y"},{providerID:"p",id:"x",variants:[{id:"max"},{id:"max"}]}]}));
    });h.listen(0,"127.0.0.1",()=>console.log(JSON.stringify({url:"http://127.0.0.1:"+h.address().port})));
    process.stdin.resume().on("end",()=>process.exit())"#,
    );
    let r = opencode_runtime()
        .list_models(&ins, &QueryOptions::new(d.path()))
        .await
        .unwrap();
    assert_eq!(r.entries()[0].id, "p/x");
    assert_eq!(r.entries()[0].effort_levels.as_ref().unwrap(), &["max"])
}
