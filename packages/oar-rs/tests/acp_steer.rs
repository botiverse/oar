#![cfg(unix)]
mod common;
use common::*;
use oar::*;
use tokio::time::{Duration, timeout};

async fn open(grok: bool) -> (tempfile::TempDir, Session) {
    let dir = tempfile::tempdir().unwrap();
    let (rt, mode, version) = if grok {
        (grok_runtime(), "grok-native", "1.0.100")
    } else {
        (opencode_runtime(), "opencode-steering", "2.2.7")
    };
    let ins = fixture(dir.path(), "fake-acp-agent.mjs", mode, version);
    let s = rt
        .session(&ins, SessionOptions::new(dir.path()))
        .await
        .unwrap();
    assert!(s.features().steer);
    (dir, s)
}
fn frames(s: &Session, prefix: &str) -> Vec<FrameBody> {
    s.records()
        .iter()
        .filter_map(|r| match &r.record {
            Record::Frame { body } if body.ty.starts_with(prefix) => Some(body.clone()),
            _ => None,
        })
        .collect()
}
fn events(s: &Session) -> Vec<EventBody> {
    frames(s, "").into_iter().flat_map(|f| f.events).collect()
}
fn texts(s: &Session) -> Vec<String> {
    events(s)
        .into_iter()
        .filter_map(|e| {
            if let EventBody::TextDelta { text, .. } = e {
                Some(text)
            } else {
                None
            }
        })
        .collect()
}
fn ends(s: &Session) -> Vec<TurnOutcome> {
    events(s)
        .into_iter()
        .filter_map(|e| {
            if let EventBody::TurnEnded { outcome, .. } = e {
                Some(outcome)
            } else {
                None
            }
        })
        .collect()
}
async fn until(s: &Session, check: impl Fn(&Session) -> bool) {
    let mut rx = s.raw_events(None).unwrap();
    timeout(Duration::from_secs(4), async {
        while !check(s) {
            rx.recv().await.expect("runtime exited");
        }
    })
    .await
    .unwrap_or_else(|_| {
        panic!(
            "missing event: {:?}, status: {:?}",
            events(s),
            s.status().value
        )
    });
}

#[tokio::test]
async fn opencode_steering_preserves_acknowledgements_and_refusals() {
    let (_dir, s) = open(false).await;
    assert_eq!(
        s.steer("idle").await.unwrap().code,
        Some(RejectionCode::NoActiveTurn)
    );
    assert!(s.prompt("hold").await.unwrap().accepted());
    let error = s.steer("steer-error").await.unwrap();
    assert_eq!(error.code, Some(RejectionCode::RuntimeRefused));
    let unknown = s.steer("steer-unknown").await.unwrap();
    assert_eq!(unknown.code, Some(RejectionCode::Error));
    assert!(ends(&s).is_empty());
    let injected = s.steer("also this").await.unwrap();
    assert!(injected.accepted());
    assert_eq!(
        s.steer_or_queue("and this").await.unwrap().landed,
        Landed::Steered
    );
    assert_eq!(
        s.deliver("steer-and-finish", DeliverWhen::Now)
            .await
            .unwrap()
            .landed,
        Landed::Steered
    );
    until(&s, |s| !ends(s).is_empty()).await;
    let replies = frames(&s, "_session/steering");
    assert_eq!(replies.len(), 5);
    assert_eq!(replies[0].ty, "_session/steering/error");
    assert_eq!(replies[0].response_to, Some(error.request_id));
    assert_eq!(replies[1].native["outcome"], "deferred");
    assert_eq!(replies[2].response_to, Some(injected.request_id));
    assert!(replies.iter().all(|r| r.events.is_empty()));
    assert_eq!(
        texts(&s),
        [
            "steered:also this",
            "steered:and this",
            "steered:steer-and-finish"
        ]
    );
    assert_eq!(ends(&s), vec![TurnOutcome::completed()]);
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn opencode_prompt_required_queues_without_sending_an_extra_prompt() {
    let (_dir, s) = open(false).await;
    assert!(s.prompt("hold-idle").await.unwrap().accepted());
    assert_eq!(
        s.steer("late").await.unwrap().code,
        Some(RejectionCode::NoActiveTurn)
    );
    assert_eq!(
        s.steer_or_queue("one").await.unwrap().landed,
        Landed::Queued
    );
    assert_eq!(
        s.deliver("two", DeliverWhen::Now).await.unwrap().landed,
        Landed::Queued
    );
    let replies = frames(&s, "_session/steering");
    assert_eq!(replies.len(), 3);
    assert!(
        replies
            .iter()
            .all(|r| r.native["outcome"] == "promptRequired")
    );
    assert!(s.abort().await.unwrap().accepted());
    until(&s, |s| ends(s).len() == 3).await;
    assert_eq!(texts(&s), ["echo:one", "echo:two"]);
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn grok_interjects_with_identity_into_the_original_turn() {
    let (_dir, s) = open(true).await;
    assert_eq!(
        s.steer("idle").await.unwrap().code,
        Some(RejectionCode::NoActiveTurn)
    );
    let input_id = new_id();
    let steer_id = new_id();
    assert!(
        s.prompt(Input::new("hold").id(&input_id))
            .await
            .unwrap()
            .accepted()
    );
    let accepted = s
        .steer(Input::new("also this").id(&steer_id))
        .await
        .unwrap();
    assert!(accepted.accepted());
    until(&s, |s| !ends(s).is_empty()).await;
    let notices = frames(&s, "_x.ai/session/interjection");
    assert_eq!(notices[0].native["interjectionId"], steer_id);
    let receipt = frames(&s, "_x.ai/interject");
    assert_eq!(receipt[0].native["result"]["status"], "queued");
    assert_eq!(receipt[0].response_to, Some(accepted.request_id));
    let queue = events(&s)
        .into_iter()
        .filter(|e| {
            matches!(
                e,
                EventBody::TurnActive { .. } | EventBody::InputQueued { .. }
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(
        queue,
        vec![
            EventBody::InputQueued {
                input_id: input_id.clone()
            },
            EventBody::TurnActive {
                input_id: Some(input_id)
            }
        ]
    );
    assert_eq!(texts(&s), ["took:also this"]);
    assert_eq!(ends(&s), vec![TurnOutcome::completed()]);
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn grok_wake_bills_once_and_blocks_queued_input_until_the_wake_ends() {
    let (_dir, s) = open(true).await;
    prompt(&s, "wake").await;
    until(&s, |s| texts(s).iter().any(|t| t == "woke")).await;
    assert!(s.status().value.is_running());
    assert_eq!(
        s.prompt("not now").await.unwrap().code,
        Some(RejectionCode::Busy)
    );
    assert!(s.queue("after the wake").await.unwrap().accepted());
    assert!(s.steer("for the wake").await.unwrap().accepted());
    until(&s, |s| ends(s).len() == 3).await;
    assert_eq!(
        texts(&s),
        [
            "echo:wake",
            "woke",
            "took:for the wake",
            "echo:after the wake"
        ]
    );
    let usage = s.usage().value.total.unwrap();
    assert_eq!((usage.input, usage.output), (10, 1));
    assert_eq!(s.status().value.kind, StatusKind::Idle);
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn grok_defers_native_turns_and_preserves_racing_rpc_boundaries() {
    let (_dir, s) = open(true).await;
    prompt(&s, "race").await;
    assert_eq!(texts(&s), ["echo:race", "woke-race"]);
    assert_eq!(ends(&s).len(), 1);
    assert_eq!(s.status().value.kind, StatusKind::Idle);
    prompt(&s, "race-long").await;
    assert_eq!(s.status().value.kind, StatusKind::Running);
    assert_eq!(
        s.prompt("not yet").await.unwrap().code,
        Some(RejectionCode::Busy)
    );
    until(&s, |s| ends(s).len() == 3).await;
    assert_eq!(s.status().value.kind, StatusKind::Idle);
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn grok_can_abort_a_buffered_interjection_and_a_native_wake() {
    let (_dir, s) = open(true).await;
    assert!(s.prompt("hold-buffer").await.unwrap().accepted());
    assert!(s.steer("in buffer").await.unwrap().accepted());
    assert!(s.abort().await.unwrap().accepted());
    until(&s, |s| !ends(s).is_empty()).await;
    assert_eq!(ends(&s), vec![TurnOutcome::Aborted]);
    assert!(
        !events(&s)
            .iter()
            .any(|e| matches!(e, EventBody::InputDropped { .. }))
    );
    prompt(&s, "wake").await;
    until(&s, |s| texts(s).iter().any(|t| t == "woke")).await;
    assert!(s.abort().await.unwrap().accepted());
    until(&s, |s| ends(s).len() == 3).await;
    assert_eq!(ends(&s)[2], TurnOutcome::Aborted);
    assert_eq!(s.status().value.kind, StatusKind::Idle);
    s.dispose().await.unwrap();
}
#[tokio::test]
async fn grok_accepts_the_next_prompt_after_a_remote_wake_finishes_under_its_task_id() {
    let (_dir, s) = open(true).await;
    prompt(&s, "remote-wake").await;
    until(&s, |s| texts(s).iter().any(|t| t == "woke")).await;
    assert_eq!(
        s.prompt("not yet").await.unwrap().code,
        Some(RejectionCode::Busy)
    );
    let before = frames(&s, "_x.ai/queue/changed").len();
    assert!(s.steer("finish the wake").await.unwrap().accepted());
    until(&s, |s| frames(s, "_x.ai/queue/changed").len() > before).await;
    assert_eq!(ends(&s), vec![TurnOutcome::completed(); 2]);
    assert_eq!(s.status().value.kind, StatusKind::Idle);
    // This peer has no compact implementation. A native refusal proves the
    // request reached Grok instead of being blocked by a stale active turn.
    let compact = s
        .compact(CompactionOptions {
            timeout: Some(Duration::from_secs(4)),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(
        matches!(
            compact,
            CompactionOutcome::Rejected {
                code: RejectionCode::RuntimeRefused,
                ..
            }
        ),
        "{compact:?}"
    );
    let next = prompt(&s, "next").await;
    assert!(
        matches!(&next, PromptRun::Ended { outcome, text, .. }
            if outcome.is_completed() && text == "echo:next"),
        "{next:?}"
    );
    assert_eq!(ends(&s).len(), 3);
    s.dispose().await.unwrap();
}
