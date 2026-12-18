//! Local, isolated RPC startup check. No model prompt is sent.
use oar::*;
#[tokio::main]
async fn main() -> Result<()> {
    let cwd = tempfile::tempdir()?;
    let home = tempfile::tempdir()?;
    let opts = SessionOptions::new(cwd.path())
        .env("HOME", home.path().to_string_lossy())
        .env(
            "PI_CODING_AGENT_DIR",
            home.path().join("agent").to_string_lossy(),
        )
        .env("PI_OFFLINE", "1");
    let pi = pi_runtime();
    let s = pi.open(opts).await?;
    println!(
        "Pi placement {:?}, effort {:?}, records {}",
        s.placement(),
        s.effort().value,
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
