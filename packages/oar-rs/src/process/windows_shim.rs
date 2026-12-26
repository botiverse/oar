//! Resolve package-manager shims without sending host text through cmd.exe.
//! The wrapper is data. Do not execute its commands or expand arbitrary variables.
use crate::{
    Environment,
    installation::{env_value, resolve_bin},
};
use std::{
    collections::HashSet,
    io::Read,
    path::{Path, PathBuf},
};

#[derive(Debug, PartialEq)]
struct Target {
    program: PathBuf,
    script: Option<PathBuf>,
}

fn shim(p: &Path) -> bool {
    p.extension()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.eq_ignore_ascii_case("cmd") || s.eq_ignore_ascii_case("bat"))
}
fn suffix<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    s.get(..prefix.len())?
        .eq_ignore_ascii_case(prefix)
        .then_some(&s[prefix.len()..])
}
fn relative(dir: &Path, s: &str) -> Option<PathBuf> {
    let s = suffix(s, "%dp0%").or_else(|| suffix(s, "%~dp0"))?;
    let s = s.trim_start_matches(['\\', '/']);
    if s.is_empty() || s.contains(['\0', '\r', '\n', '%', ':', '"', '*', '?', '<', '>', '|']) {
        return None;
    }
    Some(
        s.split(['\\', '/'])
            .fold(dir.to_owned(), |p, part| p.join(part)),
    )
}
fn local_node(token: &str, env: &Environment) -> Option<PathBuf> {
    let tok = token.split_once('=').map_or(token, |(_, s)| s);
    let sub = suffix(tok, "%LOCALAPPDATA%")?.strip_prefix(['\\', '/'])?;
    let root = PathBuf::from(env_value(env, "LOCALAPPDATA")?);
    if !root.is_absolute()
        || sub.starts_with(['\\', '/'])
        || sub.contains(['%', ':'])
        || sub.split(['\\', '/']).any(|s| s.trim_end() == "..")
    {
        return None;
    }
    let node = sub
        .split(['\\', '/'])
        .fold(root, |path, part| path.join(part));
    (node.file_name()?.eq_ignore_ascii_case("node.exe") && node.is_file()).then_some(node)
}

fn parse(path: &Path, text: &str, env: &Environment) -> Option<Target> {
    let dir = path.parent()?;
    // Node's official distribution uses an npm.cmd bootstrapper whose last
    // line expands NPM_CLI_JS. The bundled entry point has a fixed location.
    let script = dir.join("node_modules/npm/bin/npm-cli.js");
    if path.file_name()?.eq_ignore_ascii_case("npm.cmd")
        && text.contains("%NPM_CLI_JS%")
        && script.is_file()
        && dir.join("node.exe").is_file()
    {
        return Some(Target {
            program: dir.join("node.exe"),
            script: Some(script),
        });
    }
    // npm and pnpm differ in boilerplate. The target must be the last
    // quoted token immediately before the unmodified argument list.
    let mut targets = HashSet::new();
    for line in text.lines().filter(|line| line.contains("%*")) {
        let command = line.trim_end().strip_suffix("%*")?.trim_end();
        let (_, token) = command.strip_suffix('"')?.rsplit_once('"')?;
        let target = relative(dir, token)?;
        targets.insert(target);
    }
    if targets.len() != 1 {
        return None;
    }
    let target = targets.into_iter().next()?;
    let ext = target.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "exe" | "com" => Some(Target {
            program: target,
            script: None,
        }),
        "js" | "mjs" | "cjs" => {
            let local = dir.join("node.exe");
            let program = local
                .is_file()
                .then_some(local)
                .or_else(|| {
                    text.split('"')
                        .skip(1)
                        .step_by(2)
                        .find_map(|token| local_node(token, env))
                })
                .or_else(|| resolve_bin(Path::new("node.exe"), env))?;
            if !program.extension()?.eq_ignore_ascii_case("exe") {
                return None;
            }
            Some(Target {
                program,
                script: Some(target),
            })
        }
        _ => None,
    }
}
fn resolve(path: PathBuf, env: &Environment) -> Option<Target> {
    let mut current = path;
    let mut seen = HashSet::new();
    for _ in 0..=3 {
        if !seen.insert(current.to_string_lossy().to_ascii_lowercase()) {
            return None;
        }
        let mut body = String::new();
        let file = std::fs::File::open(&current).ok()?;
        if !file.metadata().ok()?.is_file()
            || file.take(65537).read_to_string(&mut body).ok()? > 65536
        {
            return None;
        }
        if let Some(target) = parse(&current, &body, env) {
            return Some(target);
        }
        // A Yarn v1 outer wrapper consists only of @"%~dp0\...\file.cmd" %*.
        let forwarded = body
            .trim()
            .strip_prefix("@\"")?
            .strip_suffix("%*")?
            .trim_end()
            .strip_suffix('"')?;
        if forwarded.contains(['!', '^']) {
            return None;
        }
        let next = relative(current.parent()?, forwarded)?;
        if !shim(&next) || !next.is_file() {
            return None;
        }
        current = next;
    }
    None
}

#[cfg(windows)]
pub(super) fn command(launch: &super::Launch) -> crate::Result<tokio::process::Command> {
    use crate::Error;
    use tokio::process::Command;
    let requested = &launch.program;
    let path = resolve_bin(requested, &launch.env).unwrap_or_else(|| requested.clone());
    if !shim(&path) {
        return Ok(Command::new(path));
    }
    if !path.is_absolute() {
        return Err(Error::invalid(
            "Windows batch launchers require an absolute path or a name on PATH",
        ));
    }
    let target = resolve(path,&launch.env).ok_or_else(||
        Error::Unavailable("unrecognized Windows launcher or missing interpreter; configure the native executable directly".into()))?;
    let mut command = Command::new(target.program);
    if let Some(script) = target.script {
        command.arg(script);
    }
    Ok(command)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::write;
    #[test]
    fn native_npm_pnpm_managed_node_and_yarn() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path();
        let wrapper = root.join("tool.CMD");
        let mut env = Environment::new();
        let native = r#""%dp0%\node_modules\@vendor\tool\tool.exe" %*"#;
        assert_eq!(
            parse(&wrapper, native, &env).unwrap().program,
            root.join("node_modules/@vendor/tool/tool.exe")
        );
        let pnpm = r#"@IF EXIST "%~dp0\node.exe" (
          "%~dp0\node.exe"  "%~dp0\global\cli.cjs" %*
        ) ELSE (
          node "%~dp0\global\cli.cjs" %*
        )"#;
        let local = root.join("Local Data");
        std::fs::create_dir_all(local.join("pi")).unwrap();
        write(local.join("pi/node.exe"), []).unwrap();
        env.insert("LOCALAPPDATA".into(), Some(local.display().to_string()));
        let managed = r#"SET "node=%LOCALAPPDATA%\pi\node.exe"
            "%node%" "%DP0%\pi-launcher.js" %*"#;
        assert_eq!(
            parse(&wrapper, managed, &env).unwrap().program,
            local.join("pi/node.exe")
        );
        assert!(local_node(r"%LOCALAPPDATA%\..\pi\node.exe", &env).is_none());
        write(root.join("node.exe"), []).unwrap();
        let npm = root.join("node_modules/npm/bin/npm-cli.js");
        std::fs::create_dir_all(npm.parent().unwrap()).unwrap();
        write(&npm, []).unwrap();
        assert_eq!(
            parse(
                &root.join("npm.cmd"),
                r#""%NODE_EXE%" "%NPM_CLI_JS%" %*"#,
                &env
            )
            .unwrap()
            .script,
            Some(npm)
        );
        assert_eq!(
            parse(&wrapper, managed, &env).unwrap().program,
            root.join("node.exe")
        );
        write(&wrapper, pnpm).unwrap();
        let outer = root.join("outer.bat");
        write(&outer, r#"@"%~dp0\tool.CMD" %*"#).unwrap();
        assert_eq!(
            resolve(outer.clone(), &env),
            Some(Target {
                program: root.join("node.exe"),
                script: Some(root.join("global/cli.cjs"))
            })
        );
        write(&wrapper, r#"@"%~dp0\outer.bat" %*"#).unwrap();
        assert!(resolve(outer, &env).is_none());
        for body in [
            r#""C:\fixed\cli.exe" %*"#,
            r#""%dp0%\cli.exe" -with-extra %*"#,
            r#""%~dp0\cli.exe" %* & echo"#,
            r#""%dp0%\cli.py" %*"#,
            r#""%dp0%\one.exe" %*
                     "%dp0%\two.exe" %*"#,
        ] {
            assert!(parse(&wrapper, body, &env).is_none());
        }
    }
    #[cfg(windows)]
    #[tokio::test]
    async fn packaged_launcher_preserves_multiline_and_long_arguments() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.cmd");
        write(&path, r#"@node "%~dp0\argv.cjs" %*"#).unwrap();
        write(
            dir.path().join("argv.cjs"),
            "console.log(JSON.stringify(process.argv.slice(2)))",
        )
        .unwrap();
        let args = vec![
            "test\r\nlong prompt \" & literal %PATH% | text".to_string(),
            "a".repeat(9500),
        ];
        let out = crate::process::Launch::new(path)
            .args(args.clone())
            .capture(std::time::Duration::from_secs(5), None)
            .await
            .unwrap();
        assert!(out.success);
        assert_eq!(
            serde_json::from_str::<Vec<String>>(&out.stdout).unwrap(),
            args
        );
    }
}
