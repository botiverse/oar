//! Claude exposes reset inspection and redemption through a terminal.
//! Strictly distinguish submitting the command, cancelling an offer and
//! confirming one specific offer. A lost acknowledgement must never trigger
//! another confirmation with the same key in this process.
use super::*;
use parking_lot::Mutex;
use std::{collections::HashMap, sync::LazyLock};
use tokio::sync::{Semaphore, watch};
use tokio::time::Instant;
mod screens;
mod terminal;
use LimitResetInspectionOutcome as Inspected;
use LimitResetNotAttemptedReason as No;
use LimitResetOutcome as Redeemed;
use LimitResetUnsupportedReason as UnsupportedReset;
use screens::{ALL, Kind, Line, ORDER, Screen};
use terminal::Terminal;
const DEFAULT_SECS: u64 = 75;
static QUEUE: Semaphore = Semaphore::const_new(3);
static EXCLUSIVE: Semaphore = Semaphore::const_new(1);
type Reports = HashMap<String, (Kind, watch::Receiver<Option<LimitResetResult>>)>;
static ATTEMPTS: LazyLock<Mutex<Reports>> = LazyLock::new(Mutex::default);
struct AttemptGuard {
    key: String,
    submitted: bool,
    finished: bool,
    tx: watch::Sender<Option<LimitResetResult>>,
}
impl AttemptGuard {
    fn finish(&mut self, r: LimitResetResult) {
        if !self.submitted || matches!(r.outcome, Redeemed::NotAttempted { .. }) {
            ATTEMPTS.lock().remove(&self.key);
        }
        self.tx.send_replace(Some(r));
        self.finished = true;
    }
}
impl Drop for AttemptGuard {
    fn drop(&mut self) {
        if !self.finished {
            self.finish(
                if self.submitted {
                    Redeemed::Unknown {
                        five_hour_spent: None,
                    }
                } else {
                    Redeemed::NotAttempted {
                        reason: No::Deadline,
                        startup: None,
                    }
                }
                .into(),
            )
        }
    }
}
enum Refusal {
    Auth,
    Unsupported(UnsupportedReset),
    Startup(LimitResetStartupDiagnostic),
    NotAttempted(No),
}
impl Refusal {
    fn inspect(self) -> Inspected {
        match self {
            Self::Auth => Inspected::ReauthRequired {
                reason: Reauth::NotAuthenticated,
            },
            Self::Unsupported(reason) => Inspected::Unsupported { reason },
            Self::Startup(v) => Inspected::NotAttempted {
                reason: No::StartupFailed,
                startup: Some(v),
            },
            Self::NotAttempted(reason) => Inspected::NotAttempted {
                reason,
                startup: None,
            },
        }
    }
    fn redeem(self) -> Redeemed {
        match self {
            Self::Auth => Redeemed::ReauthRequired {
                reason: Reauth::NotAuthenticated,
            },
            Self::Unsupported(reason) => Redeemed::Unsupported { reason },
            Self::Startup(v) => Redeemed::NotAttempted {
                reason: No::StartupFailed,
                startup: Some(v),
            },
            Self::NotAttempted(reason) => Redeemed::NotAttempted {
                reason,
                startup: None,
            },
        }
    }
}
pub fn claude_five_hour_limit_of(snapshot: &Snapshot) -> Option<bool> {
    let mut windows = snapshot
        .available()?
        .windows
        .iter()
        .filter(|w| w.id.as_deref() == Some("five_hour"));
    let first = windows.next()?;
    windows.next().is_none().then_some(first.used_ratio >= 1.)
}
async fn may_submit(
    t: &Terminal,
    ins: &Installation,
    q: &QueryOptions,
    read: bool,
    check: bool,
) -> std::result::Result<(), Refusal> {
    let minimum = Duration::from_secs(if read { 20 } else { 50 });
    if t.left() < minimum {
        return Err(Refusal::NotAttempted(No::Deadline));
    }
    if !check {
        return Ok(());
    }
    let q = q.clone().timeout(Duration::from_secs(15));
    let quota = q
        .run("five-hour limit", 15, controls::claude(ins, &q))
        .await;
    match quota.as_ref().ok().and_then(claude_five_hour_limit_of) {
        Some(true) => Err(Refusal::Unsupported(UnsupportedReset::ConsentRequired)),
        None => Err(Refusal::NotAttempted(No::UsageUnread)),
        Some(false) if t.left() < minimum => Err(Refusal::NotAttempted(No::Deadline)),
        Some(false) => Ok(()),
    }
}
async fn inspect(
    t: &mut Terminal,
    ins: &Installation,
    o: &LimitResetInspectOptions,
) -> std::result::Result<Inspected, Refusal> {
    t.ready().await?;
    let mut found = HashMap::new();
    let mut stopped = false;
    for k in ORDER {
        if k == Kind::FiveHour && o.include_five_hour != Some(true) {
            continue;
        }
        if stopped {
            found.insert(k, k.status(LimitResetState::Unknown));
            continue;
        }
        if let Err(e) = may_submit(
            t,
            ins,
            &o.query,
            true,
            found.is_empty() && !o.five_hour_limit_consent,
        )
        .await
        {
            if found.is_empty() {
                return Err(e);
            }
            break;
        }
        let state = match t.ask(k, None).await {
            Screen::NoCommand => {
                return Err(Refusal::Unsupported(UnsupportedReset::EndpointUnavailable));
            }
            Screen::Result(
                l @ (Line::LegacyReset
                | Line::LegacySpent
                | Line::LegacyUnavailable
                | Line::LegacyNotOffered),
            ) => {
                let state = match l {
                    Line::LegacySpent => LimitResetState::None,
                    Line::LegacyNotOffered => LimitResetState::NotOffered,
                    _ => LimitResetState::Unknown,
                };
                let resets = ALL
                    .iter()
                    .map(|k| {
                        k.status(if *k == Kind::FiveHour {
                            state
                        } else {
                            LimitResetState::NotOffered
                        })
                    })
                    .collect();
                return Ok(Inspected::Inspected {
                    program: Some("legacy".into()),
                    five_hour_spent: (l == Line::LegacyReset).then_some(true),
                    version: t.version.clone(),
                    resets,
                });
            }
            Screen::Result(Line::None) => k.status(LimitResetState::None),
            Screen::Result(Line::NotOffered) => k.status(LimitResetState::NotOffered),
            Screen::Result(Line::NeedsLimit) => k.status(LimitResetState::Available),
            Screen::Confirm(offer) if offer.kind == k => {
                stopped = !t.cancel(k).await;
                LimitResetKindStatus {
                    resets_left: Some(offer.count),
                    expires_text: Some(offer.expires),
                    ..k.status(LimitResetState::Available)
                }
            }
            other => {
                stopped = true;
                if !matches!(other, Screen::Result(_)) {
                    let _ = t.cancel(k).await;
                }
                k.status(LimitResetState::Unknown)
            }
        };
        found.insert(k, state);
    }
    let resets = ALL
        .iter()
        .map(|k| {
            found
                .remove(k)
                .unwrap_or_else(|| k.status(LimitResetState::NotChecked))
        })
        .collect();
    Ok(Inspected::Inspected {
        program: None,
        five_hour_spent: None,
        version: t.version.clone(),
        resets,
    })
}
async fn redeem(
    t: &mut Terminal,
    ins: &Installation,
    o: &LimitResetOptions,
    kind: Kind,
    attempt: &mut AttemptGuard,
) -> std::result::Result<Redeemed, Refusal> {
    t.ready().await?;
    may_submit(
        t,
        ins,
        &o.query,
        false,
        kind != Kind::FiveHour && !o.five_hour_limit_consent,
    )
    .await?;
    Ok(match t.ask(kind, Some(attempt)).await {
        Screen::NoCommand => Redeemed::Unsupported {
            reason: UnsupportedReset::EndpointUnavailable,
        },
        Screen::Result(Line::None | Line::LegacySpent) => Redeemed::NoReset,
        Screen::Result(Line::LegacyUnavailable) if kind != Kind::FiveHour => Redeemed::NoReset,
        Screen::Result(Line::LegacyUnavailable | Line::NeedsLimit) => Redeemed::NothingToReset,
        Screen::Result(Line::LegacyReset) if kind == Kind::FiveHour => Redeemed::Reset,
        Screen::Result(Line::LegacyReset) => Redeemed::Unknown {
            five_hour_spent: Some(true),
        },
        Screen::Confirm(offer) if offer.kind == kind => t.confirm(kind).await,
        other => {
            if !matches!(other, Screen::Result(_)) {
                let _ = t.cancel(kind).await;
            }
            Redeemed::Unknown {
                five_hour_spent: None,
            }
        }
    })
}
fn deadline(q: &QueryOptions) -> Result<Instant> {
    let timeout = q.timeout.unwrap_or(Duration::from_secs(DEFAULT_SECS));
    if timeout.as_millis() == 0 || timeout.as_millis() > i32::MAX as u128 {
        return Err(Error::invalid("invalid limit reset timeout"));
    }
    Ok(Instant::now() + timeout)
}
async fn open(
    ins: &Installation,
    q: &QueryOptions,
    until: Instant,
    needs_consent_check: bool,
) -> std::result::Result<Terminal, Refusal> {
    if !cfg!(any(target_os = "macos", target_os = "linux")) {
        return Err(Refusal::Unsupported(UnsupportedReset::UnsupportedPlatform));
    }
    if needs_consent_check {
        let settings = read_json(
            dir(q, "CLAUDE_CONFIG_DIR", "")
                .map_err(|_| Refusal::Unsupported(UnsupportedReset::ConsentRequired))?
                .join(".claude.json"),
        )
        .await
        .ok()
        .flatten()
        .unwrap_or_default();
        if settings["cachedGrowthBookFeatures"]["tengu_cedar_ember"]["enabled"] != true {
            return Err(Refusal::Unsupported(UnsupportedReset::ConsentRequired));
        }
    }
    Terminal::open(ins, q, until).map_err(|e| {
        if matches!(e, Error::UnsupportedOption { .. }) {
            Refusal::Unsupported(UnsupportedReset::UnsupportedPlatform)
        } else {
            Refusal::Startup(LimitResetStartupDiagnostic {
                screen: LimitResetStartupScreen::Exited,
                version: None,
            })
        }
    })
}

async fn run_inspect(
    ins: &Installation,
    o: &LimitResetInspectOptions,
) -> Result<LimitResetInspection> {
    let q = &o.query;
    let until = deadline(q)?;
    let Ok(_slot) = QUEUE.try_acquire() else {
        return Ok(Refusal::NotAttempted(No::Busy).inspect().into());
    };
    let run = async {
        let _permit = EXCLUSIVE.acquire().await.map_err(|_| Error::Cancelled)?;
        let mut t = match open(ins, q, until, false).await {
            Ok(t) => t,
            Err(r) => return Ok(r.inspect().into()),
        };
        let outcome = inspect(&mut t, ins, o)
            .await
            .unwrap_or_else(Refusal::inspect);
        t.close().await;
        Ok(LimitResetInspection {
            outcome,
            onboarding_completed: t.onboarded.then_some(true),
        })
    };
    match q.run("inspect Claude resets", DEFAULT_SECS, run).await {
        Err(Error::Timeout(_)) => Ok(Refusal::NotAttempted(No::Deadline).inspect().into()),
        r => r,
    }
}
async fn run_redeem(
    ins: &Installation,
    o: &LimitResetOptions,
    kind: Kind,
) -> Result<LimitResetResult> {
    let q = &o.query;
    let until = deadline(q)?;
    let mut wait = None;
    let (tx, rx) = watch::channel(None);
    {
        let mut attempts = ATTEMPTS.lock();
        if let Some((old, prior)) = attempts.get(&o.idempotency_key) {
            if *old != kind {
                return Err(Error::invalid(
                    "idempotency key was used for a different reset ID",
                ));
            }
            wait = Some(prior.clone());
        } else {
            attempts.insert(o.idempotency_key.clone(), (kind, rx));
        }
    }
    if let Some(mut prior) = wait {
        return prior
            .wait_for(Option::is_some)
            .await
            .ok()
            .and_then(|r| r.clone())
            .ok_or_else(|| Error::protocol("Missing earlier reset result"));
    }
    let mut attempt = AttemptGuard {
        key: o.idempotency_key.clone(),
        submitted: false,
        finished: false,
        tx,
    };
    let run = async {
        let Ok(_slot) = QUEUE.try_acquire() else {
            return Ok(Refusal::NotAttempted(No::Busy).redeem().into());
        };
        let _permit = EXCLUSIVE.acquire().await.map_err(|_| Error::Cancelled)?;
        let mut t = match open(
            ins,
            q,
            until,
            kind != Kind::FiveHour && !o.five_hour_limit_consent,
        )
        .await
        {
            Ok(t) => t,
            Err(r) => return Ok(r.redeem().into()),
        };
        let outcome = redeem(&mut t, ins, o, kind, &mut attempt)
            .await
            .unwrap_or_else(Refusal::redeem);
        t.close().await;
        Ok(LimitResetResult {
            outcome,
            onboarding_completed: t.onboarded.then_some(true),
        })
    };
    let result = match q.run("redeem Claude reset", DEFAULT_SECS, run).await {
        Err(_) if attempt.submitted => Redeemed::Unknown {
            five_hour_spent: None,
        }
        .into(),
        Err(Error::Timeout(_)) => Refusal::NotAttempted(No::Deadline).redeem().into(),
        r => r?,
    };
    attempt.finish(result.clone());
    Ok(result)
}
impl Runtime {
    /// Inspect the available resets. On older Claude versions even opening
    /// the UI may spend a five-hour grant at the limit, so an explicit opt-in
    /// or a successful check of remaining headroom is required.
    pub async fn inspect_limit_resets(
        &self,
        ins: &Installation,
        o: &LimitResetInspectOptions,
    ) -> Result<LimitResetInspection> {
        let unsupported = |reason| Ok(Inspected::Unsupported { reason }.into());
        if !self.supports("inspectLimitResets") {
            return unsupported(UnsupportedReset::CapabilityUnavailable);
        }
        if let Some(b) = &self.backend {
            let params = json!({
                "installation": ins,
                "includeFiveHour": o.include_five_hour,
                "fiveHourLimitConsent": o.five_hour_limit_consent
            });
            let request = custom(&**b, "inspectLimitResets", &o.query, params);
            return o.query.run("inspect resets", DEFAULT_SECS, request).await;
        }
        if ins.command().is_err() {
            return unsupported(UnsupportedReset::UnsupportedInstallation);
        }
        run_inspect(ins, o).await
    }
    /// This operation can consume a finite grant. Keep the same key when
    /// retrying. Claude's in-memory idempotency scope is the current process.
    pub async fn redeem_limit_reset(
        &self,
        ins: &Installation,
        o: &LimitResetOptions,
    ) -> Result<LimitResetResult> {
        let unsupported = |reason| Ok(Redeemed::Unsupported { reason }.into());
        if !self.supports("redeemLimitReset") {
            return unsupported(UnsupportedReset::CapabilityUnavailable);
        }
        if o.idempotency_key.is_empty() {
            return Err(Error::invalid("idempotencyKey must not be empty"));
        }
        if let Some(b) = &self.backend {
            let params = json!({
                "installation": ins,
                "idempotencyKey": o.idempotency_key,
                "resetId": o.reset_id,
                "fiveHourLimitConsent": o.five_hour_limit_consent
            });
            let request = custom(&**b, "redeemLimitReset", &o.query, params);
            return o.query.run("redeem reset", DEFAULT_SECS, request).await;
        }
        if ins.command().is_err() {
            return unsupported(UnsupportedReset::UnsupportedInstallation);
        }
        if self.id == "codex" {
            if o.reset_id.as_deref() == Some("") {
                return Err(Error::invalid("resetId must not be empty"));
            }
            return codex::redeem(ins, o).await;
        }
        let Some(kind) = ALL
            .into_iter()
            .find(|k| Some(k.id()) == o.reset_id.as_deref())
        else {
            return unsupported(UnsupportedReset::ResetIdRequired);
        };
        run_redeem(ins, o, kind).await
    }
}
