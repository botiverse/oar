use super::*;
use crate::process::terminal::{Dialogue, Read, script};
use screens::{Line, Onboarding, Screen};
use tokio::time::{Instant, timeout_at};

pub struct Terminal {
    io: Dialogue,
    _dir: tempfile::TempDir,
    parser: vt100::Parser,
    exited: bool,
    changed: Instant,
    pub version: Option<String>,
    pub onboarded: bool,
    confirmed: bool,
    command_outstanding: bool,
    deadline: Instant,
}
impl Terminal {
    pub fn open(ins: &Installation, q: &QueryOptions, deadline: Instant) -> Result<Self> {
        let dir = tempfile::Builder::new()
            .prefix("oar-claude-limit-reset-")
            .tempdir()?;
        let mut launch = query_launch(ins, q)?.cwd(dir.path());
        // Preconditions and folder trust are scoped to our new empty directory.
        if launch.program.is_relative() && launch.program.components().count() > 1 {
            launch.program = q.cwd.join(&launch.program).canonicalize()?
        }
        launch.env = runtimes::stream::claude_env(&q.session());
        launch.env.insert(
            "CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION".into(),
            Some("false".into()),
        );
        script(&mut launch, 120, 45, false)?;
        let io = Dialogue::open(&launch)?;
        Ok(Self {
            io,
            _dir: dir,
            parser: vt100::Parser::new(45, 120, 0),
            exited: false,
            changed: Instant::now(),
            version: None,
            onboarded: false,
            confirmed: false,
            command_outstanding: false,
            deadline,
        })
    }
    fn text(&self) -> String {
        self.parser
            .screen()
            .rows(0, 120)
            .collect::<Vec<_>>()
            .join("\n")
    }
    pub fn left(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }
    async fn poll(&mut self, until: Instant) -> bool {
        if self.exited || Instant::now() >= until {
            return false;
        }
        match timeout_at(until.min(self.deadline), self.io.read()).await {
            Ok(Ok(Read::Chunk {
                stderr: false,
                bytes,
            })) => {
                let prior = self.text();
                self.parser.process(&bytes);
                if self.text() != prior {
                    self.changed = Instant::now()
                }
                if bytes.windows(4).any(|w| w == b"\x1b[6n") {
                    let (r, c) = self.parser.screen().cursor_position();
                    let _ = self
                        .io
                        .write(format!("\x1b[{};{}R", r + 1, c + 1).as_bytes())
                        .await;
                }
                true
            }
            Ok(Ok(Read::Chunk { .. })) => true,
            Err(_) => false,
            _ => {
                self.exited = true;
                false
            }
        }
    }
    async fn await_screen(&mut self, until: Instant, check: impl Fn(&str) -> bool) -> bool {
        loop {
            if check(&self.text()) {
                return true;
            }
            if !self.poll(until).await {
                return false;
            }
        }
    }
    async fn stable(&mut self, quiet_ms: u64, until: Instant) -> bool {
        let quiet = Duration::from_millis(quiet_ms);
        let start = Instant::now();
        loop {
            if self.exited {
                return false;
            }
            let next = start.max(self.changed) + quiet;
            if next > until.min(self.deadline) {
                return false;
            }
            if next <= Instant::now() {
                return true;
            }
            self.poll(next).await;
        }
    }
    async fn guard(&mut self) -> bool {
        self.stable(600, Instant::now() + Duration::from_secs(3))
            .await
    }
    async fn write(&mut self, keys: &str) -> bool {
        !self.exited
            && Instant::now() < self.deadline
            && timeout_at(self.deadline, self.io.write(keys.as_bytes()))
                .await
                .is_ok_and(|r| r.is_ok())
    }
    fn startup_error(&self) -> Refusal {
        let screen = self.text();
        let version = screens::version(&screen);
        let screen = if self.exited {
            LimitResetStartupScreen::Exited
        } else {
            screens::diagnostic(&screen)
        };
        Refusal::Startup(LimitResetStartupDiagnostic { screen, version })
    }
    pub async fn ready(&mut self) -> std::result::Result<(), Refusal> {
        let mut until = Instant::now() + Duration::from_secs(30);
        let mut theme = false;
        let mut security = false;
        let mut trust = false;
        loop {
            let recognized = |s: &str| {
                screens::onboarding(s).is_some()
                    || screens::sign_in(s)
                    || (!trust && screens::footer(s))
                    || screens::prompt(s).is_some()
            };
            if !self.await_screen(until, recognized).await {
                return Err(self.startup_error());
            }
            if screens::sign_in(&self.text()) {
                return Err(Refusal::Auth);
            }
            if screens::onboarding(&self.text()).is_some() {
                if !self.stable(3000, until).await {
                    return Err(self.startup_error());
                }
                let page = screens::onboarding(&self.text());
                match page {
                    None => continue,
                    Some(Onboarding::Theme) if !theme && !security => theme = true,
                    Some(Onboarding::Security) if !security => security = true,
                    _ => return Err(self.startup_error()),
                }
                if !self.write("\r").await
                    || !self
                        .await_screen(until, |s| screens::onboarding(s) != page)
                        .await
                {
                    return Err(self.startup_error());
                }
                continue;
            }
            if !trust && screens::footer(&self.text()) {
                if !self.guard().await {
                    return Err(self.startup_error());
                }
                if screens::trust(&self.text()) == Some(false)
                    && (!self.write("\x1b[B").await
                        || !self
                            .await_screen(Instant::now() + Duration::from_secs(5), |s| {
                                screens::trust(s) == Some(true)
                            })
                            .await
                        || !self.guard().await)
                {
                    return Err(self.startup_error());
                }
                if screens::trust(&self.text()) != Some(true) || !self.write("\r").await {
                    return Err(self.startup_error());
                }
                trust = true;
                self.onboarded = security;
                until = Instant::now() + Duration::from_secs(30);
                continue;
            }
            if !self.stable(3000, until).await {
                return Err(self.startup_error());
            }
            let display = self.text();
            if screens::sign_in(&display) {
                return Err(Refusal::Auth);
            }
            if screens::prompt(&display).is_none() {
                continue;
            }
            let Some(version) = screens::version(&display) else {
                return Err(Refusal::Unsupported(
                    LimitResetUnsupportedReason::UnsupportedVersion,
                ));
            };
            if screens::prompt(&display).as_deref() != Some("") {
                return Err(self.startup_error());
            }
            self.version = Some(version);
            self.onboarded = security;
            return Ok(());
        }
    }
    async fn answer(
        &mut self,
        cmd: &str,
        seconds: u64,
        accept: impl Fn(&Screen) -> bool,
    ) -> Screen {
        let until = Instant::now() + Duration::from_secs(seconds);
        loop {
            let shown = screens::command(&self.text(), cmd);
            if accept(&shown) {
                if !self.confirmed && matches!(shown, Screen::NoCommand | Screen::Result(_)) {
                    self.command_outstanding = false
                }
                return shown;
            }
            if !self.poll(until).await {
                return Screen::Pending;
            }
        }
    }
    pub async fn ask(&mut self, kind: Kind, mut attempt: Option<&mut AttemptGuard>) -> Screen {
        let cmd = kind.command();
        if self.command_outstanding
            || screens::prompt(&self.text()).as_deref() != Some("")
            || !self.write(&cmd).await
        {
            return Screen::Pending;
        }
        let until = Instant::now() + Duration::from_secs(5);
        if !self.stable(400, until).await || screens::input(&self.text()).as_deref() != Some(&cmd) {
            return Screen::Pending;
        }
        self.command_outstanding = true;
        if let Some(attempt) = attempt.as_mut() {
            attempt.submitted = true
        }
        if !self.write("\r").await {
            return Screen::Pending;
        }
        self.answer(&cmd, 20, |s| !matches!(s, Screen::Pending))
            .await
    }
    pub async fn cancel(&mut self, kind: Kind) -> bool {
        if !self.command_outstanding
            || self.confirmed
            || !self.guard().await
            || !self.write("\x1b").await
        {
            return false;
        }
        let r = self
            .answer(&kind.command(), 5, |s| matches!(s, Screen::Result(_)))
            .await;
        r == Screen::Result(Line::Kept)
    }
    pub async fn confirm(&mut self, kind: Kind) -> LimitResetOutcome {
        let unknown = LimitResetOutcome::Unknown {
            five_hour_spent: None,
        };
        if self.confirmed
            || !self.command_outstanding
            || !self.guard().await
            || screens::dialog(&self.text()).is_none_or(|offer| offer.kind != kind)
        {
            let _ = self.cancel(kind).await;
            return unknown;
        }
        if self.left() < Duration::from_secs(30) {
            return if self.cancel(kind).await {
                LimitResetOutcome::NotAttempted {
                    reason: LimitResetNotAttemptedReason::Deadline,
                    startup: None,
                }
            } else {
                unknown
            };
        }
        self.confirmed = true;
        if !self.write("\r").await {
            return unknown;
        }
        let result = self
            .answer(&kind.command(), 30, |s| {
                matches!(
                    s,
                    Screen::Result(_) | Screen::OtherDialog | Screen::NoCommand
                )
            })
            .await;
        if result == Screen::Result(Line::Reset(kind)) {
            LimitResetOutcome::Reset
        } else {
            unknown
        }
    }
    pub async fn close(&mut self) {
        self.io.close().await
    }
}
