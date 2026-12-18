//! Bounded, shell-free process launches shared by probes and interactive transports.
use crate::*;
use futures_util::StreamExt;
use parking_lot::Mutex;
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::{Child, ChildStdin, Command},
    sync::{mpsc, watch},
    time::timeout,
};
use tokio_util::{
    codec::{FramedRead, LinesCodec},
    sync::CancellationToken,
};

const QUERY_LIMIT: usize = 8 * 1024 * 1024;
const ERROR_TAIL: usize = 8192;
const FRAME_LIMIT: usize = 64 * 1024 * 1024;
#[derive(Clone)]
pub(crate) struct Launch {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub clean: bool,
    pub env: Environment,
    pub cwd: Option<PathBuf>,
    pub redactor: Redactor,
}
impl Launch {
    pub fn new(program: impl Into<PathBuf>) -> Self {
        Self {
            program: program.into(),
            args: vec![],
            clean: false,
            env: Environment::new(),
            cwd: None,
            redactor: Redactor::default(),
        }
    }
    pub fn args(mut self, args: impl IntoIterator<Item = impl Into<String>>) -> Self {
        self.args.extend(args.into_iter().map(Into::into));
        self
    }
    pub fn env(mut self, env: &Environment) -> Self {
        self.env.extend(env.clone());
        self.redactor = Redactor::from_options(&SessionOptions {
            env: env.clone(),
            ..SessionOptions::default()
        });
        self
    }
    pub fn cwd(mut self, path: &Path) -> Self {
        self.cwd = Some(path.into());
        self
    }
    pub fn with_options(mut self, opts: &SessionOptions) -> Self {
        self.cwd = Some(opts.cwd.clone());
        self.env.extend(opts.env.clone());
        self.redactor = Redactor::from_options(opts);
        self
    }
    pub fn command(&self) -> Result<Command> {
        let mut c = Command::new(&self.program);
        if self.args.iter().any(|s| s.contains('\0'))
            || self.env.iter().any(|(k, v)| {
                k.is_empty()
                    || k.contains(['=', '\0'])
                    || v.as_ref().is_some_and(|s| s.contains('\0'))
            })
        {
            return Err(Error::invalid("invalid launch arguments or environment"));
        }
        if self.clean {
            c.env_clear();
        }
        c.args(&self.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for (k, v) in &self.env {
            if let Some(v) = v {
                c.env(k, v);
            } else {
                c.env_remove(k);
            }
        }
        if let Some(dir) = &self.cwd {
            c.current_dir(dir);
        }
        #[cfg(unix)]
        c.process_group(0);
        Ok(c)
    }
    pub(crate) fn spawn(&self) -> Result<(Child, OwnedGroup)> {
        let child = self.command()?.spawn().map_err(|e| {
            Error::Unavailable(format!(
                "could not start {} ({})",
                self.program
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy(),
                e.kind()
            ))
        })?;
        let group = OwnedGroup { pid: child.id() };
        Ok((child, group))
    }
    pub async fn capture(&self, limit: Duration, input: Option<&[u8]>) -> Result<Output> {
        let (mut child, mut group) = self.spawn()?;
        let (mut stdin, stdout, stderr) = (
            child.stdin.take().unwrap(),
            child.stdout.take().unwrap(),
            child.stderr.take().unwrap(),
        );
        let task = async {
            let feed = async move {
                if let Some(input) = input {
                    stdin.write_all(input).await?;
                }
                drop(stdin);
                Ok::<(), Error>(())
            };
            let wait = async {
                let status = child.wait().await?;
                // A descendant must not keep inherited query pipes open.
                group.kill();
                Ok::<_, Error>(status)
            };
            let (status, stdout, stderr, _) =
                tokio::try_join!(wait, read_capped(stdout), read_capped(stderr), feed)?;
            Ok::<_, Error>(Output {
                success: status.success(),
                code: status.code(),
                stdout: String::from_utf8_lossy(&stdout).into_owned(),
                stderr: self.redactor.text(&String::from_utf8_lossy(&stderr)),
            })
        };
        match timeout(limit, task).await {
            Ok(Ok(out)) => Ok(out),
            other => {
                group.kill();
                let _ = child.start_kill();
                let _ = timeout(Duration::from_secs(2), child.wait()).await;
                match other {
                    Ok(Err(err)) => Err(err),
                    _ => Err(Error::timeout("runtime query")),
                }
            }
        }
    }
}
async fn read_capped(reader: impl AsyncRead + Unpin) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader
        .take(QUERY_LIMIT as u64 + 1)
        .read_to_end(&mut bytes)
        .await?;
    if bytes.len() > QUERY_LIMIT {
        return Err(Error::protocol("runtime query exceeded output limit"));
    }
    Ok(bytes)
}
pub(crate) struct Output {
    pub success: bool,
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}
/// Only signal groups we created, never a PID supplied by a provider.
pub(crate) struct OwnedGroup {
    pid: Option<u32>,
}
impl OwnedGroup {
    /// Graceful terminal/kill. Keep ownership for release or forced disposal.
    pub(crate) fn terminate(&mut self) {
        #[cfg(unix)]
        if let Some(id) = self.pid.filter(|id| *id > 1 && *id <= i32::MAX as u32) {
            use nix::{
                sys::signal::{Signal, killpg},
                unistd::Pid,
            };
            let _ = killpg(Pid::from_raw(id as i32), Signal::SIGTERM);
        }
        #[cfg(windows)]
        self.kill();
    }
    pub(crate) fn kill(&mut self) {
        if let Some(id) = self.pid.take() {
            #[cfg(unix)]
            {
                use nix::{
                    sys::signal::{Signal, killpg},
                    unistd::Pid,
                };
                if id > 1 && id <= i32::MAX as u32 {
                    let _ = killpg(Pid::from_raw(id as i32), Signal::SIGKILL);
                }
            }
            #[cfg(windows)]
            {
                let _ = std::process::Command::new("taskkill.exe")
                    .args(["/T", "/F", "/PID", &id.to_string()])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
        }
    }
}
impl Drop for OwnedGroup {
    fn drop(&mut self) {
        self.kill()
    }
}
#[derive(Debug, Clone)]
pub(crate) struct Exit {
    pub code: Option<i32>,
    pub reason: Option<String>,
}
pub(crate) enum Message {
    Line(String),
    Exit(Exit),
}
pub(crate) mod snapshot;
pub(crate) struct Process {
    pub(crate) pid: u32,
    stdin: tokio::sync::Mutex<Option<ChildStdin>>,
    cancel: CancellationToken,
    exit: watch::Receiver<Option<Exit>>,
    #[cfg(unix)]
    family: Arc<snapshot::family::Family>,
}
impl Drop for Process {
    fn drop(&mut self) {
        self.cancel.cancel()
    }
}
/// Only publish complete lines. A truncated prefix could expose part of a
/// credential after the beginning of the value has fallen out of the tail.
#[derive(Default)]
pub(crate) struct DiagnosticTail {
    bytes: Vec<u8>,
    partial: bool,
}
impl DiagnosticTail {
    pub(crate) fn append(&mut self, input: &[u8]) {
        let removed = (self.bytes.len() + input.len()).saturating_sub(ERROR_TAIL);
        if removed > 0 {
            self.partial = if removed <= self.bytes.len() {
                self.bytes[removed - 1] != b'\n'
            } else {
                input[removed - self.bytes.len() - 1] != b'\n'
            };
        }
        if input.len() >= ERROR_TAIL {
            self.bytes.clear();
            self.bytes
                .extend_from_slice(&input[input.len() - ERROR_TAIL..]);
        } else {
            self.bytes.drain(..removed);
            self.bytes.extend_from_slice(input);
        }
    }
    pub(crate) fn report(&self, redactor: &Redactor) -> Option<String> {
        static SHAPE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(r"(?-u:\b(?:sk-[\w-]{16,}|eyJ[\w-]+\.[\w-]+\.[\w-]+))").unwrap()
        });
        let offset = if self.partial {
            self.bytes.iter().position(|&b| b == b'\n')? + 1
        } else {
            0
        };
        let text = redactor.text(&String::from_utf8_lossy(&self.bytes[offset..]));
        let text = SHAPE.replace_all(&text, "[redacted]");
        let text = text.trim_end();
        (!text.is_empty()).then(|| text.to_string())
    }
}
async fn tail(mut reader: impl AsyncRead + Unpin, tail: Arc<Mutex<DiagnosticTail>>) {
    let mut buf = [0; 4096];
    while let Ok(n) = reader.read(&mut buf).await {
        if n == 0 {
            break;
        }
        tail.lock().append(&buf[..n]);
    }
}
impl Process {
    pub fn open(launch: &Launch) -> Result<(Arc<Self>, mpsc::UnboundedReceiver<Message>)> {
        let (mut child, mut group) = launch.spawn()?;
        let pid = child
            .id()
            .ok_or_else(|| Error::protocol("missing child pid"))?;
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let (send, rx) = mpsc::unbounded_channel();
        let (done, exit) = watch::channel(None);
        let cancel = CancellationToken::new();
        #[cfg(unix)]
        let family = Arc::new(snapshot::family::Family::default());
        let own = Arc::new(Self {
            pid,
            stdin: tokio::sync::Mutex::new(Some(stdin)),
            cancel: cancel.clone(),
            exit,
            #[cfg(unix)]
            family: family.clone(),
        });
        let redactor = launch.redactor.clone();
        tokio::spawn(async move {
            let errors = Arc::new(Mutex::new(DiagnosticTail::default()));
            let mut drain = tokio::spawn(tail(stderr, errors.clone()));
            let mut lines = FramedRead::new(stdout, LinesCodec::new_with_max_length(FRAME_LIMIT));
            let mut eof = false;
            let mut failure = None;
            let status = loop {
                tokio::select! {
                    _=cancel.cancelled()=>{group.kill();let _=child.start_kill();break child.wait().await}
                    line=lines.next(),if !eof=>match line{
                        Some(Ok(line))=>if !line.trim().is_empty()&&send.send(Message::Line(line)).is_err(){cancel.cancel()},
                        Some(Err(_))=>{failure=Some("invalid or oversized runtime frame".into());cancel.cancel()},
                        None=>{eof=true;}
                    },
                    status=child.wait()=>break status,
                    _=tokio::time::sleep(Duration::from_millis(500)),if eof=>{failure=Some("runtime closed its output stream".into());cancel.cancel()}
                }
            };
            group.kill();
            if !eof && !cancel.is_cancelled() {
                let _ = timeout(Duration::from_millis(500), async {
                    while let Some(Ok(line)) = lines.next().await {
                        if !line.trim().is_empty() && send.send(Message::Line(line)).is_err() {
                            break;
                        }
                    }
                })
                .await;
            }
            if timeout(Duration::from_millis(500), &mut drain)
                .await
                .is_err()
            {
                drain.abort()
            }
            let code = status.ok().and_then(|s| s.code());
            let reason = failure.or_else(|| {
                if code == Some(0) || cancel.is_cancelled() {
                    return None;
                }
                errors.lock().report(&redactor)
            });
            #[cfg(unix)]
            let reason = match family.finish(pid).await {
                Ok(()) => reason,
                Err(e) => {
                    let suffix = format!("process cleanup unconfirmed: {e}");
                    Some(reason.map_or_else(|| suffix.clone(), |msg| format!("{msg}. {suffix}")))
                }
            };
            let result = Exit { code, reason };
            let _ = send.send(Message::Exit(result.clone()));
            done.send_replace(Some(result));
        });
        Ok((own, rx))
    }
    pub async fn send(&self, value: &Value) -> Result<()> {
        let mut line = serde_json::to_vec(value)?;
        line.push(b'\n');
        let mut guard = self.stdin.lock().await;
        let input = guard
            .as_mut()
            .ok_or_else(|| Error::Unavailable("runtime input closed".into()))?;
        match timeout(Duration::from_secs(15), input.write_all(&line)).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(e)) => {
                self.cancel.cancel();
                Err(e.into())
            }
            Err(_) => {
                self.cancel.cancel();
                Err(Error::timeout("runtime write"))
            }
        }
    }
    pub async fn wait(&self) -> Option<Exit> {
        let mut rx = self.exit.clone();

        rx.wait_for(Option::is_some).await.ok()?.clone()
    }
    pub async fn capture_descendants(&self) {
        #[cfg(unix)]
        if !self.exited() {
            self.family.capture(self.pid).await;
        }
    }
    pub async fn terminate(&self) -> Result<Exit> {
        #[cfg(unix)]
        if !self.exited() && self.pid > 1 && self.pid <= i32::MAX as u32 {
            use nix::{
                sys::signal::{Signal, killpg},
                unistd::Pid,
            };
            let _ = killpg(Pid::from_raw(self.pid as i32), Signal::SIGTERM);
            if let Ok(Some(exit)) = timeout(Duration::from_secs(1), self.wait()).await {
                return Ok(exit);
            }
        }
        self.stop();
        self.close().await
    }
    pub fn exited(&self) -> bool {
        self.exit.borrow().is_some()
    }
    pub fn stop(&self) {
        self.cancel.cancel()
    }
    pub async fn close(&self) -> Result<Exit> {
        let mut done = self.exit.clone();
        if let Some(exit) = done.borrow().clone() {
            return Ok(exit);
        }
        if let Ok(mut stdin) = self.stdin.try_lock() {
            stdin.take();
        }
        if timeout(Duration::from_millis(800), done.wait_for(Option::is_some))
            .await
            .is_err()
        {
            self.stop()
        }
        let result = timeout(Duration::from_secs(3), done.wait_for(Option::is_some))
            .await
            .map_err(|_| Error::timeout("child termination"))?
            .map_err(|_| Error::protocol("child monitor stopped"))?
            .clone();
        result.ok_or_else(|| Error::protocol("missing child exit"))
    }
    pub async fn resources(&self) -> Result<Option<SessionResources>> {
        if self.exit.borrow().is_some() {
            return Ok(None);
        }
        #[cfg(unix)]
        {
            let output = Launch::new("ps")
                .args(["-axo", "pid=,ppid=,rss="])
                .capture(Duration::from_secs(3), None)
                .await?;
            if !output.success {
                return Ok(None);
            }
            let mut rows = Vec::new();
            for line in output.stdout.lines() {
                let mut cells = line.split_whitespace();
                if let (Some(pid), Some(ppid), Some(rss)) =
                    (cells.next(), cells.next(), cells.next())
                    && let (Ok(pid), Ok(ppid), Ok(rss)) =
                        (pid.parse::<u32>(), ppid.parse::<u32>(), rss.parse::<u64>())
                {
                    rows.push((pid, ppid, rss))
                }
            }
            if self.exit.borrow().is_some() || !rows.iter().any(|r| r.0 == self.pid) {
                return Ok(None);
            }
            let mut tree = std::collections::HashSet::from([self.pid]);
            loop {
                let n = tree.len();
                for &(pid, parent, _) in &rows {
                    if tree.contains(&parent) {
                        tree.insert(pid);
                    }
                }
                if n == tree.len() {
                    break;
                }
            }
            let rss = rows
                .iter()
                .filter(|r| tree.contains(&r.0))
                .map(|r| r.2 * 1024)
                .sum();
            Ok(Some(SessionResources {
                rss,
                processes: tree.len(),
                scope: None,
            }))
        }
        #[cfg(not(unix))]
        Ok(None)
    }
}

/// Installer output is diagnostic. Keep draining after reaching the limit so
/// verbose package managers can finish and still report their final error.
pub(crate) struct IsolatedOutput {
    pub code: Option<i32>,
    pub timed_out: bool,
    pub output: String,
}
async fn last_megabyte(mut reader: impl AsyncRead + Unpin) -> String {
    const CAP: usize = 1024 * 1024;
    let mut buf = vec![0; 8192];
    let mut bytes = std::collections::VecDeque::new();
    while let Ok(n) = reader.read(&mut buf).await {
        if n == 0 {
            break;
        }
        let excess = (bytes.len() + n).saturating_sub(CAP);
        bytes.drain(..excess);
        bytes.extend(&buf[..n]);
    }
    String::from_utf8_lossy(bytes.make_contiguous()).into_owned()
}
impl Launch {
    pub async fn isolated(
        &self,
        input: Option<std::fs::File>,
        limit: Duration,
        label: &str,
        total: Duration,
    ) -> Result<IsolatedOutput> {
        let mut command = self.command()?;
        command.stdin(input.map_or_else(Stdio::null, Stdio::from));
        let mut child = command.spawn()?;
        let mut group = OwnedGroup { pid: child.id() };
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let wait = async {
            let code = match timeout(limit, child.wait()).await {
                Ok(status) => (status?.code(), false),
                Err(_) => {
                    group.kill();
                    let _ = child.start_kill();
                    let _ = child.wait().await;
                    (None, true)
                }
            };
            group.kill();
            Ok::<_, Error>(code)
        };
        let (status, stdout, stderr) =
            tokio::join!(wait, last_megabyte(stdout), last_megabyte(stderr));
        let (code, timed_out) = status?;
        let mut output = self.redactor.text(&format!("{stdout}{stderr}"));
        if timed_out {
            output.push_str(&format!(
                "\n[oar: stopped the {label} after {} ms]\n",
                total.as_millis()
            ))
        }
        Ok(IsolatedOutput {
            code,
            timed_out,
            output,
        })
    }
}

pub(crate) mod terminal;
