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
    process::{ChildStdin, Command},
    sync::{mpsc, watch},
    time::timeout,
};
use tokio_util::{
    codec::{FramedRead, LinesCodec},
    sync::CancellationToken,
};

#[cfg(not(windows))]
use tokio::process::Child;
#[cfg(windows)]
mod windows_job;
#[cfg(windows)]
use windows_job::Child;
#[cfg(any(windows, test))]
mod windows_shim;

const QUERY_LIMIT: usize = 8 * 1024 * 1024;
const ERROR_TAIL: usize = 8192;
const FRAME_LIMIT: usize = 64 * 1024 * 1024;

// This is a host setting. A runtime's environment overlay cannot change
// how long its owner or the independent guardian will wait for cleanup.
fn kill_grace(value: Option<&str>) -> Duration {
    value
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|ms| ms.is_finite() && *ms >= 0.0 && *ms < i64::MAX as f64)
        .map(|ms| Duration::from_millis(ms.ceil() as u64))
        .unwrap_or(Duration::from_secs(10))
}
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
        if self.program.as_os_str().is_empty()
            || self.args.iter().any(|s| s.contains('\0'))
            || self.env.iter().any(|(k, v)| {
                k.is_empty()
                    || k.contains(['=', '\0'])
                    || v.as_ref().is_some_and(|s| s.contains('\0'))
            })
        {
            return Err(Error::invalid("invalid launch arguments or environment"));
        }
        #[cfg(windows)]
        let mut c = windows_shim::command(self)?;
        #[cfg(not(windows))]
        let mut c = Command::new(&self.program);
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
        self.spawn_command(self.command()?)
    }
    fn spawn_command(&self, command: Command) -> Result<(Child, OwnedGroup)> {
        #[cfg(windows)]
        let result = windows_job::spawn(command);
        #[cfg(not(windows))]
        let result = {
            let mut command = command;
            command.spawn().map(|child| {
                let group = OwnedGroup { pid: child.id() };
                (child, group)
            })
        };
        result.map_err(|e| {
            Error::Unavailable(format!(
                "could not start {} ({})",
                self.program
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy(),
                e.kind()
            ))
        })
    }
    pub async fn capture(&self, limit: Duration, input: Option<&[u8]>) -> Result<Output> {
        let (mut child, mut group) = self.spawn()?;
        let (mut stdin, stdout, stderr) = (
            child.stdin.take().unwrap(),
            child.stdout.take().unwrap(),
            child.stderr.take().unwrap(),
        );
        let pipes = async move {
            let feed = async move {
                if let Some(input) = input {
                    stdin.write_all(input).await?;
                }
                drop(stdin);
                Ok::<(), Error>(())
            };
            tokio::try_join!(read_capped(stdout), read_capped(stderr), feed)
        };
        let wait = async {
            let status = timeout(limit, child.wait())
                .await
                .map_err(|_| Error::timeout("runtime query"))??;
            group.kill();
            Ok(status)
        };
        match wait_with_pipes(wait, pipes).await {
            Ok((status, Some((stdout, stderr, ())))) => Ok(Output {
                success: status.success(),
                code: status.code(),
                stdout: self.redactor.diagnostic(&String::from_utf8_lossy(&stdout)),
                stderr: self.redactor.diagnostic(&String::from_utf8_lossy(&stderr)),
            }),
            Ok((status, None)) => Err(Error::protocol(format!(
                "OUTPUT_INCOMPLETE: runtime query {status}, {HELD_PIPES}"
            ))),
            Err(error) => {
                group.kill();
                let _ = child.start_kill();
                let _ = timeout(Duration::from_secs(2), child.wait()).await;
                Err(error)
            }
        }
    }
}

// Root termination and pipe EOF are independent. Start a single deadline at
// root exit, even for a continuously writing holder. Dropping the pipe futures
// closes our descriptors without leaving background reader tasks behind.
pub(crate) const PIPE_CLOSE: Duration = Duration::from_millis(400);
const HELD_PIPES: &str = "pipes still open after root exit, output may be incomplete";
pub(crate) async fn wait_with_pipes<T, U>(
    wait: impl Future<Output = Result<T>>,
    pipes: impl Future<Output = Result<U>>,
) -> Result<(T, Option<U>)> {
    tokio::pin!(wait, pipes);
    tokio::select! {
        status = &mut wait => {
            let status = status?;
            Ok((status, timeout(PIPE_CLOSE, pipes).await.ok().transpose()?))
        }
        result = &mut pipes => {
            let result = result?;
            Ok((wait.await?, Some(result)))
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
    #[cfg(not(windows))]
    pid: Option<u32>,
    #[cfg(windows)]
    job: Option<process_wrap::tokio::JobObjectHandle>,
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
        #[cfg(windows)]
        if let Some(job) = self.job.take() {
            let _ = job.terminate(1);
        }
        #[cfg(not(windows))]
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
    OutputClosed,
    Exit(Exit),
}
#[cfg(unix)]
mod guardian;
pub(crate) mod snapshot;
pub(crate) struct Process {
    pub(crate) pid: u32,
    stdin: tokio::sync::Mutex<Option<ChildStdin>>,
    cancel: CancellationToken,
    exit: watch::Receiver<Option<Exit>>,
    #[cfg(unix)]
    family: Arc<snapshot::family::Family>,
    #[cfg(unix)]
    guardian: Arc<guardian::Guardian>,
    closing: CancellationToken,
    terminate: CancellationToken,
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
        let offset = if self.partial {
            self.bytes.iter().position(|&b| b == b'\n')? + 1
        } else {
            0
        };
        let text = redactor.diagnostic(&String::from_utf8_lossy(&self.bytes[offset..]));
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
        Self::open_with_grace(
            launch,
            kill_grace(std::env::var("OAR_KILL_GRACE_MS").ok().as_deref()),
        )
    }

    fn open_with_grace(
        launch: &Launch,
        grace: Duration,
    ) -> Result<(Arc<Self>, mpsc::UnboundedReceiver<Message>)> {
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
        #[cfg(unix)]
        let guardian = Arc::new(guardian::Guardian::start(pid, &stdin, grace));
        let closing = CancellationToken::new();
        let terminate = CancellationToken::new();
        let own = Arc::new(Self {
            pid,
            #[cfg(unix)]
            guardian: guardian.clone(),
            closing: closing.clone(),
            terminate: terminate.clone(),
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
            let mut terminating = false;
            // One clock for the entire shutdown. Neither more output nor a
            // dropped close future can restart or disable the deadline.
            let force = async {
                closing.cancelled().await;
                tokio::time::sleep(grace).await;
            };
            tokio::pin!(force);
            let status = loop {
                tokio::select! {
                    _ = cancel.cancelled() => {
                        // Snapshot before signalling: reparenting loses the evidence
                        // needed to identify helpers outside the runtime group.
                        #[cfg(unix)]
                        family.capture(pid).await;
                        group.kill();
                        let _ = child.start_kill();
                        break child.wait().await
                    }
                    _ = &mut force, if !cancel.is_cancelled() => cancel.cancel(),
                    _ = terminate.cancelled(), if !terminating => {
                        terminating = true;
                        group.terminate();
                    }
                    line=lines.next(),if !eof=>match line{
                        Some(Ok(line))=>if !line.trim().is_empty()&&send.send(Message::Line(line)).is_err(){cancel.cancel()},
                        Some(Err(_))=>{failure=Some("invalid or oversized runtime frame".into());cancel.cancel()},
                        None=>{eof=true;let _ = send.send(Message::OutputClosed);}
                    },
                    status=child.wait()=>break status,
                    // A runtime may close stdout before its shutdown hooks end.
                    // Keep the short watchdog only for unsolicited disconnects.
                    _ = tokio::time::sleep(Duration::from_millis(500)), if eof && !closing.is_cancelled() => {
                        if !closing.is_cancelled() {
                            failure = Some("runtime closed its output stream".into());
                            cancel.cancel();
                        }
                    }
                }
            };
            group.kill();
            let deadline = tokio::time::Instant::now() + PIPE_CLOSE;
            if !eof
                && !cancel.is_cancelled()
                && tokio::time::timeout_at(deadline, async {
                    while let Some(Ok(line)) = lines.next().await {
                        if !line.trim().is_empty() && send.send(Message::Line(line)).is_err() {
                            break;
                        }
                    }
                })
                .await
                .is_err()
            {
                failure.get_or_insert_with(|| HELD_PIPES.into());
            }
            drop(lines);
            if tokio::time::timeout_at(deadline, &mut drain).await.is_err() {
                drain.abort();
                let _ = drain.await;
                failure.get_or_insert_with(|| HELD_PIPES.into());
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
            #[cfg(unix)]
            guardian.release().await;
            let result = Exit { code, reason };
            let _ = send.send(Message::Exit(result.clone()));
            done.send_replace(Some(result));
        });
        Ok((own, rx))
    }
    /// Keep ownership through a handshake. The cancellation guard also covers
    /// callers dropping the opening future at an arbitrary await point.
    pub async fn startup<T>(&self, open: impl Future<Output = Result<T>>) -> Result<T> {
        let guard = self.cancel.clone().drop_guard();
        let result = open.await;
        if result.is_err() {
            self.stop();
            let _ = self.close().await;
        }
        guard.disarm();
        result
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
        self.shutdown(true).await
    }
    pub fn exited(&self) -> bool {
        self.exit.borrow().is_some()
    }
    pub fn stop(&self) {
        self.cancel.cancel()
    }
    pub async fn close(&self) -> Result<Exit> {
        self.shutdown(false).await
    }
    async fn shutdown(&self, signal: bool) -> Result<Exit> {
        if let Some(exit) = self.exit.borrow().clone() {
            return Ok(exit);
        }
        if !self.cancel.is_cancelled() {
            self.capture_descendants().await;
            self.closing.cancel();
            // Idle line protocols (including Pi) shut down through EOF alone.
            // Active sessions can additionally request a process-group TERM.
            if signal {
                self.terminate.cancel();
            }
            #[cfg(unix)]
            self.guardian.close_input().await;
            // A write already in progress must not make us lose EOF. The
            // monitor can still stop a blocked writer at the grace deadline.
            tokio::select! {
                mut stdin = self.stdin.lock() => { stdin.take(); }
                _ = self.cancel.cancelled() => {},
            }
        }
        // Capture, bounded pipe drains and identity revalidation each have
        // their own limits. Leave time for confirmed descendant shutdown.
        tokio::select! {
            exit = self.wait() => exit.ok_or_else(|| Error::protocol("child monitor stopped")),
            _ = async {
                self.cancel.cancelled().await;
                tokio::time::sleep(Duration::from_secs(5)).await;
            } => Err(Error::timeout("child termination")),
        }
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
#[derive(Default)]
struct InstallerTail {
    bytes: std::collections::VecDeque<u8>,
    partial: bool,
    complete: bool,
}
type OutputObserver<'a> = &'a (dyn Fn(bool, &str) -> bool + Sync);
impl InstallerTail {
    const CAP: usize = 1024 * 1024;
    fn push(&mut self, bytes: &[u8]) {
        let excess = (self.bytes.len() + bytes.len()).saturating_sub(Self::CAP);
        if excess > 0 {
            self.partial = self.bytes[excess - 1] != b'\n';
            self.bytes.drain(..excess);
        }
        self.bytes.extend(bytes);
    }
    async fn collect(
        &mut self,
        mut reader: impl AsyncRead + Unpin,
        stderr: bool,
        observer: Option<OutputObserver<'_>>,
    ) -> Result<()> {
        let mut buf = vec![0; 8192];
        let mut line = Vec::new();
        let mut overlong = false;
        let mut dropped_cr = false;
        loop {
            let n = reader.read(&mut buf).await?;
            if n == 0 {
                if !line.is_empty()
                    && observer
                        .is_some_and(|observe| observe(stderr, &String::from_utf8_lossy(&line)))
                {
                    self.push(&line);
                }
                self.complete = true;
                return Ok(());
            }
            let Some(observe) = observer else {
                self.push(&buf[..n]);
                continue;
            };
            // Do not expose half a token to progress observers. Oversized
            // lines still drain to the bounded output tail without callbacks.
            for part in buf[..n].split_inclusive(|b| matches!(b, b'\r' | b'\n')) {
                // A suppressed CRLF diagnostic may span two reads.
                if std::mem::take(&mut dropped_cr) && part == b"\n" {
                    continue;
                }
                if !overlong && line.len() + part.len() > 64 * 1024 {
                    self.push(&line);
                    line.clear();
                    overlong = true;
                }
                let end = matches!(part.last(), Some(b'\r' | b'\n'));
                if overlong {
                    self.push(part);
                    overlong = !end;
                } else {
                    line.extend_from_slice(part);
                    if end {
                        if observe(stderr, &String::from_utf8_lossy(&line)) {
                            self.push(&line);
                        } else {
                            dropped_cr = line.last() == Some(&b'\r');
                        }
                        line.clear();
                    }
                }
            }
        }
    }
    fn report(&mut self, redactor: &Redactor) -> String {
        let mut bytes: &[u8] = self.bytes.make_contiguous();
        // A partial line may start or end in the middle of a credential.
        if self.partial {
            bytes = bytes.splitn(2, |&b| b == b'\n').nth(1).unwrap_or_default();
        }
        if !self.complete {
            bytes = &bytes[..bytes.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1)];
        }
        redactor.diagnostic(&String::from_utf8_lossy(bytes))
    }
}
impl Launch {
    pub async fn isolated(
        &self,
        input: Option<std::fs::File>,
        limit: Duration,
        label: &str,
        total: Duration,
    ) -> Result<IsolatedOutput> {
        self.isolated_observed(input, limit, label, total, None)
            .await
    }
    pub async fn isolated_observed(
        &self,
        input: Option<std::fs::File>,
        limit: Duration,
        label: &str,
        total: Duration,
        observer: Option<OutputObserver<'_>>,
    ) -> Result<IsolatedOutput> {
        let mut command = self.command()?;
        command.stdin(input.map_or_else(Stdio::null, Stdio::from));
        let (mut child, mut group) = self.spawn_command(command)?;
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let wait = async {
            let code = match timeout(limit, child.wait()).await {
                Ok(status) => (status?.code(), false),
                Err(_) => {
                    group.kill();
                    let _ = child.start_kill();
                    let _ = timeout(Duration::from_secs(2), child.wait()).await;
                    (None, true)
                }
            };
            group.kill();
            Ok::<_, Error>(code)
        };
        let mut out = InstallerTail::default();
        let mut err = InstallerTail::default();
        let pipes = async {
            tokio::try_join!(
                out.collect(stdout, false, observer),
                err.collect(stderr, true, observer)
            )
        };
        let ((code, timed_out), drained) = wait_with_pipes(wait, pipes).await?;
        let mut output = out.report(&self.redactor);
        output.push_str(&err.report(&self.redactor));
        if drained.is_none() {
            output.push_str(&format!("\n[oar: {HELD_PIPES}]\n"));
        }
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::process::CommandExt;

    // Test-only child whose helper inherits the pipes in its own process group.
    #[test]
    fn held_pipes_peer() {
        if std::env::var_os("OAR_TEST_HOLD_PIPES").is_none() {
            return;
        }
        let mut holder = std::process::Command::new("/bin/sleep")
            .arg("3")
            .process_group(0)
            .stdin(Stdio::null())
            .spawn()
            .unwrap();
        // Reap it if the test process is still alive when the helper exits.
        std::thread::spawn(move || holder.wait());
        println!("probe output");
        eprintln!("probe diagnostic");
    }

    #[tokio::test]
    async fn inherited_pipes_have_a_post_exit_deadline() {
        let peer = Launch::new(std::env::current_exe().unwrap())
            .args(["--exact", "process::tests::held_pipes_peer", "--nocapture"])
            .env(&Environment::from([(
                "OAR_TEST_HOLD_PIPES".into(),
                Some("1".into()),
            )]));
        let limit = Duration::from_secs(10);
        let (query, install) = timeout(Duration::from_secs(2), async {
            tokio::join!(
                peer.capture(limit, None),
                peer.isolated(None, limit, "installer", limit)
            )
        })
        .await
        .expect("inherited pipes outlived the root");
        assert!(matches!(query, Err(Error::Protocol(s)) if s.contains("OUTPUT_INCOMPLETE")));
        let result = install.unwrap();
        assert!(!result.timed_out);
        assert_eq!(result.code, Some(0));
        assert!(
            result.output.contains("probe output") && result.output.contains("probe diagnostic")
        );
        assert!(result.output.contains("output may be incomplete"));
    }

    #[tokio::test]
    async fn both_pipes_scrub_declared_and_token_shaped_secrets() {
        let o = SessionOptions::default()
            .env("TEST_TOKEN", "example-env-value")
            .env("TEST_KEY", "dev");
        let cmd = Launch::new("/bin/sh").with_options(&o).args(["-c",
            r#"s="$TEST_TOKEN sk-12345678901234567890 eyJ12345.xyz.ghi dev"; echo "$s"; echo "$s" >&2"#]);
        let limit = Duration::from_secs(3);
        let output = cmd.capture(limit, None).await.unwrap();
        let expected = "[redacted] [redacted] [redacted] dev\n";
        assert_eq!(output.stdout, expected);
        assert_eq!(output.stderr, expected);
        let install = cmd.isolated(None, limit, "installer", limit).await.unwrap();
        assert_eq!(install.output, expected.repeat(2));
    }
}
