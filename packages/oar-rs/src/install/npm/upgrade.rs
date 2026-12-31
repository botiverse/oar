//! Keep a managed Pi self-update in its original npm prefix. The prefix
//! applies only to the update, never to sessions or ordinary discovery.
use super::*;

pub(crate) struct Binding {
    npm: PathBuf,
    bin: PathBuf,
}
impl Binding {
    pub(crate) fn sync(self) -> Result<()> {
        bind(&self.npm, &self.bin)
    }
}

pub(crate) async fn pi_upgrade(
    command: &Path,
    env: &mut Environment,
    limit: Duration,
) -> Result<Option<Binding>> {
    let Ok(data) = data_dir(env) else {
        return Ok(None);
    };
    let npm = data.join("npm");
    let real = command.canonicalize().ok();
    let managed = command.starts_with(&npm)
        || real
            .as_ref()
            .zip(npm.canonicalize().ok())
            .is_some_and(|(path, dir)| path.starts_with(dir));
    if !managed {
        return Ok(None);
    }

    let policy = Policy::for_runtime("pi");
    let selected = if let Some(tool) = node::installed(&data.join("toolchains/node"), policy) {
        // sync() updates every launcher in the prefix, including CLIs with
        // stricter version floors than Pi.
        Some(node::launcher_bin(&npm, &tool, policy, env, limit).await)
    } else {
        let mut selected = None;
        let deadline = Instant::now() + limit.min(Duration::from_secs(10));
        let bound = node::bound_bin(&npm, real.as_deref());
        let system =
            resolve_bin(Path::new("node"), env).and_then(|p| p.parent().map(Path::to_owned));
        for bin in bound.into_iter().chain(system) {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if node::version(
                &node::node_in(&bin),
                env,
                remaining.min(Duration::from_secs(5)),
            )
            .await
            .is_some_and(|v| policy.accepts(&v))
            {
                selected = Some(bin);
                break;
            }
        }
        selected
    };
    let prefix = npm.join("packages");
    if let Some(bin) = selected {
        configure(env, &bin, &prefix)?;
        Ok(Some(Binding { npm, bin }))
    } else {
        set(env, "NPM_CONFIG_PREFIX", &prefix.to_string_lossy());
        Ok(None)
    }
}
