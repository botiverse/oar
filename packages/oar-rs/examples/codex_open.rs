//! Confirm app-server startup without sending a model request.
use oar::*;
#[tokio::main]
async fn main() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let o = SessionOptions::new(temp.path())
        .env("CODEX_HOME", temp.path().display().to_string())
        .env("OAR_CODEX_SANDBOX", "read-only");
    let install = probe_installation(
        "codex",
        &ProbeOptions {
            env: o.env.clone(),
            ..Default::default()
        },
    )
    .await?;
    let s = runtimes::codex::open(&install, o, PlacementRequest::Auto).await?;
    println!(
        "opened a Codex thread, placement {:?}, model {:?}, {} records",
        s.placement(),
        s.model().value,
        s.records().len()
    );
    s.dispose().await?;
    assert!(
        s.records()
            .iter()
            .any(|r| matches!(r.response(), Some(ResponseBody::Exited { .. })))
    );
    Ok(())
}
