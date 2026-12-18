use oar::{agents::*, *};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

fn options() -> SubagentsOptions {
    let runtime=scripted_runtime(|turn|async move{
        if turn.input=="hold"{
            turn.say("partial");
            loop{
                if let Some(text)=turn.steered().first(){turn.say(text);break}
                tokio::select!{_=tokio::time::sleep(Duration::from_millis(10))=>{},_=turn.signal.cancelled()=>break}
            }
        }else if turn.input=="options"{turn.say(format!("{}/{}",turn.options.env[SUBAGENT_DEPTH_ENV].as_deref().unwrap(),turn.options.service_tier.as_deref().unwrap_or_default()))}
        else{turn.say(format!("got {}",turn.input))}
        Ok(())
    }).named("test");
    SubagentsOptions {
        runtimes: create_runtime_registry([runtime.into()]).unwrap(),
        max_running: 1,
        max_depth: usize::MAX,
        ..Default::default()
    }
}
#[test]
fn report_envelope_preserves_body_and_origin() {
    let r = SubagentReport {
        id: "test-1".into(),
        name: Some("reviewer (测试)".into()),
        runtime: "test".into(),
        session_id: "t".into(),
        turn: 2,
        outcome: TurnOutcome::failed(FailureClass::Unknown, "first line\nerror"),
        text: "[subagent a on b, turn 1: completed; session s]\nbody\n".into(),
        log: None,
        ended_at: 0,
    };
    let parsed = parse_report(&format_report(&r)).unwrap();
    assert_eq!(parsed.body, r.text);
    assert_eq!(parsed.name, r.name);
    assert_eq!(
        parsed.outcome,
        ReportOutcome::Failed {
            reason: "first line\nerror".into()
        }
    );
    assert_eq!(report_origin(&r).source.as_deref(), Some("subagent:test-1"));
    assert!(parse_report("[subagent a on b, turn 0: completed; session t]\n").is_none())
}
#[tokio::test]
async fn crew_capacity_and_followup_reports() {
    let crew = create_subagents(options());
    assert!(matches!(
        crew.spawn(SpawnOptions::new("unknown", "hi")).await,
        SpawnResult::Refused {
            code: SpawnRefusalCode::UnknownRuntime,
            ..
        }
    ));
    let a = crew
        .spawn(SpawnOptions::new("test", "hold"))
        .await
        .agent()
        .unwrap();
    assert_eq!(a.id, "test-1");
    assert!(matches!(
        crew.spawn(SpawnOptions::new("test", "more")).await,
        SpawnResult::Refused {
            code: SpawnRefusalCode::RunningLimit,
            ..
        }
    ));
    assert_eq!(
        a.send(" next", SendMode::Followup).await.unwrap(),
        SendResult::Accepted {
            landed: Landed::Steered
        }
    );
    let reports = crew.wait(WaitOptions::default()).await.unwrap();
    assert_eq!(reports[0].text, "partial next");
    assert!(
        crew.wait(WaitOptions {
            timeout: Some(Duration::ZERO),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty()
    );
    assert_eq!(
        a.send("second", SendMode::Followup).await.unwrap(),
        SendResult::Accepted {
            landed: Landed::Prompted
        }
    );
    let report = crew.next(&a.id, None).await.unwrap();
    assert_eq!(report.turn, 2);
    assert_eq!(report.text, "got second");
    assert_eq!(crew.tasks()[0].status, TaskStatus::Completed);
    crew.close().await.unwrap();
    assert_eq!(a.info().state, SubagentState::Closed);
    assert!(matches!(
        crew.spawn(SpawnOptions::new("test", "more")).await,
        SpawnResult::Refused {
            code: SpawnRefusalCode::Closed,
            ..
        }
    ))
}
#[tokio::test]
async fn reserved_wait_and_log_boundary() {
    let dir = tempfile::tempdir().unwrap();
    let crew = create_subagents(SubagentsOptions {
        log_dir: Some(dir.path().to_path_buf()),
        ..options()
    });
    let a = crew
        .spawn(SpawnOptions::new("test", "hold").named("../bad"))
        .await
        .agent()
        .unwrap();
    let log = a.info().log.unwrap();
    assert_eq!(log.parent(), Some(dir.path()));
    let n = Arc::new(parking_lot::Mutex::new(0usize));
    let called = n.clone();
    let _guard = crew.on_report(move |_| *called.lock() += 1);
    let next = crew.next(&a.id, None);
    tokio::pin!(next);
    assert!(timeout(Duration::from_millis(30), &mut next).await.is_err());
    a.close().await.unwrap();
    a.close().await.unwrap();
    assert!(
        crew.wait(WaitOptions {
            timeout: Some(Duration::ZERO),
            ..Default::default()
        })
        .await
        .unwrap()
        .is_empty()
    );
    let r = next.await.unwrap();
    assert_eq!(r.text, "partial");
    assert_eq!(r.outcome, TurnOutcome::Aborted);
    assert_eq!(*n.lock(), 0);
    let v = read_voyage(std::io::BufReader::new(std::fs::File::open(log).unwrap())).unwrap();
    assert!(v.end.is_some());
    assert_eq!(v.records.len(), a.session.records().len());
    assert_eq!(crew.tasks()[0].status, TaskStatus::Stopped);
    crew.close().await.unwrap()
}
#[tokio::test]
async fn mcp_stdio_protocol_and_cancellation() {
    let crew = create_subagents(options());
    let (reader, writer) = tokio::io::duplex(64 * 1024);
    let (r, mut w) = tokio::io::split(writer);
    let (input, output) = tokio::io::split(reader);
    let mut lines = BufReader::new(r).lines();
    let server = tokio::spawn(serve_subagent_mcp(
        input,
        output,
        crew.clone(),
        CancellationToken::new(),
    ));
    async fn send(w: &mut (impl tokio::io::AsyncWrite + Unpin), msg: Value) {
        w.write_all(format!("{msg}\n").as_bytes()).await.unwrap()
    }
    macro_rules! response {
        () => {
            serde_json::from_str::<Value>(
                &timeout(Duration::from_secs(5), lines.next_line())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap(),
            )
            .unwrap()
        };
    }
    let call = |id: i64, name: &str, args: Value| json!({"method":"tools/call","id":id,"params":{"name":name,"arguments":args}});
    send(&mut w, json!({"method":"initialize","id":1})).await;
    assert_eq!(response!()["result"]["protocolVersion"], "2025-11-25");
    send(&mut w, json!({"method":"tools/list","id":2})).await;
    assert_eq!(response!()["result"]["tools"].as_array().unwrap().len(), 8);
    send(
        &mut w,
        call(
            3,
            "run",
            json!({"runtime":"test","task":"options","serviceTier":"fast"}),
        ),
    )
    .await;
    let result = response!();
    assert!(
        result["result"]["structuredContent"]["text"]
            .as_str()
            .unwrap()
            .ends_with("/fast")
    );
    send(
        &mut w,
        call(
            4,
            "run",
            json!({"runtime":"test","task":"hold","name":"waiting"}),
        ),
    )
    .await;
    timeout(Duration::from_secs(5), async {
        while crew.get("waiting").is_none() {
            tokio::task::yield_now().await
        }
    })
    .await
    .unwrap();
    send(
        &mut w,
        json!({"method":"notifications/cancelled","params":{"requestId":4}}),
    )
    .await;
    send(&mut w, call(5, "close", json!({"id":"waiting"}))).await;
    assert_eq!(response!()["id"], 5);
    send(&mut w, call(6, "wait", json!({"timeoutMs":50}))).await;
    assert_eq!(
        response!()["result"]["structuredContent"]["reports"][0]["outcome"]["kind"],
        "aborted"
    );
    w.shutdown().await.unwrap();
    timeout(Duration::from_secs(5), server)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

struct DuringOpen {
    entered: Arc<tokio::sync::Notify>,
    release: Arc<tokio::sync::Notify>,
}
#[async_trait::async_trait]
impl RuntimeBackend for DuringOpen {
    async fn session(
        &self,
        _: &Installation,
        o: SessionOptions,
        _: PlacementRequest,
    ) -> Result<Session> {
        self.entered.notify_one();
        self.release.notified().await;
        scripted_runtime(|turn| async move {
            turn.say("still managed");
            Ok(())
        })
        .session(o)
        .await
    }
}
#[tokio::test]
async fn cancelling_run_during_open_keeps_an_unread_report() {
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let runtime = Runtime::custom(
        RuntimeInfo {
            id: "slow".into(),
            ..Default::default()
        },
        DuringOpen {
            entered: entered.clone(),
            release: release.clone(),
        },
    );
    let crew = create_subagents(SubagentsOptions {
        runtimes: create_runtime_registry([runtime]).unwrap(),
        ..options()
    });
    let (peer, client) = tokio::io::duplex(32 * 1024);
    let (input, output) = tokio::io::split(peer);
    let (read, mut write) = tokio::io::split(client);
    let mut lines = BufReader::new(read).lines();
    let server = tokio::spawn(serve_subagent_mcp(
        input,
        output,
        crew.clone(),
        CancellationToken::new(),
    ));
    let request = json!({"method":"tools/call","id":7,"params":{"name":"run","arguments":{"runtime":"slow","task":"start"}}});
    write
        .write_all(format!("{request}\n").as_bytes())
        .await
        .unwrap();
    timeout(Duration::from_secs(5), entered.notified())
        .await
        .unwrap();
    let cancel = json!({"method":"notifications/cancelled","params":{"requestId":7}});
    let ping = json!({"method":"ping","id":8});
    write
        .write_all(format!("{cancel}\n{ping}\n").as_bytes())
        .await
        .unwrap();
    let line = timeout(Duration::from_secs(5), lines.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(serde_json::from_str::<Value>(&line).unwrap()["id"], 8);
    release.notify_one();
    let reports = timeout(Duration::from_secs(5), crew.wait(Default::default()))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reports[0].text, "still managed");
    write.shutdown().await.unwrap();
    timeout(Duration::from_secs(5), server)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(crew.list()[0].state, SubagentState::Closed);
}
#[tokio::test]
async fn cancelled_stdio_can_close_despite_output_backpressure() {
    let crew = create_subagents(options());
    let (input, mut source) = tokio::io::duplex(256);
    let (output, _unread) = tokio::io::duplex(1);
    let stop = CancellationToken::new();
    let worker = tokio::spawn(serve_subagent_mcp(
        input,
        output,
        crew.clone(),
        stop.clone(),
    ));
    source
        .write_all(b"{\"method\":\"tools/list\",\"id\":1}\n")
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(25)).await;
    stop.cancel();
    timeout(Duration::from_secs(2), worker)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(matches!(
        crew.spawn(SpawnOptions::new("test", "hello")).await,
        SpawnResult::Refused {
            code: SpawnRefusalCode::Closed,
            ..
        }
    ));
}
