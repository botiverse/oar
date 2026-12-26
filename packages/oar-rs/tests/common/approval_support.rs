//! Assertions shared by the ACP, app-server, stream-json and MSP stdio fixtures.
use oar::{AnswerApprovalOutcome as Answer, AnswerApprovalRejectionCode as Code, *};
use std::time::Duration;
use tokio::time::timeout;

pub const LIMIT: Duration = Duration::from_secs(10);

pub async fn wait(s: &Session, matches: impl Fn(&RawEvent) -> bool) -> RecordRef {
    let mut rx = s.raw_events(Some(&s.start())).unwrap();
    timeout(LIMIT, async {
        while let Some(record) = rx.recv().await {
            if matches(&record) {
                return record;
            }
        }
        panic!("session ended before expected record")
    })
    .await
    .expect("missing record")
}
pub fn pending(s: &Session) -> Vec<PendingRequest> {
    view_of(&s.records(), "test", Some(s.id())).pending_requests
}
pub fn withdrawn(r: &RawEvent, id: &str) -> bool {
    r.events()
        .iter()
        .any(|e| matches!(e,EventBody::AppRequestCancelled{request_id} if request_id==id))
}
pub fn ended(r: &RawEvent) -> bool {
    r.events()
        .iter()
        .any(|e| matches!(e, EventBody::TurnEnded { .. }))
}
pub async fn rejected(s: &Session, id: &str, decision: ApprovalDecision, expected: Code) {
    let answer = s.answer_approval(id, decision).await;
    assert!(
        matches!(&answer,Answer::Rejected{request_id,code,..} if request_id==id && *code==expected),
        "{answer:?}"
    );
}
