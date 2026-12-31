use oar::{
    runtimes::durable::{DurableProjection, run_ended, submission_outcome},
    *,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

fn view(run: Value, entry: Value) -> Value {
    json!({"docs":{"pi.agent":{"model":{"provider":"a","modelId":"b"},"thinkingLevel":"high"},"pi.live":{"run":run},"pi.usage":{"models":{"a":{"input":3,"output":1,"cacheRead":2,"cacheWrite":1}},"tools":{}}},"entries":entry})
}
fn change(v: Value) -> Value {
    json!({"kind":"value","value":v,"retired":false,"ops":[]})
}
#[test]
fn durable_deltas_slots_and_replaced_run() {
    let run = json!({"taskId":11,"inputs":[7]});
    let mut v = view(run.clone(), json!([]));
    v["docs"]["pi.live"]["generation"] = json!({"attempt":0,"message":{"content":[{"type":"thinking","thinking":"thought"},{"type":"text","text":"part"}]}});
    v["docs"]["pi.live"]["tools"] =
        json!([{"callId":"call","name":"read","status":"running","arguments":{"path":"foo"}}]);
    let (mut p, f) = DurableProjection::new(v.clone());
    assert!(
        f.events
            .iter()
            .any(|e| matches!(e,EventBody::ToolCallStarted{call_id,..} if call_id=="call"))
    );
    assert!(p.fold(change(v), &[], None, vec![]).events.is_empty());
    let mut next = view(
        json!({"taskId":12,"inputs":[8]}),
        json!([
            {"id":1,"byTaskId":11,"model":[{"role":"assistant","content":[{"type":"thinking","thinking":"thought"},{"type":"text","text":"partial"}]}]},
            {"id":2,"model":[{"role":"toolResult","toolCallId":"call","content":[{"type":"text","text":"ok"}]}]}
        ]),
    );
    next["docs"]["pi.usage"]["models"]["a"]["input"] = 10.into();
    let mut call = change(next);
    call["retired"] = true.into();
    assert!(run_ended(&p.view, &call));
    let frame = p.fold(call, &[], Some(TurnOutcome::completed()), vec![]);
    assert!(
        matches!(&frame.events[..],[EventBody::Usage{usage}, EventBody::TextDelta{text,..},EventBody::ToolCallEnded{..},EventBody::TurnEnded{..},EventBody::TurnActive{..}] if text=="ial"&&usage.tokens.unwrap().input==7),
        "{frame:?}"
    );
    assert_eq!(
        submission_outcome(&[json!({"status":"unanswered","reason":"aborted"})]),
        Some(TurnOutcome::Aborted)
    )
}
#[derive(Default)]
struct Host {
    updates: Mutex<Option<mpsc::UnboundedSender<Value>>>,
    records: Mutex<HashMap<u64, Value>>,
    detached: CancellationToken,
}
impl Host {
    fn send(&self, v: Value) {
        self.updates
            .lock()
            .as_ref()
            .unwrap()
            .send(change(v))
            .unwrap()
    }
    fn finish(&self, id: u64) {
        self.records.lock().get_mut(&id).unwrap()["status"] = "done".into();
        self.send(view(Value::Null,json!([{"id":100,"byTaskId":2,"model":[{"role":"assistant","content":[{"type":"text","text":"done"}]}]}])))
    }
}
#[async_trait::async_trait]
impl DurableHarness for Host {
    async fn models(&self) -> Result<Vec<ModelEntry>> {
        Ok(vec![ModelEntry {
            effort_levels: Some(vec!["high".into()]),
            ..ModelEntry::new("a/b")
        }])
    }
    async fn open(&self, id: Option<u64>, change: Value) -> Result<DurableObservation> {
        assert_eq!(change["model"]["provider"], "a");
        let (tx, updates) = mpsc::unbounded_channel();
        self.updates.lock().replace(tx);
        Ok(DurableObservation {
            id: id.unwrap_or(5),
            updates,
            initial: view(Value::Null, json!([])),
            detach: self.detached.clone(),
        })
    }
    fn resume(&self) -> Result<()> {
        Ok(())
    }
    async fn submission_by_request(&self, _: u64, input: &str) -> Result<Option<Value>> {
        Ok(self
            .records
            .lock()
            .values()
            .find(|v| v["requestId"] == input)
            .cloned())
    }
    async fn submission(&self, id: u64) -> Result<Option<Value>> {
        Ok(self.records.lock().get(&id).cloned())
    }
    async fn submit(&self, _: u64, data: Value) -> Result<u64> {
        let mut map = self.records.lock();
        let id = map.len() as u64 + 1;
        let queued = data["whenBusy"] == "followUp";
        map.insert(id,json!({"id":id,"entry":id,"requestId":data["requestId"],"status":if queued{"queued"}else{"running"}}));
        if !queued {
            self.send(view(
                json!({"taskId":2,"inputs":[id]}),
                json!([{"id":id,"model":[{"role":"user","content":data["content"]}]}]),
            ))
        }
        Ok(id)
    }
    async fn withdraw(&self, id: u64) -> Result<String> {
        self.records.lock().remove(&id);
        Ok("aborted".into())
    }
    async fn abort(&self, _: u64) -> Result<()> {
        self.records.lock().insert(
            1,
            json!({"id":1,"entry":1,"status":"unanswered","reason":"aborted"}),
        );
        self.send(view(Value::Null, json!([])));
        Ok(())
    }
}
#[tokio::test]
async fn controlled_by_host() {
    let host = Arc::new(Host::default());
    let r = create_pi_durable_runtime(host.clone());
    let opts = SessionOptions::default().model("a/b").effort("high");
    assert!(r.open(opts.clone().resume("01")).await.is_err());
    let s = r.open(opts).await.unwrap();
    assert_eq!(s.placement(), Some(SessionPlacement::InProcess));
    let mut rx = s.raw_events(None).unwrap();
    let input_id = new_id();
    let p = s.prompt(Input::new("hello").id(&input_id)).await.unwrap();
    p.ensure_accepted().unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(r) = rx.recv().await {
            if r.events()
                .iter()
                .any(|e| matches!(e, EventBody::TurnActive { .. }))
            {
                break;
            }
        }
    })
    .await
    .unwrap();
    s.prompt(Input::new("hello").id(&input_id))
        .await
        .unwrap()
        .ensure_accepted()
        .unwrap();
    assert_eq!(host.records.lock().len(), 1);
    let q = s.queue("other").await.unwrap();
    s.withdraw(q.input_id().unwrap())
        .await
        .unwrap()
        .ensure_accepted()
        .unwrap();
    host.finish(1);
    let end = tokio::time::timeout(
        Duration::from_secs(3),
        s.await_turn_end(p.seq, p.input_id()),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(end, TurnEnd::Outcome(TurnOutcome::completed()));
    let repeated = s
        .prompt_and_wait(Input::new("hello").id(&input_id))
        .await
        .unwrap();
    assert!(repeated.outcome().unwrap().is_completed());
    s.dispose().await.unwrap();
    assert!(host.detached.is_cancelled())
}
