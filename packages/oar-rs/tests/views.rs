use oar::{forms::*, *};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};

fn same(path: &str, got: &Value, expected: &Value) {
    if got == expected {
        return;
    }
    match (got, expected) {
        (Value::Object(a), Value::Object(b)) => {
            for (k, v) in b {
                same(
                    &format!("{path}.{k}"),
                    a.get(k).unwrap_or_else(|| panic!("missing {path}.{k}")),
                    v,
                )
            }
            for k in a.keys() {
                assert!(b.contains_key(k), "extra key {path}.{k}")
            }
        }
        (Value::Array(a), Value::Array(b)) => {
            assert_eq!(a.len(), b.len(), "{path} length");
            for (i, (av, bv)) in a.iter().zip(b.iter()).enumerate() {
                same(&format!("{path}[{i}]"), av, bv)
            }
        }
        _ => assert_eq!(got, expected, "different at {path}"),
    }
}
fn replay(log: &str, expected: &str) {
    let rows = log
        .lines()
        .map(|s| serde_json::from_str::<RawEvent>(s).unwrap())
        .collect::<Vec<_>>();
    let result: Value = serde_json::from_str(expected).unwrap();
    let mut view = initial_session_view(None);
    let mut tasks = initial_task_state(None);
    for row in &rows {
        view.observe(row, "test");
        // Overlapping subscriptions are idempotent.
        view.observe(row, "test");
        reduce_task_state(&mut tasks, row);
        // Checkpointing must preserve enough state to continue the fold.
        if row.seq % 4 == 0 {
            view = serde_json::from_slice(&serde_json::to_vec(&view).unwrap()).unwrap();
            tasks = serde_json::from_slice(&serde_json::to_vec(&tasks).unwrap()).unwrap();
        }
    }
    for v in [view, view_of(&rows, "test", None)] {
        let raw = json!(v);
        for (k, expected) in result["view"].as_object().unwrap() {
            same(k, &raw[k], expected)
        }
        let groups: Vec<_> = v
            .messages
            .iter()
            .flat_map(ViewMessage::sections)
            .map(|s| group_tool_activity("codex", &s.parts))
            .collect();
        same("groups", &json!(groups), &result["groups"]);
    }
    same("tasks", &json!(tasks_of(&rows, None)), &result["tasks"]);
    same(
        "task state",
        &json!(tasks.tasks.into_values().collect::<Vec<_>>()),
        &result["tasks"]["value"],
    );
}
#[test]
fn upstream_capture_matches_typescript() {
    replay(
        include_str!("fixtures/codex.records.jsonl"),
        include_str!("fixtures/codex.view.json"),
    )
}
#[test]
fn mixed_session_matches_typescript() {
    replay(
        include_str!("fixtures/mixed.records.jsonl"),
        include_str!("fixtures/mixed.view.json"),
    )
}

#[test]
fn actions_and_recovery() {
    let changes = json!([{"path":"a","kind":{"move_path":"b"}},{"path":"a"}]);
    let action = classify_tool("codex-aimock", "fileChange", Some(&changes.to_string()));
    assert_eq!(action.kind, ToolActionKind::EditFile);
    assert_eq!(action.paths.unwrap(), ["a", "b"]);
    assert_eq!(
        classify_tool("qwen", "tool_call", Some(r#"{"name":"mcp__foo__read"}"#)).kind,
        ToolActionKind::Mcp
    );
    assert_eq!(
        classify_tool("antigravity", "call_mcp_tool", None).kind,
        ToolActionKind::Mcp
    );
    assert_eq!(
        tool_group_summary(
            &[
                ToolCount {
                    kind: ToolActionKind::Other,
                    count: 1
                },
                ToolCount {
                    kind: ToolActionKind::Search,
                    count: 1
                },
                ToolCount {
                    kind: ToolActionKind::Mcp,
                    count: 1
                }
            ],
            false
        ),
        "Used 2 tools, searched"
    );
    assert_eq!(
        failure_advice(FailureClass::Quota).retry,
        RetryTiming::Later
    );
    let q = json!({"request":{"tool_name":"AskUserQuestion","input":{"questions":[{"question":"Choose a file"}]}}});
    assert_eq!(
        app_request_kind("can_use_tool", Some(&q)),
        AppRequestKind::Question
    );
    assert_eq!(
        app_request_text("can_use_tool", &q).as_deref(),
        Some("Choose a file")
    );
    assert_eq!(
        notice_tone(&ViewNotice::Exited { code: None }),
        NoticeTone::Warning
    );
    assert_eq!(
        notice_text(&ViewNotice::ControlRejected {
            action: ControlAction::Configure,
            reason: "native refusal".into(),
        }),
        "Configure rejected: native refusal"
    );
}
#[test]
fn preserving_saved_form_values_and_resolving_secrets() {
    let form = &config_forms()["grok"];
    let values = json!({"model":{"kind":"preset","id":"old"},"reasoningEffort":"deep"});
    let values = values.as_object().unwrap();
    let models = ModelListing::unavailable(ListingReason::MachineOffline, &[]);
    let issues = validate_config(
        form,
        values,
        &ValidationContext::Create {
            models: models.clone(),
        },
    );
    assert_eq!(issues.len(), 2);
    assert_eq!(issues[0].code, IssueCode::ModelNotListed);
    assert!(
        validate_config(
            form,
            values,
            &ValidationContext::Edit {
                stored: values.clone(),
                models
            }
        )
        .is_empty()
    );
    assert_eq!(
        json!(to_session_options(form, values))["options"],
        json!({"model":"old","effort":"deep"})
    );
    let custom:RuntimeConfigForm=serde_json::from_value(json!({"protocol":1,"runtime":"mock","fields":[
        {"id":"kind","kind":"select","required":false,"options":[{"value":"key","label":{"key":"t","en":"Key"}}],"label":{"key":"t","en":"Source"}},
        {"id":"code","kind":"secret","required":true,"visibleWhen":{"field":"kind","in":["key"]},"label":{"key":"s","en":"Key"}}
    ]})).unwrap();
    let map = |v: Value| json!(to_session_options(&custom, v.as_object().unwrap()));
    assert_eq!(map(json!({}))["secrets"], json!({}));
    assert_eq!(
        map(json!({"kind":"key"}))["issues"][0]["code"],
        "secret_missing"
    );
    let mapped = map(json!({"kind":"key","code":{"present":true,"value":"example"}}));
    assert_eq!(mapped["unmapped"], json!({"kind":"key"}));
    assert_eq!(mapped["secrets"], json!({"code":"example"}));
}
#[test]
fn voyage_is_ordered_and_end_is_idempotent() {
    let k = SessionKernel::new("root");
    let r = k.frame(FrameBody::new("test", json!({"x":42}), vec![]));
    let mut buf = vec![];
    let header = VoyageHeader::new("test", "root", &SessionOptions::default().model("a"));
    {
        let mut w = VoyageRecorder::new(&mut buf, header.clone()).unwrap();
        w.record(&r).unwrap();
        w.end("finished").unwrap();
        w.end("second").unwrap();
        w.record(&r).unwrap();
    }
    let read = read_voyage(&buf[..]).unwrap();
    assert_eq!(read.header, header);
    assert_eq!(read.records, [r]);
    assert_eq!(read.end.unwrap().1, "finished");
    let s = std::str::from_utf8(&buf).unwrap();
    let prefix = s.lines().take(2).collect::<Vec<_>>().join("\n");
    assert!(read_voyage(prefix.as_bytes()).unwrap().end.is_none());
    assert!(read_voyage([&buf[..], &buf[..]].concat().as_slice()).is_err());
}
#[tokio::test]
async fn stall_edges_and_late_subscription() {
    let s = scripted_runtime(|t| async move {
        t.signal.cancelled().await;
        Ok(())
    })
    .session(SessionOptions::default())
    .await
    .unwrap();
    let mut live = observe_agent(
        &s,
        ObserveAgentOptions {
            tick: Duration::from_millis(10),
            ..ObserveAgentOptions::new(Duration::from_millis(50))
        },
    )
    .unwrap();
    let mut rx = live.subscribe();
    assert_eq!(
        simple_state_of(&rx.recv().await.unwrap()),
        SimpleState::Idle
    );
    let mut stalls = observe_stalls(&s, Duration::from_millis(50)).unwrap();
    let prompt = s.prompt("hang").await.unwrap();
    prompt.ensure_accepted().unwrap();
    assert_eq!(
        simple_state_of(&rx.recv().await.unwrap()),
        SimpleState::Busy
    );
    let stall = tokio::time::timeout(Duration::from_secs(5), stalls.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stall.stall.since_seq, prompt.seq);
    assert_eq!(simple_state_of(&live.current()), SimpleState::Stuck);
    assert!(
        tokio::time::timeout(Duration::from_millis(70), stalls.recv())
            .await
            .is_err()
    );
    let views = Arc::new(parking_lot::Mutex::new(vec![]));
    let logged = views.clone();
    let _guard = observe_session_view(&s, None, move |v| logged.lock().push(v)).unwrap();
    assert_eq!(views.lock().len(), 1);
    assert!(views.lock()[0].status.is_running());
    s.abort().await.unwrap();
    assert_eq!(simple_state_of(&live.current()), SimpleState::Idle);
    live.dispose();
    assert!(live.subscribe().recv().await.is_none());
    s.dispose().await.unwrap()
}

#[test]
fn interrupted_dispatch_stays_dropped_after_checkpoint_and_late_acceptance() {
    let k = SessionKernel::new("root");
    let queue = k.request(RequestBody::Queue(Input::new("hello").id("held")));
    k.finish(queue, ResponseBody::queued());
    let mut input = Input::new("batch").id("aggregate");
    input.carries.push("held".into());
    let request = k.request(RequestBody::Prompt(input));
    k.frame(FrameBody::new(
        "drop",
        Value::Null,
        vec![EventBody::InputDropped {
            request_id: request.request_id().map(Into::into),
            input_id: Some("held".into()),
            reason: InputDrop::TurnInterrupted,
            failure: None,
            message: None,
        }],
    ));
    let checkpoint = serde_json::to_vec(&conversation_of(&k.records())).unwrap();
    let mut restored: ConversationState = serde_json::from_slice(&checkpoint).unwrap();
    let response = k.finish(request, ResponseBody::accepted()).response;
    restored.observe(&response, "");
    let updates: Vec<_> = restored
        .updates
        .iter()
        .filter_map(|u| match u {
            ConversationUpdate::Input { input } => input.content.input_id.as_deref(),
            _ => None,
        })
        .collect();
    assert_eq!(updates.first(), Some(&"aggregate"));
    for id in ["held", "aggregate"] {
        let item = restored.get("root", &[], id).unwrap();
        assert_eq!(item.reason, Some(DropReason::TurnInterrupted));
        assert_eq!(item.state, DeliveryState::Dropped);
    }
    assert_eq!(
        json!(restored.inputs),
        json!(conversation_of(&k.records()).inputs)
    );
    assert!(!k.status().value.busy());
}

#[test]
fn resumed_echo_restores_dropped_input_without_reviving_its_queue() {
    let k = SessionKernel::new("root");
    let req = k.request(RequestBody::Prompt(Input::new("own").id("own")));
    k.finish(req, ResponseBody::accepted());
    k.frame(FrameBody::new(
        "waiting",
        Value::Null,
        vec![EventBody::InputQueued {
            input_id: "own".into(),
        }],
    ));
    k.process_exited(Some(1), None);
    let checkpoint = serde_json::to_vec(&view_of(&k.records(), "first", None)).unwrap();
    let mut view: SessionView = serde_json::from_slice(&checkpoint).unwrap();
    let input = view.conversation.get("root", &[], "own").unwrap();
    assert_eq!(input.reason, Some(DropReason::RuntimeExited));
    let resumed = SessionKernel::new("root");
    let echoed = resumed.frame(FrameBody::new(
        "echo",
        Value::Null,
        vec![EventBody::UserMessage {
            input: "own".into(),
            input_id: Some("own".into()),
            native_message_id: Some("m".into()),
            turn_id: None,
            evidence: InputEvidence::Acknowledged,
        }],
    ));
    view.observe(&echoed, "resumed");
    view.observe(&echoed, "resumed");
    assert!(view.pending_inputs.is_empty());
    let restored = view.conversation.get("root", &[], "own").unwrap();
    assert_eq!(restored.state, DeliveryState::Accepted);
    assert!(restored.reason.is_none() && restored.turn.is_none());
    assert_eq!(restored.observations.len(), 1);
}

#[test]
fn a_handled_extension_releases_only_its_own_reservation() {
    for concurrent in [false, true] {
        let k = SessionKernel::new("root");
        k.frame(FrameBody::new(
            "previous",
            Value::Null,
            vec![EventBody::end(TurnOutcome::completed())],
        ));
        let req = k.request(RequestBody::Prompt(Input::new("command").id("local")));
        let request_id = req.request_id().unwrap().to_owned();
        k.finish(req, ResponseBody::accepted());
        let start = concurrent.then(|| {
            k.frame(FrameBody::new(
                "activity",
                Value::Null,
                vec![EventBody::text("side effect")],
            ))
        });
        k.frame(FrameBody::new(
            "extension",
            Value::Null,
            vec![EventBody::InputHandled {
                request_id,
                input_id: Some("local".into()),
            }],
        ));
        let status = k.status().value;
        assert_eq!(status.is_running(), concurrent);
        assert!(status.request_id.is_none());
        if let Some(start) = start {
            assert_eq!(status.since_seq, Some(start.seq));
        } else {
            assert_eq!(status.last_turn_outcome, Some(TurnOutcome::completed()));
        }
    }
}
