use super::*;
use std::{io::IsTerminal, sync::Arc};

#[derive(Default)]
struct Display {
    last: Option<u32>,
    tick: usize,
}
impl Display {
    fn render(&mut self, event: &InstallProgress, tty: bool) -> Option<String> {
        use InstallProgressPhase::*;
        let prefix = format!("[{}/{}]", event.stage_index + 1, event.total_stages);
        let title = event.step.label.as_ref().unwrap_or(&event.step.display);
        let title: String = title.chars().filter(|c| !c.is_control()).collect();
        let label = event.message.as_deref().unwrap_or(&title);
        match event.phase {
            Started => {
                *self = Self::default();
                return Some(format!("{prefix} {title}\n"));
            }
            Completed | Failed => return tty.then(|| "\r\x1b[2K".into()),
            Progress => {}
        }
        let measurement = event
            .completed
            .zip(event.total)
            .filter(|(_, total)| *total > 0.0);
        if let Some((done, total)) = measurement {
            let percent = (100.0 * done / total).clamp(0.0, 100.0) as u32;
            let detail = match event.unit {
                Some(InstallProgressUnit::Bytes) => {
                    format!(" ({:.1} MB / {:.1} MB)", done / 1e6, total / 1e6)
                }
                Some(InstallProgressUnit::Packages) => format!(" ({done}/{total} packages)"),
                _ => String::new(),
            };
            if !tty {
                let milestone = percent / 25;
                if milestone == 0 || self.last.is_some_and(|v| milestone <= v) {
                    return None;
                }
                self.last = Some(milestone);
                return Some(format!("{prefix} {percent}%{detail}\n"));
            }
            let filled = (percent / 5) as usize;
            return Some(format!(
                "\r\x1b[2K{prefix} [{}{}] {percent:3}%{detail}",
                "█".repeat(filled),
                "░".repeat(20 - filled)
            ));
        }
        if !tty {
            return None;
        }
        let start = self.tick % 17;
        self.tick += 1;
        Some(format!(
            "\r\x1b[2K{prefix} [{}████{}] {label}",
            "░".repeat(start),
            "░".repeat(16 - start)
        ))
    }
}
pub(super) fn observer() -> InstallProgressObserver {
    let display = parking_lot::Mutex::new(Display::default());
    let tty = io::stderr().is_terminal();
    Arc::new(move |event| {
        if let Some(line) = display.lock().render(&event, tty) {
            let _ = io::stderr().lock().write_all(line.as_bytes());
        }
    })
}
