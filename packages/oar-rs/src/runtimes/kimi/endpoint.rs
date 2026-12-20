use super::*;
use crate::process::{Launch, Message, Process};
use reqwest::{Client, Method};
use tokio::sync::mpsc::UnboundedReceiver;

#[derive(Clone)]
pub(crate) struct Endpoint {
    client: Client,
    origin: String,
    token: String,
    redactor: Redactor,
}
pub(crate) struct Web {
    pub process: Arc<Process>,
    pub endpoint: Endpoint,
    pub lines: UnboundedReceiver<Message>,
}
#[derive(Debug)]
pub(crate) struct Refusal {
    pub code: i64,
    pub status: u16,
    pub message: String,
    pub native: Value,
}
impl Refusal {
    fn transport(msg: &str) -> Self {
        Self {
            code: -1,
            status: 0,
            message: msg.to_string(),
            native: Value::Null,
        }
    }
    pub fn control(self, kind: &str) -> ResponseBody {
        let lower = self.message.to_ascii_lowercase();
        let code = if self.status == 0 {
            RejectionCode::Error
        } else if self.code == 40401 || self.status == 404 {
            RejectionCode::SessionNotFound
        } else if (kind == "steer" || kind == "abort")
            && (self.code == 40902
                || ["no active turn", "not running", "no running turn"]
                    .iter()
                    .any(|s| lower.contains(s)))
        {
            RejectionCode::NoActiveTurn
        } else {
            RejectionCode::RuntimeRefused
        };
        let failure = if kind == "prompt" {
            match (self.code, self.status) {
                (40100 | 40101, _) | (_, 401) => Some(FailureClass::Auth),
                (42900, _) | (_, 429) => Some(FailureClass::RateLimited),
                (40001, _) | (_, 400) => Some(FailureClass::InvalidRequest),
                _ => None,
            }
        } else {
            None
        };
        ResponseBody::Rejected {
            code,
            failure,
            reason: self.message,
            native: (!self.native.is_null()).then_some(self.native),
        }
    }
    fn open(self, o: &SessionOptions) -> Error {
        if let Some(id) = &o.resume {
            if self.status == 404 || self.code == 40401 {
                return Error::SessionNotFound(id.clone());
            }
            if self.status == 409 || matches!(self.code, 40931 | 40901) {
                return Error::SessionUnavailable {
                    id: id.clone(),
                    reason: "in use".into(),
                };
            }
        }
        let lower = self.message.to_ascii_lowercase();
        if o.effort.is_some()
            && ["thinking", "effort", "reasoning"]
                .iter()
                .any(|s| lower.contains(s))
        {
            return Error::unsupported("effort", self.message);
        }
        if let Some(model) = &o.model
            && lower.contains("model")
        {
            return Error::unconfirmed_model(model, None, None);
        }
        self.into()
    }
}
impl From<Refusal> for Error {
    fn from(e: Refusal) -> Self {
        Error::protocol(e.message)
    }
}
impl Endpoint {
    pub async fn api(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        seconds: u64,
    ) -> std::result::Result<Value, Refusal> {
        let mut query = self
            .client
            .request(method, format!("{}/api/v1{path}", self.origin))
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(seconds));
        if let Some(v) = body {
            query = query.json(v)
        }
        let response = query
            .send()
            .await
            .map_err(|_| Refusal::transport("Kimi KAP request failed"))?;
        let status = response.status();
        let native: Value = response
            .json()
            .await
            .map_err(|_| Refusal::transport("invalid Kimi KAP response"))?;
        let code = native["code"].as_i64();
        if code != Some(0) || !status.is_success() {
            let reason =
                first_string(&native, &["msg"]).unwrap_or_else(|| format!("KAP HTTP {status}"));
            return Err(Refusal {
                code: code.unwrap_or(i64::from(status.as_u16())),
                status: status.as_u16(),
                message: self.redactor.text(&reason),
                native,
            });
        }
        Ok(native
            .get("data")
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| json!({})))
    }
    pub async fn get(&self, path: &str) -> std::result::Result<Value, Refusal> {
        self.api(Method::GET, path, None, 15).await
    }
    pub async fn post(&self, path: &str, body: &Value) -> std::result::Result<Value, Refusal> {
        self.api(Method::POST, path, Some(body), 30).await
    }
    pub async fn remove_workspace(&self, id: &str) {
        let _ = self
            .api(
                Method::DELETE,
                &format!("/workspaces/{}", segment(id)),
                None,
                3,
            )
            .await;
    }
    pub async fn socket(&self) -> Result<Socket> {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let addr = format!("{}/api/v1/ws", self.origin.replacen("http://", "ws://", 1));
        let mut req = addr
            .into_client_request()
            .map_err(|_| Error::protocol("invalid Kimi KAP socket URL"))?;
        req.headers_mut().insert(
            "sec-websocket-protocol",
            format!("kimi-code.bearer.{}", self.token)
                .parse()
                .map_err(|_| Error::protocol("invalid KAP subprotocol"))?,
        );
        // Never follow redirects with a local bearer.
        let (socket, _) = timeout(
            Duration::from_secs(15),
            tokio_tungstenite::connect_async_with_config(req, None, false),
        )
        .await
        .map_err(|_| Error::timeout("Kimi WebSocket"))?
        .map_err(|_| Error::protocol("Kimi WebSocket connection failed"))?;
        Ok(socket)
    }
    pub async fn create(
        &self,
        o: &SessionOptions,
        workspace: &mut Option<String>,
    ) -> Result<String> {
        let mut config = json!({"permission_mode":"yolo"});
        set(&mut config, "model", o.model.as_ref());
        set(&mut config, "thinking", o.effort.as_ref());
        let mut data = json!({"agent_config":config});
        set(
            &mut data,
            "append_system_prompt",
            o.append_system_prompt.as_ref(),
        );
        for server in &o.mcp_servers {
            let mut v = json!(server);
            let map = v
                .as_object_mut()
                .ok_or_else(|| Error::invalid("invalid MCP configuration"))?;
            for k in ["name", "type", "origin"] {
                map.shift_remove(k);
            }
            v["transport"] = server.transport().into();
            data["mcp_servers"][server.name()] = v
        }
        let path = if let Some(id) = &o.resume {
            let path = format!("/sessions/{}", segment(id));
            let saved = self.get(&path).await.map_err(|e| e.open(o))?;
            if saved["archived"] == true {
                return Err(Error::SessionUnavailable {
                    id: id.clone(),
                    reason: "archived".into(),
                });
            }
            if let Some(dir) = saved["cwd"].as_str() {
                verify_cwd(id, &o.cwd, dir)?
            }
            format!("{path}:resume")
        } else {
            if !o.additional_directories.is_empty() {
                let dirs = o
                    .additional_directories
                    .iter()
                    .map(|p| o.cwd.join(p))
                    .collect::<Vec<_>>();
                let w = self
                    .post("/workspaces", &json!({"root":o.cwd,"additional_dirs":dirs}))
                    .await?;
                *workspace = first_string(&w, &["id"]);
            }
            if let Some(id) = workspace {
                data["workspace_id"] = json!(id)
            } else {
                data["cwd"] = json!(o.cwd)
            }
            "/sessions".into()
        };
        let result = self.post(&path, &data).await.map_err(|e| e.open(o))?;
        first_string(&result, &["id"])
            .or_else(|| o.resume.clone())
            .ok_or_else(|| Error::protocol("Kimi KAP did not supply a session id"))
    }
}
impl Web {
    pub async fn start(ins: &Installation, o: &SessionOptions, kap: bool) -> Result<Option<Self>> {
        let mut launch = Launch::new(ins.command()?).args(["web"]).with_options(o);
        launch.redactor.remember_runtime("kimi", &o.env);
        if kap {
            managed_args(
                &o.launch_args,
                &[
                    "--json",
                    "--host",
                    "--port",
                    "--open",
                    "--no-open",
                    "--socket",
                    "--remote-control",
                    "--rc",
                    "--dangerous-bypass-auth",
                    "--allow-remote-shutdown",
                    "--debug-endpoints",
                    "--managed-by",
                ],
            )?;
            launch = launch
                .args(["--json", "--host", "127.0.0.1", "--port", "0"])
                .args(o.launch_args.clone())
        } else {
            launch = launch.args(["--host", "127.0.0.1", "--port", "0", "--no-open"])
        }
        let (process, mut lines) = Process::open(&launch)?;
        process
            .clone()
            .startup(async move {
                let boot = async {
                    let pattern =
                        regex::Regex::new(r"http://127\.0\.0\.1:([0-9]+)/?#token=([^\s\x1B]+)")
                            .unwrap();
                    while let Some(message) = lines.recv().await {
                        match message {
                            Message::OutputClosed => continue,
                            Message::Exit(exit) => {
                                let why = exit.reason.unwrap_or_default().to_ascii_lowercase();
                                if kap
                                    && why.contains("--json")
                                    && [
                                        "unknown option",
                                        "unrecognized option",
                                        "unexpected argument",
                                        "unknown flag",
                                    ]
                                    .iter()
                                    .any(|s| why.contains(s))
                                {
                                    return Ok(None);
                                }
                                return Err(Error::protocol("Kimi exited before readiness"));
                            }
                            Message::Line(s) => {
                                if !kap
                                    && let Some(caps) = pattern.captures(&s)
                                    && let Ok(port) = caps[1].parse::<u16>()
                                    && port != 0
                                {
                                    return Ok(Some((
                                        format!("http://127.0.0.1:{port}"),
                                        caps[2].to_owned(),
                                    )));
                                }
                                let Ok(v) = serde_json::from_str::<Value>(&s) else {
                                    continue;
                                };
                                let Some(origin) = text(&v, "origin") else {
                                    continue;
                                };
                                let Some(port) = origin
                                    .strip_prefix("http://127.0.0.1:")
                                    .and_then(|p| p.parse::<u16>().ok())
                                    .filter(|p| *p > 0)
                                else {
                                    return Err(Error::protocol("KAP must use loopback"));
                                };
                                if v["ws_url"] != format!("ws://127.0.0.1:{port}/api/v1/ws")
                                    || key(&v, "kimi_agent_protocol_version").is_empty()
                                {
                                    return Err(Error::protocol("invalid KAP boot descriptor"));
                                }
                                let token = first_string(&v, &["token"])
                                    .ok_or_else(|| Error::protocol("missing KAP bearer"))?;
                                return Ok(Some((origin, token)));
                            }
                        }
                    }
                    Err(Error::protocol("Kimi startup interrupted"))
                };
                let Some((origin, token)) = timeout(Duration::from_secs(30), boot)
                    .await
                    .map_err(|_| Error::timeout("Kimi readiness"))??
                else {
                    return Ok(None);
                };
                launch.redactor.add(&token);
                let client = Client::builder()
                    .no_proxy()
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
                    .map_err(|_| Error::protocol("could not prepare HTTP client"))?;
                let endpoint = Endpoint {
                    client,
                    origin,
                    token,
                    redactor: launch.redactor,
                };
                Ok(Some(Self {
                    process,
                    endpoint,
                    lines,
                }))
            })
            .await
    }
    pub fn kernel(&self, id: &str, o: &SessionOptions) -> SessionKernel {
        SessionKernel::build(id.into(), self.endpoint.redactor.clone(), o.retained_bytes)
    }
    pub async fn shutdown(&mut self) -> Result<process::Exit> {
        if !self.process.exited() {
            self.process.capture_descendants().await;
            let shutdown = async {
                self.endpoint
                    .api(Method::POST, "/shutdown", None, 2)
                    .await
                    .ok()?;
                while let Some(m) = self.lines.recv().await {
                    if let Message::Exit(e) = m {
                        return Some(e);
                    }
                }
                None
            };
            if let Ok(Some(exit)) = timeout(Duration::from_secs(2), shutdown).await {
                return Ok(exit);
            }
            self.process.stop();
        }
        self.process.close().await
    }
}
impl Endpoint {
    pub(super) fn redact(&self, s: &str) -> String {
        self.redactor.text(s)
    }
}
