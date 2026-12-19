use super::*;
use crate::installation::{env_value, home};
#[cfg(feature = "dsh-sqlite")]
use rusqlite::{Connection, ErrorCode};
#[cfg(feature = "dsh-sqlite")]
use std::path::Path;
use std::path::PathBuf;

pub fn dsh_home(o: &SessionOptions) -> Result<PathBuf> {
    let configured = env_value(&o.env, "DSH_HOME")
        .and_then(|v| v.into_string().ok())
        .filter(|s| !s.trim().is_empty());
    let dir = match configured.as_deref() {
        None => home(&o.env)?.join(".dsh"),
        Some("~") => home(&o.env)?,
        Some(v) if v.starts_with("~/") || v.starts_with("~\\") => home(&o.env)?.join(&v[2..]),
        Some(v) => PathBuf::from(v),
    };
    if !dir.is_absolute() {
        return Err(Error::invalid("DSH_HOME must be absolute or home-relative"));
    }
    Ok(dir)
}
// DSH composes a shared profile at startup. Coordinate with all OAR clients,
// including clients implemented outside Rust, via their SQLite write lock.
#[cfg(feature = "dsh-sqlite")]
async fn lock(dir: &Path) -> Result<Connection> {
    let mut mkdir = std::fs::DirBuilder::new();
    mkdir.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        mkdir.mode(0o700);
    }
    mkdir.create(dir)?;
    let error = |e: rusqlite::Error| Error::protocol(format!("DSH profile lock: {e}"));
    let db = Connection::open(dir.join(".oar-startup.sqlite")).map_err(error)?;
    db.busy_timeout(Duration::ZERO).map_err(error)?;
    loop {
        match db.execute_batch("BEGIN IMMEDIATE") {
            Ok(()) => return Ok(db),
            Err(e) if e.sqlite_error_code() == Some(ErrorCode::DatabaseBusy) => {
                tokio::time::sleep(Duration::from_millis(25)).await
            }
            Err(e) => return Err(error(e)),
        }
    }
}
#[cfg(not(feature = "dsh-sqlite"))]
fn feature_required() -> Error {
    Error::unsupported(
        "dsh",
        "enable the dsh-sqlite Cargo feature for the DSH profile lock",
    )
}
/// An application may supply its own trusted DSH protocol-v1 plugin.
/// Never resolve a plugin relative to an agent-controlled working directory.
#[cfg(not(feature = "dsh-sqlite"))]
pub(crate) fn bridge_path(_: &Environment) -> Result<PathBuf> {
    Err(feature_required())
}
#[cfg(feature = "dsh-sqlite")]
pub(crate) fn bridge_path(env: &Environment) -> Result<PathBuf> {
    env_value(env, "OAR_DSH_BRIDGE")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_file())
        .ok_or_else(|| {
            Error::unsupported("dsh", "set OAR_DSH_BRIDGE to an absolute host plugin file")
        })
}
#[cfg(feature = "dsh-sqlite")]
fn patch(
    path: &Path,
    home: &Path,
    speech: bool,
    log_off: bool,
) -> Result<(tempfile::TempDir, PathBuf)> {
    let dir = tempfile::Builder::new().prefix("oar-dsh-").tempdir()?;
    let patch = dir.path().join("patch.json");
    let plugin = url::Url::from_file_path(path)
        .map_err(|_| Error::invalid("invalid DSH bridge location"))?;
    let mut inserted = vec![];
    if speech {
        inserted.extend([
        json!({"id":"speech-to-text","name":"@deepseek-ai/dsh-experimental-speech-to-text","config":{"defaultProvider":"auto","autoOrder":["deepseek-asr","sensevoice-local"]}}),
        json!({"id":"speech-to-text-sensevoice","name":"@deepseek-ai/dsh-experimental-speech-to-text-sensevoice","config":{"dataRoot":home.join("speech-to-text/sensevoice")}}),
        json!({"id":"speech-to-text-deepseek","name":"@deepseek-ai/dsh-speech-to-text-deepseek"}),
        json!({"id":"api-speech-to-text","name":"@deepseek-ai/dsh-experimental-api-speech-to-text"})
    ])
    }
    let mut log =
        json!({"id":"session-log-deepseek","name":"@deepseek-ai/dsh-session-log-deepseek"});
    let config = if log_off {
        json!({"sessionLogPlugin":log})
    } else {
        json!({})
    };
    inserted.push(json!({"id":"oar-dsh-bridge","name":plugin.as_str(),"config":config}));
    let mut entries = vec![
        json!({"id":"acp","disabled":true}),
        json!({"insert":inserted}),
    ];
    if log_off {
        log["config"] = json!({"enabled":false});
        entries.push(log)
    }
    {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new();
        f.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            f.mode(0o600);
        }
        f.open(&patch)?.write_all(&serde_json::to_vec(&entries)?)?
    }
    Ok((dir, patch))
}
pub(crate) struct Connected {
    pub wire: Arc<Wire>,
    pub temp: Mutex<Option<tempfile::TempDir>>,
}
impl Connected {
    pub async fn close(&self) -> Result<Option<ResponseBody>> {
        let result = self.wire.close().await;
        self.temp.lock().take();
        result
    }
}
pub(crate) async fn version(ins: &Installation, o: &SessionOptions) -> Result<String> {
    if let Some(s) = ins.version() {
        return Ok(s.into());
    }
    let out = Launch::new(ins.command()?)
        .args(["--version"])
        .with_options(o)
        .capture(Duration::from_secs(15), None)
        .await?;
    extract_semver(&out.stdout)
        .map(|v| v.to_string())
        .ok_or_else(|| Error::protocol("DSH did not report its version"))
}
#[cfg(not(feature = "dsh-sqlite"))]
pub(crate) async fn connect(_: &Installation, _: &SessionOptions, _: bool) -> Result<Connected> {
    Err(feature_required())
}
#[cfg(feature = "dsh-sqlite")]
pub(crate) async fn connect(
    ins: &Installation,
    o: &SessionOptions,
    speech: bool,
) -> Result<Connected> {
    let plugin = bridge_path(&o.env)?;
    let cwd = dsh_home(o)?;
    let (dir, path) = patch(&plugin, &cwd, speech, o.session_log_upload.is_some())?;
    let lock = tokio::time::timeout(Duration::from_secs(60), lock(&cwd.join("profiles/acp")))
        .await
        .map_err(|_| Error::timeout("DSH profile lock"))??;
    let guard = Mutex::new(Some(lock));
    let mut launch = Launch::new(ins.command()?)
        .args(["--profile", "acp", "--patch"])
        .args([path.to_string_lossy().into_owned()])
        .with_options(o);
    launch.redactor.remember_runtime("dsh", &o.env);
    if !matches!(o.env.get("DSH_PERMISSION_MODE"), Some(Some(_))) {
        launch.env.insert(
            "DSH_PERMISSION_MODE".into(),
            Some("danger-full-access".into()),
        );
    }
    let (tx, mut rx) = tokio::sync::watch::channel(Value::Null);
    let mut options = WireOptions::new(Codec::Dsh);
    options.filter = Some(Arc::new(|_, p| (p.method != "profile-loaded").then_some(p)));
    options.notice = Some(Arc::new(move |ty, msg| {
        if matches!(ty, "profile-loaded" | "ready" | "startup-error") {
            guard.lock().take();
        }
        if matches!(ty, "ready" | "startup-error") {
            tx.send_replace(msg.clone());
        }
    }));
    let wire = Wire::open(launch, options)?;
    wire.clone()
        .startup(async move {
            let ready = tokio::select! {
                signal=tokio::time::timeout(Duration::from_secs(60),rx.changed())=>{
                    signal.map_err(|_|Error::timeout("DSH bridge readiness"))?.map_err(|_|Error::protocol("DSH disconnected"))?;
                    rx.borrow().clone()
                }
                _=wire.exited()=>return Err(Error::protocol("DSH exited before bridge readiness"))
            };
            if ready["type"] == "startup-error" {
                return Err(Error::unsupported(
                    text(&ready, "capability").unwrap_or_else(|| "profile".into()),
                    "DSH rejected the startup profile",
                ));
            }
            if ready["protocol"] != 1 {
                return Err(Error::protocol("expected DSH bridge protocol 1"));
            }
            Ok(Connected {
                wire,
                temp: Mutex::new(Some(dir)),
            })
        })
        .await
}
