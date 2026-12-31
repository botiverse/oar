//! Process identities for opt-in cleanup. A runtime-supplied PID is never a
//! signal target. Only descendants of the child spawned by this SDK qualify.
#[cfg(unix)]
pub(crate) mod family;
use crate::SessionCleanup;
use std::collections::{HashMap, HashSet};
#[cfg(unix)]
use std::time::Duration;

#[derive(Clone, Debug)]
struct Entry {
    parent: u32,
    group: u32,
    start: String,
}
#[derive(Debug, Default)]
pub(crate) struct Table(HashMap<u32, Entry>);
type Reading = std::result::Result<Table, String>;

#[cfg(target_os = "linux")]
fn procfs() -> Reading {
    let mut table = Table::default();
    for row in std::fs::read_dir("/proc")
        .map_err(|e| e.to_string())?
        .flatten()
    {
        let Some(pid) = row.file_name().to_str().and_then(|v| v.parse::<u32>().ok()) else {
            continue;
        };
        let Ok(stat) = std::fs::read_to_string(row.path().join("stat")) else {
            continue;
        };
        // The comm field in parentheses may itself contain spaces and ')'.
        let Some((_, rest)) = stat.rsplit_once(") ") else {
            continue;
        };
        let fields = rest.split_whitespace().collect::<Vec<_>>();
        if fields.len() < 20 || fields[0] == "Z" {
            continue;
        }
        let (Ok(parent), Ok(group)) = (fields[1].parse(), fields[2].parse()) else {
            continue;
        };
        table.0.insert(
            pid,
            Entry {
                parent,
                group,
                start: fields[19].to_owned(),
            },
        );
    }
    Ok(table)
}
#[cfg(all(unix, not(target_os = "linux")))]
async fn ps() -> Reading {
    let mut cmd =
        super::Launch::new("/bin/ps").args(["-A", "-o", "pid=,ppid=,pgid=,stat=,lstart="]);
    cmd.clean = true;
    cmd.env.insert("LC_ALL".into(), Some("C".into()));
    let output = cmd
        .capture(Duration::from_secs(5), None)
        .await
        .map_err(|e| e.to_string())?;
    if !output.success {
        return Err("ps failed".into());
    }
    let mut table = Table::default();
    for line in output.stdout.lines().filter(|s| !s.trim().is_empty()) {
        let mut words = line.split_whitespace();
        let mut number = || {
            words
                .next()
                .and_then(|w| w.parse::<u32>().ok())
                .ok_or("invalid process table")
        };
        let (pid, parent, group) = (number()?, number()?, number()?);
        if words
            .next()
            .ok_or("missing process state")?
            .starts_with('Z')
        {
            continue;
        }
        let start = words.collect::<Vec<_>>().join(" ");
        if start.is_empty() {
            return Err("missing process start time".into());
        }
        table.0.insert(
            pid,
            Entry {
                parent,
                group,
                start,
            },
        );
    }
    Ok(table)
}
pub(crate) async fn read() -> Reading {
    #[cfg(target_os = "linux")]
    let table = tokio::time::timeout(Duration::from_secs(5), tokio::task::spawn_blocking(procfs))
        .await
        .map_err(|_| "process table read timed out")?
        .map_err(|_| "process table task failed")??;
    #[cfg(all(unix, not(target_os = "linux")))]
    let table = ps().await?;
    #[cfg(unix)]
    {
        if !table.0.contains_key(&std::process::id()) {
            return Err("host process is missing from process table".into());
        }
        Ok(table)
    }
    #[cfg(not(unix))]
    Err("process groups are unavailable on this platform".into())
}
impl Table {
    fn matches(&self, pid: u32, other: &Self) -> bool {
        self.0
            .get(&pid)
            .zip(other.0.get(&pid))
            .is_some_and(|(a, b)| a.start == b.start)
    }
    fn below(&self, root: u32) -> HashSet<u32> {
        let mut result = HashSet::from([root]);
        loop {
            let before = result.len();
            for (pid, entry) in &self.0 {
                if result.contains(&entry.parent) {
                    result.insert(*pid);
                }
            }
            if before == result.len() {
                return result;
            }
        }
    }
    fn root_group(&self, root: u32, pid: u32) -> bool {
        self.0
            .get(&root)
            .zip(self.0.get(&pid))
            .is_some_and(|(r, p)| r.group > 1 && r.group == p.group)
    }
    fn turn_targets(&self, root: u32, before: &Self) -> std::result::Result<HashSet<u32>, String> {
        if !self.matches(root, before) {
            return Err("the app-server is not the same process in both reads".into());
        }
        let mut targets = self.below(root);
        let mut spared = HashSet::from([root, std::process::id()]);
        for &pid in &targets {
            if pid != root && self.matches(pid, before) && !self.root_group(root, pid) {
                // A pre-existing MCP server can launch new helpers mid-turn.
                spared.extend(self.below(pid));
            }
        }
        targets.retain(|&pid| {
            pid > 1
                && !spared.contains(&pid)
                && !self.root_group(root, pid)
                && !self.matches(pid, before)
        });
        Ok(targets)
    }
    fn revalidate(
        &self,
        root: u32,
        before: &Self,
        snapshot: &Self,
        targets: &HashSet<u32>,
    ) -> HashSet<u32> {
        let mut confirmed = HashSet::new();
        if self.0.contains_key(&root) && !self.matches(root, before) {
            return confirmed;
        }
        for &pid in targets {
            if !self.matches(pid, snapshot) || self.root_group(root, pid) {
                continue;
            }
            for child in self.below(pid) {
                if child > 1
                    && child != std::process::id()
                    && child != root
                    && !self.matches(child, before)
                    && !self.root_group(root, child)
                {
                    confirmed.insert(child);
                }
            }
        }
        confirmed
    }
}
pub(crate) fn failed(reason: impl Into<String>) -> SessionCleanup {
    SessionCleanup::Failed {
        reason: reason.into(),
        signalled: None,
        foreign: None,
    }
}
#[cfg(unix)]
fn signal(table: &Table, targets: &HashSet<u32>) -> SessionCleanup {
    use nix::{
        errno::Errno,
        sys::signal::{Signal, kill, killpg},
        unistd::Pid,
    };
    let Some(host) = table.0.get(&std::process::id()) else {
        return failed("host missing at revalidation");
    };
    let mut groups = HashSet::new();
    for &pid in targets {
        let group = table.0[&pid].group;
        if group > 1
            && group <= i32::MAX as u32
            && group != host.group
            && table
                .0
                .iter()
                .all(|(pid, p)| p.group != group || targets.contains(pid))
        {
            groups.insert(group);
        }
    }
    groups.retain(|&group| killpg(Pid::from_raw(group as i32), Signal::SIGKILL).is_ok());
    let (mut signalled, mut foreign, mut errors) = (0, 0, Vec::new());
    for &pid in targets {
        if pid <= 1 || pid > i32::MAX as u32 || pid == std::process::id() {
            continue;
        }
        if groups.contains(&table.0[&pid].group) {
            signalled += 1;
            continue;
        }
        match kill(Pid::from_raw(pid as i32), Signal::SIGKILL) {
            Ok(()) => signalled += 1,
            Err(Errno::ESRCH) => (),
            Err(Errno::EPERM) => foreign += 1,
            Err(e) => errors.push(e.to_string()),
        }
    }
    let foreign = (foreign > 0).then_some(foreign);
    if errors.is_empty() {
        SessionCleanup::Completed {
            signalled: Some(signalled),
            foreign,
        }
    } else {
        SessionCleanup::Failed {
            reason: errors.join(", "),
            signalled: (signalled > 0).then_some(signalled),
            foreign,
        }
    }
}

pub(crate) async fn end_turn(root: u32, before: &Table, snapshot: &Table) -> SessionCleanup {
    let targets = match snapshot.turn_targets(root, before) {
        Ok(t) => t,
        Err(e) => return failed(e),
    };
    if targets.is_empty() {
        return SessionCleanup::Completed {
            signalled: Some(0),
            foreign: None,
        };
    }
    let fresh = match read().await {
        Ok(t) => t,
        Err(e) => return failed(format!("revalidating process table read failed: {e}")),
    };
    let confirmed = fresh.revalidate(root, before, snapshot, &targets);
    #[cfg(unix)]
    {
        signal(&fresh, &confirmed)
    }
    #[cfg(not(unix))]
    {
        let _ = confirmed;
        failed("process groups are unavailable on this platform")
    }
}

#[cfg(all(test, unix))]
impl Table {
    pub(super) fn contains(&self, pid: u32) -> bool {
        self.0.contains_key(&pid)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn table(rows: &[(u32, u32, u32, &str)]) -> Table {
        Table(
            rows.iter()
                .map(|&(pid, parent, group, start)| {
                    (
                        pid,
                        Entry {
                            parent,
                            group,
                            start: start.into(),
                        },
                    )
                })
                .collect(),
        )
    }
    #[test]
    fn exempts_mcp_workers_existing_processes_and_reused_pids() {
        // Synthetic data is only used for calculations, never for signals.
        let root = u32::MAX - 10;
        let a = (root, 1, root, "a");
        let mcp = (root + 1, root, root + 1, "b");
        let baseline = table(&[a, mcp, (root + 2, root, root + 2, "old")]);
        let worker = (root + 2, root, root + 2, "new");
        let snapshot = table(&[
            a,
            mcp,
            worker,
            (root + 3, root + 1, root + 3, "c"),
            (root + 4, root, root, "d"),
            (root + 5, root, root + 5, "e"),
        ]);
        let targets = snapshot.turn_targets(root, &baseline).unwrap();
        assert_eq!(targets, HashSet::from([root + 2, root + 5]));
        let fresh = table(&[
            a,
            mcp,
            worker,
            (root + 5, root, root + 5, "reused"),
            (root + 6, root + 2, root + 2, "extra"),
        ]);
        assert_eq!(
            fresh.revalidate(root, &baseline, &snapshot, &targets),
            HashSet::from([root + 2, root + 6])
        );
        assert!(snapshot.turn_targets(root, &Table::default()).is_err());
    }
}
