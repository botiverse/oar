#![cfg(unix)]
mod common;
use common::*;
use oar::*;
use std::time::Duration;
#[test]
fn rejects_bad_profiles() {
    assert_eq!(
        parse_shell_environment("noise@@{\"A\":\"B\"}@@notice", "@@").unwrap()["A"],
        "B"
    );
    for v in [
        "@@{\"value\":1}@@",
        "@@{\"a=b\":\"c\"}@@",
        "@@{}",
        "@@@@{}@@",
        "@@{\"a\":\"\\u0000\"}@@",
    ] {
        assert_eq!(
            parse_shell_environment(v, "@@"),
            Err(UserShellEnvironmentError::InvalidOutput)
        );
    }
}
#[tokio::test]
async fn private_capture_with_literal_args() {
    let tmp = tempfile::tempdir().unwrap();
    let shell = executable(
        tmp.path(),
        "shell",
        r#"printf 'profile output\n'; exec /bin/sh -c "$4""#,
    );
    let helper = executable(
        tmp.path(),
        "helper 'program",
        r#"test "$1" = "a'b"; printf '%s{"PATH":"test","CUSTOM":"secret-value"}%s' "$2" "$2""#,
    );
    let opts = UserShellEnvironmentOptions {
        shell: Some(shell),
        command: Some(helper),
        args: vec!["a'b".into()],
        ..Default::default()
    };
    let reply = user_shell_environment(&opts).await.unwrap();
    assert_eq!(reply.env["CUSTOM"].as_deref(), Some("secret-value"));
    assert!(reply.changed_variables.iter().any(|k| k == "PATH"));
    assert!(!format!("{reply:?}").contains("secret-value"));
    let opts = UserShellEnvironmentOptions {
        command: None,
        args: vec![],
        ..opts
    };
    assert!(user_shell_environment(&opts).await.unwrap().env["PATH"].is_some());
    let slow = executable(tmp.path(), "slow", "sleep 30");
    let timed = UserShellEnvironmentOptions {
        shell: Some(slow),
        timeout: Some(Duration::from_millis(100)),
        ..Default::default()
    };
    assert_eq!(
        user_shell_environment(&timed).await.unwrap_err(),
        UserShellEnvironmentError::TimedOut
    )
}
