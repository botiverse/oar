//! Progress is observational. Only report measurements from an actual
//! download, installer status line or npm dependency event.
use super::*;
use parking_lot::Mutex;
use regex::Regex;
use std::{collections::HashSet, panic::AssertUnwindSafe, sync::Arc};

pub type InstallProgressObserver = Arc<dyn Fn(InstallProgress) + Send + Sync>;

#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallProgress {
    pub stage_index: usize,
    pub total_stages: usize,
    pub step: InstallStep,
    pub phase: InstallProgressPhase,
    pub completed: Option<f64>,
    pub total: Option<f64>,
    pub unit: Option<InstallProgressUnit>,
    pub message: Option<String>,
}

pub(super) fn emit(callback: &InstallProgressObserver, event: InstallProgress) {
    let _ = std::panic::catch_unwind(AssertUnwindSafe(|| callback(event)));
}

fn clean_line(raw: &str, redactor: &Redactor) -> String {
    static ESC: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|.)|[\x00-\x1f\x7f-\x9f]",
        )
        .unwrap()
    });
    let clean = ESC.replace_all(raw, "");
    redactor.diagnostic(clean.trim())
}

fn short_message(line: &str) -> String {
    let message = line.chars().take(140).collect::<String>();
    if message.len() < line.len() {
        message.chars().take(137).collect::<String>() + "..."
    } else {
        message
    }
}

impl InstallProgress {
    /// Host backends can send free-form progress via the operation channel.
    pub(super) fn sanitize(&mut self, redactor: &Redactor) {
        if let Some(message) = &mut self.message {
            *message = short_message(&clean_line(message, redactor));
        }
        let step = &mut self.step;
        for value in step
            .command
            .iter_mut()
            .chain([&mut step.display])
            .chain(step.stage.iter_mut())
            .chain(step.label.iter_mut())
            .chain(step.reason.iter_mut())
        {
            *value = clean_line(value, redactor);
        }
    }
}

type Count = (f64, Option<f64>, InstallProgressUnit);

#[derive(Default)]
struct State {
    count: Option<Count>,
    last_update: Option<Instant>,
    last_message: Option<String>,
    placed: HashSet<(String, String)>,
    added: usize,
    extracting: bool,
}

pub(super) struct Stage<'a> {
    callback: Option<&'a InstallProgressObserver>,
    step: &'a InstallStep,
    index: usize,
    total: usize,
    state: Mutex<State>,
}

impl<'a> Stage<'a> {
    pub fn new(o: &'a InstallOptions, steps: &'a [InstallStep], index: usize) -> Self {
        Self {
            callback: o.on_progress.as_ref(),
            step: &steps[index],
            index,
            total: steps.len(),
            state: Mutex::default(),
        }
    }
    pub fn step(&self) -> &InstallStep {
        self.step
    }
    pub fn enabled(&self) -> bool {
        self.callback.is_some()
    }
    pub fn start(&self) {
        self.send(InstallProgressPhase::Started, None, self.step.label.clone())
    }
    pub fn finish(&self, success: bool) {
        let phase = if success {
            InstallProgressPhase::Completed
        } else {
            InstallProgressPhase::Failed
        };
        self.send(phase, None, None)
    }
    pub fn bytes(&self, n: u64, size: Option<u64>) {
        self.progress(
            Some((n as f64, size.map(|v| v as f64), InstallProgressUnit::Bytes)),
            None,
        )
    }
    pub fn message(&self, message: String) {
        self.progress(None, Some(message))
    }
    fn progress(&self, count: Option<Count>, message: Option<String>) {
        self.send(InstallProgressPhase::Progress, count, message)
    }
    fn send(&self, phase: InstallProgressPhase, count: Option<Count>, message: Option<String>) {
        let Some(callback) = self.callback else {
            return;
        };
        let mut state = self.state.lock();
        let first_measurement = count.is_some_and(|(_, _, unit)| {
            state.count.is_none_or(|(_, _, previous)| unit != previous)
        });
        if let Some(count) = count {
            state.count = Some(count);
        }
        if phase == InstallProgressPhase::Progress {
            let changed = first_measurement || (message.is_some() && state.last_message != message);
            let finished = matches!(state.count,Some((n, Some(total), _)) if n >= total);
            if !changed
                && !finished
                && state
                    .last_update
                    .is_some_and(|t| t.elapsed() < Duration::from_millis(60))
            {
                return;
            }
            state.last_update = Some(Instant::now());
            if changed {
                state.last_message.clone_from(&message);
            }
        }
        // A completed stage with a known target reports the full target.
        // A failed stage retains the last measurement, even without a total.
        let measurement = if phase == InstallProgressPhase::Completed {
            state
                .count
                .and_then(|(_, total, unit)| Some((total?, total, unit)))
        } else {
            state.count
        };
        let (completed, total, unit) = measurement
            .map_or((None, None, None), |(n, total, unit)| {
                (Some(n), total, Some(unit))
            });
        drop(state);
        emit(
            callback,
            InstallProgress {
                stage_index: self.index,
                total_stages: self.total,
                step: self.step.clone(),
                phase,
                completed,
                total,
                unit,
                message,
            },
        );
    }

    /// Return false to suppress verbose npm lines enabled only for counting.
    pub fn line(
        &self,
        stderr: bool,
        raw: &str,
        npm: bool,
        injected: bool,
        redactor: &Redactor,
    ) -> bool {
        let safe = clean_line(raw, redactor);
        let line = safe.as_str();
        let message = short_message(line);
        if line.is_empty() {
            return true;
        }
        if npm && stderr {
            self.npm_line(line);
            return !injected
                || !matches!(
                    line.strip_prefix("npm ")
                        .and_then(|s| s.split_whitespace().next()),
                    Some("silly" | "verbose" | "http" | "timing" | "info")
                );
        }
        if npm
            && let Some(value) = line.strip_prefix("added ")
            && let Some((count, rest)) = value.split_once(' ')
            && rest.starts_with("package")
            && let Ok(n) = count.parse::<usize>()
        {
            let n = self.state.lock().added.max(n) as f64;
            self.progress(
                Some((n, Some(n), InstallProgressUnit::Packages)),
                Some(message),
            );
        } else if let Some(value) = line
            .strip_suffix('%')
            .and_then(|s| s.rsplit([' ', '#', '\t']).next())
            && let Ok(percent) = value.parse::<f64>()
            && (0.0..=100.0).contains(&percent)
        {
            self.progress(
                Some((percent, Some(100.0), InstallProgressUnit::Percent)),
                None,
            );
        } else if !line.chars().all(|c| "#=-.>*[] |\\/".contains(c)) {
            self.message(message);
        }
        true
    }
    fn npm_line(&self, line: &str) {
        let mut state = self.state.lock();
        if !state.extracting
            && line.starts_with("npm http fetch GET ")
            && let Some(url) = line
                .split_whitespace()
                .nth(5)
                .and_then(|s| url::Url::parse(s).ok())
            && let Some(last) = url.path_segments().and_then(|mut parts| parts.next_back())
            && !last.is_empty()
            && last.len() <= 120
        {
            drop(state);
            self.message(format!("Resolving {last}..."));
            return;
        }
        let mut words = line.split_whitespace();
        if (words.next(), words.next()) != (Some("npm"), Some("silly")) {
            return;
        }
        let n = match (words.next(), words.next(), words.next()) {
            (Some("placeDep"), Some(parent), Some(spec)) if words.next() == Some("OK") => {
                let name = spec
                    .rsplit_once('@')
                    .filter(|(s, _)| !s.is_empty())
                    .map_or(spec, |(s, _)| s);
                state.placed.insert((parent.into(), name.into()));
                return;
            }
            (Some("reify"), Some("moves"), _) => {
                state.extracting = true;
                if state.placed.is_empty() {
                    return;
                }
                0
            }
            (Some("ADD"), Some(_), _) => {
                state.added += 1;
                state.added
            }
            _ => return,
        };
        let total = n.max(state.placed.len());
        drop(state);
        self.progress(
            Some((n as f64, Some(total as f64), InstallProgressUnit::Packages)),
            Some(format!("Installing packages ({n}/{total})")),
        );
    }
}
