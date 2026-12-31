//! Coverage shared with tests/session-credentials.test.ts. No vendor calls.
use async_trait::async_trait;
use oar::*;
use serde_json::{Value, json};

const SECRET: &str = "sentinel-provider-secret";

fn configured() -> SessionOptions {
    SessionOptions::default().env("API_KEY", SECRET)
}

#[test]
fn names_and_declared_runtime_credentials() {
    for name in [
        "KEY",
        "APIKEY",
        "TOKEN",
        "SECRET",
        "PASSWORD",
        "PASSWD",
        "PASSPHRASE",
        "CREDENTIAL",
        "CREDENTIALS",
        "COOKIE",
        "PWD",
        "ANTHROPIC_API_KEY",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_BEARER_TOKEN_BEDROCK",
        "BOTTEGA_KEY_AIMOCK",
        "bottega_key_custom",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "GITHUB_TOKEN",
        "MYSQL_PWD",
        "PGPASSWORD",
        "custom_apikey",
    ] {
        let r = Redactor::from_options(&SessionOptions::default().env(name, SECRET));
        assert_eq!(r.text(SECRET), "[redacted]", "{name}");
    }
    for (id, runtime) in &catalog().runtimes {
        let Some(spec) = &runtime.credentials else {
            continue;
        };
        for entry in spec["env"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|e| e["secret"] == true)
        {
            let name = entry["name"].as_str().unwrap();
            let raw = if name == "ANTHROPIC_CUSTOM_HEADERS" {
                format!("Authorization: Bearer {SECRET}\nX-Custom: {SECRET}-2")
            } else {
                SECRET.into()
            };
            let options = SessionOptions::default().env(name, raw);
            let inherited = Redactor::default();
            inherited.remember_runtime(id, &options.env);
            for r in [inherited, Redactor::from_options(&options)] {
                let expected = if name == "AWS_ACCESS_KEY_ID" {
                    SECRET
                } else {
                    "[redacted]"
                };
                assert_eq!(r.text(SECRET), expected, "{id}/{name}");
            }
        }
    }
    for (key, value) in [
        ("API_KEY", "/etc/credentials/key"),
        ("SECRET", r"C:\credentials\key"),
        ("TOKEN", "~/credentials/token"),
        ("XAUTHORITY", "/home/user/.Xauthority"),
        ("GIT_AUTHOR_EMAIL", "author@example.test"),
        ("PASSWORD_STORE_DIR", "password-store"),
        ("KEYTIMEOUT", "12345678"),
        ("AWS_ACCESS_KEY_ID", "public-access-id"),
        ("BOTTEGA_KEY_", SECRET),
        ("API_KEY", "short"),
        ("TOKEN", ""),
    ] {
        let r = Redactor::from_options(&SessionOptions::default().env(key, value));
        assert_eq!(r.text(value), value, "{key}");
    }
    // JavaScript's eight-code-unit threshold also applies to astral characters.
    let r = Redactor::from_options(&SessionOptions::default().env("TOKEN", "🌦🌦🌦🌦"));
    assert_eq!(r.text("🌦🌦🌦🌦"), "[redacted]");
}

#[test]
fn credentials_in_headers_mcp_and_database_urls() {
    let bearer = "fake-bearer-12345678";
    let custom = "fake-xheader-87654321";
    let raw = format!("Authorization: Bearer {bearer}\r\nX-Custom-Header: {custom}\nX-Short: ok");
    let encoded = "oar%3Along-password%2Ffor-db";
    let url = format!("postgres://user:{encoded}@localhost/db");
    let short = "postgres://user:pass@localhost/db";
    let mut o = SessionOptions::default()
        .env("ANTHROPIC_CUSTOM_HEADERS", &raw)
        .env("DATABASE_URL", short)
        .env("API_KEY", format!("{SECRET}-long"));
    o.mcp_servers = serde_json::from_value(json!([
        {"name":"local","command":"echo","env":{"LOG_LEVEL":"debug","NODE_ENV":"production",
            "TOKEN":"short","SECRET":"/path/to/secret","DATABASE_URL":url,"SERVICE_KEY":SECRET}},
        {"name":"remote","type":"http","url":"https://user:service-test-password@example.invalid",
         "headers":{"Content-Type":"application/json","Proxy-Authorization":"Basic proxy-credential",
            "Authorization":"Bearer auth-credential","X-Custom-Secret":"extra-private","Cookie":"cookie-private"}},
    ])).unwrap();
    let r = Redactor::from_options(&o);
    let safe = "debug in production, application/json, short, /path/to/secret";
    assert_eq!(r.text(safe), safe);
    assert_eq!(
        r.text(&format!(
            "{url} {encoded} oar:long-password/for-db {short} tests pass"
        )),
        "[redacted] [redacted] [redacted] [redacted] tests pass"
    );
    assert_eq!(
        r.text(&format!(
            "raw={raw} line=X-Custom-Header: {custom} bearer={bearer} custom={custom} ok"
        )),
        "raw=[redacted] line=[redacted] bearer=[redacted] custom=[redacted] ok"
    );
    for s in [
        "Basic proxy-credential",
        "proxy-credential",
        "Bearer auth-credential",
        "auth-credential",
        "cookie-private",
        "extra-private",
        "service-test-password",
    ] {
        assert_eq!(r.text(s), "[redacted]", "{s}");
    }
    r.add(&format!("{SECRET}-longer"));
    assert_eq!(
        r.text(&format!("{SECRET}-longer {SECRET}-long {SECRET}")),
        "[redacted] [redacted] [redacted]"
    );
}

#[tokio::test]
async fn live_replay_and_controls_hide_dynamic_keys_and_structured_outputs() {
    let k = SessionKernel::configured("session", &configured()).unwrap();
    let mut live = k.raw_events(None).unwrap();
    let result = k
        .control(
            RequestBody::Prompt(Input::new(SECRET)),
            |request| async move {
                assert_eq!(request.request().unwrap().input().unwrap().input, SECRET);
                Ok(ResponseBody::rejected(RejectionCode::Error, SECRET))
            },
        )
        .await;
    assert_eq!(result.reason.as_deref(), Some("[redacted]"));
    let data = json!({(SECRET):{"kind":SECRET,"type":SECRET,"status":SECRET,"path":"/safe/path"}});
    let frame = k.frame(FrameBody::new(
        "native/error",
        data.clone(),
        vec![
            EventBody::tool_end(
                "call",
                Some(vec![ToolOutputPart::Other {
                    value: data.clone(),
                }]),
                None,
            ),
            EventBody::end(TurnOutcome::Completed {
                structured_output: Some(data.clone()),
            }),
            EventBody::end(TurnOutcome::failed(FailureClass::Provider, SECRET)),
        ],
    ));
    let mut replay = k.raw_events(Some(&k.start())).unwrap();
    assert!(!serde_json::to_string(&result).unwrap().contains(SECRET));
    for record in k.records() {
        assert_eq!(live.try_recv().unwrap(), record);
        assert_eq!(replay.try_recv().unwrap(), record);
        assert!(!format!("{record:?}").contains(SECRET));
        assert!(!serde_json::to_string(&record).unwrap().contains(SECRET));
    }
    let clean = json!({"[redacted]":{"kind":"[redacted]","type":"[redacted]","status":"[redacted]","path":"/safe/path"}});
    let got = json!(frame)["body"].clone();
    assert_eq!(got["native"], clean);
    assert_eq!(got["events"][0]["content"][0]["value"], clean);
    assert_eq!(got["events"][1]["outcome"]["structuredOutput"], clean);
    assert_eq!(data[SECRET]["kind"], SECRET);
}

#[test]
fn a_credential_matching_an_enum_tag_does_not_disable_redaction() {
    let k = SessionKernel::new("session");
    let r = k.redactor();
    r.add(SECRET);
    r.add("completed");
    r.add("runtime_refused");
    r.add("rejected");
    let frame = k.frame(FrameBody::new(
        "demo",
        Value::Null,
        vec![
            EventBody::InputDropped {
                reason: InputDrop::RuntimeRefused,
                input_id: None,
                request_id: None,
                failure: None,
                message: Some(format!("runtime_refused {SECRET}")),
            },
            EventBody::CompactionEnded {
                compaction_id: None,
                outcome: CompactionResult::Completed,
                trigger: None,
                reason: Some(format!("completed {SECRET}")),
                request_id: None,
            },
            EventBody::end(TurnOutcome::Failed {
                failure: FailureClass::Auth,
                reason: SECRET.into(),
                status: None,
                credential: Some(CredentialProblem::Rejected),
                resets_at: None,
                rate_limit_type: None,
            }),
        ],
    ));
    let events = json!(frame.events());
    assert_eq!(events[0]["reason"], "runtime_refused");
    assert_eq!(events[0]["message"], "[redacted] [redacted]");
    assert_eq!(events[1]["outcome"], "completed");
    assert_eq!(events[1]["reason"], "[redacted] [redacted]");
    assert_eq!(events[2]["outcome"]["credential"], "rejected");
    assert!(!events.to_string().contains(SECRET));
}

struct Failing(bool);
fn failure() -> Error {
    Error::RuntimeFailure {
        failure: FailureClass::Auth,
        reason: SECRET.into(),
        code: None,
        credential: Some(CredentialProblem::Rejected),
        status: Some(401),
        cause: Some(Box::new(RuntimeDiagnostic {
            method: SECRET.into(),
            native: json!({ "details":[SECRET, "sk-abcdefghijklmnopqr"] }),
        })),
    }
}
#[async_trait]
impl RuntimeBackend for Failing {
    async fn installation(&self, _: &ProbeOptions) -> Result<Installation> {
        if self.0 {
            Err(failure())
        } else {
            Ok(Installation::bundled())
        }
    }
    async fn session(
        &self,
        _: &Installation,
        _: SessionOptions,
        _: PlacementRequest,
    ) -> Result<Session> {
        Err(failure())
    }
}
#[tokio::test]
async fn opening_redacts_probe_and_session_errors_and_keeps_error_type() {
    for fail_probe in [true, false] {
        let runtime = define_runtime(
            RuntimeInfo {
                id: "bad-runtime".into(),
                ..Default::default()
            },
            Failing(fail_probe),
            RuntimePlacementOptions::InProcess,
        );
        let error = runtime.open(configured()).await.unwrap_err();
        let Error::RuntimeFailure {
            failure: FailureClass::Auth,
            reason,
            credential: Some(CredentialProblem::Rejected),
            status: Some(401),
            cause: Some(diagnostic),
            ..
        } = error
        else {
            panic!("lost typed failure")
        };
        assert_eq!(reason, "[redacted]");
        assert_eq!(diagnostic.method, "[redacted]");
        assert_eq!(
            diagnostic.native,
            json!({"details":["[redacted]", "[redacted]"]})
        );
    }
}

struct BrokenSession(SessionKernel);
#[async_trait]
impl SessionAdapter for BrokenSession {
    fn features(&self) -> SessionFeatures {
        SessionFeatures {
            compact: true,
            compaction_by_response: true,
            last_model_request: true,
            context_breakdown: true,
            ..Default::default()
        }
    }
    async fn dispatch(
        &self,
        request: &RawEvent,
        body: &RequestBody,
        _: &[LoadedImage],
    ) -> Result<ResponseBody> {
        if matches!(body, RequestBody::Compact { .. }) {
            let mut frame = FrameBody::new("settlement", Value::Null, vec![]);
            frame.response_to = request.request_id().map(Into::into);
            self.0.frame(frame);
            return Ok(ResponseBody::accepted());
        }
        assert_eq!(body.input().unwrap().input, SECRET);
        Err(failure())
    }
    fn compaction_settlement(&self, _: &RawEvent) -> Option<CompactionSettlement> {
        Some(CompactionSettlement::Failed("failed".into(), SECRET.into()))
    }
    async fn close(&self) -> Result<Option<ResponseBody>> {
        Err(failure())
    }
    async fn query(&self, q: SessionQuery) -> Result<Option<Value>> {
        if q == SessionQuery::LastModelRequest {
            Ok(Some(json!({"input":SECRET})))
        } else {
            Err(failure())
        }
    }
}
#[tokio::test]
async fn later_methods_redact_control_errors_queries_compaction_and_dispose() {
    let k = SessionKernel::configured("session", &configured()).unwrap();
    let s = seal_session(k.clone(), SessionCapabilities::default(), BrokenSession(k));
    assert_eq!(
        s.last_model_request().await.unwrap(),
        Some(json!({"input":"[redacted]"}))
    );
    assert!(
        matches!(s.context_breakdown().await,Err(Error::RuntimeFailure {failure:FailureClass::Auth,reason,..}) if reason=="[redacted]")
    );
    let compact = s
        .compact(CompactionOptions {
            timeout: Some(std::time::Duration::from_secs(1)),
            signal: None,
        })
        .await
        .unwrap();
    assert!(
        matches!(compact,CompactionOutcome::Failed {ref reason,..} if reason=="[redacted]"),
        "{compact:?}"
    );
    let control = s.prompt(SECRET).await.unwrap();
    assert_eq!(control.reason.as_deref(), Some("auth: [redacted]"));
    for _ in 0..2 {
        let error = s.dispose().await.unwrap_err().to_string();
        assert!(error.contains("[redacted]") && !error.contains(SECRET));
    }
    assert!(!format!("{:?}", s.records()).contains(SECRET));
}
