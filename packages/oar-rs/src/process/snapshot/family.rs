//! A native cancel or close can leave a detached tool without a parent.
//! Save only local descendants of our live child. Never use a runtime-reported
//! PID or a process name as evidence of ownership.
use super::{Entry, Table, read, signal};
use crate::SessionCleanup;
use parking_lot::Mutex;
use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};

#[derive(Default)]
pub(crate) struct Family {
    saved: Mutex<Identities>,
}
#[derive(Default)]
struct Identities {
    finished: bool,
    descendants: HashMap<u32, Entry>,
    failure: Option<String>,
}

impl Identities {
    fn remember(&mut self, root: u32, table: &Table) {
        if self.finished {
            return;
        }
        let Some(child) = table.0.get(&root) else {
            return;
        };
        if child.parent != std::process::id() || child.group != root || root <= 1 {
            return;
        }
        self.descendants
            .retain(|pid, old| table.0.get(pid).is_some_and(|new| new.start == old.start));
        for pid in table.below(root) {
            if pid != root && pid != std::process::id() && pid > 1 {
                self.descendants.insert(pid, table.0[&pid].clone());
            }
        }
    }
    fn targets(&self, root: u32, table: &Table) -> HashSet<u32> {
        let mut owned = HashSet::new();
        for (&pid, entry) in &self.descendants {
            if table
                .0
                .get(&pid)
                .is_some_and(|now| now.start == entry.start)
            {
                owned.extend(table.below(pid));
            }
        }
        owned.retain(|&id| id > 1 && id != root && id != std::process::id());
        owned
    }
}

async fn within_budget() -> std::result::Result<Table, String> {
    tokio::time::timeout(Duration::from_secs(1), read())
        .await
        .map_err(|_| "process table observation timed out".to_string())?
}

impl Family {
    pub async fn capture(&self, root: u32) {
        if self.saved.lock().finished {
            return;
        }
        let table = within_budget().await;
        let mut saved = self.saved.lock();
        match table {
            Ok(table) => saved.remember(root, &table),
            Err(reason) => saved.failure = Some(reason),
        }
    }
    pub async fn finish(&self, root: u32) -> std::result::Result<(), String> {
        let mut saved = {
            let mut state = self.saved.lock();
            std::mem::replace(
                &mut *state,
                Identities {
                    finished: true,
                    ..Default::default()
                },
            )
        };
        if !saved.descendants.is_empty() {
            let fresh = within_budget().await?;
            let targets = saved.targets(root, &fresh);
            if !targets.is_empty() {
                match signal(&fresh, &targets) {
                    SessionCleanup::Failed { reason, .. } => return Err(reason),
                    SessionCleanup::Completed {
                        foreign: Some(n), ..
                    } if n > 0 => return Err(format!("{n} descendants could not be stopped")),
                    _ => {}
                }
                let verify = async {
                    loop {
                        let current = within_budget().await?;
                        if !targets.iter().any(|&id| current.matches(id, &fresh)) {
                            return Ok::<(), String>(());
                        }
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                };
                tokio::time::timeout(Duration::from_secs(1), verify)
                    .await
                    .map_err(|_| "descendant exit not confirmed".to_owned())??;
            }
        }
        saved.failure.take().map_or(Ok(()), Err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reparenting_preserves_identity_but_pid_reuse_and_unowned_roots_do_not() {
        let mut state = Identities::default();
        let root = u32::MAX - 8;
        let row = |parent, group, start: &str| Entry {
            parent,
            group,
            start: start.to_owned(),
        };
        let mut table = Table(HashMap::from([
            (root, row(1, root, "root")),
            (root + 1, row(root, root + 1, "worker")),
            (root + 2, row(root + 1, root + 2, "tool")),
            (root + 3, row(1, root + 3, "sibling")),
        ]));
        state.remember(root, &table);
        assert!(state.descendants.is_empty());
        table.0.get_mut(&root).unwrap().parent = std::process::id();
        state.remember(root, &table);
        table.0.remove(&(root + 1));
        table.0.get_mut(&(root + 2)).unwrap().parent = 1;
        table
            .0
            .insert(root + 4, row(root + 2, root + 2, "new child"));
        state.remember(root, &table);
        assert_eq!(
            state.targets(root, &table),
            HashSet::from([root + 2, root + 4])
        );
        table.0.insert(root + 2, row(1, root + 2, "reused PID"));
        assert!(state.targets(root, &table).is_empty());
    }
}
