//! An isolated runtime can acknowledge an interrupt without ever ending its
//! turn. One deadline covers concurrent attempts. A refusal disarms only the
//! attempt it belongs to. A turn boundary disarms all of them.
use super::wire::Wire;
use parking_lot::Mutex;
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::task::AbortHandle;
#[derive(Default)]
struct State {
    attempts: Vec<String>,
    timer: Option<AbortHandle>,
    triggered: Arc<AtomicBool>,
}
impl Drop for State {
    fn drop(&mut self) {
        if let Some(t) = &self.timer {
            t.abort()
        }
    }
}
#[derive(Clone, Default)]
pub(super) struct AbortFallback(Arc<Mutex<State>>);
impl AbortFallback {
    pub fn arm(&self, wire: &Arc<Wire>, id: &str) -> Arc<AtomicBool> {
        let mut state = self.0.lock();
        state.attempts.push(id.into());
        if state.timer.is_none() {
            let guard = Arc::downgrade(&self.0);
            let wire = Arc::downgrade(wire);
            let triggered = state.triggered.clone();
            state.timer = Some(
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(10)).await;
                    if let (Some(guard), Some(wire)) = (guard.upgrade(), wire.upgrade()) {
                        let state = guard.lock();
                        if !state.attempts.is_empty() && Arc::ptr_eq(&state.triggered, &triggered) {
                            triggered.store(true, Ordering::Release);
                            wire.stop();
                        }
                    }
                })
                .abort_handle(),
            );
        }
        state.triggered.clone()
    }
    pub fn refused(&self, id: &str) {
        let mut state = self.0.lock();
        state.attempts.retain(|s| s != id);
        if state.attempts.is_empty() {
            *state = State::default()
        }
    }
    pub fn clear(&self) {
        *self.0.lock() = State::default()
    }
}
