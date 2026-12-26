//! Kimi Agent Protocol. KAP reports turn boundaries on a WebSocket independently of HTTP control replies.
use super::*;
use crate::{EventBody as E, process};
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot},
    time::timeout,
};
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;
type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;
mod endpoint;
mod projection;
mod socket;
use endpoint::Endpoint;
pub(crate) use endpoint::Web;
pub use projection::*;

pub fn kap_candidate(version: Option<&str>) -> bool {
    version_at_least(version, "2.7.3")
        || version
            .and_then(extract_semver)
            .is_some_and(|v| v.pre.split('.').next() == Some("botiverse"))
            && version_at_least(version, "2.7.2-botiverse.1")
}
struct Steer {
    turn: Option<String>,
    prompt: Option<String>,
}
#[derive(Default)]
struct Live {
    tasks: HashMap<String, String>,
    pending: HashSet<String>,
    compact: bool,
    turn: Option<String>,
    prompt: Option<String>,
    awaiting: bool,
    steers: HashMap<String, Steer>,
    observed: HashSet<String>,
    aborts: HashSet<String>,
    aborting: bool,
}
impl Live {
    fn active(&self) -> bool {
        self.awaiting || self.turn.is_some()
    }
    fn busy(&self) -> bool {
        self.active() || !self.steers.is_empty() || self.compact
    }
    fn start(&mut self, id: &str, t: &Value) {
        if !self.awaiting && self.steers.is_empty() {
            self.aborting = false;
            self.aborts.clear();
        }
        self.turn = Some(id.into());
        self.awaiting = false;
        let parent = text(t, "steered_from_turn_id");
        let prompt = text(t, "steered_from_prompt_id");
        if parent.is_some() || prompt.is_some() {
            self.prompt = None
        }
        self.steers.retain(|_, s| {
            if parent.is_some() && parent == s.turn || prompt.is_some() && prompt == s.prompt {
                return false;
            }
            s.turn.get_or_insert_with(|| id.into());
            true
        })
    }
    fn echo(&mut self, ids: &[String]) {
        if let Some(id) = ids.first() {
            self.prompt = Some(id.clone())
        }
        for id in ids {
            self.observed.insert(id.clone());
            self.steers.remove(id);
        }
    }
    fn end(&mut self, id: &str, outcome: &TurnOutcome) {
        if self.turn.as_deref() != Some(id) && !self.awaiting {
            return;
        }
        self.turn = None;
        self.prompt = None;
        self.awaiting = false;
        if self.aborting || !outcome.is_completed() {
            self.steers.clear()
        }
        self.aborts.clear();
        self.aborting = false;
    }
}
struct Driver {
    endpoint: Endpoint,
    process: Arc<process::Process>,
    k: SessionKernel,
    live: Arc<Mutex<Live>>,
    tx: mpsc::UnboundedSender<socket::Command>,
    stop: CancellationToken,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}
impl Drop for Driver {
    fn drop(&mut self) {
        self.stop.cancel()
    }
}
async fn fallback(
    ins: &Installation,
    o: SessionOptions,
    placement: PlacementRequest,
) -> Result<Session> {
    catalog().runtimes["kimi"]
        .capabilities_for(Some("2.6.3"))
        .validate(&o)?;
    acp::open("kimi", ins, o, placement).await
}
async fn prepare(
    web: &Web,
    o: &SessionOptions,
    workspace: &mut Option<String>,
) -> Result<Option<(String, Socket, Vec<Value>)>> {
    let meta = web.endpoint.get("/meta").await?;
    if ![
        "websocket",
        "tasks",
        "session_ephemeral_mcp",
        "session_append_system_prompt",
        "steer_parent_correlation",
    ]
    .iter()
    .all(|name| meta["capabilities"][*name] == true)
    {
        return Ok(None);
    }
    if o.resume_cwd_page_timeout_ms.is_some() {
        return Err(Error::unsupported(
            "resumeCwdPageTimeoutMs",
            "KAP resumes directly by session id",
        ));
    }
    let auth = web.endpoint.get("/auth").await?;
    if auth["models_ready"] != true {
        return Err(Error::RuntimeFailure {
            failure: FailureClass::Auth,
            credential: Some(CredentialProblem::Missing),
            code: None,
            status: None,
            cause: None,
            reason: web.endpoint.redact(
                auth["message"]
                    .as_str()
                    .unwrap_or("Kimi models are not ready"),
            ),
        });
    }
    let id = web.endpoint.create(o, workspace).await?;
    let mut ws = web.endpoint.socket().await?;
    let initial = timeout(Duration::from_secs(15), socket::initial(&mut ws, &id, o))
        .await
        .unwrap_or_else(|_| Err(Error::timeout("Kimi KAP subscription")));
    match initial {
        Ok(frames) => Ok(Some((id, ws, frames))),
        Err(e) => {
            socket::close(&mut ws).await;
            Err(e)
        }
    }
}
pub async fn open(
    ins: &Installation,
    o: SessionOptions,
    placement: PlacementRequest,
) -> Result<Session> {
    if placement == PlacementRequest::Shared {
        return Err(Error::unsupported(
            "placement",
            "Kimi requires an isolated process",
        ));
    }
    catalog().runtimes["kimi"]
        .capabilities_for(ins.version())
        .validate(&o)?;
    if o.resume.is_some() && !o.additional_directories.is_empty() {
        return Err(Error::unsupported(
            "additionalDirectories",
            "Kimi restores the saved workspace",
        ));
    }
    if !kap_candidate(ins.version()) {
        return fallback(ins, o, placement).await;
    }
    let Some(mut web) = Web::start(ins, &o, true).await? else {
        return fallback(ins, o, placement).await;
    };
    let mut workspace = None;
    let (id, mut ws, frames) = match prepare(&web, &o, &mut workspace).await {
        Ok(None) => {
            web.shutdown().await?;
            return fallback(ins, o, placement).await;
        }
        Err(e) => {
            if let Some(id) = workspace {
                web.endpoint.remove_workspace(&id).await
            }
            let _ = web.shutdown().await;
            return Err(e);
        }
        Ok(Some(result)) => result,
    };
    let k = web.kernel(&id, &o);
    web.process
        .clone()
        .startup(async move {
            k.opened(placement, SessionPlacement::Isolated)?;
            let (tx, rx) = mpsc::unbounded_channel();
            let mut projection = KapProjection::default();
            let stop = CancellationToken::new();
            let mut actor = socket::Actor::new(web.endpoint.clone(), k.clone(), stop.clone(), rx);
            for frame in frames {
                actor.apply(&mut ws, &mut projection, frame).await?
            }
            let live = projection.live.clone();
            let endpoint = web.endpoint.clone();
            let process = web.process.clone();
            let task = tokio::spawn(actor.run(web, ws, projection));
            let driver = Driver {
                endpoint,
                process,
                k,
                live,
                tx,
                stop,
                task: Mutex::new(Some(task)),
            };
            Ok(Session::from_adapter(
                driver.k.clone(),
                SessionCapabilities {
                    images: true,
                    attribution: AttributionTier::Attributed,
                    ..Default::default()
                },
                Arc::new(driver),
            ))
        })
        .await
}
fn no_turn() -> ResponseBody {
    ResponseBody::rejected(RejectionCode::NoActiveTurn, "no active turn")
}
impl Driver {
    fn closed(&self) -> ResponseBody {
        self.k.unreachable().unwrap_or_else(|| {
            ResponseBody::rejected(RejectionCode::RuntimeExited, "Kimi KAP WebSocket is closed")
        })
    }

    async fn post_control(
        &self,
        kind: &str,
        path: &str,
        payload: &Value,
    ) -> std::result::Result<Value, ResponseBody> {
        let seconds = if kind == "abort" { 15 } else { 30 };
        let result = tokio::select! {
            biased;
            result = self.endpoint.api(reqwest::Method::POST, path, Some(payload), seconds) => result,
            _ = self.tx.closed() => return Err(self.closed()),
        };
        match result {
            Ok(v) => Ok(v),
            Err(e) if e.status == 0 => {
                // On process death the HTTP EOF can arrive just before the
                // socket close. A lone HTTP failure must leave KAP usable.
                if self.process.exited()
                    || timeout(Duration::from_millis(100), self.tx.closed())
                        .await
                        .is_ok()
                {
                    Err(self.closed())
                } else {
                    Err(e.control(kind))
                }
            }
            Err(e) => Err(e.control(kind)),
        }
    }

    async fn abort(&self, url: &str, id: &str) -> ResponseBody {
        {
            let mut l = self.live.lock();
            if !l.active() && l.steers.is_empty() {
                return no_turn();
            }
            l.aborts.insert(id.into());
        }
        let guard = Arc::downgrade(&self.live);
        let process = Arc::downgrade(&self.process);
        let abort_id = id.to_owned();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(10)).await;
            if let (Some(l), Some(p)) = (guard.upgrade(), process.upgrade())
                && l.lock().aborts.contains(&abort_id)
            {
                p.stop()
            }
        });
        let result = self
            .post_control("abort", &format!("{url}:cancel"), &json!({}))
            .await;
        let mut l = self.live.lock();
        let reply = match result {
            Ok(v) if v["cancelled"] == false => ResponseBody::Rejected {
                code: RejectionCode::NoActiveTurn,
                reason: "Kimi reported no active turn to cancel".into(),
                native: Some(v),
                failure: None,
            },
            Ok(v) => {
                if l.aborts.contains(id) {
                    l.aborting = true
                }
                return ResponseBody::Accepted {
                    native: Some(v),
                    queued: None,
                };
            }
            Err(reply) => reply,
        };
        if l.aborts.remove(id)
            && !l.active()
            && matches!(
                reply,
                ResponseBody::Rejected {
                    code: RejectionCode::NoActiveTurn,
                    ..
                }
            )
        {
            l.steers.clear()
        }
        reply
    }
}
#[async_trait::async_trait]
impl SessionAdapter for Driver {
    fn features(&self) -> SessionFeatures {
        SessionFeatures {
            steer: true,
            stop_task: true,
            resources: true,
            compact: true,
            ..Default::default()
        }
    }
    fn pending_native_work(&self) -> bool {
        self.live.lock().busy()
    }
    async fn dispatch(
        &self,
        r: &RawEvent,
        b: &RequestBody,
        images: &[LoadedImage],
    ) -> Result<ResponseBody> {
        let url = format!("/sessions/{}", segment(self.k.id()));
        let id = r.request_id().unwrap_or_default();
        let result = match b {
            RequestBody::Prompt(i) | RequestBody::Steer(i) => {
                let steer = matches!(b, RequestBody::Steer(_));
                let prompt = i
                    .input_id
                    .as_ref()
                    .or_else(|| i.carries.first())
                    .map_or(id, String::as_str);
                let mut content:Vec<Value>=images.iter().map(|img|json!({"type":"image","source":{"kind":"base64","media_type":img.media_type,"data":img.data}})).collect();
                if !i.input.is_empty() || content.is_empty() {
                    content.push(json!({"type":"text","text":i.input}))
                }
                {
                    let mut l = self.live.lock();
                    if l.compact || !steer && l.busy() {
                        return Ok(ResponseBody::rejected(RejectionCode::Busy, "busy"));
                    }
                    if steer {
                        if !l.active() {
                            return Ok(no_turn());
                        }
                        if !l.observed.contains(prompt) {
                            let s = Steer {
                                turn: l.turn.clone(),
                                prompt: l.prompt.clone(),
                            };
                            l.steers.insert(prompt.into(), s);
                        }
                    } else {
                        l.prompt = Some(prompt.into());
                        l.awaiting = true;
                        l.aborting = false;
                        l.aborts.clear();
                    }
                }
                let method = if steer { "steer" } else { "prompts" };
                self.post_control(
                    if steer { "steer" } else { "prompt" },
                    &format!("{url}/{method}"),
                    &json!({"prompt_id":prompt,"content":content}),
                )
                .await
                .inspect_err(|_| {
                    let mut l = self.live.lock();
                    if steer {
                        l.steers.remove(prompt);
                    } else if l.awaiting && l.prompt.as_deref() == Some(prompt) {
                        l.awaiting = false;
                        l.prompt = None;
                        l.aborts.clear();
                    }
                })
            }
            RequestBody::Abort => return Ok(self.abort(&url, id).await),
            RequestBody::Compact { .. } => {
                self.live.lock().compact = true;
                self.post_control("compact", &format!("{url}:compact"), &json!({}))
                    .await
                    .inspect_err(|_| self.live.lock().compact = false)
            }
            RequestBody::StopTask { task_id } => {
                let agent = self
                    .live
                    .lock()
                    .tasks
                    .get(task_id)
                    .cloned()
                    .unwrap_or_else(|| "main".into());
                let (reply, rx) = oneshot::channel();
                let value = json!({"type":"task.stop","task_id":task_id,"session_id":self.k.id(),"agent_id":agent,"request_id":id});
                if self.tx.send(socket::Command { value, reply }).is_err() {
                    return Ok(self.closed());
                }
                return tokio::select! {
                    biased;
                    result = timeout(Duration::from_secs(15), rx) => {
                        let reply = result.map_err(|_| Error::timeout("task.stop"))?;
                        Ok(reply.unwrap_or_else(|_| self.closed()))
                    }
                    _ = self.tx.closed() => Ok(self.closed()),
                };
            }
            _ => return Err(Error::unsupported("control", "unsupported Kimi control")),
        };
        Ok(result.map_or_else(
            |r| r,
            |v| ResponseBody::Accepted {
                native: Some(v),
                queued: None,
            },
        ))
    }
    async fn query(&self, q: SessionQuery) -> Result<Option<Value>> {
        if q == SessionQuery::Resources {
            return Ok(self.process.resources().await?.map(|r| json!(r)));
        }
        Ok(None)
    }
    async fn close(&self) -> Result<Option<ResponseBody>> {
        self.stop.cancel();
        let task = self.task.lock().take();
        if let Some(task) = task {
            task.await
                .map_err(|_| Error::protocol("KAP driver stopped unexpectedly"))?
        }
        Ok(None)
    }
}
