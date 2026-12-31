#![cfg(unix)]
mod common;
use oar::*;
use serde_json::{Value, json};
use std::{fs, sync::Mutex, time::Duration};
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;
#[derive(Default)]
struct Ui {
    answers: Mutex<Vec<String>>,
    prompts: Mutex<Vec<ProviderLoginPrompt>>,
    events: Mutex<Vec<ProviderLoginEvent>>,
    cancel_on_event: bool,
    signal: CancellationToken,
}
impl Ui {
    fn new(answers: &[&str]) -> Self {
        Self {
            answers: Mutex::new(answers.iter().rev().map(|s| s.to_string()).collect()),
            ..Default::default()
        }
    }
}
#[async_trait::async_trait]
impl ProviderLoginInteraction for Ui {
    fn signal(&self) -> Option<CancellationToken> {
        Some(self.signal.clone())
    }
    async fn on_event(&self, event: ProviderLoginEvent) -> Result<()> {
        self.events.lock().unwrap().push(event);
        if self.cancel_on_event {
            self.signal.cancel()
        }
        Ok(())
    }
    async fn prompt(&self, p: ProviderLoginPrompt) -> Result<String> {
        self.prompts.lock().unwrap().push(p);
        self.answers
            .lock()
            .unwrap()
            .pop()
            .ok_or_else(|| Error::invalid("unexpected prompt"))
    }
}
fn new_server(mut source: Value) -> (TempDir, Installation, OpencodeProviderAuthOptions) {
    let d = tempfile::tempdir().unwrap();
    let ins = common::fixture(d.path(), "fake-opencode-serve.mjs", "state.json", "2.2.7");
    source["integrations"] = json!([
        {"id":"demo","name":"Demo","methods":[{"type":"key"},{"type":"oauth","label":"Browser","id":"web"},{"type":"env","names":["DEMO_KEY"]}],"connections":[{"type":"credential","method":"key","id":"prior"},{"type":"env","name":"DEMO_KEY"}]},
        {"id":"env","name":"Ambient","methods":[{"type":"env","names":["EXTERNAL_KEY"]}],"connections":[{"type":"env","name":"EXTERNAL_KEY"}]},
        {"id":"other","methods":[{"type":"key","form":[
            {"key":"region","type":"select","options":[{"value":"us"},{"value":"eu","label":"Europe"}],"required":true},
            {"key":"enabled","type":"boolean","required":true,"when":[{"key":"region","value":"eu"}]},
            {"key":"port","type":"integer","required":true,"default":9999},
            {"key":"absent","type":"text","required":true,"when":[{"key":"region","value":"us"}]}
        ]}],"connections":[]}
    ]);
    fs::write(d.path().join("state.json"), source.to_string()).unwrap();
    let query = QueryOptions::default()
        .env("HOME", d.path().to_str().unwrap())
        .timeout(Duration::from_secs(8));
    (
        d,
        ins,
        OpencodeProviderAuthOptions {
            query,
            status_poll: Duration::from_millis(10),
            ..Default::default()
        },
    )
}
fn state(d: &TempDir) -> Value {
    serde_json::from_slice(&fs::read(d.path().join("state.json")).unwrap()).unwrap()
}
#[tokio::test]
async fn opencode_scoped_credential_replacements_and_ambient_sources() {
    let (d, i, o) = new_server(json!({}));
    let facade = create_opencode_provider_auth(&i, &o).await.unwrap();
    let providers = facade.login_providers();
    assert_eq!(providers.len(), 3);
    assert!(matches!(
        providers[0].methods.first(),
        Some(LoginProviderMethod::Oauth { .. })
    ));
    assert_eq!(facade.list_providers(false).await.unwrap().len(), 1);
    assert!(!facade.status("unknown").await.unwrap().configured);
    assert_eq!(
        facade.status("env").await.unwrap().label.as_deref(),
        Some("EXTERNAL_KEY")
    );
    assert!(facade.set_api_key("env", "should-not-send").await.is_err());
    facade.set_api_key("demo", "synthetic-key").await.unwrap();
    let s = state(&d);
    assert_eq!(s["env"]["modelsFetch"], "1");
    assert_eq!(s["storedKeys"][0]["key"], "synthetic-key");
    assert_eq!(
        s["integrations"][0]["connections"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(!s.to_string().contains("should-not-send"));
    facade.logout("demo").await.unwrap();
    assert_eq!(
        facade.status("demo").await.unwrap().label.as_deref(),
        Some("DEMO_KEY")
    );
    assert!(facade.list_providers(true).await.unwrap().is_empty());
    facade.close().await.unwrap();
}
#[tokio::test]
async fn opencode_key_forms_use_native_types_and_conditional_fields() {
    let (d, i, o) = new_server(json!({"unreadyReads":0}));
    let facade = create_opencode_provider_auth(&i, &o).await.unwrap();
    assert!(
        facade
            .set_api_key("other", "should-not-send")
            .await
            .is_err()
    );
    let ui = Ui::new(&["synthetic-key", "eu", "true", ""]);
    let status = facade
        .login(
            "other",
            ProviderLoginMethod::ApiKey,
            &ui,
            &Default::default(),
        )
        .await
        .unwrap();
    assert!(status.configured);
    assert!(matches!(
        ui.prompts.lock().unwrap()[0],
        ProviderLoginPrompt::Secret { .. }
    ));
    assert_eq!(
        state(&d)["storedKeys"],
        json!([{"integrationID":"other","key":"synthetic-key","answer":{"region":"eu","enabled":true,"port":9999}}])
    );
    facade.close().await.unwrap();
}
#[tokio::test]
async fn opencode_oauth_code_and_device_flow() {
    for code in [true, false] {
        let plan = if code {
            json!({"url":"https://example.invalid/auth","mode":"code","code":"abcde"})
        } else {
            json!({"url":"https://example.invalid/auth","instructions":"Enter code: TEST-CODE","outcome":"complete"})
        };
        let (d, i, o) = new_server(json!({"unreadyReads":0,"oauth":{"demo":plan}}));
        let facade = create_opencode_provider_auth(&i, &o).await.unwrap();
        let ui = Ui::new(&[" abcde "]);
        let status = facade
            .login("demo", ProviderLoginMethod::Oauth, &ui, &Default::default())
            .await
            .unwrap();
        assert_eq!(status.method, Some(ProviderLoginMethod::Oauth));
        if code {
            assert!(matches!(
                ui.prompts.lock().unwrap()[0],
                ProviderLoginPrompt::ManualCode { .. }
            ));
        } else {
            assert!(matches!(
                ui.events.lock().unwrap()[0],
                ProviderLoginEvent::DeviceCode {
                    expires_in_seconds: Some(600),
                    ..
                }
            ));
        }
        assert_eq!(state(&d)["cancelled"], json!([]));
        facade.close().await.unwrap();
    }
}
#[tokio::test]
async fn opencode_failure_cancels_attempt_and_preserves_original_key() {
    for outcome in ["expired", "loopback", "cancel", "failed"] {
        let url = if outcome == "loopback" {
            "https://demo.invalid/?redirect_uri=http%3A%2F%2Flocalhost%3A2345"
        } else {
            "https://demo.invalid"
        };
        let (d, i, mut o) = new_server(
            json!({"unreadyReads":0,"oauth":{"demo":{"url":url,"outcome":outcome,"message":"sensitive-detail"}}}),
        );
        o.loopback = LoopbackPolicy::Refuse;
        let facade = create_opencode_provider_auth(&i, &o).await.unwrap();
        let ui = Ui {
            cancel_on_event: outcome == "cancel",
            ..Default::default()
        };
        let err = facade
            .login("demo", ProviderLoginMethod::Oauth, &ui, &Default::default())
            .await
            .unwrap_err();
        assert!(!err.to_string().contains("sensitive-detail"));
        if outcome == "loopback" {
            assert!(ui.events.lock().unwrap().is_empty())
        }
        if outcome == "cancel" {
            assert!(matches!(err, Error::Cancelled))
        }
        assert_eq!(state(&d)["cancelled"], json!(["con_1"]));
        assert_eq!(
            facade.status("demo").await.unwrap().method,
            Some(ProviderLoginMethod::ApiKey)
        );
        facade.close().await.unwrap();
    }
}
#[tokio::test]
async fn opencode_errors_do_not_echo_credentials() {
    let (_d, i, o) = new_server(json!({"rejectKey":true,"unreadyReads":0}));
    let facade = create_opencode_provider_auth(&i, &o).await.unwrap();
    let err = facade.set_api_key("demo", "test-secret").await.unwrap_err();
    assert!(!err.to_string().contains("test-secret"));
    facade.close().await.unwrap();
}
#[tokio::test]
async fn qwen_uses_acp_and_redacts_credential_fields() {
    let d = tempfile::tempdir().unwrap();
    fs::write(d.path().join("mock.cjs"),r#"
const rl = require('node:readline').createInterface({input:process.stdin});
if (process.argv[2] !== '--acp') process.exit(3);
rl.on('line', line => {
  const {id,method,params:p}=JSON.parse(line);
  const send=x=>console.log(JSON.stringify({jsonrpc:"2.0",id,...x}));
  send({id: 55,result:"unrelated"});
  if(method==="initialize")return send({result:{protocolVersion:1}});
  if(method==="qwen/providers/list")return send({result:{providers:[{id:"demo",label:"Demo",protocol:"openai",existingConfig:{apiKey:"do-not-show",model:"test"}}]}});
  if(method==="qwen/providers/connect" && p.wireApi==="responses" && p.scope==="user")return send({result:{success:true,providerId:p.providerId,providerLabel:p.apiKey,modelId:p.modelIds[0],authType:"openai"}});
  send({error:{code:-32602,message:p.apiKey}});
});
"#).unwrap();
    let i = Installation::executable(
        common::executable(d.path(), "qwen", "exec node mock.cjs \"$@\""),
        None,
    );
    let q = QueryOptions::new(d.path()).env("HOME", d.path().to_str().unwrap());
    let auth = create_qwen_provider_auth(&i, &q).await.unwrap();
    let providers = auth.list_providers().await.unwrap();
    assert_eq!(providers[0].id, "demo");
    assert!(!format!("{providers:?}").contains("do-not-show"));
    let mut params = QwenProviderConnectOptions {
        provider_id: "demo".into(),
        api_key: Some("example-key-0000".into()),
        scope: Some(QwenConfigScope::User),
        wire_api: Some(QwenWireApi::Responses),
        model_ids: Some(vec!["test-model".into()]),
        ..Default::default()
    };
    let status = auth.connect(&params).await.unwrap();
    assert_eq!(status.model_id.as_deref(), Some("test-model"));
    assert!(!format!("{status:?}").contains("example-key"));
    params.wire_api = None;
    let err = auth.connect(&params).await.unwrap_err();
    assert!(!format!("{err:?}").contains("example-key"));
    assert!(err.to_string().contains("-32602"));
}

#[tokio::test]
async fn opencode_pending_login_does_not_block_status_or_explicit_close() {
    struct Waiting(tokio::sync::Notify);
    #[async_trait::async_trait]
    impl ProviderLoginInteraction for Waiting {
        async fn on_event(&self, _: ProviderLoginEvent) -> Result<()> {
            Ok(())
        }
        async fn prompt(&self, _: ProviderLoginPrompt) -> Result<String> {
            self.0.notify_one();
            std::future::pending().await
        }
    }
    let (_d, i, o) = new_server(json!({"unreadyReads":0}));
    let facade = create_opencode_provider_auth(&i, &o).await.unwrap();
    let ui = Waiting(tokio::sync::Notify::new());
    let params = ProviderLoginOptions::default();
    let login = facade.login("demo", ProviderLoginMethod::ApiKey, &ui, &params);
    let inspect = async {
        ui.0.notified().await;
        assert!(facade.status("demo").await.unwrap().configured);
        facade.close().await.unwrap();
    };
    let (result, _) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(login, inspect)
    })
    .await
    .unwrap();
    assert!(matches!(
        result,
        Err(Error::OpencodeProviderAuth(OpencodeProviderAuthError {
            kind: OpencodeProviderAuthErrorKind::ServerFailed,
            ..
        }))
    ));
    assert!(facade.status("demo").await.unwrap().configured);
    facade.close().await.unwrap();
}
#[tokio::test]
async fn opencode_auth_diagnostics_distinguish_server_and_provider_errors() {
    use OpencodeProviderAuthErrorKind as K;
    for (source, expected) in [
        (json!({"ignorePassword":true}), K::AuthenticationFailed),
        (json!({"startup":"crash"}), K::StartupFailed),
    ] {
        let (_d, i, o) = new_server(source);
        let error = create_opencode_provider_auth(&i, &o).await.err().unwrap();
        let Error::OpencodeProviderAuth(e) = error else {
            panic!("missing provider error")
        };
        assert_eq!(e.kind, expected);
        if expected == K::AuthenticationFailed {
            assert_eq!(e.status, Some(401))
        }
    }
    let (_d, i, o) = new_server(json!({"unreadyReads":0}));
    let auth = create_opencode_provider_auth(&i, &o).await.unwrap();
    for (id, expected) in [
        ("missing", K::UnknownProvider),
        ("env", K::MethodUnavailable),
    ] {
        let err = auth
            .set_api_key(id, "local-fixture-only")
            .await
            .unwrap_err();
        assert!(matches!(err,Error::OpencodeProviderAuth(e)if e.kind==expected));
    }
    auth.close().await.unwrap();
}
#[tokio::test]
async fn qwen_typed_errors_only_contain_method_kind_and_code() {
    use QwenProviderAuthErrorKind as K;
    for (script, kind) in [
        ("exit 2", K::ProcessExited),
        (
            "while read -r line; do echo '{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32700,\"message\":\"private\"}}'; done",
            K::Native,
        ),
        (
            "while read -r line; do echo '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}'; echo '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{}}'; done",
            K::InvalidResponse,
        ),
        ("sleep 3", K::Timeout),
    ] {
        let d = tempfile::tempdir().unwrap();
        let i = Installation::executable(common::executable(d.path(), "qwen", script), None);
        let q = QueryOptions::new(d.path()).timeout(Duration::from_millis(600));
        let auth = create_qwen_provider_auth(&i, &q).await.unwrap();
        let error = auth.list_providers().await.unwrap_err();
        assert!(!error.to_string().contains("private"));
        let Error::QwenProviderAuth(e) = error else {
            panic!("missing provider error")
        };
        assert_eq!(e.kind, kind);
        assert_eq!(e.method, "qwen/providers/list");
    }
}
