//! Fetch only the official LTS distribution. Extract after the complete
//! stream matches the SHA-256 for this exact platform and release.
use super::*;
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

pub(in crate::install) const DIST: &str = "https://nodejs.org/dist/latest-v24.x";
pub(in crate::install) fn target() -> Option<String> {
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "linux" if cfg!(target_env = "gnu") => "linux",
        "windows" => "win",
        _ => return None,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => return None,
    };
    let extension = if cfg!(windows) { "zip" } else { "tar.gz" };
    Some(format!("{platform}-{arch}.{extension}"))
}
struct Archive {
    version: Version,
    filename: String,
    digest: String,
}
fn manifest(text: &str, target: &str, policy: Policy) -> Option<Archive> {
    text.lines().find_map(|line| {
        let mut fields = line.split_whitespace();
        let digest = fields.next()?;
        let filename = fields.next()?.trim_start_matches('*');
        if fields.next().is_some()
            || digest.len() != 64
            || !digest.bytes().all(|c| c.is_ascii_hexdigit())
        {
            return None;
        }
        let raw = filename
            .strip_prefix("node-v")?
            .strip_suffix(&format!("-{target}"))?;
        let version = Version::parse(raw).ok()?;
        if version.major != 24
            || !version.pre.is_empty()
            || !version.build.is_empty()
            || !policy.accepts(&version)
        {
            return None;
        }
        Some(Archive {
            version,
            filename: filename.into(),
            digest: digest.to_ascii_lowercase(),
        })
    })
}

fn download_error(_: impl std::fmt::Display) -> Run {
    Run::failed(
        "download_failed",
        "could not download the Node.js release or checksums",
    )
}
async fn download(
    exec: &Execution<'_>,
    policy: Policy,
    origin: &str,
    dir: &Path,
) -> std::result::Result<Archive, Run> {
    let target = target().ok_or_else(|| {
        Run::failed(
            "download_failed",
            "no official Node.js archive for this platform",
        )
    })?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(download_error)?;
    let fetch = |name: &str| {
        let request = client.get(format!("{origin}/{name}"));
        async move {
            let response = request.send().await.map_err(download_error)?;
            if response.status() != reqwest::StatusCode::OK {
                return Err(Run::failed(
                    "download_failed",
                    &format!("Node.js distribution HTTP {}", response.status()),
                ));
            }
            Ok(response)
        }
    };
    exec.stage
        .message("Reading Node.js release checksums...".into());
    let mut checks = fetch("SHASUMS256.txt").await?;
    let mut body = Vec::new();
    while let Some(chunk) = checks.chunk().await.map_err(download_error)? {
        if body.len() + chunk.len() > 1024 * 1024 {
            return Err(Run::failed("download_failed", "oversized SHA-256 manifest"));
        }
        body.extend_from_slice(&chunk);
    }
    let release = manifest(&String::from_utf8_lossy(&body), &target, policy).ok_or_else(|| {
        Run::failed(
            "download_failed",
            &format!(
                "no Node.js 24 LTS archive for {target} satisfying {}",
                policy.required()
            ),
        )
    })?;
    exec.stage
        .message(format!("Downloading {}...", release.filename));
    let mut response = fetch(&release.filename).await?;
    let total = response.content_length().filter(|n| *n > 0);
    let mut out = tokio::fs::File::create_new(dir.join(&release.filename))
        .await
        .map_err(download_error)?;
    let mut received = 0;
    let mut digest = Sha256::new();
    while let Some(chunk) = response.chunk().await.map_err(download_error)? {
        received += chunk.len() as u64;
        if received > 256 * 1024 * 1024 {
            return Err(Run::failed("download_failed", "oversized Node.js archive"));
        }
        digest.update(&chunk);
        out.write_all(&chunk).await.map_err(download_error)?;
        exec.stage.bytes(received, total);
    }
    out.flush().await.map_err(download_error)?;
    let actual = format!("{:x}", digest.finalize());
    if actual != release.digest {
        return Err(Run::failed(
            "checksum_mismatch",
            &format!(
                "SHA-256 mismatch for {}: expected {}, got {actual}",
                release.filename, release.digest
            ),
        ));
    }
    Ok(release)
}

pub(in crate::install) async fn bootstrap(
    exec: &Execution<'_>,
    data: &Path,
    policy: Policy,
    extractor: Extractor,
    origin: &str,
) -> std::result::Result<Toolchain, Run> {
    let io_error = |_: std::io::Error| {
        Run::failed(
            "installer_failed",
            "could not stage Node.js in the user data directory",
        )
    };
    let temp = tempfile::Builder::new()
        .prefix("oar-node-dist-")
        .tempdir()
        .map_err(io_error)?;
    let release =
        tokio::time::timeout_at(exec.deadline, download(exec, policy, origin, temp.path()))
            .await
            .map_err(|_| exec.timeout())??;
    let root = data.join("toolchains/node");
    fs::create_dir_all(&root).map_err(io_error)?;
    let staging = tempfile::Builder::new()
        .prefix(".staging-")
        .tempdir_in(&root)
        .map_err(io_error)?;
    exec.stage
        .message(format!("Extracting Node.js v{}...", release.version));
    let launch = extractor.launch(
        &temp.path().join(&release.filename),
        staging.path(),
        &exec.env,
    );
    let output = launch
        .isolated(None, exec.remaining(), "installer", exec.total)
        .await
        .map_err(|_| Run::failed("installer_failed", "could not run the Node.js extractor"))?;
    if output.timed_out || output.code != Some(0) {
        let mut run = Run::executed(output);
        run.ran = false;
        return Err(run);
    }
    let name = release
        .filename
        .strip_suffix(if cfg!(windows) { ".zip" } else { ".tar.gz" })
        .unwrap();
    let from = staging.path().join(name);
    let invalid = || {
        Run::failed(
            "installer_failed",
            "unpacked Node.js toolchain failed validation",
        )
    };
    let tool = layout(&from, release.version.clone()).ok_or_else(invalid)?;
    let detected = version(
        &node_in(&tool.bin),
        &exec.env,
        exec.remaining().min(Duration::from_secs(10)),
    )
    .await;
    if exec.remaining().is_zero() {
        return Err(exec.timeout());
    }
    if detected.as_ref() != Some(&release.version) {
        return Err(invalid());
    }
    let destination = root.join(format!("node-v{}", release.version));
    // Another install may have published the same verified release. Never
    // recursively delete or replace an existing user-controlled directory.
    if let Err(err) = fs::rename(&from, &destination)
        && layout(&destination, release.version.clone()).is_none()
    {
        return Err(io_error(err));
    }
    layout(&destination, release.version).ok_or_else(invalid)
}
