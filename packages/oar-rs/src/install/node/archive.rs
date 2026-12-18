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
fn redirect_allowed(url: &reqwest::Url, hops: usize) -> bool {
    hops <= 10 && url.scheme() == "https" && url.username().is_empty() && url.password().is_none()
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
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if redirect_allowed(attempt.url(), attempt.previous().len()) {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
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
    publish(&from, &destination, release.version).map_err(io_error)
}

// Windows cannot rename a directory onto even an empty directory. Move
// interrupted installs aside on the same volume. Preserve nonempty leftovers
// rather than recursively deleting files we did not create.
fn publish(from: &Path, destination: &Path, version: Version) -> std::io::Result<Toolchain> {
    let existing = || layout(destination, version.clone());
    let mut backup = None;
    match destination.symlink_metadata() {
        Ok(metadata) => {
            if !metadata.is_dir() {
                return Err(std::io::ErrorKind::AlreadyExists.into());
            }
            if let Some(tool) = existing() {
                return Ok(tool);
            }
            let stale =
                destination.with_file_name(format!(".incomplete-node-v{version}-{}", new_id()));
            match fs::rename(destination, &stale) {
                Ok(()) => backup = Some(stale),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return existing().ok_or(e),
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }

    // A concurrent installer may have won between inspection and rename.
    let source = backup
        .as_deref()
        .filter(|saved| layout(saved, version.clone()).is_some())
        .unwrap_or(from);
    if let Err(e) = fs::rename(source, destination) {
        if let Some(tool) = existing() {
            return Ok(tool);
        }
        if let Some(saved) = backup {
            let _ = fs::rename(saved, destination);
        }
        return Err(e);
    }
    if let Some(saved) = backup {
        let _ = fs::remove_dir(saved);
    }
    existing().ok_or_else(|| std::io::ErrorKind::InvalidData.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allow_up_to_ten_https_cdn_redirects_without_credentials() {
        let allowed = |url: &str, hops| redirect_allowed(&url.parse().unwrap(), hops);
        assert!(allowed("https://cdn.example.test/node-v24.zip", 1));
        assert!(allowed("https://cdn.example.test/node-v24.zip", 10));
        assert!(!allowed("https://cdn.example.test/node-v24.zip", 11));
        assert!(!allowed("http://cdn.example.test/node-v24.zip", 1));
        assert!(!allowed("https://user:password@cdn.example.test/", 1));
        assert!(!allowed("file:///tmp/node-v24.zip", 1));
    }

    fn stage(dir: &Path, name: &str) -> PathBuf {
        let root = dir.join(name);
        let bin = if cfg!(windows) {
            root.clone()
        } else {
            root.join("bin")
        };
        fs::create_dir_all(&bin).unwrap();
        fs::write(node_in(&bin), name).unwrap();
        fs::write(bin.join(if cfg!(windows) { "npm.cmd" } else { "npm" }), "").unwrap();
        root
    }

    #[test]
    fn publishing_recovers_empty_and_partial_directories_and_keeps_a_winner() {
        for partial in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let dir = tmp.path();
            let dest = dir.join("node-v24.24.0");
            fs::create_dir(&dest).unwrap();
            if partial {
                fs::write(dest.join("partial"), "keep").unwrap();
            }
            let version = Version::new(24, 24, 0);
            let source = stage(dir, "first");
            let tool = publish(&source, &dest, version.clone()).unwrap();
            assert_eq!(fs::read_to_string(node_in(&tool.bin)).unwrap(), "first");
            let other = stage(dir, "second");
            let winner = publish(&other, &dest, version).unwrap();
            assert_eq!(fs::read_to_string(node_in(&winner.bin)).unwrap(), "first");
            assert!(other.exists());
            let leftovers: Vec<_> = fs::read_dir(dir)
                .unwrap()
                .flatten()
                .map(|f| f.path())
                .filter(|p| *p != other && *p != dest)
                .collect();
            assert_eq!(leftovers.len(), usize::from(partial));
            if partial {
                assert_eq!(
                    fs::read_to_string(leftovers[0].join("partial")).unwrap(),
                    "keep"
                );
            }
        }
    }

    #[test]
    fn publishing_restores_on_failure_and_refuses_unrelated_files() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let dest = dir.join("node-v24.24.0");
        fs::create_dir(&dest).unwrap();
        let version = Version::new(24, 24, 0);
        assert!(publish(&dir.join("missing"), &dest, version.clone()).is_err());
        assert!(dest.is_dir());
        fs::remove_dir(&dest).unwrap();
        fs::write(&dest, "user file").unwrap();
        assert!(publish(&stage(dir, "new"), &dest, version).is_err());
        assert_eq!(fs::read_to_string(dest).unwrap(), "user file");
    }

    #[cfg(unix)]
    #[test]
    fn publishing_never_follows_a_link_to_another_toolchain() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let dest = dir.join("node-v24.24.0");
        let old = stage(dir, "previous");
        std::os::unix::fs::symlink(&old, &dest).unwrap();
        assert!(publish(&stage(dir, "new"), &dest, Version::new(24, 24, 0)).is_err());
        assert_eq!(fs::read_link(dest).unwrap(), old);
    }
}
