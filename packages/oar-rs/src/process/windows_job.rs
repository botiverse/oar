//! A job is installed while the leader is suspended, before it can spawn.
//! The kernel closes the last non-inheritable job handle on host death.
use super::OwnedGroup;
use process_wrap::tokio::{ChildWrapper, CommandWrap, JobObject, JobObjectChild, KillOnDrop};
use std::{any::Any, io, process::ExitStatus};
use tokio::process::{ChildStderr, ChildStdin, ChildStdout, Command};

pub(crate) struct Child {
    inner: Box<dyn ChildWrapper>,
    pub stdin: Option<ChildStdin>,
    pub stdout: Option<ChildStdout>,
    pub stderr: Option<ChildStderr>,
}
impl Child {
    pub fn id(&self) -> Option<u32> {
        self.inner.id()
    }
    pub fn start_kill(&mut self) -> io::Result<()> {
        self.inner.start_kill()
    }
    pub async fn wait(&mut self) -> io::Result<ExitStatus> {
        // JobObjectChild::wait also waits for the descendants. Observe just
        // the leader so a background helper cannot hold up pipe teardown.
        self.inner.inner_mut().wait().await
    }
}
pub(super) fn spawn(command: Command) -> io::Result<(Child, OwnedGroup)> {
    let mut inner = CommandWrap::from(command)
        .wrap(KillOnDrop)
        .wrap(JobObject)
        .spawn()?;
    let job = (&*inner as &dyn Any)
        .downcast_ref::<JobObjectChild>()
        .ok_or_else(|| io::Error::other("missing Windows job"))?
        .job_handle()
        .clone();
    let child = Child {
        stdin: inner.stdin().take(),
        stdout: inner.stdout().take(),
        stderr: inner.stderr().take(),
        inner,
    };
    Ok((child, OwnedGroup { job: Some(job) }))
}

#[cfg(test)]
mod tests {
    use crate::process::Launch;
    use std::time::Duration;

    #[tokio::test]
    async fn root_exit_stops_background_helpers_in_the_job() {
        let root = tempfile::tempdir().unwrap();
        let marker = root.path().join("survivor");
        let body = r#"
        const child = require("node:child_process").spawn(process.execPath, ["-e",
          "setTimeout(()=>require('node:fs').writeFileSync(process.argv[1], 'unexpected'), 1300)",
          process.argv[1]], {stdio:"ignore", detached:true});
        child.on("spawn", () => { console.log("started"); child.unref(); });"#;
        let out = Launch::new("node.exe")
            .args(["-e", body, &marker.to_string_lossy()])
            .capture(Duration::from_secs(10), None)
            .await
            .unwrap();
        assert!(out.success);
        assert_eq!(out.stdout.trim(), "started");
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert!(!marker.exists());
    }
}
