#![cfg(unix)]
mod common;
use oar::*;
use std::{
    fs,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Interaction {
    callback: Option<String>,
    events: Mutex<Vec<ProviderLoginEvent>>,
    prompts: Mutex<Vec<ProviderLoginPrompt>>,
    signal: CancellationToken,
    cancelled: Arc<AtomicBool>,
    stop: bool,
    prompt_ready: Option<std::path::PathBuf>,
}
struct OnDrop(Arc<AtomicBool>);
impl Drop for OnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst)
    }
}
#[async_trait::async_trait]
impl ProviderLoginInteraction for Interaction {
    fn signal(&self) -> Option<CancellationToken> {
        Some(self.signal.clone())
    }
    async fn on_event(&self, event: ProviderLoginEvent) -> Result<()> {
        self.events.lock().unwrap().push(event);
        Ok(())
    }
    async fn prompt(&self, p: ProviderLoginPrompt) -> Result<String> {
        self.prompts.lock().unwrap().push(p);
        if let Some(callback) = &self.callback {
            return Ok(callback.clone());
        }
        let _drop = OnDrop(self.cancelled.clone());
        if let Some(path) = &self.prompt_ready {
            fs::write(path, b"ready").unwrap()
        }
        if self.stop {
            self.signal.cancel()
        }
        std::future::pending().await
    }
}
const CALLBACK: &str = "http://127.0.0.1:45678/oauth2callback?code=dummy-123&state=test123";
fn cli(mode: &str) -> (tempfile::TempDir, PiCliProviderAuth) {
    let d = tempfile::tempdir().unwrap();
    let command = common::executable(d.path(), "Pi 'demo'", r#"exec node fixture.cjs "$@""#);
    fs::write(d.path().join("fixture.cjs"),r#"
const f=require("node:fs");
const mode=process.env.MODE, provider="google-ai-ultra";
if(f.realpathSync(process.env.PI_CODING_AGENT_DIR)!==__dirname)process.exit(3);
const file=__dirname+"/saved";
const op=process.argv.slice(2).join(" ");
if(op==="auth check --provider google-ai-ultra --json --no-refresh"){
  if(f.existsSync(file))console.log(JSON.stringify({provider,status:"ready",authType:"oauth"}));
  else {console.log(JSON.stringify({provider,status:"not_ready",reason:"credentials_not_configured"}));process.exitCode=1}
}else if(op==="auth logout google-ai-ultra"){f.unlinkSync(file)}
else if(op==="auth login google-ai-ultra --no-browser" && process.stdin.isTTY){
  const redirect="http://127.0.0.1:45678/oauth2callback";
  const url="https://accounts.google.com/o/oauth2/v2/auth?state=test123&redirect_uri="+encodeURIComponent(redirect);
  const notice="Requests on the Google AI Ultra plan follow Google's terms.\n  Unpaid Services terms: https://ai.google.dev/gemini-api/terms#unpaid-services";
  const challenge="Open this URL to sign in:\n  "+url+"\n"+notice+"\n\x1b[1G\x1b[0JContinue with Google in your browser: ("+redirect+"): ";
  process.stdout.write(challenge.slice(0,60));
  setTimeout(()=>{
    process.stdout.write(challenge.slice(60));
    const done=()=>{
      if(mode!=="unsaved") f.writeFileSync(file,"yes");
      console.log("\nGoogle AI Ultra plan connected. Credentials saved to "+file);
    };
    if(mode==="local"){
      const wait=setInterval(()=>{
        if(!f.existsSync(__dirname+"/prompt-open"))return;
        clearInterval(wait);
        console.log("\nFinishing sign-in...");setTimeout(done,5);
      },10);
    }else if(mode==="already-finished"){console.log("\nFinishing sign-in...");done()}
    else process.stdin.once("data",data=>{
      process.stdin.pause(); console.error(data.toString());
      if(mode==="failed"||data.toString().trim()!==redirect+"?code=dummy-123&state=test123")process.exit(1);
      done();
    });
  },10);
}else process.exit(2);
"#).unwrap();
    let i = Installation::executable(command, Some("1.9.0".into()));
    let p = d.path().to_str().unwrap();
    let q = QueryOptions::new(p)
        .env("HOME", p)
        .env("OAR_PI_AGENT_DIR", p)
        .env("PI_CODING_AGENT_DIR", "wrong")
        .env("MODE", mode)
        .timeout(Duration::from_secs(12));
    let auth = create_pi_cli_provider_auth(&i, &q);
    (d, auth)
}
#[tokio::test]
async fn pi_official_cli_version_and_method_gate() {
    for version in ["1.8.9", "1.9.0-beta.1", "", "01.10.0", "1.10.2+build"] {
        let auth = create_pi_cli_provider_auth(
            &Installation::executable("missing", Some(version.into())),
            &Default::default(),
        );
        assert!(auth.login_providers().is_empty());
        assert!(auth.status(PI_ULTRA_PROVIDER).await.is_err());
    }
    let (_d, auth) = cli("remote");
    assert_eq!(auth.login_providers()[0].provider_id, PI_ULTRA_PROVIDER);
    assert!(auth.status("other").await.is_err());
    assert!(
        auth.login(
            PI_ULTRA_PROVIDER,
            ProviderLoginMethod::ApiKey,
            &Interaction::default()
        )
        .await
        .is_err()
    );
}
#[tokio::test]
async fn pi_terminal_remote_sign_in_status_and_logout() {
    let (_d, auth) = cli("remote");
    assert!(!auth.status(PI_ULTRA_PROVIDER).await.unwrap().configured);
    let ui = Interaction {
        callback: Some(CALLBACK.into()),
        ..Default::default()
    };
    let status = auth
        .login(PI_ULTRA_PROVIDER, ProviderLoginMethod::Oauth, &ui)
        .await
        .unwrap();
    assert_eq!(status.subscription, Some(true));
    assert!(matches!(
        ui.prompts.lock().unwrap()[0],
        ProviderLoginPrompt::ManualCode { .. }
    ));
    assert_eq!(ui.events.lock().unwrap().len(), 2);
    auth.logout(PI_ULTRA_PROVIDER).await.unwrap();
    assert!(!auth.status(PI_ULTRA_PROVIDER).await.unwrap().configured);
}
#[tokio::test]
async fn pi_terminal_cancels_pending_prompt_on_local_callback_or_user_cancel() {
    for stop in [false, true] {
        let (d, auth) = cli(if stop { "remote" } else { "local" });
        // A PTY may coalesce output into a single read under load. Make the
        // local callback wait for a live prompt before testing cancellation.
        let ui = Interaction {
            stop,
            prompt_ready: Some(d.path().join("prompt-open")),
            ..Default::default()
        };
        let result = auth
            .login(PI_ULTRA_PROVIDER, ProviderLoginMethod::Oauth, &ui)
            .await;
        if stop {
            assert!(matches!(result, Err(Error::Cancelled)))
        } else {
            assert!(result.unwrap().configured)
        }
        assert!(ui.cancelled.load(Ordering::SeqCst));
    }
}
#[tokio::test]
async fn pi_local_login_can_already_be_done_when_the_first_chunk_arrives() {
    let (_d, auth) = cli("already-finished");
    let ui = Interaction::default();
    let result = auth
        .login(PI_ULTRA_PROVIDER, ProviderLoginMethod::Oauth, &ui)
        .await
        .unwrap();
    assert!(result.configured);
    if !ui.prompts.lock().unwrap().is_empty() {
        assert!(ui.cancelled.load(Ordering::SeqCst))
    }
}
#[tokio::test]
async fn pi_terminal_rejects_invalid_redirect_and_checks_saved_status() {
    for (mode, callback) in [
        ("remote", CALLBACK.replace("test123", "mismatch")),
        ("remote", CALLBACK.replace("45678", "1")),
        ("remote", format!("{CALLBACK}&error=access_denied")),
        ("remote", format!("{CALLBACK}\n")),
        ("unsaved", CALLBACK.into()),
        ("failed", CALLBACK.into()),
    ] {
        let (d, auth) = cli(mode);
        let ui = Interaction {
            callback: Some(callback),
            ..Default::default()
        };
        let err = auth
            .login(PI_ULTRA_PROVIDER, ProviderLoginMethod::Oauth, &ui)
            .await
            .unwrap_err();
        assert!(!err.to_string().contains("dummy-123"));
        assert!(!d.path().join("saved").exists());
    }
}
