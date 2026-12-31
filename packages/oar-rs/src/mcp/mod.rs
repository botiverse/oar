//! Host-owned MCP tools. The loopback transport uses a fresh bearer value
//! per server. Each in-flight call has a cancellation token scoped to its
//! MCP session and JSON-RPC id.
use crate::*;
use futures_util::{FutureExt, future::BoxFuture};
use indexmap::IndexMap;
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap, future::Future, panic::AssertUnwindSafe, sync::Arc, time::Duration,
};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;
mod http;
pub use http::{ServedMcpTools, serve_mcp_tools};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum HostToolContent {
    Text { text: String },
    Image { data: String, mime_type: String },
}
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HostToolResult {
    pub content: Vec<HostToolContent>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_error: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub structured_content: Option<Value>,
}
impl HostToolResult {
    pub fn text(text: impl Into<String>) -> Self {
        Self {
            content: vec![HostToolContent::Text { text: text.into() }],
            ..Default::default()
        }
    }
    pub fn error(reason: impl Into<String>) -> Self {
        Self {
            is_error: true,
            ..Self::text(reason)
        }
    }
}
impl From<String> for HostToolResult {
    fn from(s: String) -> Self {
        Self::text(s)
    }
}
impl From<&str> for HostToolResult {
    fn from(s: &str) -> Self {
        Self::text(s)
    }
}
#[derive(Debug, Clone)]
pub struct HostToolContext {
    pub signal: CancellationToken,
}
type Handler =
    Arc<dyn Fn(Value, HostToolContext) -> BoxFuture<'static, Result<HostToolResult>> + Send + Sync>;
#[serde_with::skip_serializing_none]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostTool {
    pub name: String,
    pub description: Option<String>,
    pub input_schema: Value,
    pub annotations: Option<Value>,
    pub output_schema: Option<Value>,
    #[serde(skip)]
    handler: Handler,
}
impl HostTool {
    pub fn new<F, Fut, T>(name: impl Into<String>, schema: Value, handler: F) -> Self
    where
        F: Fn(Value, HostToolContext) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<T>> + Send + 'static,
        T: Into<HostToolResult> + 'static,
    {
        let handler = Arc::new(move |v, ctx| {
            let fut = handler(v, ctx);
            async move { fut.await.map(Into::into) }.boxed()
        });
        Self {
            name: name.into(),
            description: None,
            input_schema: schema,
            annotations: None,
            output_schema: None,
            handler,
        }
    }
    pub fn description(mut self, value: impl Into<String>) -> Self {
        self.description = Some(value.into());
        self
    }
    pub fn annotations(mut self, value: Value) -> Self {
        self.annotations = Some(value);
        self
    }
    pub fn output_schema(mut self, value: Value) -> Self {
        self.output_schema = Some(value);
        self
    }
}
#[derive(Clone)]
pub struct ServeMcpToolsOptions {
    pub name: String,
    pub tools: Vec<HostTool>,
    pub instructions: Option<String>,
}
impl ServeMcpToolsOptions {
    pub fn new(name: impl Into<String>, tools: Vec<HostTool>) -> Self {
        Self {
            name: name.into(),
            tools,
            instructions: None,
        }
    }
}
fn valid_name(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|v| v.is_ascii_alphanumeric() || v == b'_' || v == b'-')
}
fn tools_by_name(tools: Vec<HostTool>) -> Result<IndexMap<String, HostTool>> {
    let mut result = IndexMap::new();
    for tool in tools {
        if !valid_name(&tool.name) || tool.name.len() > 64 || result.contains_key(&tool.name) {
            return Err(Error::invalid(
                "tool names must be unique, with 1 to 64 ASCII letters, digits, underscores or hyphens",
            ));
        }
        result.insert(tool.name.clone(), tool);
    }
    Ok(result)
}
type CallMap = Mutex<HashMap<String, Arc<CancellationToken>>>;
pub(crate) struct ToolServer {
    name: String,
    version: Option<String>,
    instructions: Option<String>,
    tools: RwLock<IndexMap<String, HostTool>>,
    stop: CancellationToken,
    changed: broadcast::Sender<()>,
    calls: CallMap,
}
struct Call<'a> {
    key: String,
    calls: &'a CallMap,
    token: Arc<CancellationToken>,
}
impl Drop for Call<'_> {
    fn drop(&mut self) {
        self.token.cancel();
        let mut calls = self.calls.lock();
        if calls
            .get(&self.key)
            .is_some_and(|t| Arc::ptr_eq(t, &self.token))
        {
            calls.remove(&self.key);
        }
    }
}
fn error(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}
fn valid_id(v: &Value) -> bool {
    v.is_number() || v.is_string()
}
impl ToolServer {
    pub(crate) fn new(o: ServeMcpToolsOptions, version: Option<String>) -> Result<Self> {
        if !valid_name(&o.name) {
            return Err(Error::invalid(
                "MCP server names may only contain ASCII letters, digits, underscores or hyphens",
            ));
        }
        McpServer::http(&o.name, "http://127.0.0.1/").validate()?;
        Ok(Self {
            name: o.name,
            version,
            instructions: o.instructions,
            tools: RwLock::new(tools_by_name(o.tools)?),
            stop: CancellationToken::new(),
            changed: broadcast::channel(32).0,
            calls: Mutex::default(),
        })
    }
    fn initialize(&self, params: &Value) -> Value {
        const VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
        let versions = if self.version.is_some() {
            VERSIONS
        } else {
            &VERSIONS[1..]
        };
        let version = params["protocolVersion"]
            .as_str()
            .filter(|v| versions.contains(v))
            .unwrap_or(versions[0]);
        let mut reply = json!({"protocolVersion":version,"capabilities":{"tools":{}},"serverInfo":{"name":self.name,"version":self.version.as_deref().unwrap_or("1.0.0")}});
        if self.version.is_none() {
            reply["capabilities"]["tools"]["listChanged"] = true.into()
        }
        if let Some(s) = &self.instructions {
            reply["instructions"] = s.clone().into()
        }
        reply
    }
    pub(crate) fn abort_all(&self) {
        self.stop.cancel()
    }
    pub(crate) fn cancel(&self, session: &str, id: &Value) {
        if valid_id(id)
            && let Some(t) = self.calls.lock().get(&json!([session, id]).to_string())
        {
            t.cancel()
        }
    }
    pub(crate) async fn answer(&self, msg: &Value, session: &str) -> Option<Value> {
        let method = msg["method"].as_str()?;
        let id = &msg["id"];
        let params = &msg["params"];
        if !valid_id(id) {
            if method == "notifications/cancelled" {
                self.cancel(session, &params["requestId"])
            }
            return None;
        }
        let result = match method {
            "initialize" => self.initialize(params),
            "ping" => json!({}),
            "tools/list" => json!({"tools":self.tools.read().values().collect::<Vec<_>>()}),
            "tools/call" => {
                let name = params["name"].as_str().unwrap_or_default();
                let tool = self.tools.read().get(name).cloned();
                if let Some(tool) = tool {
                    let args = params
                        .get("arguments")
                        .filter(|v| v.is_object())
                        .cloned()
                        .unwrap_or_else(|| json!({}));
                    let call = Call {
                        key: json!([session, id]).to_string(),
                        calls: &self.calls,
                        token: Arc::new(self.stop.child_token()),
                    };
                    if let Some(old) = self
                        .calls
                        .lock()
                        .insert(call.key.clone(), call.token.clone())
                    {
                        old.cancel()
                    }
                    let signal = call.token.as_ref().clone();
                    let work = AssertUnwindSafe(async {
                        (tool.handler)(
                            args,
                            HostToolContext {
                                signal: signal.clone(),
                            },
                        )
                        .await
                    })
                    .catch_unwind();
                    let result = tokio::select! {
                        biased;
                        r=work=>match r{
                            Ok(Ok(result))=>result,Ok(Err(e))=>HostToolResult::error(e.to_string()),
                            Err(_)=>HostToolResult::error("host tool handler panicked")
                        },
                        _=signal.cancelled()=>{
                            if self.version.is_some(){return None}
                            HostToolResult::error("tool call cancelled")
                        }
                    };
                    if signal.is_cancelled() && self.version.is_some() {
                        return None;
                    }
                    json!(result)
                } else if self.version.is_some() {
                    json!(HostToolResult::error(format!("unknown tool {name}")))
                } else {
                    return Some(error(id, -32602, &format!("unknown tool: {name}")));
                }
            }
            _ => return Some(error(id, -32601, &format!("method not found: {method}"))),
        };
        Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
    }
}
