use super::*;
use crate::{
    installation::{env_value, home},
    process::{Launch, Process},
};
use reqwest::{Client, Method};
use std::sync::{LazyLock, Weak};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

pub fn state_dir(env: &Environment) -> Result<PathBuf> {
    let home = home(env)?;
    let default = home.join(".morph");
    let expand = |s: &str| {
        if s == "~" {
            home.clone()
        } else if let Some(path) = s.strip_prefix("~/") {
            home.join(path)
        } else {
            PathBuf::from(s)
        }
    };
    let var = |k: &str| {
        env_value(env, k)
            .map(|s| s.to_string_lossy().trim().to_string())
            .filter(|s| !s.is_empty())
    };
    if let Some(s) = var("MISTER_MORPH_FILE_STATE_DIR") {
        return Ok(expand(&s));
    }
    let config =
        var("MISTER_MORPH_CONFIG").map_or_else(|| default.join("config.yaml"), |s| expand(&s));
    if let Ok(body) = std::fs::read_to_string(config) {
        let pattern = regex::Regex::new(
            r#"(?m)^file_state_dir:[ \t]*["']?([^"'#\r\n]*?)["']?[ \t]*(?:#.*)?\r?$"#,
        )
        .unwrap();
        if let Some(m) = pattern.captures(&body)
            && !m[1].trim().is_empty()
        {
            return Ok(expand(m[1].trim()));
        }
    }
    Ok(default)
}
#[derive(Clone)]
pub(super) struct Console {
    client: Client,
    url: String,
    token: String,
    pub redactor: Redactor,
}
pub(super) struct Reply {
    pub status: u16,
    pub body: Value,
}
impl Reply {
    fn reason(&self) -> String {
        first_string(&self.body, &["error"])
            .or_else(|| detail(&self.body))
            .unwrap_or_else(|| format!("morph HTTP {}", self.status))
    }
    pub fn refusal(self) -> ResponseBody {
        let code = if self.status == 400 {
            RejectionCode::RuntimeRefused
        } else {
            RejectionCode::Error
        };
        ResponseBody::Rejected {
            code,
            reason: self.reason(),
            native: Some(self.body),
            failure: None,
        }
    }
}
impl Console {
    pub async fn call(&self, method: Method, path: &str, body: Option<&Value>) -> Result<Reply> {
        let mut req = self
            .client
            .request(method, format!("{}{path}", self.url))
            .bearer_auth(&self.token);
        if let Some(v) = body {
            req = req.json(v)
        }
        let res = req
            .send()
            .await
            .map_err(|_| Error::protocol("morph Console unavailable"))?;
        let status = res.status().as_u16();
        let content = res
            .text()
            .await
            .map_err(|_| Error::protocol("invalid Console response"))?;
        let body = serde_json::from_str(&content).unwrap_or_else(|_| Value::from(content.trim()));
        Ok(Reply { status, body })
    }
    pub async fn expect(&self, method: Method, path: &str, body: Option<&Value>) -> Result<Value> {
        let reply = self.call(method, path, body).await?;
        if (200..300).contains(&reply.status) {
            Ok(reply.body)
        } else {
            Err(Error::protocol(self.redactor.text(&reply.reason())))
        }
    }
    pub async fn stream(&self, id: &str, tx: &tokio::sync::mpsc::Sender<Value>) {
        use futures_util::StreamExt;
        let path = format!(
            "{}/stream/ws?task_id={}",
            self.url.replacen("http", "ws", 1),
            segment(id)
        );
        let Ok(mut req) = path.into_client_request() else {
            return;
        };
        let Ok(auth) = format!("Bearer {}", self.token).parse() else {
            return;
        };
        req.headers_mut().insert("Authorization", auth);
        while !tx.is_closed() {
            if let Ok(Ok((mut ws, _))) = timeout(
                Duration::from_secs(15),
                tokio_tungstenite::connect_async_with_config(req.clone(), None, false),
            )
            .await
            {
                while let Some(Ok(data)) = ws.next().await {
                    if data.is_close() {
                        break;
                    }
                    if (data.is_text() || data.is_binary())
                        && let Ok(v) = serde_json::from_slice(&data.into_data())
                        && tx.send(v).await.is_err()
                    {
                        return;
                    }
                }
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }
    pub async fn models(&self) -> Result<Vec<Value>> {
        let v = self.expect(Method::GET, "/llm/profiles", None).await?;
        let mut models = Vec::<Value>::new();
        for p in std::iter::once(&v["default"]).chain(list(&v["items"])) {
            let Some(name) = first_string(p, &["name"]) else {
                continue;
            };
            if !models.iter().any(|m| m["id"] == name) {
                let mut model = json!({"id":name});
                set(&mut model, "resolvedId", first_string(p, &["model"]));
                models.push(model)
            }
        }
        Ok(models)
    }
}
async fn discover(dir: &Path) -> Option<Console> {
    let file = tokio::fs::read(dir.join("console/runtime.json"))
        .await
        .ok()?;
    let body = serde_json::from_slice(&file).ok()?;
    let token = first_string(&body, &["token"])?;
    let url = first_string(&body, &["url"])?
        .trim_end_matches('/')
        .to_string();
    let parsed = url::Url::parse(&url).ok()?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    let client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .build()
        .ok()?;
    let redactor = Redactor::default();
    redactor.add_secret(&token);
    let c = Console {
        client,
        url,
        token,
        redactor,
    };
    let h = c.call(Method::GET, "/health", None).await.ok()?;
    (h.status == 200 && h.body["mode"] == "console").then_some(c)
}
struct Owned {
    process: Arc<Process>,
    console: Console,
}
type Slot = tokio::sync::Mutex<Weak<Owned>>;
static SLOTS: LazyLock<Mutex<HashMap<PathBuf, Arc<Slot>>>> = LazyLock::new(Default::default);
pub struct Lease {
    pub(super) console: Console,
    owner: Option<(Arc<Slot>, Arc<Owned>)>,
}
impl Lease {
    pub fn owned(&self) -> bool {
        self.owner.is_some()
    }
    pub(super) fn child(&self) -> Option<Arc<Process>> {
        self.owner.as_ref().map(|(_, c)| c.process.clone())
    }
    pub async fn release(self) -> Result<Option<ResponseBody>> {
        if let Some((slot, owner)) = self.owner {
            let _guard = slot.lock().await;
            if let Some(owned) = Arc::into_inner(owner) {
                let e = owned.process.terminate().await?;
                return Ok(Some(ResponseBody::Exited {
                    code: e.code,
                    reason: e.reason,
                }));
            }
        }
        Ok(None)
    }
}
pub async fn acquire(command: &Path, dir: &Path) -> Result<Lease> {
    let dir = dir.canonicalize()?;
    let slot = {
        let mut slots = SLOTS.lock();
        slots.retain(|_, v| Arc::strong_count(v) > 1);
        slots.entry(dir.clone()).or_default().clone()
    };
    let mut shared = slot.lock().await;
    if let Some(owned) = shared.upgrade().filter(|o| !o.process.exited()) {
        return Ok(Lease {
            console: owned.console.clone(),
            owner: Some((slot.clone(), owned)),
        });
    }
    if let Some(console) = discover(&dir).await {
        return Ok(Lease {
            console,
            owner: None,
        });
    }
    let launch = Launch::new(command)
        .args(["console", "serve", "--console-listen", "127.0.0.1:0"])
        .cwd(&dir);
    let (process, mut lines) = Process::open(&launch)?;
    tokio::spawn(async move { while lines.recv().await.is_some() {} });
    let console=timeout(Duration::from_secs(60),async{
        loop{
            if let Some(console)=discover(&dir).await{return Ok(console)}
            tokio::select!{
                _=process.wait()=>return discover(&dir).await.ok_or_else(||Error::protocol("morph exited before publishing its console")),
                _=tokio::time::sleep(Duration::from_millis(200))=>{}
            }
        }
    }).await.map_err(|_|Error::timeout("morph console"))??;
    if process.exited() {
        return Ok(Lease {
            console,
            owner: None,
        });
    }
    let owned = Arc::new(Owned {
        process,
        console: console.clone(),
    });
    *shared = Arc::downgrade(&owned);
    Ok(Lease {
        console,
        owner: Some((slot.clone(), owned)),
    })
}
pub async fn models(ins: &Installation, dir: &Path) -> Result<Vec<Value>> {
    let lease = acquire(ins.command()?, dir).await?;
    let models = lease.console.models().await;
    lease.release().await?;
    models
}
