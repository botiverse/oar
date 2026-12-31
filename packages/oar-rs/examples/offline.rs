//! End-to-end example with no executables, API keys, or network access.
use oar::{
    EventBody, Result, SessionOptions, VoyageHeader, VoyageRecorder, read_voyage, scripted_runtime,
    usage_of,
};

#[tokio::main]
async fn main() -> Result<()> {
    let runtime = scripted_runtime(|turn| async move {
        turn.say("Hello, ");
        turn.say(&turn.input);
        Ok(())
    });
    let options = SessionOptions::default();
    let session = runtime.session(options.clone()).await?;
    let result = session.prompt_and_wait("OAR").await;
    session.dispose().await?;
    let result = result?;
    result.control().ensure_accepted()?;
    println!("{}", result.text());

    let mut bytes = Vec::new();
    let header = VoyageHeader::new("scripted", session.id(), &options);
    let mut log = VoyageRecorder::new(&mut bytes, header)?;
    for record in session.records() {
        log.record(&record)?
    }
    log.end("disposed")?;
    let voyage = read_voyage(bytes.as_slice())?;
    let usage = usage_of(&voyage.records, Some(session.id()));
    let streamed = voyage
        .records
        .iter()
        .flat_map(|r| r.events())
        .filter_map(|e| {
            if let EventBody::TextDelta { text, .. } = e {
                Some(text.as_str())
            } else {
                None
            }
        })
        .collect::<String>();
    assert_eq!(result.text(), streamed);
    println!(
        "Replayed {} records, usage {}",
        voyage.records.len(),
        serde_json::to_string(&usage)?
    );
    Ok(())
}
