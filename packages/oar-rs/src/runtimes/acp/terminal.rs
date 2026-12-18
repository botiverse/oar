//! ACP client terminals are owned by a single connection. Independent output
//! readers let a long waitForExit coexist with output, kill and release.
use super::*;
use std::{
    collections::HashMap,
    sync::atomic::{AtomicBool, Ordering},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    sync::watch,
};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Buffer {
    bytes: Vec<u8>,
    truncated: bool,
}
struct Terminal {
    owner: String,
    output: Arc<Mutex<Buffer>>,
    cancel: CancellationToken,
    terminate: CancellationToken,
    done: watch::Receiver<Option<Value>>,
}
impl Terminal {
    async fn wait(&self) -> Result<Value> {
        let mut rx = self.done.clone();
        let result = rx
            .wait_for(Option::is_some)
            .await
            .map_err(|_| Error::Cancelled)?
            .clone();
        result.ok_or(Error::Cancelled)
    }
}
impl Drop for Terminal {
    fn drop(&mut self) {
        self.cancel.cancel()
    }
}
pub(super) struct Terminals {
    active: Mutex<HashMap<String, Arc<Terminal>>>,
    env: Environment,
    cwd: std::path::PathBuf,
    shell: bool,
    closed: AtomicBool,
}
async fn collect(mut pipe: impl AsyncRead + Unpin, output: Arc<Mutex<Buffer>>, limit: usize) {
    let mut block = [0u8; 8192];
    while let Ok(length) = pipe.read(&mut block).await {
        if length == 0 {
            break;
        }
        let mut buf = output.lock();
        buf.bytes.extend_from_slice(&block[..length]);
        if buf.bytes.len() > limit {
            let end = buf.bytes.len() - limit;
            buf.bytes.drain(..end);
            buf.truncated = true;
            let extra = buf
                .bytes
                .iter()
                .take_while(|b| (**b & 0xc0) == 0x80)
                .count();
            buf.bytes.drain(..extra);
        }
    }
}
impl Terminals {
    pub fn new(o: &SessionOptions, shell: bool) -> Self {
        Self {
            active: Default::default(),
            env: o.env.clone(),
            cwd: o.cwd.clone(),
            shell,
            closed: AtomicBool::new(false),
        }
    }
    pub fn stop(&self) {
        let active = self.active.lock();
        self.closed.store(true, Ordering::Release);
        for term in active.values() {
            term.cancel.cancel();
        }
    }
    async fn stop_selected(terms: Vec<Arc<Terminal>>) -> Result<u32> {
        let count = terms.len() as u32;
        for term in &terms {
            term.cancel.cancel();
        }
        tokio::time::timeout(Duration::from_secs(3), async {
            for term in terms {
                term.wait().await?;
            }
            Ok(count)
        })
        .await
        .map_err(|_| Error::timeout("ACP terminal exit"))?
    }
    pub async fn end(&self, owner: &str, ids: &HashSet<String>) -> Result<u32> {
        let running = self
            .active
            .lock()
            .iter()
            .filter(|(id, term)| {
                ids.contains(*id) && owner == term.owner && term.done.borrow().is_none()
            })
            .map(|(_, term)| term.clone())
            .collect();
        Self::stop_selected(running).await
    }
    pub async fn dispose(&self) -> Result<()> {
        self.stop();
        let all = self.active.lock().drain().map(|(_, term)| term).collect();
        Self::stop_selected(all).await.map(|_| ())
    }
    fn create(&self, p: &Value) -> Result<Value> {
        let cmd = key(p, "command");
        if cmd.is_empty() {
            return Err(Error::invalid("missing terminal command"));
        }
        let limit = if p["outputByteLimit"].is_null() {
            4194304
        } else {
            p["outputByteLimit"]
                .as_f64()
                .filter(|x| *x >= 0.)
                .ok_or_else(|| Error::invalid("invalid outputByteLimit"))?
                .min(16777216.) as usize
        };
        let cwd = text(p, "cwd")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| self.cwd.clone());
        if !cwd.is_absolute() {
            return Err(Error::invalid("ACP terminal cwd must be an absolute path"));
        }
        let mut env = self.env.clone();
        for var in list(&p["env"]) {
            crate::installation::set_env_value(
                &mut env,
                key(var, "name"),
                text(var, "value").ok_or_else(|| Error::invalid("invalid terminal environment"))?,
            );
        }
        let launch = if self.shell && p.get("args").is_none() {
            if cfg!(windows) {
                Launch::new("cmd.exe").args(["/C", cmd])
            } else {
                Launch::new("/bin/sh").args(["-c", cmd])
            }
        } else {
            let args = list(&p["args"])
                .iter()
                .map(|v| {
                    v.as_str()
                        .ok_or_else(|| Error::invalid("invalid terminal argument"))
                })
                .collect::<Result<Vec<_>>>()?;
            Launch::new(cmd).args(args)
        }
        .env(&env)
        .cwd(&cwd);
        let mut active = self.active.lock();
        if self.closed.load(Ordering::Acquire) {
            return Err(Error::invalid("ACP terminal host has closed"));
        }
        let (mut child, mut group) = launch.spawn()?;
        drop(child.stdin.take());
        let out = child.stdout.take().unwrap();
        let err = child.stderr.take().unwrap();
        let output = Arc::new(Mutex::new(Buffer::default()));
        let cancel = CancellationToken::new();
        let terminate = CancellationToken::new();
        let (tx, done) = watch::channel(None);
        let terminal = Arc::new(Terminal {
            owner: key(p, "sessionId").into(),
            output: output.clone(),
            cancel: cancel.clone(),
            terminate: terminate.clone(),
            done,
        });
        let id = new_id();
        active.insert(id.clone(), terminal);
        tokio::spawn(async move {
            let wait = async {
                let mut terminating = false;
                let status = loop {
                    tokio::select! {
                        _=cancel.cancelled()=>{group.kill();let _=child.start_kill();break child.wait().await}
                        _=terminate.cancelled(), if !terminating => { terminating = true; group.terminate(); }
                        v=child.wait()=>break v,
                    }
                };
                group.kill();
                Ok(status.ok())
            };
            let pipes = async {
                Ok(tokio::join!(
                    collect(out, output.clone(), limit),
                    collect(err, output.clone(), limit)
                ))
            };
            let (status, drained) = crate::process::wait_with_pipes(wait, pipes)
                .await
                .unwrap_or_default();
            if drained.is_none() {
                output.lock().truncated = true;
            }
            #[cfg(unix)]
            let signal = status
                .as_ref()
                .and_then(|s| {
                    use std::os::unix::process::ExitStatusExt;
                    s.signal()
                })
                .and_then(|s| nix::sys::signal::Signal::try_from(s).ok())
                .map(|s| s.to_string());
            #[cfg(not(unix))]
            let signal: Option<String> = None;
            tx.send_replace(Some(
                json!({"exitCode":status.and_then(|s|s.code()),"signal":signal}),
            ));
        });
        Ok(json!({"terminalId":id}))
    }
    pub async fn handle(&self, method: &str, p: &Value) -> Result<Value> {
        if method == "terminal/create" {
            return self.create(p);
        }
        let id = key(p, "terminalId");
        let terminal = self
            .active
            .lock()
            .get(id)
            .filter(|t| t.owner == key(p, "sessionId"))
            .cloned()
            .ok_or_else(|| Error::invalid("unknown ACP terminal"))?;
        match method {
            "terminal/output" => {
                let buf = terminal.output.lock();
                let mut result =
                    json!({"output":String::from_utf8_lossy(&buf.bytes),"truncated":buf.truncated});
                set(&mut result, "exitStatus", terminal.done.borrow().clone());
                Ok(result)
            }
            "terminal/wait_for_exit" | "terminal/waitForExit" => terminal.wait().await,
            "terminal/kill" => {
                terminal.terminate.cancel();
                Ok(json!({}))
            }
            "terminal/release" => {
                self.active.lock().remove(id);
                Self::stop_selected(vec![terminal]).await?;
                Ok(json!({}))
            }
            _ => Err(Error::invalid("unknown terminal operation")),
        }
    }
}
impl Drop for Terminals {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn exited_terminal_with_inherited_pipes_is_truncated_and_releasable() {
        let o =
            SessionOptions::new(std::env::current_dir().unwrap()).env("OAR_TEST_HOLD_PIPES", "1");
        let t = Terminals::new(&o, false);
        let created = t
            .create(&json!({
                "sessionId":"s", "command": std::env::current_exe().unwrap(),
                "args":["--exact","process::tests::held_pipes_peer","--nocapture"]
            }))
            .unwrap();
        let p = json!({"sessionId":"s","terminalId":created["terminalId"]});
        let status =
            tokio::time::timeout(Duration::from_secs(2), t.handle("terminal/waitForExit", &p))
                .await
                .unwrap()
                .unwrap();
        assert_eq!(status["exitCode"], 0);
        let report = t.handle("terminal/output", &p).await.unwrap();
        assert_eq!(report["truncated"], true);
        assert!(
            report["output"]
                .as_str()
                .unwrap()
                .contains("probe diagnostic")
        );
        t.handle("terminal/release", &p).await.unwrap();
        t.dispose().await.unwrap();
    }
}

#[cfg(test)]
mod environment_tests {
    use super::*;

    #[test]
    fn print_terminal_path() {
        if std::env::var_os("OAR_TEST_TERMINAL_ENV").is_some() {
            println!("terminal-path={}", std::env::var("PATH").unwrap());
        }
    }

    #[tokio::test]
    async fn terminal_override_wins_over_inherited_mixed_case_key() {
        let o = SessionOptions::new(std::env::current_dir().unwrap())
            .env("Path", "inherited")
            .env("OAR_TEST_TERMINAL_ENV", "1");
        let t = Terminals::new(&o, false);
        let created = t.create(&json!({
            "sessionId":"s", "command":std::env::current_exe().unwrap(),
            "args":["--exact","runtimes::acp::terminal::environment_tests::print_terminal_path","--nocapture"],
            "env":[{"name":"PATH","value":"from-acp"}]
        })).unwrap();
        let params = json!({"sessionId":"s","terminalId":created["terminalId"]});
        let status = tokio::time::timeout(
            Duration::from_secs(5),
            t.handle("terminal/waitForExit", &params),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(status["exitCode"], 0);
        let report = t.handle("terminal/output", &params).await.unwrap();
        assert!(
            report["output"]
                .as_str()
                .unwrap()
                .contains("terminal-path=from-acp"),
            "{report}"
        );
        t.dispose().await.unwrap();
    }
}
