#![cfg(unix)]
mod common;
use oar::{runtimes::codex::*, *};
use serde_json::{Value, json};
use std::time::Duration;

const SECRET: &str = "synthetic-query-secret-8121";

fn peer(mode: &str, result: Value) -> (tempfile::TempDir, Installation, QueryOptions) {
    let dir = tempfile::tempdir().unwrap();
    let installation = common::local_fixture(dir.path(), "codex-history.mjs", "0.174.0");
    let q = QueryOptions::new(dir.path())
        .env("OPENAI_API_KEY", SECRET)
        .env("HISTORY_MODE", mode)
        .env("HISTORY_RESULT", result.to_string());
    (dir, installation, q)
}

fn check_wire(dir: &tempfile::TempDir, method: &str, params: Value) {
    let log = std::fs::read_to_string(dir.path().join("wire.jsonl")).unwrap();
    let wire: Vec<Value> = log
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(wire.len(), 3);
    assert_eq!(wire[0]["method"], "initialize");
    assert_eq!(wire[0]["params"]["capabilities"]["experimentalApi"], true);
    assert_eq!(wire[1]["method"], "initialized");
    assert_eq!(wire[2], json!({"method":method,"params":params}));
}

fn page(item: Value) -> Value {
    json!({"kind":"future", "futureField":1, "data":[item], "nextCursor":"next", "backwardsCursor":null})
}

#[tokio::test]
async fn one_page_preserves_future_fields_and_owns_the_outcome_tag() {
    let (d, ins, query) = peer(
        "ok",
        page(json!({"id":"t","preview":SECRET,"unknown":{"a":true}})),
    );
    let options = CodexThreadListOptions {
        query,
        limit: Some(Some(25)),
        cursor: Some(None),
        current_account_only: Some(false),
        included_thread_ids: Some(Some(vec!["t".into()])),
        excluded_thread_ids: Some(Some(vec!["old".into()])),
        sort_key: Some(Some(CodexThreadSortKey::UpdatedAt)),
        sort_direction: Some(Some(CodexThreadSortDirection::Asc)),
        model_providers: Some(Some(vec!["local".into()])),
        source_kinds: Some(Some(vec![CodexThreadSourceKind::AppServer])),
        originators: Some(Some(vec!["oar".into()])),
        archived: Some(Some(false)),
        section_id: Some(Some("section".into())),
        cwd: Some(Some(CodexThreadCwd::Many(vec!["/work".into()]))),
        use_state_db_only: Some(true),
        search_term: Some(Some("resume".into())),
    };
    let outcome = experimental_codex_list_threads(&ins, &options)
        .await
        .unwrap();
    check_wire(
        &d,
        "thread/list",
        json!({
            "limit":25, "cursor":null, "currentAccountOnly":false, "includedThreadIds":["t"],
            "excludedThreadIds":["old"], "sortKey":"updated_at", "sortDirection":"asc",
            "modelProviders":["local"], "sourceKinds":["appServer"], "originators":["oar"],
            "archived":false, "sectionId":"section", "cwd":["/work"], "useStateDbOnly":true, "searchTerm":"resume"
        }),
    );
    let mut expected = page(json!({"id":"t","preview":"[redacted]","unknown":{"a":true}}));
    expected["kind"] = json!("ok");
    assert_eq!(json!(outcome), expected);
    assert_eq!(
        serde_json::from_value::<CodexThreadListOutcome>(expected).unwrap(),
        outcome
    );
}

#[tokio::test]
async fn read_and_paginate_native_turns_and_items_without_resuming() {
    let item = json!({"id":"i","type":"future","text":SECRET,"unknown":42});
    let turn = json!({"id":"u","items":[item],"status":"completed"});
    let thread = json!({"id":"t","turns":[turn],"parentThreadId":null});
    let (d, ins, query) = peer("ok", json!({"thread":thread}));
    let read = experimental_codex_read_thread(
        &ins,
        &CodexThreadReadOptions {
            query,
            thread_id: "t".into(),
            include_turns: Some(true),
        },
    )
    .await
    .unwrap();
    check_wire(
        &d,
        "thread/read",
        json!({"threadId":"t","includeTurns":true}),
    );
    assert_eq!(
        json!(read)["thread"]["turns"][0]["items"][0]["text"],
        "[redacted]"
    );
    let (d, ins, query) = peer("ok", page(turn));
    let turns = experimental_codex_list_thread_turns(
        &ins,
        &CodexThreadTurnListOptions {
            query,
            thread_id: "t".into(),
            items_view: Some(Some(CodexThreadTurnItemsView::Full)),
            cursor: Some(Some("opaque".into())),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    check_wire(
        &d,
        "thread/turns/list",
        json!({"threadId":"t","itemsView":"full","cursor":"opaque"}),
    );
    assert_eq!(json!(turns)["kind"], "ok");
    assert_eq!(json!(turns)["data"][0]["items"][0]["unknown"], 42);
    let (d, ins, query) = peer(
        "ok",
        page(json!({"turnId":"u","item":item,"startedAtMs":1})),
    );
    let options = CodexThreadItemListOptions {
        query,
        thread_id: "t".into(),
        turn_id: Some(Some("u".into())),
        cursor: Some(Some(CodexThreadItemCursor::Anchor(
            CodexThreadItemAnchor::Item {
                item_id: "i".into(),
            },
        ))),
        defer_output: Some(Some(Default::default())),
        ..Default::default()
    };
    let items = experimental_codex_list_thread_items(&ins, &options)
        .await
        .unwrap();
    check_wire(
        &d,
        "thread/items/list",
        json!({"threadId":"t","turnId":"u","cursor":{"type":"item","itemId":"i"},"deferOutput":{}}),
    );
    assert_eq!(json!(items)["kind"], "ok");
    assert_eq!(json!(items)["data"][0]["item"]["text"], "[redacted]");
    assert_eq!(json!(items)["data"][0]["startedAtMs"], 1);
}

#[tokio::test]
async fn unsupported_endpoints_are_distinct_from_bad_replies_crashes_and_timeouts() {
    for mode in [
        "missing",
        "old",
        "refused",
        "exit",
        "failed-init",
        "blocked",
    ] {
        let (_d, ins, mut query) = peer(mode, Value::Null);
        if mode == "blocked" {
            query = query.timeout(Duration::from_millis(150));
        }
        let result = experimental_codex_list_threads(
            &ins,
            &CodexThreadListOptions {
                query,
                ..Default::default()
            },
        )
        .await;
        match mode {
            "missing" | "old" => assert_eq!(
                json!(result.unwrap()),
                json!({"kind":"unsupported","reason":"endpoint_unavailable"})
            ),
            "blocked" => assert!(matches!(result, Err(Error::Timeout(_)))),
            "exit" => assert!(matches!(
                result,
                Err(Error::Rejected {
                    code: RejectionCode::RuntimeExited,
                    ..
                })
            )),
            _ => assert!(!result.unwrap_err().to_string().contains(SECRET)),
        }
    }
    for malformed in [
        json!({"data":[],"nextCursor":null}),
        page(json!({"id":0})),
        page(json!({"id":"t","turns":null})),
        page(json!({"id":"t","turns":[{"id":"u","items":[42]}]})),
    ] {
        let (_d, ins, query) = peer("ok", malformed);
        let result = experimental_codex_list_threads(
            &ins,
            &CodexThreadListOptions {
                query,
                ..Default::default()
            },
        )
        .await;
        assert!(matches!(result, Err(Error::Protocol(_))), "{result:?}");
    }
}

#[tokio::test]
async fn validate_options_before_installation_or_startup() {
    let ins = Installation::bundled();
    let mut o = CodexThreadListOptions::default();
    assert_eq!(
        json!(experimental_codex_list_threads(&ins, &o).await.unwrap()),
        json!({"kind":"unsupported","reason":"unsupported_installation"})
    );
    o.query.timeout = Some(Duration::ZERO);
    assert!(matches!(
        experimental_codex_list_threads(&ins, &o).await,
        Err(Error::Invalid(_))
    ));
    assert!(matches!(
        experimental_codex_read_thread(&ins, &Default::default()).await,
        Err(Error::Invalid(_))
    ));
    assert!(matches!(
        experimental_codex_list_thread_turns(&ins, &Default::default()).await,
        Err(Error::Invalid(_))
    ));
    let mut items = CodexThreadItemListOptions {
        thread_id: "t".into(),
        cursor: Some(Some(CodexThreadItemCursor::Anchor(
            CodexThreadItemAnchor::Item {
                item_id: "i".into(),
            },
        ))),
        ..Default::default()
    };
    assert!(matches!(
        experimental_codex_list_thread_items(&ins, &items).await,
        Err(Error::Invalid(_))
    ));
    items.turn_id = Some(Some(" ".into()));
    assert!(matches!(
        experimental_codex_list_thread_items(&ins, &items).await,
        Err(Error::Invalid(_))
    ));
}
