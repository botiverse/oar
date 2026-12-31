//! Ownership of nested Codex tasks. A thread can send messages to peers or
//! ancestors, so a recipient is not necessarily its child.
use super::*;
use crate::EventBody as E;
use indexmap::IndexMap;
use std::collections::HashSet;
struct Child {
    parent: String,
    path: Option<String>,
    ended: bool,
}
#[derive(Default)]
pub(super) struct Children(IndexMap<String, Child>);
impl Children {
    pub fn owns(&self, root: &str, id: &str) -> bool {
        let mut here = id;
        let mut seen = HashSet::new();
        while here != root && seen.insert(here) {
            let Some(child) = self.0.get(here) else {
                return false;
            };
            here = &child.parent;
            if here == root {
                return true;
            }
        }
        false
    }
    pub fn reopen(&mut self, thread: &str, events: &mut Vec<E>) {
        if let Some(child) = self.0.get_mut(thread)
            && child.ended
        {
            child.ended = false;
            events.push(E::TaskUpdated {
                task_id: thread.into(),
                status: Some(TaskStatus::Running),
                background: None,
                description: None,
                error: None,
            });
        }
    }
    fn by_path(&self, root: &str, reporter: &str, path: &str) -> Option<bool> {
        let parent = path.rsplit_once('/').map_or("", |(p, _)| p);
        if parent == "/root" {
            return Some(reporter == root);
        }
        if let Some((id, _)) = self
            .0
            .iter()
            .find(|(_, v)| v.path.as_deref() == Some(parent))
        {
            return Some(id == reporter);
        }
        if reporter == root || self.0.get(reporter).is_some_and(|v| v.path.is_some()) {
            return Some(false);
        }
        None
    }
    /// Returns whether the activity also supplies a parent/child link.
    pub fn activity(
        &mut self,
        root: &str,
        thread: &str,
        item: &Value,
        completed: bool,
        events: &mut Vec<E>,
    ) -> bool {
        let kind = key(item, "kind");
        let Some(id) = text(item, "agentThreadId").filter(|s| !s.is_empty()) else {
            return kind == "started";
        };
        let previous = self.0.get(&id);
        let own = if kind == "started" {
            Some(true)
        } else if id == root {
            Some(false)
        } else if let Some(child) = previous {
            Some(child.parent == thread)
        } else {
            item["agentPath"]
                .as_str()
                .and_then(|p| self.by_path(root, thread, p))
        };
        if own == Some(false) {
            return false;
        }
        if completed {
            match kind {
                "started" => events.push(E::TaskStarted {
                    task_id: id.clone(),
                    task_type: TaskType::Agent,
                    native_type: Some("subAgent".into()),
                    description: text(item, "agentPath"),
                    tool_call_id: text(item, "id"),
                    child_session_id: Some(id.clone()),
                    model: text(item, "model").filter(|s| !s.is_empty()),
                    background: Some(true),
                    ambient: None,
                }),
                "completed" => events.push(task_end(id.clone(), TaskEndStatus::Completed)),
                "interrupted" => events.push(task_end(id.clone(), TaskEndStatus::Stopped)),
                _ => {}
            }
        }
        if own == Some(true)
            && (kind == "started"
                || (completed && matches!(kind, "completed" | "interrupted"))
                || (kind == "interacted" && previous.is_none()))
        {
            let path = text(item, "agentPath").or_else(|| previous.and_then(|v| v.path.clone()));
            self.0.insert(
                id,
                Child {
                    parent: thread.into(),
                    path,
                    ended: kind != "started",
                },
            );
        }
        true
    }
}
