//! Wait from a recorded cursor so a fast native request cannot be missed.
use oar::*;
use std::time::Duration;

pub async fn approval(session: &Session, after: i64) -> (String, ApprovalPrompt) {
    let mut stream = session
        .raw_events(Some(&Cursor {
            session_id: session.id().into(),
            after_seq: after,
        }))
        .unwrap();
    tokio::time::timeout(Duration::from_secs(30), async {
        while let Some(record) = stream.recv().await {
            if let Record::Request {
                direction: RequestDirection::ToApp,
                id,
                body: RequestBody::Native { ty, native },
            } = &record.record
                && let Some(prompt) = approval_of(ty, native)
            {
                return (id.clone(), prompt);
            }
            assert!(
                !record
                    .events()
                    .iter()
                    .any(|e| matches!(e, EventBody::TurnEnded { .. })),
                "turn ended before approval: {record:?}"
            );
        }
        panic!("runtime exited before an approval request")
    })
    .await
    .expect("approval request deadline")
}
