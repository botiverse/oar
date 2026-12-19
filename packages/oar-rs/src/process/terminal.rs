//! Byte-oriented I/O for terminal prompts which often have no trailing newline.
use super::*;
use tokio::process::{ChildStderr, ChildStdout};
pub struct Dialogue {
    child: Child,
    group: OwnedGroup,
    input: ChildStdin,
    out: ChildStdout,
    err: ChildStderr,
    eof: [bool; 2],
    exit: Option<Option<i32>>,
    drain_until: Option<tokio::time::Instant>,
}
pub enum Read {
    Chunk { stderr: bool, bytes: Vec<u8> },
    Exit(Option<i32>),
}
impl Dialogue {
    pub fn open(launch: &Launch) -> Result<Self> {
        let (mut child, group) = launch.spawn()?;
        let input = child.stdin.take().unwrap();
        let out = child.stdout.take().unwrap();
        let err = child.stderr.take().unwrap();
        Ok(Self {
            child,
            group,
            input,
            out,
            err,
            eof: [false; 2],
            exit: None,
            drain_until: None,
        })
    }
    pub async fn write(&mut self, bytes: &[u8]) -> Result<()> {
        self.input.write_all(bytes).await?;
        self.input.flush().await?;
        Ok(())
    }
    pub async fn read(&mut self) -> Result<Read> {
        let mut stdout = vec![0; 8192];
        let mut stderr = vec![0; 8192];
        loop {
            if let Some(code) = self.exit
                && self.eof == [true, true]
            {
                return Ok(Read::Exit(code));
            }
            tokio::select! {
                n=self.out.read(&mut stdout),if !self.eof[0]=>{let n=n?;if n==0{self.eof[0]=true}else{stdout.truncate(n);return Ok(Read::Chunk{stderr:false,bytes:stdout})}}
                n=self.err.read(&mut stderr),if !self.eof[1]=>{let n=n?;if n==0{self.eof[1]=true}else{stderr.truncate(n);return Ok(Read::Chunk{stderr:true,bytes:stderr})}}
                result = self.child.wait(), if self.exit.is_none() => {
                    self.exit = Some(result?.code());
                    self.drain_until = Some(tokio::time::Instant::now() + PIPE_CLOSE);
                    self.group.kill();
                }
                _ = async { tokio::time::sleep_until(self.drain_until.unwrap()).await }, if self.exit.is_some() =>
                    return Err(Error::protocol(HELD_PIPES))
            }
        }
    }
    pub async fn close(&mut self) {
        self.group.kill();
        if self.exit.is_none() {
            let _ = self.child.start_kill();
            let _ = timeout(Duration::from_secs(2), self.child.wait()).await;
        }
    }
}
pub fn script(launch: &mut Launch, cols: u16, rows: u16, disable_echo: bool) -> Result<()> {
    if !cfg!(any(target_os = "macos", target_os = "linux")) {
        return Err(Error::unsupported(
            "terminal",
            "this operation requires Linux or macOS",
        ));
    }
    let path = ["/usr/bin/script", "/bin/script"]
        .into_iter()
        .find(|p| Path::new(p).is_file())
        .ok_or_else(|| Error::unsupported("terminal", "script is unavailable"))?;
    let program = launch
        .program
        .to_str()
        .ok_or_else(|| Error::invalid("script requires a UTF-8 program path"))?;
    let args = std::iter::once(program)
        .chain(launch.args.iter().map(String::as_str))
        .map(|v| format!("'{}'", v.replace('\'', "'\\''")))
        .collect::<Vec<_>>()
        .join(" ");
    let echo = if disable_echo { "-echo" } else { "" };
    let command = format!("stty {echo} rows {rows} cols {cols} || exit 1; exec {args}");
    launch.args = if cfg!(target_os = "macos") {
        vec![
            "-q".into(),
            "/dev/null".into(),
            "/bin/sh".into(),
            "-c".into(),
            command,
        ]
    } else {
        vec!["-qfc".into(), command, "/dev/null".into()]
    };
    launch.program = path.into();
    for (key, value) in [
        ("SHELL", "/bin/sh".into()),
        ("TERM", "xterm-256color".into()),
        ("COLUMNS", cols.to_string()),
        ("LINES", rows.to_string()),
    ] {
        launch.env.insert(key.into(), Some(value));
    }
    Ok(())
}
pub fn strip_escapes(input: &str) -> String {
    static ESC: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")
            .unwrap()
    });
    ESC.replace_all(input, "").into_owned()
}
