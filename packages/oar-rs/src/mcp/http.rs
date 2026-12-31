use super::*;
use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::State,
    http::{HeaderMap, HeaderValue, Method, Request, StatusCode, header},
    response::{
        IntoResponse, Response, Sse,
        sse::{Event, KeepAlive},
    },
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::{future::join_all, stream};
use std::{collections::BTreeMap, convert::Infallible};
use subtle::ConstantTimeEq;
use tokio::{net::TcpListener, task::JoinHandle};

const SESSION: &str = "mcp-session-id";
const MAX_BYTES: usize = 4 * 1024 * 1024;
struct Http {
    tools: ToolServer,
    authorization: String,
}
pub struct ServedMcpTools {
    pub server: McpServer,
    state: Arc<Http>,
    worker: tokio::sync::Mutex<Option<JoinHandle<std::io::Result<()>>>>,
}
impl ServedMcpTools {
    pub fn set_tools(&self, tools: Vec<HostTool>) -> Result<()> {
        let tools = tools_by_name(tools)?;
        *self.state.tools.tools.write() = tools;
        let _ = self.state.tools.changed.send(());
        Ok(())
    }
    pub async fn close(&self) -> Result<()> {
        self.state.tools.abort_all();
        let mut worker = self.worker.lock().await;
        if let Some(mut job) = worker.take() {
            tokio::select! {
                r=&mut job=>r.map_err(|_|Error::protocol("MCP server stopped unexpectedly"))??,
                _=tokio::time::sleep(Duration::from_secs(2))=>{job.abort();let _=job.await;}
            }
        }
        Ok(())
    }
}
impl Drop for ServedMcpTools {
    fn drop(&mut self) {
        self.state.tools.abort_all()
    }
}
fn allowed(h: &HeaderMap) -> bool {
    if !h.contains_key(header::ORIGIN) {
        return true;
    }
    if h.get_all(header::ORIGIN).iter().count() != 1 {
        return false;
    }
    h[header::ORIGIN]
        .to_str()
        .ok()
        .and_then(|s| url::Url::parse(s).ok())
        .is_some_and(|url| matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
}
fn session_id(h: &HeaderMap) -> Option<String> {
    if h.get_all(SESSION).iter().count() > 1 {
        return None;
    }
    let id = match h.get(SESSION) {
        Some(v) => v.to_str().ok()?,
        None => "",
    };
    id.bytes()
        .all(|b| b.is_ascii_graphic())
        .then(|| id.to_owned())
}
fn attach(mut response: Response, session: &str) -> Response {
    if !session.is_empty()
        && let Ok(v) = HeaderValue::from_str(session)
    {
        response.headers_mut().insert(SESSION, v);
    }
    response
}
fn bad(code: i32, message: &str) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(error(&Value::Null, code, message)),
    )
        .into_response()
}
fn event_stream(t: &ToolServer) -> Response {
    let events = stream::unfold(
        (t.changed.subscribe(), t.stop.clone()),
        |(mut changed, cancel)| async move {
            tokio::select! {
                biased;
                _=cancel.cancelled()=>None,
                change=changed.recv()=>{
                    if matches!(change,Err(broadcast::error::RecvError::Closed)){return None}
                    let msg=Event::default().event("message").data(r#"{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}"#);
                    Some((Ok::<_,Infallible>(msg),(changed,cancel)))
                }
            }
        },
    );
    Sse::new(events)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("keep-alive"),
        )
        .into_response()
}
async fn handle(State(state): State<Arc<Http>>, request: Request<Body>) -> Response {
    let h = request.headers();
    if !allowed(h) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if h.get_all(header::AUTHORIZATION).iter().count() != 1
        || !bool::from(
            h[header::AUTHORIZATION]
                .as_bytes()
                .ct_eq(state.authorization.as_bytes()),
        )
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let session = session_id(h);
    if request.method() == Method::GET
        && h.get(header::ACCEPT)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| s.contains("text/event-stream"))
    {
        let Some(session) = session else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        return attach(event_stream(&state.tools), &session);
    }
    if request.method() != Method::POST {
        return (
            StatusCode::METHOD_NOT_ALLOWED,
            [(header::ALLOW, "GET, POST")],
        )
            .into_response();
    }
    let bytes = tokio::select! {
        _=state.tools.stop.cancelled()=>return StatusCode::SERVICE_UNAVAILABLE.into_response(),
        bytes=to_bytes(request.into_body(),MAX_BYTES)=>bytes
    };
    let Ok(bytes) = bytes else {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            [(header::CONNECTION, "close")],
        )
            .into_response();
    };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return bad(-32700, "parse error");
    };
    let messages = body
        .as_array()
        .map_or_else(|| std::slice::from_ref(&body), Vec::as_slice);
    if messages.is_empty() || !messages.iter().all(Value::is_object) {
        return bad(-32600, "invalid request");
    }
    let Some(mut session) = session else {
        return bad(-32600, "invalid mcp-session-id header");
    };
    if messages.iter().any(|msg| msg["method"] == "initialize") {
        session = format!(
            "oar-host-tools-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..24]
        )
    }
    let replies = join_all(messages.iter().map(|msg| state.tools.answer(msg, &session))).await;
    let mut replies: Vec<_> = replies.into_iter().flatten().collect();
    if replies.is_empty() {
        return StatusCode::ACCEPTED.into_response();
    }
    let payload = if body.is_array() {
        Value::Array(replies)
    } else {
        replies.remove(0)
    };
    attach(Json(payload).into_response(), &session)
}
pub async fn serve_mcp_tools(options: ServeMcpToolsOptions) -> Result<ServedMcpTools> {
    let tools = ToolServer::new(options, None)?;
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)
        .map_err(|_| Error::Unavailable("OS random source unavailable".into()))?;
    let authorization = format!("Bearer {}", URL_SAFE_NO_PAD.encode(bytes));
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
    let url = format!("http://{}/mcp", listener.local_addr()?);
    let server = McpServer::Http {
        name: tools.name.clone(),
        transport: HttpTransport::Http,
        url,
        headers: BTreeMap::from([("Authorization".into(), authorization.clone())]),
        origin: Some("serveMcpTools".into()),
    };
    let cancel = tools.stop.clone();
    let state = Arc::new(Http {
        tools,
        authorization,
    });
    let router = Router::new().fallback(handle).with_state(state.clone());
    let worker = tokio::spawn(async move {
        axum::serve(listener, router)
            .with_graceful_shutdown(cancel.cancelled_owned())
            .await
    });
    Ok(ServedMcpTools {
        server,
        state,
        worker: tokio::sync::Mutex::new(Some(worker)),
    })
}
