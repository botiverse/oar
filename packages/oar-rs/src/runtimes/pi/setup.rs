use super::*;
use crate::installation::{env_value, resolve_bin};
use std::path::Path;

pub const PI_RPC_MINIMUM_VERSION: &str = "1.4.0";
pub(crate) fn environment(env: &Environment) -> Result<Environment> {
    let mut overlay = env.clone();
    overlay.entry("PI_PACKAGE_DIR".into()).or_insert(None);
    overlay.insert(
        "PI_CODING_AGENT_DIR".into(),
        Some(
            std::path::absolute(agent_dir(env)?)?
                .to_string_lossy()
                .into_owned(),
        ),
    );
    Ok(overlay)
}
pub(crate) fn stable(version: Option<&str>, min: (u64, u64, u64)) -> bool {
    version
        .and_then(|v| semver::Version::parse(v).ok())
        .is_some_and(|v| {
            v.pre.is_empty() && v.build.is_empty() && (v.major, v.minor, v.patch) >= min
        })
}

/// Options for a Pi executable that implements the JSONL RPC protocol.
#[derive(Clone, Debug)]
pub struct PiRuntimeOptions {
    pub command: PathBuf,
    /// Arguments placed before both --version and --mode rpc.
    pub args: Vec<String>,
    pub project_trusted: bool,
    pub allow_project_package_install: bool,
}
impl Default for PiRuntimeOptions {
    fn default() -> Self {
        Self {
            command: "pi".into(),
            args: vec![],
            project_trusted: true,
            allow_project_package_install: false,
        }
    }
}
impl PiRuntimeOptions {
    pub fn cli(command: impl Into<PathBuf>) -> Self {
        Self {
            command: command.into(),
            ..Self::default()
        }
    }
    pub fn standalone(&self) -> bool {
        self.command == Path::new("pi") && self.args.is_empty()
    }
    pub(crate) fn check_installation(&self, ins: &Installation) -> Result<()> {
        ins.command()
            .map_err(|_| Error::Unavailable("Pi RPC requires an executable installation".into()))?;
        if ins.version().is_some() && !stable(ins.version(), (1, 4, 0)) {
            return Err(Error::Unavailable(format!(
                "Pi requires stable version {PI_RPC_MINIMUM_VERSION} or newer"
            )));
        }
        Ok(())
    }
}
pub(crate) fn settings(runtime: &Runtime) -> PiRuntimeOptions {
    runtime
        .config::<PiRuntimeOptions>()
        .cloned()
        .unwrap_or_default()
}
pub fn create_pi_runtime(options: PiRuntimeOptions) -> Result<Runtime> {
    if options.command.as_os_str().is_empty() || options.args.iter().any(|a| a.contains('\0')) {
        return Err(Error::invalid("invalid Pi command or arguments"));
    }
    let mut info = catalog().runtimes["pi"].clone();
    if !options.standalone() {
        info.operations.retain(|k| {
            !matches!(
                k.as_str(),
                "installPlan" | "install" | "checkUpdate" | "upgrade"
            )
        });
    }
    Ok(Runtime::configured(info, options))
}
pub(crate) async fn probe(runtime: &Runtime, options: &ProbeOptions) -> Result<Installation> {
    let config = settings(runtime);
    let env = environment(&options.env)?;
    let q = QueryOptions {
        timeout: options.timeout,
        ..Default::default()
    };
    q.run("Pi installation", 30, async {
        let probe = ProbeOptions {
            env,
            timeout: options.timeout,
        };
        if config.standalone() {
            return probe_installation("pi", &probe).await;
        }
        let Some(path) = resolve_bin(&config.command, &probe.env) else {
            return Ok(Installation::NotFound);
        };
        crate::installation::probe_command("pi", path, vec![], &probe, &config.args).await
    })
    .await
}
pub(super) fn offline(o: &SessionOptions) -> bool {
    env_value(&o.env, "PI_OFFLINE").is_some_and(|v| {
        matches!(
            v.to_string_lossy().to_ascii_lowercase().as_str(),
            "yes" | "1" | "true"
        )
    })
}
pub(super) fn check_packages(config: &PiRuntimeOptions, o: &SessionOptions) -> Result<()> {
    if config.allow_project_package_install || offline(o) {
        return Ok(());
    }
    let mut files = vec![agent_dir(&o.env)?.join("settings.json")];
    if config.project_trusted {
        files.push(o.cwd.join(".pi/settings.json"))
    }
    for file in files {
        let bytes = match std::fs::read(file) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        };
        let settings = serde_json::from_slice::<Value>(&bytes)
            .map_err(|_| Error::invalid("Invalid Pi settings.json"))?;
        if !list(&settings["packages"]).is_empty() {
            // The CLI does not expose a dry-run package resolver. Never
            // authorize installs on the caller's behalf.
            return Err(blocked());
        }
    }
    Ok(())
}
pub(super) fn blocked() -> Error {
    Error::policy(
        RuntimeFailureCode::ProjectPackagesBlocked,
        "project_packages_blocked: Pi configuration lists packages whose install state RPC cannot verify. Set PI_OFFLINE=1 to skip missing packages or explicitly enable allow_project_package_install.",
    )
}
