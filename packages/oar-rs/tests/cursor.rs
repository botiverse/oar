use oar::{runtimes::cursor::*, *};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::sync::mpsc::UnboundedSender;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Host {
    hold: Mutex<Option<(String, CancellationToken)>>,
    closed: AtomicBool,
}
#[async_trait::async_trait]
impl CursorSdk for Host {
    fn features(&self) -> Value {
        json!({"auth":true,"store":true,"logout":true,"summarize":true})
    }
    async fn call(
        &self,
        method: &str,
        args: Value,
        output: Option<UnboundedSender<Value>>,
    ) -> Result<Value> {
        Ok(match method {
            "models" => {
                json!([{"id":"composer-2.5","parameters":[{"id":"reasoning_effort","values":[{"value":"high"}]}]}])
            }
            "listRuns" => json!({"items":[{"createdAt":1,"model":{"id":"composer-2.5"}}]}),
            "open" => {
                json!({"agentId":args[0].as_str().unwrap_or("agent-1"),"summarize":"native-value","unknown":[1,2],"model":args[1]["model"]})
            }
            "send" => {
                let key = args[0].as_str().unwrap();
                if args[1] == "hold" {
                    *self.hold.lock().unwrap() = Some((key.into(), CancellationToken::new()));
                } else if let Some(text) = args[1].as_str() {
                    let events = output.unwrap();
                    events
                        .send(json!({"type":"text-delta","text":text.trim_start_matches("echo:")}))
                        .unwrap();
                    events.send(json!({"type":"turn-ended","usage":{"inputTokens":10,"outputTokens":4,"cacheReadTokens":5}})).unwrap();
                }
                json!({"runId":key,"steer":true})
            }
            "wait" => {
                let hold = self.hold.lock().unwrap().clone();
                if let Some((key, cancel)) = hold
                    && key == args[0]
                {
                    cancel.cancelled().await;
                    json!({"status":"cancelled"})
                } else {
                    json!({"status":"finished"})
                }
            }
            "steer" => json!({"outcome":"queued"}),
            "cancel" => {
                if let Some((key, token)) = self.hold.lock().unwrap().as_ref()
                    && args[0] == *key
                {
                    token.cancel();
                }
                Value::Null
            }
            "stream" | "release" => Value::Null,
            "close" => {
                self.closed.store(true, Ordering::Relaxed);
                Value::Null
            }
            _ => panic!("unexpected method {method}"),
        })
    }
}
fn runtime(host: Arc<Host>) -> Runtime {
    create_cursor_runtime(CursorRuntimeOptions::host(move || Ok(host.clone())))
}
#[test]
fn projection_and_variants() {
    let models = json!([{"id":"composer","aliases":["test"],"parameters":[{"id":"reasoning_effort","values":[{"value":"high"}]},{"id":"fast","values":[{"value":"true"},{"value":"false"}]}],"variants":[{"isDefault":true,"params":[{"id":"style","value":"x"},{"id":"fast","value":"true"}]}]}]);
    let listed = project_cursor_models(models.as_array().unwrap());
    assert_eq!(listed[0].default_service_tier.as_deref(), Some("fast"));
    let mut options = SessionOptions::default().model("test").effort("high");
    options.service_tier = Some("default".into());
    let selection = cursor_selection(&options, None, models.as_array().unwrap()).unwrap();
    assert_eq!(
        selection,
        json!({"id":"composer","params":[{"id":"style","value":"x"},{"id":"reasoning_effort","value":"high"},{"id":"fast","value":"false"}]})
    );
    let mut projection = CursorProjection::default();
    let (at,body)=projection.delta(json!({"type":"tool-call-delta","callId":"outer","taskUpdate":{"type":"tool-call-completed","callId":"a","toolCall":{"type":"shell","result":{"status":"success","value":{"signal":"SIGTERM","stdout":"some"}}}}}));
    assert_eq!(at.agent_path, ["outer"]);
    assert!(matches!(
        body.events[0],
        EventBody::ToolCallEnded {
            exit_code: Some(None),
            ..
        }
    ));
}
#[tokio::test]
async fn cursor_host_controls_without_a_worker() {
    let d = tempfile::tempdir().unwrap();
    let host = Arc::new(Host::default());
    let r = runtime(host.clone());
    let o = SessionOptions::new(d.path())
        .model("composer-2.5")
        .effort("high");
    let s = r.open(o).await.unwrap();
    assert_eq!(s.effort().value.as_deref(), Some("high"));
    assert!(s.features().compact);
    assert!(s.records().iter().any(|r| matches!(&r.record,Record::Frame{body}
        if body.ty=="cursor/agent_opened" && body.native["summarize"]=="native-value" && body.native["unknown"] == json!([1,2]))));
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), s.prompt_and_wait("echo:hello"))
            .await
            .unwrap()
            .unwrap()
            .text(),
        "hello"
    );
    assert_eq!(s.usage().value.total.unwrap().cache_read, Some(5));
    assert_eq!(s.placement(), Some(SessionPlacement::InProcess));
    let p = s.prompt("hold").await.unwrap();
    p.ensure_accepted().unwrap();
    s.steer("native-queued-with-run")
        .await
        .unwrap()
        .ensure_accepted()
        .unwrap();
    s.steer("extra").await.unwrap().ensure_accepted().unwrap();
    let q = s.queue("echo:follow").await.unwrap();
    s.abort().await.unwrap().ensure_accepted().unwrap();
    let wait = Duration::from_secs(10);
    assert_eq!(
        tokio::time::timeout(wait, s.await_turn_end(p.seq, p.input_id()))
            .await
            .unwrap()
            .unwrap(),
        TurnEnd::Outcome(TurnOutcome::Aborted)
    );
    assert_eq!(
        tokio::time::timeout(wait, s.await_turn_end(q.seq, q.input_id()))
            .await
            .unwrap()
            .unwrap(),
        TurnEnd::Outcome(TurnOutcome::completed())
    );
    let c = tokio::time::timeout(wait, s.compact(Default::default()))
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(c, CompactionOutcome::Unconfirmed { .. }), "{c:?}");
    s.dispose().await.unwrap();
    assert!(host.closed.load(Ordering::Relaxed))
}
#[tokio::test]
async fn cursor_resume_and_refusal() {
    let d = tempfile::tempdir().unwrap();
    let r = runtime(Arc::new(Host::default()));
    let opts = SessionOptions::new(d.path()).resume("session-123");
    let s = r
        .session(&Installation::bundled(), opts.clone())
        .await
        .unwrap();
    assert_eq!(s.model().value.as_deref(), Some("composer-2.5"));
    s.dispose().await.unwrap();
    assert!(matches!(
        r.session(&Installation::bundled(), opts.env("HOME", "ignored")).await,
        Err(Error::UnsupportedOption{option,..}) if option == "env"
    ));
}
