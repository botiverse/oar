#![cfg(unix)]
mod common;
use common::*;
use oar::*;
use serde_json::json;
use std::{fs, path::Path, time::Duration};

fn skill(dir: &Path, name: &str, header: &str) {
    let root = dir.join(name);
    fs::create_dir_all(&root).unwrap();
    fs::write(
        root.join("SKILL.md"),
        format!("---\n{header}\n---\nPRIVATE_SKILL_BODY\n"),
    )
    .unwrap()
}
fn fixture_cli(dir: &Path, source: &str) -> Installation {
    fs::write(dir.join("reader.cjs"), source).unwrap();
    Installation::executable(
        executable(dir, "runtime", "exec node reader.cjs \"$@\""),
        Some("2.3.0".into()),
    )
}
#[tokio::test]
async fn qwen_skill_query_refusals_are_safe() {
    let d = tempfile::tempdir().unwrap();
    let ins = fixture(d.path(), "fake-qwen-skills.mjs", "", "0.16.0");
    let q=QueryOptions::new(d.path()).env("FAKE_QWEN_SKILLS_RESULT",json!({"v":1,"initialized":true,"workspaceCwd":d.path(),
        "skills":[{"kind":"skill","name":"show","level":"project","modelInvocable":false,"status":"disabled","content":"PRIVATE_SKILL_BODY"}],"errors":[{}]}).to_string());
    let r = qwen_runtime().skills(&ins, &q).await.unwrap();
    assert!(matches!(r, InventoryResult::Ok { partial: true, .. }));
    assert_eq!(r.items()[0].scope, Some(SkillScope::Project));
    assert_eq!(r.items()[0].enabled, Some(false));
    assert!(!json!(r).to_string().contains("PRIVATE"));
    for (mode, code) in [
        ("error", "query_failed"),
        ("unsupported", "native_query_unavailable"),
        ("exit", "query_failed"),
        ("hang", "timeout"),
    ] {
        let mut o = q.clone().env("FAKE_QWEN_SKILLS_MODE", mode);
        if mode == "hang" {
            o.timeout = Some(Duration::from_millis(300))
        }
        let v = json!(qwen_runtime().skills(&ins, &o).await.unwrap());
        assert_eq!(v["code"], code);
        assert!(!v.to_string().contains("PRIVATE"));
    }
}
#[cfg(feature = "dsh-sqlite")]
#[tokio::test]
async fn dsh_exposes_only_skill_metadata() {
    let d = tempfile::tempdir().unwrap();
    let ins = fixture(d.path(), "fake-dsh.mjs", "", "0.3.0-rc.2");
    let q = QueryOptions::new(d.path())
        .env(
            "OAR_DSH_BRIDGE",
            concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/dsh-bridge.mjs"),
        )
        .env("DSH_HOME", d.path().display().to_string());
    let r = dsh_runtime().skills(&ins, &q).await.unwrap();
    assert_eq!(r.items()[0].disable_model_invocation, Some(true));
    assert!(!json!(r).to_string().contains("PRIVATE"));
    let e = dsh_runtime()
        .skills(&ins, &q.env("FAKE_DSH_MODE", "skills-error"))
        .await
        .unwrap();
    assert_eq!(json!(e)["code"], "query_failed");
    assert!(!json!(e).to_string().contains("PRIVATE"));
}
#[tokio::test]
async fn claude_skill_and_command_ownership() {
    let d = tempfile::tempdir().unwrap();
    skill(d.path(), "build", "description: Compile");
    let ins = fixture_cli(
        d.path(),
        r#"require("readline").createInterface({input:process.stdin}).on("line",s=>{
        const {request_id,request}=JSON.parse(s);
        let response=request.subtype==="initialize"?{commands:[{name:"build",description:"Compile (project)",aliases:[]},{name:"extra",description:"More (user)"},{name:"dupe",description:"one"}]}:
          request.subtype==="get_context_usage"?{skills:{totalSkills:5,includedSkills:4,skillFrontmatter:[{name:"build",source:"projectSettings",path:process.cwd()+"/build/SKILL.md"},{name:"hidden",source:"userSettings"},{name:"dupe"},{name:"dupe"}]}}:
          {mcpServers:[{name:"local",status:"failed",error:"PRIVATE",tools:[{name:"test",description:"doc"}]}]};
        console.log(JSON.stringify({type:"control_response",response:{subtype:"success",request_id,response}}))
    })"#,
    );
    let q = QueryOptions::new(d.path());
    let r = claude_runtime().skills(&ins, &q).await.unwrap();
    assert!(matches!(r, InventoryResult::Ok { partial: true, .. }));
    assert_eq!(r.items().len(), 5);
    assert_eq!(r.items()[0].description.as_deref(), Some("Compile"));
    assert_eq!(r.items()[1].user_invocable, Some(false));
    assert_eq!(r.items()[2].user_invocable, None);
    assert_eq!(r.items()[4].scope, Some(SkillScope::User));
    assert_eq!(
        claude_runtime()
            .commands(&ins, &q)
            .await
            .unwrap()
            .items()
            .len(),
        3
    );
    let mcp = claude_runtime().mcp_servers(&ins, &q).await.unwrap();
    assert_eq!(mcp.items()[0].tool_count, Some(1));
    assert!(!json!(mcp).to_string().contains("PRIVATE"));
    assert_eq!(
        claude_runtime().tools(&ins, &q).await.unwrap().items()[0]
            .mcp_server_id
            .as_deref(),
        Some("local")
    );
}
#[tokio::test]
async fn codex_pagination_and_redacted_errors() {
    let d = tempfile::tempdir().unwrap();
    let ins = fixture_cli(
        d.path(),
        r#"require("readline").createInterface({input:process.stdin}).on("line",s=>{
        const {id,method,params}=JSON.parse(s);if(!id)return;
        const result=method==="mcpServerStatus/list"?{data:[{name:params.cursor||"one",toolsError:"PRIVATE",tools:{t:{name:"test",inputSchema:{type:"object"}}}}],nextCursor:params.cursor?null:"next"}:
            method==="skills/list"?{data:[{skills:[{name:"show",scope:"repo"}],errors:[{message:"PRIVATE"}]}]}:{};
        console.log(JSON.stringify({id,result}))
    })"#,
    );
    let q = QueryOptions::new(d.path());
    let r = codex_runtime().skills(&ins, &q).await.unwrap();
    assert!(matches!(r, InventoryResult::Ok { partial: true, .. }));
    assert_eq!(r.items()[0].scope, Some(SkillScope::Project));
    let rows = codex_runtime().tools(&ins, &q).await.unwrap();
    assert!(matches!(
        rows,
        InventoryResult::Ok {
            partial: true,
            view: InventoryView::McpOnly,
            ..
        }
    ));
    assert_eq!(rows.items().len(), 2);
    assert_eq!(rows.items()[1].mcp_server_id.as_deref(), Some("next"));
    assert_eq!(
        rows.items()[1].input_schema.as_ref().unwrap()["type"],
        "object"
    );
    let servers = codex_runtime().mcp_servers(&ins, &q).await.unwrap();
    assert!(!json!(servers).to_string().contains("PRIVATE"));
    assert_eq!(
        json!(codex_runtime().commands(&ins, &q).await.unwrap())["code"],
        "transport_unavailable"
    );
}
#[tokio::test]
async fn antigravity_manifests_and_workspace_boundaries() {
    let d = tempfile::tempdir().unwrap();
    let cwd = d.path().join("repo");
    let root = cwd.join(".agents");
    let home = d.path().join("home");
    skill(
        &root.join("skills"),
        "visible",
        "description: Test\ndisable-model-invocation: yes",
    );
    skill(
        &root.join("skills"),
        "hidden",
        "disable-slash-command: true",
    );
    skill(&home, "outside", "description: External");
    std::os::unix::fs::symlink(home.join("outside"), root.join("skills/link")).unwrap();
    skill(&cwd.join("extras"), "extra", "description: Extra");
    skill(
        &root.join("plugins/sample/skills"),
        "other",
        "description: Plugin",
    );
    fs::write(
        root.join("plugins/sample/plugin.json"),
        r#"{"name":"Plugin"}"#,
    )
    .unwrap();
    fs::write(
        root.join("skills.json"),
        r#"{"entries":[{"path":"extras"}],"inherits":[{"path":".agents/skills.json"}]}"#,
    )
    .unwrap();
    let ins = Installation::executable("/no-such-exe", Some("1.5.32".into()));
    let q = QueryOptions::new(&cwd)
        .env("HOME", home.display().to_string())
        .unset("GEMINI_HOME");
    let r = antigravity_runtime().skills(&ins, &q).await.unwrap();
    assert_eq!(
        r.items()
            .iter()
            .map(|s| s.name.as_str())
            .collect::<Vec<_>>(),
        ["extra", "sample:other", "visible"]
    );
    assert_eq!(r.items()[2].disable_model_invocation, Some(true));
    assert!(!json!(r).to_string().contains("PRIVATE"));
}
#[tokio::test]
async fn cursor_surface_and_precedence() {
    let d = tempfile::tempdir().unwrap();
    let home = d.path().join("home");
    let cwd = d.path().join("project");
    skill(&home.join(".agents/skills"), "user", "description: User");
    skill(&cwd.join(".cursor/skills"), "run", "description: Test");
    skill(&cwd.join(".agents/skills"), "run", "description: Duplicate");
    skill(
        &cwd.join(".claude/skills"),
        "no",
        "description: Ignore\nmetadata:\n  surfaces: [cli]",
    );
    let q = QueryOptions::new(&cwd).env("HOME", home.display().to_string());
    let r = create_cursor_runtime(CursorRuntimeOptions::host(|| {
        panic!("skill discovery should be file-only")
    }))
    .skills(&Installation::bundled(), &q)
    .await
    .unwrap();
    assert_eq!(r.items().len(), 2);
    assert_eq!(r.items()[0].scope, Some(SkillScope::User));
    assert_eq!(r.items()[1].description.as_deref(), Some("Test"))
}
