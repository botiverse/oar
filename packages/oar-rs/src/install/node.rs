//! Local toolchains for an explicitly requested npm CLI install.
//! Version floors and archive layout follow OAR #1632.
use super::*;
use semver::{Version, VersionReq};
use std::fs;
mod archive;
pub(super) use archive::{DIST, bootstrap, target};

#[derive(Clone, Copy)]
pub(super) struct Policy(&'static str);
impl Policy {
    pub fn for_runtime(id: &str) -> Self {
        Self(match id {
            "bottega" => ">=24.0.0",
            "dsh" => "^24.22.3 || >=26.13.1",
            "pi" => ">=22.19.0",
            "dim" => "^22.19.0 || >=23.11.0",
            "minimax-code" => ">=22.19.0 <23.0.0 || >=24.0.0 <27.0.0",
            "codebuddy" => ">=20.0.0",
            _ => unreachable!("no Node policy for {id}"),
        })
    }
    pub fn required(self) -> &'static str {
        self.0
    }
    pub fn accepts(self, version: &Version) -> bool {
        self.0.split(" || ").any(|range| {
            VersionReq::parse(&range.replace(' ', ", "))
                .expect("valid Node range")
                .matches(version)
        })
    }
}

pub(super) enum Extractor {
    Tar(PathBuf),
    PowerShell(PathBuf),
}
impl Extractor {
    pub fn locate(env: &Environment) -> Option<Self> {
        if cfg!(windows)
            && let Some(path) = ["pwsh", "powershell"]
                .iter()
                .find_map(|s| resolve_bin(Path::new(s), env))
        {
            return Some(Self::PowerShell(path));
        }
        resolve_bin(Path::new("tar"), env).map(Self::Tar)
    }
    fn launch(self, from: &Path, to: &Path, env: &Environment) -> Launch {
        match self {
            Self::Tar(tar) => {
                let mut clean = env.clone();
                for key in ["TAR_OPTIONS", "GZIP"] {
                    clean.insert(key.into(), None);
                }
                Launch::new(tar).env(&clean).args([
                    if cfg!(windows) { "-xf" } else { "-xzf" },
                    &from.to_string_lossy(),
                    "-C",
                    &to.to_string_lossy(),
                ])
            }
            Self::PowerShell(ps) => {
                let mut env = env.clone();
                use crate::installation::set_env_value;
                set_env_value(&mut env, "OAR_ZIP_SRC", from.display().to_string());
                set_env_value(&mut env, "OAR_ZIP_DST", to.display().to_string());
                Launch::new(ps).env(&env).args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    concat!(
                        "$ProgressPreference = 'SilentlyContinue'; ",
                        "Expand-Archive -LiteralPath $env:OAR_ZIP_SRC ",
                        "-DestinationPath $env:OAR_ZIP_DST -Force -ErrorAction Stop"
                    ),
                ])
            }
        }
    }
}
pub(super) struct Toolchain {
    pub bin: PathBuf,
    pub npm: PathBuf,
    pub version: Version,
}
pub(super) fn node_in(bin: &Path) -> PathBuf {
    bin.join(if cfg!(windows) { "node.exe" } else { "node" })
}
fn layout(root: &Path, version: Version) -> Option<Toolchain> {
    if !root.symlink_metadata().ok()?.is_dir() {
        return None;
    }
    let bin = if cfg!(windows) {
        root.to_owned()
    } else {
        root.join("bin")
    };
    let npm = bin.join(if cfg!(windows) { "npm.cmd" } else { "npm" });
    (node_in(&bin).is_file() && npm.is_file()).then_some(Toolchain { bin, npm, version })
}
pub(super) fn installed(root: &Path, policy: Policy) -> Option<Toolchain> {
    fs::read_dir(root)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            if !entry.file_type().ok()?.is_dir() {
                return None;
            }
            let version =
                Version::parse(entry.file_name().to_str()?.strip_prefix("node-v")?).ok()?;
            if !policy.accepts(&version) {
                return None;
            }
            layout(&entry.path(), version)
        })
        .max_by(|a, b| a.version.cmp(&b.version))
}
pub(super) async fn version(node: &Path, env: &Environment, budget: Duration) -> Option<Version> {
    if budget.is_zero() {
        return None;
    }
    let out = Launch::new(node)
        .args(["--version"])
        .env(env)
        .capture(budget, None)
        .await
        .ok()?;
    if !out.success {
        return None;
    }
    let raw = out.stdout.trim();
    Version::parse(raw.strip_prefix('v').unwrap_or(raw)).ok()
}

#[cfg(not(windows))]
pub(super) fn bound_bin(npm: &Path, preferred: Option<&Path>) -> Option<PathBuf> {
    fn parse(path: &Path) -> Option<PathBuf> {
        use std::io::Read;
        if !path.symlink_metadata().ok()?.is_file() {
            return None;
        }
        let mut s = String::new();
        fs::File::open(path)
            .ok()?
            .take(8192)
            .read_to_string(&mut s)
            .ok()?;
        let mut lines = s.lines();
        if lines.next()? != "#!/bin/sh" {
            return None;
        }
        let dir = lines
            .next()?
            .strip_prefix("PATH='")?
            .strip_suffix("'${PATH:+\":$PATH\"}")?;
        let bin = PathBuf::from(dir.replace(r"'\''", "'"));
        (bin.is_absolute() && node_in(&bin).is_file()).then_some(bin)
    }
    preferred.and_then(parse).or_else(|| {
        fs::read_dir(npm.join("bin"))
            .ok()?
            .flatten()
            .filter(|entry| !entry.file_name().as_encoded_bytes().starts_with(b"."))
            .find_map(|entry| parse(&entry.path()))
    })
}
#[cfg(windows)]
pub(super) fn bound_bin(npm: &Path, _preferred: Option<&Path>) -> Option<PathBuf> {
    let dir = npm.join("packages");
    node_in(&dir).is_file().then_some(dir)
}
// Installing a package with a lower floor must not break an existing CLI.
pub(super) async fn launcher_bin(
    npm: &Path,
    node: &Toolchain,
    policy: Policy,
    env: &Environment,
    budget: Duration,
) -> PathBuf {
    if let Some(bin) = bound_bin(npm, None)
        && bin != node.bin
        && let Some(actual) = version(&node_in(&bin), env, budget.min(Duration::from_secs(5))).await
        && actual > node.version
        && policy.accepts(&actual)
    {
        return bin;
    }
    node.bin.clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn powershell_expansion_suppresses_progress_and_keeps_paths_out_of_the_script() {
        let from = Path::new("OAR's [archive].zip");
        let to = Path::new("OAR's [destination]");
        let mut env = Environment::new();
        env.insert("Oar_Zip_Src".into(), Some("caller".into()));
        env.insert("Oar_Zip_Dst".into(), None);
        let launch = Extractor::PowerShell("powershell".into()).launch(from, to, &env);
        for key in ["Oar_Zip_Src", "Oar_Zip_Dst"] {
            assert_eq!(launch.env.contains_key(key), !cfg!(windows));
        }
        assert_eq!(launch.env["OAR_ZIP_SRC"].as_deref(), from.to_str());
        assert_eq!(launch.env["OAR_ZIP_DST"].as_deref(), to.to_str());
        let command = launch.args.last().unwrap();
        assert!(command.starts_with("$ProgressPreference = 'SilentlyContinue'; Expand-Archive"));
        assert!(command.contains("-LiteralPath $env:OAR_ZIP_SRC"));
        assert!(command.contains("-DestinationPath $env:OAR_ZIP_DST -Force -ErrorAction Stop"));
        assert!(!command.contains("OAR's"));
    }

    #[cfg(windows)]
    #[test]
    fn prefer_pwsh_and_keep_a_windows_powershell_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let mut env = Environment::new();
        env.insert("Path".into(), Some(dir.path().display().to_string()));
        for name in ["powershell.exe", "pwsh.exe"] {
            fs::write(dir.path().join(name), "").unwrap();
            let Some(Extractor::PowerShell(path)) = Extractor::locate(&env) else {
                panic!("no PowerShell");
            };
            assert!(path.file_name().unwrap().eq_ignore_ascii_case(name));
        }
    }
}
