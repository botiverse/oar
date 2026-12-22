//! Best-effort POSIX host-death guard, independent of the Tokio executor.
//! The control pipe is close-on-exec. The guardian sees EOF even on SIGKILL.
use super::*;
use std::os::fd::AsFd;

pub(super) struct Guardian(tokio::sync::Mutex<Option<ChildStdin>>);
impl Guardian {
    pub fn start(pid: u32, input: &ChildStdin, grace: Duration) -> Self {
        Self(tokio::sync::Mutex::new(Self::spawn(pid, input, grace).ok()))
    }

    fn spawn(pid: u32, input: &ChildStdin, grace: Duration) -> std::io::Result<ChildStdin> {
        let keep_alive = input.as_fd().try_clone_to_owned()?;
        let mut guard = Command::new("/bin/sh")
            .args(["-c", include_str!("guardian.sh"), "oar-guardian"])
            .arg(pid.to_string())
            .arg(std::process::id().to_string())
            .arg(grace.as_millis().to_string())
            .env_clear()
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .env("LC_ALL", "C")
            .env("TZ", "UTC")
            .current_dir("/")
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::from(keep_alive))
            .stderr(Stdio::null())
            .kill_on_drop(false)
            .spawn()?;
        let control = guard.stdin.take().expect("piped guardian stdin");
        tokio::spawn(async move {
            let _ = guard.wait().await;
        });
        Ok(control)
    }
    pub async fn close_input(&self) {
        if let Some(input) = self.0.lock().await.as_mut() {
            let _ = input.write_all(b"eof\n").await;
        }
    }
    pub async fn release(&self) {
        if let Some(mut input) = self.0.lock().await.take() {
            let _ = input.write_all(b"release\n").await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::process::CommandExt;

    // Real children are launched only in these helper subprocesses. Each
    // descendant has its own finite lifetime even if the test fails.
    #[test]
    fn runtime_peer() {
        if std::env::var_os("OAR_TEST_GUARD_RUNTIME").is_none() {
            return;
        }
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("12")
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        println!("helper={}", child.id());
        std::thread::spawn(move || child.wait());
        let _ = std::io::stdin().read_line(&mut String::new());
    }
    async fn tree() -> (Arc<Process>, u32) {
        let launch = Launch::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "process::guardian::tests::runtime_peer",
                "--nocapture",
            ])
            .env(&Environment::from([(
                "OAR_TEST_GUARD_RUNTIME".into(),
                Some("1".into()),
            )]));
        let (proc, mut rx) = Process::open(&launch).unwrap();
        while let Some(Message::Line(s)) = rx.recv().await {
            if let Some((_, v)) = s.split_once("helper=") {
                return (proc, v.trim().parse().unwrap());
            }
        }
        panic!("no helper announced");
    }
    async fn gone(pids: &[u32]) {
        timeout(Duration::from_secs(5), async {
            loop {
                let table = snapshot::read().await.unwrap();
                if !pids.iter().any(|&p| table.contains(p)) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(60)).await;
            }
        })
        .await
        .expect("runtime process survived teardown");
    }

    #[tokio::test]
    async fn close_lets_eof_hooks_finish_even_after_stdout_closes() {
        let dir = tempfile::tempdir().unwrap();
        let launch = Launch::new("/bin/sh")
            .cwd(dir.path())
            .args(["-c", "read -r line; exec 1>&-; sleep 1.2; echo done > hook"]);
        let (process, _rx) = Process::open(&launch).unwrap();
        let exit = timeout(Duration::from_secs(5), process.close())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(exit.code, Some(0), "{exit:?}");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("hook")).unwrap(),
            "done\n"
        );
    }

    #[test]
    fn grace_is_nonnegative_milliseconds_with_a_ten_second_default() {
        for value in [
            None,
            Some(""),
            Some("-1"),
            Some("NaN"),
            Some("inf"),
            Some("bad"),
        ] {
            assert_eq!(kill_grace(value), Duration::from_secs(10));
        }
        assert_eq!(kill_grace(Some(" 0 ")), Duration::ZERO);
        assert_eq!(kill_grace(Some("1234.5")), Duration::from_millis(1235));
    }

    #[tokio::test]
    async fn a_short_grace_bounds_a_child_that_ignores_eof() {
        let launch = Launch::new("/bin/sleep").args(["12"]);
        let (process, _rx) = Process::open_with_grace(&launch, Duration::from_millis(100)).unwrap();
        let exit = timeout(Duration::from_secs(4), process.close())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(exit.code, None);
    }

    #[tokio::test]
    async fn normal_termination_and_guardian_eof_allow_both_term_hooks_to_finish() {
        for host_gone in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let launch = Launch::new("/bin/sh").cwd(dir.path()).args([
                "-c",
                r#"
                trap 'sleep 1; : > runtime.done; wait "$tool"; exit 0' TERM
                /bin/sh -c 'trap "sleep 1; : > tool.done; exit 0" TERM; echo ready; sleep 12' &
                tool=$!
                wait "$tool"
                "#,
            ]);
            let (process, mut rx) =
                Process::open_with_grace(&launch, Duration::from_secs(3)).unwrap();
            let msg = timeout(Duration::from_secs(4), rx.recv()).await.unwrap();
            assert!(matches!(msg, Some(Message::Line(line)) if line == "ready"));
            if host_gone {
                // Close the control pipe without "release", like host SIGKILL.
                drop(process.guardian.0.lock().await.take().unwrap());
            }
            let exit = timeout(Duration::from_secs(5), async {
                if host_gone {
                    process.wait().await.unwrap()
                } else {
                    process.terminate().await.unwrap()
                }
            })
            .await
            .unwrap();
            assert_eq!(exit.code, Some(0), "guardian={host_gone} {exit:?}");
            assert!(dir.path().join("runtime.done").is_file());
            assert!(dir.path().join("tool.done").is_file());
        }
    }

    #[tokio::test]
    async fn closes_detached_descendants_for_eof_signal_stop_and_drop() {
        for how in ["eof", "term", "stop", "drop"] {
            let (p, helper) = tree().await;
            let pid = p.pid;
            match how {
                "eof" => assert_eq!(p.close().await.unwrap().code, Some(0)),
                "term" => {
                    p.terminate().await.unwrap();
                }
                "stop" => {
                    p.stop();
                    p.close().await.unwrap();
                }
                _ => drop(p),
            }
            gone(&[pid, helper]).await;
        }
    }

    #[tokio::test]
    async fn host_peer() {
        let Some(path) = std::env::var_os("OAR_TEST_GUARD_HOST") else {
            return;
        };
        let (p, helper) = tree().await;
        // Let the independent guardian verify the host/child relationship.
        tokio::time::sleep(Duration::from_millis(350)).await;
        std::fs::write(path, format!("{} {helper}", p.pid)).unwrap();
        tokio::time::sleep(Duration::from_secs(10)).await;
        p.close().await.unwrap();
    }

    #[tokio::test]
    async fn host_sigkill_closes_runtime_and_detached_helper() {
        let dir = tempfile::tempdir().unwrap();
        let ready = dir.path().join("ready");
        let mut host = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "process::guardian::tests::host_peer"])
            .env("OAR_TEST_GUARD_HOST", &ready)
            .stdout(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let pids = timeout(Duration::from_secs(5), async {
            loop {
                let ids = std::fs::read_to_string(&ready)
                    .unwrap_or_default()
                    .split_whitespace()
                    .filter_map(|s| s.parse::<u32>().ok())
                    .collect::<Vec<_>>();
                if ids.len() == 2 {
                    return ids;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        host.kill().await.unwrap();
        gone(&pids).await;
    }
}
