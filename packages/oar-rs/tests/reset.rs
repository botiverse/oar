#![cfg(any(target_os = "macos", target_os = "linux"))]
mod common;
use oar::*;
use serde_json::json;
use std::{fs, path::Path};
fn mock() -> (tempfile::TempDir, Runtime, Installation, QueryOptions) {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/claude/limit-reset-fixtures")
        .canonicalize()
        .unwrap();
    let source = r#"const fs=require('node:fs');
const screen=n=>fs.readFileSync(process.env.FIXTURES+'/'+n+'.txt','utf8');
const command=s=>fs.appendFileSync(process.env.TEST_LOG,s+'\n');
const paint=s=>process.stdout.write('\x1b[2J\x1b[H'+s);
const input=process.stdin;input.setRawMode(true);input.setEncoding('utf8');input.resume();
command('start');
let prompt=screen('prompt');let typed='';let dialog=false;
paint(prompt);
input.on('data',chunk=>{
for(const c of chunk){
if(c==='\x1b'){
  command('cancel');dialog=false;paint(screen('read-kept-'+typed.split(' ')[1]));typed='';
}else if(c==='\r'||c==='\n'){
  const name=typed.split(' ')[1];
  if(dialog){command('YES');paint(screen('reset-'+name))}
  else{command(typed);dialog=true;paint(screen('read-confirm-'+name))}
}else if(!dialog){typed+=c}
}
if(typed&&!dialog)paint(prompt.replace('❯\u00a0','❯\u00a0'+typed))
})"#;
    fs::write(root.join("reset.cjs"), source).unwrap();
    let exe = common::executable(root, "reset", "exec node \"$TEST_HOME/reset.cjs\"");
    let q = QueryOptions::new(root)
        .env("HOME", root.to_str().unwrap())
        .env("CLAUDE_CONFIG_DIR", root.to_str().unwrap())
        .env("TEST_HOME", root.to_str().unwrap())
        .env("TEST_LOG", root.join("log").to_str().unwrap())
        .env("FIXTURES", fixtures.to_str().unwrap());
    (
        d,
        runtime("claude").unwrap(),
        Installation::executable(exe, Some("2.1.336".into())),
        q,
    )
}
#[tokio::test]
async fn terminal_inspection_only_cancels_matching_offers() {
    let (d, r, i, q) = mock();
    let o = LimitResetInspectOptions {
        query: q,
        five_hour_limit_consent: true,
        ..Default::default()
    };
    let result = r.inspect_limit_resets(&i, &o).await.unwrap();
    let log = fs::read_to_string(d.path().join("log")).unwrap_or_default();
    assert!(!log.contains("YES"), "{log}");
    let value = json!(result);
    assert_eq!(value["kind"], "inspected", "{result:?} {log}");
    assert_eq!(value["resets"][0]["state"], "not_checked");
    for index in [1, 2, 3] {
        assert_eq!(
            value["resets"][index]["state"], "available",
            "{result:?} {log}"
        )
    }
    assert_eq!(log.matches("cancel").count(), 3, "{log}");
}
#[tokio::test]
async fn one_confirmation_even_for_concurrent_retries() {
    let (d, r, i, q) = mock();
    let mut o = LimitResetOptions {
        query: q,
        five_hour_limit_consent: true,
        reset_id: Some("weekly".into()),
        ..LimitResetOptions::new("mock-reset")
    };
    let (first, second) = tokio::join!(r.redeem_limit_reset(&i, &o), r.redeem_limit_reset(&i, &o));
    let log = fs::read_to_string(d.path().join("log")).unwrap_or_default();
    let first = first.unwrap();
    assert_eq!(first, second.unwrap());
    assert_eq!(first.outcome, LimitResetOutcome::Reset, "{log}");
    assert_eq!(r.redeem_limit_reset(&i, &o).await.unwrap(), first);
    o.reset_id = Some("full".into());
    assert!(r.redeem_limit_reset(&i, &o).await.is_err());
    assert_eq!(log, "start\n/limit-reset weekly\nYES\n");
}
