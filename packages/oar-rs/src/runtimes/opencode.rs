//! OpenCode v1 verbose catalogs and v2 loopback discovery.
use super::*;
use crate::installation::set_env_value;
use crate::process::{Launch, Message, Process};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::Method;
use std::{sync::Arc, time::Duration};
use tokio::time::{Instant, sleep};
mod sessions;
pub use sessions::*;
pub(crate) async fn version(ins: &Installation, o: &SessionOptions) -> Result<String> {
    if let Some(v) = ins.version() {
        return Ok(v.into());
    }
    let out = Launch::new(ins.command()?)
        .args(["--version"])
        .with_options(o)
        .capture(Duration::from_secs(15), None)
        .await?;
    if !out.success {
        return Err(Error::Unavailable("version query failed".into()));
    }
    Ok(out.stdout.trim().to_owned())
}
/// Version banners accept optional executable and 'v' prefixes. The native
/// major selects the protocol even on a prerelease of its first version.
pub(crate) struct Release {
    pub major: u64,
    pub version: String,
    numeric: semver::Version,
    prerelease: bool,
}
impl Release {
    pub fn parse(line: &str) -> Option<Self> {
        static LINE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(r"^(?:opencode\s+)?v?([12])\.([0-9]+)\.([0-9]+)(\S*)$").unwrap()
        });
        let m = LINE.captures(line.trim())?;
        let major = m[1].parse().ok()?;
        let numeric = semver::Version::new(major, m[2].parse().ok()?, m[3].parse().ok()?);
        Some(Self {
            major,
            version: format!("{numeric}{}", &m[4]),
            numeric,
            prerelease: m[4].starts_with('-'),
        })
    }
    pub fn supports(&self, min: &str) -> bool {
        let Ok(floor) = semver::Version::parse(min) else {
            return false;
        };
        self.major == floor.major
            && (floor.minor == 0 && floor.patch == 0
                || self.numeric > floor
                || self.numeric == floor && !self.prerelease)
    }
}
pub(crate) async fn release(ins: &Installation, o: &SessionOptions) -> Result<Release> {
    Release::parse(&version(ins, o).await?)
        .ok_or_else(|| Error::protocol("unrecognized opencode release line"))
}
pub fn project_models(output: &str) -> Vec<ModelEntry> {
    let mut rows = vec![];
    let mut lines = output.lines().peekable();
    while let Some(id) = lines.next() {
        if id.contains(char::is_whitespace)
            || !id
                .split_once('/')
                .is_some_and(|(p, m)| !p.is_empty() && !m.is_empty())
            || lines.peek() != Some(&"{")
        {
            continue;
        }
        let mut body = String::new();
        for line in lines.by_ref() {
            body.push_str(line);
            body.push('\n');
            if line == "}" {
                break;
            }
        }
        let m = serde_json::from_str::<Value>(&body).unwrap_or_default();
        let levels: Vec<_> = m["variants"]
            .as_object()
            .into_iter()
            .flat_map(|obj| obj.keys())
            .filter(|k| *k != "default")
            .cloned()
            .collect();
        let provider = discovery::trimmed(&m, "providerID").map(|id| ModelProvider {
            id,
            display_name: None,
        });
        rows.push(ModelEntry {
            id: id.into(),
            display_name: discovery::trimmed(&m, "name"),
            effort_levels: (!levels.is_empty()).then_some(levels),
            provider,
            ..Default::default()
        })
    }
    rows
}
fn project_v2(row: &Value) -> Result<ModelEntry> {
    let field = |k: &str| {
        first_string(row, &[k])
            .filter(|s| !s.contains(char::is_whitespace))
            .ok_or_else(|| Error::protocol("invalid OpenCode model identifier"))
    };
    let p = field("providerID")?;
    let id = format!("{p}/{}", field("id")?);
    let mut levels = vec![];
    if let Some(values) = row.get("variants").filter(|x| !x.is_null()) {
        for variant in values
            .as_array()
            .ok_or_else(|| Error::protocol("invalid OpenCode model variants"))?
        {
            let level = first_string(variant, &["id"])
                .ok_or_else(|| Error::protocol("OpenCode model variant has no id"))?;
            if level != "default" && !levels.contains(&level) {
                levels.push(level)
            }
        }
    }
    Ok(ModelEntry {
        id,
        display_name: discovery::trimmed(row, "name"),
        effort_levels: (!levels.is_empty()).then_some(levels),
        provider: Some(ModelProvider {
            id: p,
            display_name: None,
        }),
        ..Default::default()
    })
}
pub(crate) struct Server {
    child: Arc<Process>,
    origin: String,
    client: reqwest::Client,
    password: String,
    directory: String,
}
fn loopback(line: &str, stdio: bool) -> Option<String> {
    let url = if stdio {
        text(&serde_json::from_str(line).ok()?, "url")?
    } else {
        line.strip_prefix("server listening on ")?.into()
    };
    let port = url.strip_prefix("http://127.0.0.1:")?;
    let raw = port.strip_suffix('/').unwrap_or(port);
    if !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n = raw.parse::<u16>().ok()?;
    (n > 0).then(|| format!("http://127.0.0.1:{n}"))
}
fn configure_server(launch: &mut Launch, stdio: bool, password: &str) {
    if stdio {
        launch.args.push("--stdio".into());
    } else {
        set_env_value(
            &mut launch.env,
            "OPENCODE_DISABLE_MODELS_FETCH",
            "1".to_owned(),
        );
    }
    launch
        .args
        .extend(["--hostname", "127.0.0.1", "--port", "0"].map(str::to_owned));
    set_env_value(&mut launch.env, "OPENCODE_SERVER_USERNAME", None);
    for k in ["OPENCODE_PASSWORD", "OPENCODE_SERVER_PASSWORD"] {
        set_env_value(&mut launch.env, k, password.to_owned());
    }
    set_env_value(
        &mut launch.env,
        "OPENCODE_DISABLE_AUTOUPDATE",
        "1".to_owned(),
    );
    if cfg!(unix) {
        set_env_value(&mut launch.env, "BROWSER", "true".to_owned());
    }
    launch.redactor.add(password);
}

impl Server {
    pub(crate) fn exited(&self) -> bool {
        self.child.exited()
    }
    pub async fn open(ins: &Installation, o: &SessionOptions, stdio: bool) -> Result<Self> {
        let mut bytes = [0; 24];
        getrandom::fill(&mut bytes)
            .map_err(|_| Error::Unavailable("OS random source unavailable".into()))?;
        let password = URL_SAFE_NO_PAD.encode(bytes);
        let mut launch = Launch::new(ins.command()?).with_options(o).args(["serve"]);
        configure_server(&mut launch, stdio, &password);
        let (child, mut rx) = Process::open(&launch)?;
        child
            .clone()
            .startup(async move {
                let origin = loop {
                    match rx.recv().await {
                        Some(Message::Line(line)) => {
                            if let Some(origin) = loopback(&line, stdio) {
                                break origin;
                            }
                        }
                        _ => {
                            return Err(Error::Unavailable(
                                "OpenCode exited before announcing its loopback address".into(),
                            ));
                        }
                    }
                };
                tokio::spawn(async move { while rx.recv().await.is_some() {} });
                let client = reqwest::Client::builder()
                    .no_proxy()
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
                    .map_err(|_| Error::Unavailable("HTTP client unavailable".into()))?;
                Ok(Self {
                    child,
                    origin,
                    client,
                    password,
                    directory: segment(&std::path::absolute(&o.cwd)?.to_string_lossy()),
                })
            })
            .await
    }
    pub async fn call(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<(u16, Value)> {
        if self.child.exited() {
            return Err(Error::Unavailable(
                "OpenCode discovery server exited".into(),
            ));
        }
        let mut req = self
            .client
            .request(method, format!("{}{path}", self.origin))
            .header("x-opencode-directory", &self.directory)
            .basic_auth("opencode", Some(&self.password));
        if let Some(v) = body {
            req = req.json(v)
        }
        let mut response = req
            .send()
            .await
            .map_err(|_| Error::protocol("OpenCode server did not answer"))?;
        let status = response.status().as_u16();
        let mut bytes = vec![];
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| Error::protocol("OpenCode response interrupted"))?
        {
            if bytes.len() + chunk.len() > 16 * 1024 * 1024 {
                return Err(Error::protocol("oversized OpenCode listing"));
            }
            bytes.extend_from_slice(&chunk)
        }
        Ok((
            status,
            if bytes.is_empty() {
                Value::Null
            } else {
                serde_json::from_slice(&bytes)?
            },
        ))
    }
    pub async fn rows(&self, path: &str) -> Result<Vec<Value>> {
        let (status, mut v) = self.call(Method::GET, path, None).await?;
        if !(200..300).contains(&status) {
            return Err(Error::protocol(format!(
                "OpenCode discovery returned HTTP {status}"
            )));
        }
        match v["data"].take() {
            Value::Array(rows) if rows.iter().all(Value::is_object) => Ok(rows),
            _ => Err(Error::protocol("missing records in OpenCode response")),
        }
    }
    pub async fn close(&self) -> Result<()> {
        // The HTTP listener can stay up indefinitely after stdin EOF.
        self.child.terminate().await?;
        Ok(())
    }
}
pub(crate) async fn list_models(
    ins: &Installation,
    o: &SessionOptions,
) -> Result<ListModelsResult> {
    if release(ins, o).await?.major == 1 {
        let out = Launch::new(ins.command()?)
            .with_options(o)
            .args(["models", "--verbose"])
            .capture(Duration::from_secs(30), None)
            .await?;
        if !out.success {
            return Err(Error::protocol("Failed to list OpenCode models"));
        }
        return Ok(ListModelsResult::Ok {
            models: project_models(&out.stdout),
        });
    }
    let server = Server::open(ins, o, true).await?;
    let deadline = Instant::now() + Duration::from_secs(5);
    while server.rows("/api/plugin").await?.is_empty() && Instant::now() < deadline {
        sleep(Duration::from_millis(25)).await
    }
    let rows = server.rows("/api/model").await?;
    server.close().await?;
    if rows.is_empty() {
        return Ok(ListModelsResult::unsupported(
            "OpenCode returned an empty model snapshot before catalog readiness could be established",
        ));
    }
    let mut models = rows.iter().map(project_v2).collect::<Result<Vec<_>>>()?;
    models.sort_by_key(|m| m.id.to_lowercase());
    Ok(ListModelsResult::Ok { models })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_controls_override_caller_settings_without_changing_unix_key_semantics() {
        let opts = SessionOptions::default()
            .env("OpenCode_Server_Username", "caller")
            .env("opencode_password", "caller")
            .env("Opencode_Server_Password", "caller")
            .env("opencode_disable_autoupdate", "0")
            .env("opencode_disable_models_fetch", "0")
            .env("Browser", "caller");
        for stdio in [true, false] {
            let mut launch = Launch::new("opencode").with_options(&opts);
            configure_server(&mut launch, stdio, "local-test");
            for (key, expected) in [
                ("OPENCODE_SERVER_USERNAME", None),
                ("OPENCODE_PASSWORD", Some("local-test")),
                ("OPENCODE_SERVER_PASSWORD", Some("local-test")),
                ("OPENCODE_DISABLE_AUTOUPDATE", Some("1")),
                ("OPENCODE_DISABLE_MODELS_FETCH", Some("1")),
            ] {
                if stdio && key == "OPENCODE_DISABLE_MODELS_FETCH" {
                    assert!(!launch.env.contains_key(key));
                    assert_eq!(
                        launch.env["opencode_disable_models_fetch"].as_deref(),
                        Some("0")
                    );
                    continue;
                }
                assert_eq!(launch.env[key].as_deref(), expected);
                let alias = opts
                    .env
                    .keys()
                    .find(|k| k.eq_ignore_ascii_case(key))
                    .unwrap();
                assert_eq!(launch.env.contains_key(alias), !cfg!(windows));
            }
            assert_eq!(launch.env["Browser"].as_deref(), Some("caller"));
            assert_eq!(launch.env.contains_key("BROWSER"), cfg!(unix));
        }
    }
}
