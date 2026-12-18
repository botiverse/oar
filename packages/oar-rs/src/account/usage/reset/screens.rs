//! Validate the complete visible dialog before accepting any terminal input.
//! A title alone cannot tell a reset dialog from a picker or a changed offer.
use super::*;
use regex::Regex;
use std::sync::LazyLock;
const FOOTER: &str = "Enter to confirm · Esc to cancel";
const TRUST: &str = "Quick safety check: Is this a project you created or one you trust?";
const SELECTED: &str = "❯ ";
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Kind {
    FiveHour,
    Weekly,
    Fable,
    Full,
}
pub const ALL: [Kind; 4] = [Kind::FiveHour, Kind::Weekly, Kind::Fable, Kind::Full];
pub const ORDER: [Kind; 4] = [Kind::Weekly, Kind::Fable, Kind::Full, Kind::FiveHour];
impl Kind {
    pub fn id(self) -> &'static str {
        match self {
            Self::FiveHour => "five_hour",
            Self::Weekly => "weekly",
            Self::Fable => "fable",
            Self::Full => "full",
        }
    }
    pub fn command(self) -> String {
        format!(
            "/limit-reset {}",
            if self == Self::FiveHour {
                "5-hour"
            } else {
                self.id()
            }
        )
    }
    fn name(self) -> &'static str {
        match self {
            Self::FiveHour => "5-hour",
            Self::Fable => "Fable",
            _ => self.id(),
        }
    }
    fn count(self) -> &'static str {
        if self == Self::FiveHour {
            "five-hour"
        } else {
            self.name()
        }
    }
    pub fn status(self, state: LimitResetState) -> LimitResetKindStatus {
        LimitResetKindStatus {
            id: self.id().into(),
            state,
            resets_left: None,
            expires_text: None,
        }
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Onboarding {
    Theme,
    Security,
    Unknown,
}
fn normalize(s: &str) -> String {
    static VERSION: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^Welcome to Claude Code v\d+\.\d+\.\d+ ").unwrap());
    VERSION
        .replace(
            &s.split_whitespace().collect::<Vec<_>>().join(" "),
            "Welcome to Claude Code VERSION ",
        )
        .into_owned()
}
pub fn onboarding(s: &str) -> Option<Onboarding> {
    if ![
        "Welcome to Claude Code",
        "Choose the text style",
        "Security notes:",
    ]
    .iter()
    .any(|x| s.contains(x))
    {
        return None;
    }
    static THEME: LazyLock<String> =
        LazyLock::new(|| normalize(include_str!("../../../../assets/onboarding-theme.txt")));
    static SECURITY: LazyLock<String> =
        LazyLock::new(|| normalize(include_str!("../../../../assets/onboarding-security.txt")));
    let v = normalize(s);
    if v == *THEME
        || v == THEME.replace(
            "Auto (match terminal) ❯ ✔ Dark mode",
            "❯ ✔ Auto (match terminal) Dark mode",
        )
    {
        return Some(Onboarding::Theme);
    }
    if v == *SECURITY || v == SECURITY.trim_end_matches('…') {
        return Some(Onboarding::Security);
    }
    Some(Onboarding::Unknown)
}
pub fn footer(s: &str) -> bool {
    s.contains(FOOTER) || s.contains("Enter to confirm · Esc to close")
}
fn lines(s: &str) -> Vec<&str> {
    s.lines().map(str::trim).filter(|l| !l.is_empty()).collect()
}
pub fn trust(s: &str) -> Option<bool> {
    let lines = lines(s);
    if !lines.iter().any(|l| l.starts_with(TRUST)) {
        return None;
    }
    match lines.as_slice() {
        [.., "❯ No, exit", "Yes, I trust this folder", FOOTER] => Some(false),
        [.., "No, exit", "❯ Yes, I trust this folder", FOOTER] => Some(true),
        _ => None,
    }
}
pub fn input(s: &str) -> Option<String> {
    if footer(s) {
        return None;
    }
    let mut starts = s
        .lines()
        .enumerate()
        .filter(|(_, l)| l.starts_with("❯\u{a0}"));
    let (start, line) = starts.next()?;
    if starts.next().is_some() {
        return None;
    }
    let mut rows = vec![line.strip_prefix("❯\u{a0}")?.trim_end()];
    for row in s.lines().skip(start + 1) {
        let row = row.trim_end();
        if !row.is_empty() && row.chars().all(|c| c == '─') {
            while rows.len() > 1 && rows.last() == Some(&"") {
                rows.pop();
            }
            return Some(rows.join("\n"));
        }
        rows.push(row.trim());
    }
    None
}
pub fn prompt(s: &str) -> Option<String> {
    if !s.contains("shift+tab to cycle") && !s.contains("? for shortcuts") {
        return None;
    }
    let v = input(s)?;
    if v.starts_with("Try \"") && v.ends_with('"') && v.len() > 6 && !v.contains('\n') {
        Some(String::new())
    } else {
        Some(v)
    }
}
pub fn version(s: &str) -> Option<String> {
    static RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?m)(?:^|\s)Claude Code v(\d+\.\d+\.\d+)\s*$").unwrap());
    Some(RE.captures(s)?[1].into())
}
pub fn sign_in(s: &str) -> bool {
    s.contains("Not logged in · Run /login") || s.contains("Not logged in · run /login")
}
pub fn diagnostic(s: &str) -> LimitResetStartupScreen {
    use LimitResetStartupScreen::*;
    if s.trim().is_empty() {
        Blank
    } else if onboarding(s).is_some() {
        Onboarding
    } else if s.contains(TRUST) {
        TrustUnrecognised
    } else if footer(s) {
        Dialog
    } else if let Some(p) = prompt(s) {
        if version(s).is_none() {
            NoBanner
        } else if p.is_empty() {
            Unsettled
        } else {
            PromptWithText
        }
    } else {
        Unknown
    }
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Offer {
    pub kind: Kind,
    pub count: u64,
    pub expires: String,
}
pub fn dialog(screen: &str) -> Option<Offer> {
    let lines = lines(screen);
    let [before @ .., yes, "No, keep it", FOOTER] = lines.as_slice() else {
        return None;
    };
    let name = yes
        .strip_prefix(SELECTED)?
        .strip_prefix("Yes, use my ")?
        .strip_suffix(" reset")?;
    let kind = ALL.into_iter().find(|k| k.name() == name)?;
    let title = before
        .iter()
        .rposition(|l| (l.starts_with("Use a ") || l.starts_with("Use an ")) && l.ends_with('?'))?;
    if before[title] != format!("Use a {name} reset?") {
        return None;
    }
    let body = before[title + 1..].join(" ");
    const LIMIT: &str = "(?:5-hour|weekly|Opus|Sonnet|Fable)";
    const DATE: &str = r"[A-Z][a-z]{2} [0-9]{1,2}, [0-9]{1,2}(?::[0-9]{2})?(?:am|pm)";
    let fable = if kind == Kind::Fable {
        "(?:returns what Fable used to your weekly limit · )?"
    } else {
        ""
    };
    let count = kind.count();
    let pattern=Regex::new(&format!(r"^(?:(?:You still have [0-9]{{1,3}}% of your {LIMIT} limit left|You haven't reached a limit yet) — use your {name} reset anyway\? )?Refills your ({LIMIT}(?:, {LIMIT})*(?: and {LIMIT})?) limits? now · {fable}your weekly reset day stays {DATE} ([0-9]{{1,3}}) {count} resets? left · use by ({DATE})$")).ok()?;
    let m = pattern.captures(&body)?;
    let refills = m[1].replace(", ", " and ");
    let has = |s: &str| refills.split(" and ").any(|r| r == s);
    if kind == Kind::Full {
        if !has("5-hour") || !has("weekly") {
            return None;
        }
    } else if !has(name) {
        return None;
    }
    Some(Offer {
        kind,
        count: m[2].parse().ok()?,
        expires: m[3].into(),
    })
}
#[derive(Debug, PartialEq, Eq)]
pub enum Line {
    Reset(Kind),
    Kept,
    None,
    NeedsLimit,
    NotOffered,
    LegacyReset,
    LegacyUnavailable,
    LegacySpent,
    LegacyNotOffered,
    Unknown,
}
fn classify(s: &str) -> Line {
    for (k, head) in [
        (
            Kind::FiveHour,
            "5-hour limit reset · your weekly reset day stays ",
        ),
        (
            Kind::Weekly,
            "Weekly limits reset · your weekly reset day stays ",
        ),
        (Kind::Fable, "Fable reset used · "),
        (Kind::Full, "Limits reset · your weekly reset day stays "),
    ] {
        if s.starts_with(head) {
            return Line::Reset(k);
        }
    }
    if ["5-hour", "Weekly", "Fable", "Full"]
        .iter()
        .any(|n| s.starts_with(&format!("{n} reset kept · ")))
    {
        return Line::Kept;
    }
    if s.starts_with("No reset to use · ")
        || ALL
            .iter()
            .any(|k| s.starts_with(&format!("No {} reset to use · ", k.name())))
        || s == "Reset used · no resets left"
    {
        return Line::None;
    }
    if s.starts_with("You have a reset saved for when you reach a usage limit · ") {
        return Line::NeedsLimit;
    }
    static NOT_OFFERED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:Your (?:5-hour|weekly|Fable|full) reset can't be used (?:right now|while you're at (?:your (?:5-hour|weekly|Opus|Sonnet|Fable) limit|another limit it doesn't refill))|Your reset (?:can't be used (?:right now|for this limit right now)|doesn't refill your (?:5-hour|weekly|Opus|Sonnet|Fable) limit, so it can't be used until that resets)|None of your resets refill your (?:5-hour|weekly|Opus|Sonnet|Fable) limit) · ").unwrap()
    });
    if NOT_OFFERED.is_match(s) {
        return Line::NotOffered;
    }
    if s.starts_with("5-hour limit reset · next reset available ")
        || s.starts_with("5-hour limit reset · your weekly limit still applies")
    {
        return Line::LegacyReset;
    }
    if s == "A 5-hour limit reset isn't available right now." {
        return Line::LegacyUnavailable;
    }
    if s == "Weekly reset used" || s.starts_with("Weekly reset used · available again ") {
        return Line::LegacySpent;
    }
    static LEGACY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^Claude Code can't reset your (?:weekly|Opus|Sonnet|Fable) limit · (?:any resets you have are at https://claude\.ai/settings/usage|see Usage in Settings for any resets you have)$").unwrap()
    });
    if LEGACY.is_match(s) {
        return Line::LegacyNotOffered;
    }
    Line::Unknown
}
#[derive(Debug, PartialEq, Eq)]
pub enum Screen {
    Confirm(Offer),
    OtherDialog,
    Result(Line),
    NoCommand,
    Pending,
}
pub fn command(s: &str, cmd: &str) -> Screen {
    if let Some(offer) = dialog(s) {
        return Screen::Confirm(offer);
    }
    if footer(s) {
        return Screen::OtherDialog;
    }
    if prompt(s).as_deref() != Some("") {
        return Screen::Pending;
    }
    if s.contains("Unknown command: /limit-reset") {
        return Screen::NoCommand;
    }
    let lines = s.lines().collect::<Vec<_>>();
    let Some(i) = lines.iter().rposition(|l| *l == format!("❯ {cmd}")) else {
        return Screen::Pending;
    };
    let Some(first) = lines
        .get(i + 1)
        .and_then(|v| v.strip_prefix("  ⎿ "))
        .and_then(|v| v.strip_prefix([' ', '\u{a0}']))
        .filter(|v| !v.is_empty() && !v.starts_with(char::is_whitespace))
    else {
        return Screen::Pending;
    };
    let mut parts = vec![first.trim_end()];
    for l in &lines[i + 2..] {
        let Some(text) = l
            .strip_prefix("     ")
            .filter(|s| !s.is_empty() && !s.starts_with(char::is_whitespace))
        else {
            break;
        };
        parts.push(text.trim_end());
    }
    Screen::Result(classify(&parts.join(" ")))
}
