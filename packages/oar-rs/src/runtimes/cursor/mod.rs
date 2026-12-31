//! Cursor protocol adapter for an application-supplied, in-process handle.
use super::*;
use crate::EventBody as E;
use parking_lot::Mutex;
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{
    sync::{mpsc, watch},
    time::timeout,
};
use tokio_util::sync::CancellationToken;
mod model;
mod projection;
mod sdk;
mod session;
pub use model::{cursor_selection, project_cursor_models};
pub use projection::*;
pub use sdk::*;
pub fn create_cursor_runtime(o: CursorRuntimeOptions) -> Runtime {
    let info = catalog().runtimes["cursor"].clone();
    Runtime::custom(info, o)
}
fn status(v: &Value) -> Value {
    let source = "Cursor.auth.status";
    match key(v, "status") {
        "logged-out" => json!({"kind":"logged_out","source":source}),
        "logged-in" => {
            let mut account = json!({"credential":"api_key","metering":"plan"});
            set(&mut account, "email", first_string(v, &["email"]));
            if let Some(t) = v["apiKeyExpiresAtMs"]
                .as_i64()
                .and_then(chrono::DateTime::from_timestamp_millis)
            {
                account["expiresAt"] = json!(t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
            }
            json!({"kind":"logged_in","account":account,"source":source})
        }
        _ => {
            json!({"kind":"unknown","source":source,"detail":"Cursor returned an unknown login state"})
        }
    }
}
async fn login(
    sdk: &dyn CursorSdk,
    query: &QueryOptions,
    tx: mpsc::UnboundedSender<Value>,
) -> Result<Value> {
    let key = new_id();
    let (events, mut rx) = mpsc::unbounded_channel();
    let call = sdk.call("login", json!([key]), Some(events));
    tokio::pin!(call);
    let cancel = query.signal.clone().unwrap_or_default();
    let timer = tokio::time::sleep(query.timeout.unwrap_or(Duration::from_secs(300)));
    tokio::pin!(timer);
    let mut saving = false;
    loop {
        tokio::select! {
            biased;
            _=cancel.cancelled(),if !saving=>{let _=sdk.call("abortLogin",json!([]),None).await;return Ok(json!({"kind":"cancelled"}))}
            _=&mut timer,if !saving=>{let _=sdk.call("abortLogin",json!([]),None).await;return Ok(json!({"kind":"failed","reason":"timeout"}))}
            Some(v)=rx.recv()=>{
                if let Some(url)=text(&v,"url"){let _=tx.send(json!({"kind":"url","url":url}));}
                if v["save"]==true{saving=true;sdk.call("commit",json!([]),None).await?;}
            }
            res=&mut call=>{res?;break}
        }
    }
    let state = status(
        &sdk.call("status", json!([]), None)
            .await
            .unwrap_or_default(),
    );
    Ok(match key_of(&state) {
        "logged_out" => json!({"kind":"failed","reason":"not_logged_in"}),
        "logged_in" => json!({"kind":"logged_in","account":state["account"]}),
        _ => json!({"kind":"logged_in"}),
    })
}
fn key_of(v: &Value) -> &str {
    key(v, "kind")
}
#[async_trait::async_trait]
impl RuntimeBackend for CursorRuntimeOptions {
    fn auth_status_local_only(&self) -> bool {
        true
    }
    async fn installation(&self, o: &ProbeOptions) -> Result<Installation> {
        if !o.env.is_empty() {
            return Err(Error::unsupported(
                "env",
                "in-process Cursor uses the host environment",
            ));
        }
        Ok(Installation::bundled())
    }
    async fn list_models(&self, _: &Installation, o: &SessionOptions) -> Result<Vec<Value>> {
        let (sdk, redactor) = self.access(o)?;
        let result = sdk.call("models", json!([]), None).await;
        sdk.shutdown().await?;
        let mut raw = result?;
        redactor.value(&mut raw);
        Ok(project_cursor_models(list(&raw))
            .into_iter()
            .map(|v| json!(v))
            .collect())
    }
    async fn operation(
        &self,
        method: &str,
        o: &QueryOptions,
        _: Value,
        tx: mpsc::UnboundedSender<Value>,
    ) -> Result<Value> {
        if self.api_key(&o.env).is_some() && method == "authStatus" {
            return Ok(
                json!({"kind":"unknown","configured":["environment: CURSOR_API_KEY"],"source":"Cursor.auth.status","detail":"Cursor SDK uses an environment key that status cannot verify"}),
            );
        }
        let (sdk, redactor) = self.access(&o.session())?;
        let features = sdk.features();
        let result = match method {
            "authStatus" => sdk
                .call("status", json!([]), None)
                .await
                .map(|v| status(&v)),
            "logout" if features["logout"] == true => sdk
                .call("logout", json!([]), None)
                .await
                .map(|_| json!({"kind":"logged_out"})),
            "login" if features["auth"] == true && features["store"] == true => {
                login(sdk.as_ref(), o, tx).await
            }
            "login" | "logout" => Ok(
                json!({"kind":"unsupported","reason":"version_unsupported","detail":"SDK lacks Cursor authentication support"}),
            ),
            _ => Err(Error::unsupported(method, "unknown Cursor operation")),
        };
        sdk.shutdown().await?;
        result.map(|mut v| {
            redactor.value(&mut v);
            v
        })
    }
    async fn session(
        &self,
        i: &Installation,
        o: SessionOptions,
        p: PlacementRequest,
    ) -> Result<Session> {
        if !matches!(
            i,
            Installation::Available {
                via: InstallationVia::Bundled,
                ..
            }
        ) {
            return Err(Error::Unavailable("Cursor requires a bundled SDK".into()));
        }
        if p != PlacementRequest::Auto {
            return Err(Error::unsupported(
                "placement",
                "Cursor does not support this session placement",
            ));
        }
        catalog().runtimes["cursor"].capabilities.validate(&o)?;
        let (sdk, redactor) = self.access(&o)?;
        let result = async {
            let options = model::options(sdk.as_ref(), &o).await?;
            let agent = sdk.call("open", json!([o.resume, options]), None).await?;
            let id = first_string(&agent, &["agentId"])
                .ok_or_else(|| Error::protocol("Cursor returned no agentId"))?;
            let k = SessionKernel::build(id, redactor, o.retained_bytes);
            k.opened(p, SessionPlacement::InProcess)?;
            Ok((agent, k))
        }
        .await;
        let (agent, k) = match result {
            Ok(v) => v,
            Err(err) => {
                let _ = sdk.shutdown().await;
                return Err(err);
            }
        };
        // Host capabilities travel out of band. Preserve the complete native
        // open response, including the legacy per-agent capability hint.
        let compact = sdk.features()["summarize"]
            .as_bool()
            .unwrap_or(agent["summarize"] == true);
        let events = selection_events(&agent["model"]);
        k.frame(FrameBody::new("cursor/agent_opened", agent, events));
        Ok(session::start(k, sdk, compact, o.resume.is_some()))
    }
}
