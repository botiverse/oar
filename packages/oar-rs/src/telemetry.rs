//! Opt-in, per-open ACP timing observations. No parameters or native error
//! messages are passed to the callback.
use crate::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_with::skip_serializing_none;
use std::{
    cell::RefCell,
    future::Future,
    sync::Arc,
    time::{Duration, Instant},
};
#[skip_serializing_none]
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenStep {
    pub seq: usize,
    pub method: String,
    pub duration_ms: f64,
    pub timeout_ms: Option<u64>,
    pub outcome: String,
    pub error_class: Option<String>,
    pub page: Option<usize>,
    pub count: Option<usize>,
    pub has_next_cursor: Option<bool>,
    pub rpc_ms: Option<f64>,
    pub confirmation_ms: Option<f64>,
}
pub type OpenStepObserver = Arc<dyn Fn(OpenStep) + Send + Sync>;
struct Clock {
    observer: OpenStepObserver,
    seq: usize,
    page: usize,
    started: Instant,
}
tokio::task_local! {static TRACE:RefCell<Clock>;}
fn ms(t: Duration) -> f64 {
    t.as_secs_f64() * 1000.
}
fn report(
    method: &str,
    start: Instant,
    end: Instant,
    limit: Option<Duration>,
    status: (&str, Option<&str>),
    reply: Option<&Value>,
    answer: Option<Instant>,
) {
    let _ = TRACE.try_with(|state| {
        let mut clock = state.borrow_mut();
        clock.seq += 1;
        let page = (method == "session/list").then(|| {
            clock.page += 1;
            clock.page
        });
        let rows = page.and_then(|_| reply?["sessions"].as_array());
        let name = match method {
            "prepare"
            | "initialize"
            | "authenticate"
            | "session/list"
            | "session/new"
            | "session/load"
            | "session/resume"
            | "session/fork"
            | "session/set_model"
            | "session/set_mode"
            | "session/set_config_option" => method,
            _ => "extension",
        };
        let step = OpenStep {
            seq: clock.seq,
            method: name.to_owned(),
            duration_ms: ms(end.saturating_duration_since(start)),
            timeout_ms: limit.map(|d| d.as_millis() as u64),
            outcome: status.0.into(),
            error_class: status.1.map(str::to_owned),
            page,
            count: rows.map(Vec::len),
            has_next_cursor: rows.map(|_| {
                reply
                    .and_then(|v| v["nextCursor"].as_str())
                    .is_some_and(|s| !s.is_empty())
            }),
            rpc_ms: answer.map(|at| ms(at.saturating_duration_since(start))),
            confirmation_ms: answer.map(|at| ms(end.saturating_duration_since(at))),
        };
        let callback = clock.observer.clone();
        drop(clock);
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| callback(step)));
    });
}
fn preparation(end: Instant, status: (&str, Option<&str>)) {
    if let Ok(Some(start)) = TRACE.try_with(|c| {
        let c = c.borrow();
        (c.seq == 0).then_some(c.started)
    }) {
        report("prepare", start, end, None, status, None, None)
    }
}
pub(crate) async fn opening<T>(
    observer: Option<OpenStepObserver>,
    f: impl Future<Output = Result<T>>,
) -> Result<T> {
    let Some(observer) = observer else {
        return f.await;
    };
    let clock = Clock {
        observer,
        seq: 0,
        page: 0,
        started: Instant::now(),
    };
    TRACE
        .scope(RefCell::new(clock), async {
            let result = f.await;
            let status = match &result {
                Err(Error::UnsupportedOption { .. }) => ("refused", Some("validation")),
                Err(Error::Timeout(_)) => ("timed_out", Some("timeout")),
                Err(Error::Cancelled) => ("cancelled", None),
                Err(_) => ("error", Some("unknown")),
                Ok(_) => ("success", None),
            };
            preparation(Instant::now(), status);
            result
        })
        .await
}
pub(crate) fn response(
    method: &str,
    start: Instant,
    limit: Duration,
    result: std::result::Result<&Value, (&str, bool)>,
) {
    let end = Instant::now();
    preparation(start, ("success", None));
    let status = match result {
        Ok(_) => ("success", None),
        Err((s, _)) if s.starts_with("timed out") => ("timed_out", Some("timeout")),
        Err((_, true)) => ("error", Some("native_rpc")),
        Err(_) => ("error", Some("process_exit")),
    };
    report(method, start, end, Some(limit), status, result.ok(), None)
}

pub(crate) fn confirmation(
    method: &str,
    start: Instant,
    answer: Instant,
    limit: Duration,
    result: &Result<Value>,
) {
    let end = Instant::now();
    preparation(start, ("success", None));
    let status = match result {
        Ok(_) => ("success", None),
        Err(Error::Timeout(_)) => ("timed_out", Some("timeout")),
        Err(Error::Unavailable(_)) => ("error", Some("process_exit")),
        Err(Error::Protocol(_)) => ("error", Some("native_rpc")),
        Err(_) => ("error", Some("validation")),
    };
    report(
        method,
        start,
        end,
        Some(limit),
        status,
        result.as_ref().ok(),
        Some(answer),
    )
}
