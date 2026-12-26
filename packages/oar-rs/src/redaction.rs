//! Redact supplied credentials at ingress, before retention or live publication.
use crate::*;
use parking_lot::RwLock;
use serde_json::Value;
use std::sync::Arc;

pub const REDACTION_RULES: (u32, &[&str]) = (
    2,
    &[
        "_x.ai/mcp/",
        "_x.ai/mcp_initialized",
        "_codebuddy.ai/authUrl",
    ],
);
const HIDDEN: &str = "[redacted]";
fn conceal(v: &mut Value) {
    match v {
        Value::Object(obj) => {
            for (k, v) in obj.iter_mut() {
                match k.as_str() {
                    "env" | "headers" | "http_headers" => match v {
                        Value::Object(m) => {
                            for v in m.values_mut() {
                                *v = HIDDEN.into()
                            }
                        }
                        Value::Array(items) => {
                            for entry in items {
                                conceal(entry);
                                if let Some(v) = entry.get_mut("value") {
                                    *v = HIDDEN.into()
                                }
                            }
                        }
                        _ => {}
                    },
                    "bearer_token" | "bearerToken" if !v.is_null() => *v = HIDDEN.into(),
                    _ => conceal(v),
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(conceal),
        _ => {}
    }
}
fn apply_rules(r: &mut RawEvent) {
    if let Record::Frame { body } = &mut r.record {
        if body.ty.starts_with("_x.ai/mcp/") || body.ty.starts_with("_x.ai/mcp_initialized") {
            conceal(&mut body.native)
        }
        if body.ty == "_codebuddy.ai/authUrl" && body.native["authUrl"].is_string() {
            body.native["authUrl"] = HIDDEN.into()
        }
    }
}
pub fn redact_record(record: &RawEvent) -> RawEvent {
    let mut r = record.clone();
    apply_rules(&mut r);
    r
}

#[derive(Clone, Default)]
pub struct Redactor(Arc<RwLock<Vec<String>>>);
impl Redactor {
    pub fn from_options(options: &SessionOptions) -> Self {
        let this = Self::default();
        for (key, value) in &options.env {
            if let Some(value) = value {
                this.variable(key, value)
            }
        }
        for server in &options.mcp_servers {
            match server {
                McpServer::Stdio { env, .. } => {
                    for (name, value) in env {
                        this.variable(name, value);
                    }
                }
                McpServer::Http { headers, url, .. } => {
                    this.url_credentials(url);
                    for (name, value) in headers {
                        let upper = name.to_ascii_uppercase();
                        if Self::auth_header(&upper) {
                            this.add(value);
                            this.auth_token(value);
                        } else if Self::credential_word(
                            upper.rsplit('-').next().unwrap_or_default(),
                        ) {
                            this.add(value);
                        }
                    }
                }
            }
        }
        this
    }
    /// Shared clients must not accumulate credentials from other sessions.
    pub(crate) fn for_session(&self, id: &str, options: &SessionOptions) -> Self {
        let redactor = Self::from_options(options);
        redactor.remember_runtime(id, &options.env);
        for value in self.0.read().iter() {
            redactor.remember_literal(value);
        }
        redactor
    }
    /// Include inherited credentials identified by the runtime's own manifest.
    /// Explicit unsets in the overlay take priority over the parent's values.
    pub fn remember_runtime(&self, id: &str, env: &Environment) {
        let Some(spec) = catalog()
            .runtimes
            .get(id)
            .and_then(|r| r.credentials.as_ref())
        else {
            return;
        };
        for field in spec["env"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|f| f["secret"] == true && f["name"] != "AWS_ACCESS_KEY_ID")
        {
            if let Some(name) = field["name"].as_str()
                && let Some(raw) = crate::installation::env_value(env, name)
                && let Some(value) = raw.to_str()
            {
                self.add(value);
                self.variable(name, value)
            }
        }
    }
    fn credential_word(word: &str) -> bool {
        matches!(
            word,
            "KEY"
                | "APIKEY"
                | "TOKEN"
                | "SECRET"
                | "PASSWORD"
                | "PASSWD"
                | "PASSPHRASE"
                | "CREDENTIAL"
                | "CREDENTIALS"
                | "COOKIE"
                | "PWD"
        )
    }
    fn auth_header(name: &str) -> bool {
        matches!(name, "AUTHORIZATION" | "PROXY-AUTHORIZATION")
    }
    fn auth_token(&self, value: &str) {
        if let Some((_, token)) = value.trim().split_once(char::is_whitespace) {
            self.add(token.trim());
        }
    }
    fn url_credentials(&self, value: &str) {
        if !value.contains("://") {
            return;
        }
        let Ok(url) = url::Url::parse(value) else {
            return;
        };
        let Some(password) = url.password().filter(|s| !s.is_empty()) else {
            return;
        };
        // A short password alone would corrupt unrelated text. The entire
        // connection string is unambiguous regardless of the password length.
        self.remember_literal(value);
        let remember = |s: &str| {
            if s.encode_utf16().count() >= 8 {
                self.remember_literal(s)
            }
        };
        remember(password);
        if let Ok(decoded) = percent_encoding::percent_decode_str(password).decode_utf8() {
            remember(&decoded);
        }
    }
    fn variable(&self, key: &str, value: &str) {
        let key = key.to_ascii_uppercase();
        if key == "ANTHROPIC_CUSTOM_HEADERS" {
            self.add(value);
            for line in value.lines().map(str::trim) {
                self.add(line);
                if let Some((name, v)) = line.split_once(':')
                    && !name.is_empty()
                {
                    self.add(v.trim());
                    if Self::auth_header(&name.trim().to_ascii_uppercase()) {
                        self.auth_token(v);
                    }
                }
            }
        } else if Self::credential_word(key.rsplit('_').next().unwrap_or_default())
            || matches!(key.as_str(), "PGPASSWORD" | "AWS_BEARER_TOKEN_BEDROCK")
            || key
                .strip_prefix("BOTTEGA_KEY_")
                .is_some_and(|s| !s.is_empty())
        {
            self.add(value);
        }
        self.url_credentials(value);
    }
    pub fn add(&self, value: &str) {
        if value.encode_utf16().take(8).count() < 8
            || value.starts_with('/')
            || value.starts_with("~/")
            || (value
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphabetic)
                && matches!(value.as_bytes().get(1..3), Some(b":\\" | b":/")))
            || value.starts_with("\\\\")
        {
            return;
        }
        self.remember_literal(value)
    }
    fn remember_literal(&self, value: &str) {
        if value.is_empty() {
            return;
        }
        let mut known = self.0.write();
        if !known.iter().any(|s| s == value) {
            known.push(value.to_owned());
            known.sort_by_key(|s| std::cmp::Reverse(s.len()))
        }
    }
    fn clean(&self, value: &mut String) {
        for secret in self.0.read().iter() {
            if value.contains(secret) {
                *value = value.replace(secret, HIDDEN);
            }
        }
    }
    pub fn text(&self, value: &str) -> String {
        let mut result = value.to_string();
        self.clean(&mut result);
        result
    }
    /// Diagnostic output can also contain credentials not supplied to this session.
    /// Apply this only to diagnostics and probes, never indiscriminately to native frames.
    pub(crate) fn diagnostic(&self, value: &str) -> String {
        static SHAPE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(r"(?-u:\b(?:sk-[\w-]{16,}|eyJ[\w-]+\.[\w-]+\.[\w-]+))").unwrap()
        });
        SHAPE.replace_all(&self.text(value), HIDDEN).into_owned()
    }
    pub fn value(&self, v: &mut Value) {
        match v {
            Value::String(s) => self.clean(s),
            Value::Array(a) => a.iter_mut().for_each(|v| self.value(v)),
            Value::Object(m) => {
                let needs_keys = {
                    let known = self.0.read();
                    m.keys().any(|key| known.iter().any(|s| key.contains(s)))
                };
                if needs_keys {
                    *m = std::mem::take(m)
                        .into_iter()
                        .map(|(key, mut v)| {
                            self.value(&mut v);
                            (self.text(&key), v)
                        })
                        .collect();
                } else {
                    for v in m.values_mut() {
                        self.value(v);
                    }
                }
            }
            _ => {}
        }
    }
    fn diagnostic_value(&self, value: &mut Value) {
        match value {
            Value::String(s) => *s = self.diagnostic(s),
            Value::Array(a) => a.iter_mut().for_each(|v| self.diagnostic_value(v)),
            Value::Object(m) => {
                *m = std::mem::take(m)
                    .into_iter()
                    .map(|(key, mut v)| {
                        self.diagnostic_value(&mut v);
                        (self.diagnostic(&key), v)
                    })
                    .collect();
            }
            _ => {}
        }
    }
    pub(crate) fn error(&self, mut error: Error) -> Error {
        use Error::*;
        let clean = |text: &mut String| *text = self.diagnostic(text);
        match &mut error {
            UnknownRuntime(s) | DuplicateRuntime(s) | Unavailable(s) | SessionNotFound(s)
            | Timeout(s) | Invalid(s) | Protocol(s) => clean(s),
            ModelConfirmation(details) => {
                clean(&mut details.requested);
                if let Some(s) = &mut details.reported {
                    clean(s);
                }
                if let Some(ids) = &mut details.catalog_selector_ids {
                    ids.iter_mut().for_each(clean);
                }
            }
            OpencodeProviderAuth(e) => clean(&mut e.message),
            QwenProviderAuth(e) => clean(&mut e.method),
            UnsupportedOption { option, reason } => {
                clean(option);
                clean(reason);
            }
            SessionUnavailable { id, reason } => {
                clean(id);
                clean(reason);
            }
            ResumeCwd {
                session_id,
                requested_cwd,
                saved_cwd,
                ..
            } => {
                clean(session_id);
                clean(requested_cwd);
                if let Some(s) = saved_cwd {
                    clean(s);
                }
            }
            CursorMismatch { expected, actual } => {
                clean(expected);
                clean(actual);
            }
            RuntimeFailure { reason, cause, .. } => {
                clean(reason);
                if let Some(diagnostic) = cause {
                    clean(&mut diagnostic.method);
                    self.diagnostic_value(&mut diagnostic.native);
                }
            }
            Rejected { reason, .. } => clean(reason),
            Io(e) => {
                let message = e.to_string();
                let safe = self.text(&message);
                if message != safe {
                    *e = std::io::Error::new(e.kind(), safe);
                }
            }
            Json(e) => {
                let message = e.to_string();
                let safe = self.text(&message);
                if message != safe {
                    *e = serde::de::Error::custom(safe);
                }
            }
            Cancelled => {}
        }
        error
    }
    pub(crate) fn record(&self, mut r: RawEvent) -> RawEvent {
        apply_rules(&mut r);
        if self.0.read().is_empty() {
            return r;
        }
        // Only redact payloads. IDs, enums and field names must stay decodable.
        match &mut r.record {
            Record::Frame { body } => {
                self.clean(&mut body.ty);
                self.value(&mut body.native);
                for event in &mut body.events {
                    self.event(event);
                }
            }
            Record::Request { body, .. } => match body {
                RequestBody::Native { ty, native } => {
                    self.clean(ty);
                    self.value(native);
                }
                RequestBody::StopTask { task_id } => self.clean(task_id),
                RequestBody::Prompt(i) | RequestBody::Steer(i) | RequestBody::Queue(i) => {
                    i.input = self.text(&i.input);
                    if let Some(source) = i.origin.as_mut().and_then(|o| o.source.as_mut()) {
                        *source = self.text(source);
                    }
                    for image in &mut i.images {
                        if let Some(path) = image.path.to_str() {
                            image.path = self.text(path).into();
                        }
                    }
                }
                RequestBody::Configure { configuration } => {
                    if let Some(model) = &mut configuration.model {
                        self.clean(model);
                    }
                    if let Some(Some(effort)) = &mut configuration.effort {
                        self.clean(effort);
                    }
                }
                RequestBody::GoalSet { options } => {
                    self.clean(&mut options.objective);
                    if let Some(status) = &mut options.status {
                        self.clean(status);
                    }
                }
                _ => {}
            },
            Record::Response { body, .. } => match body {
                ResponseBody::Rejected { native, reason, .. } => {
                    *reason = self.text(reason);
                    if let Some(v) = native {
                        self.value(v)
                    }
                }
                ResponseBody::Accepted {
                    native: Some(v), ..
                }
                | ResponseBody::Answered { native: v } => self.value(v),
                ResponseBody::Exited {
                    reason: Some(reason),
                    ..
                }
                | ResponseBody::Cleanup {
                    result: SessionCleanup::Failed { reason, .. },
                } => *reason = self.text(reason),
                _ => {}
            },
        }
        r
    }
    // Match the typed payload directly. Rewriting serialized enum tags (for
    // example a key equal to "completed") could make deserialization fail,
    // leaving an entire event unredacted. Correlation IDs remain stable.
    fn event(&self, event: &mut EventBody) {
        use EventBody::*;
        let opt = |s: &mut Option<String>| {
            if let Some(s) = s {
                self.clean(s);
            }
        };
        match event {
            McpServerStartup { server, .. } => self.clean(server),
            GoalChanged { goal: Some(g) } => {
                self.clean(&mut g.objective);
                self.clean(&mut g.status);
            }
            TurnStarted { input, .. } | UserMessage { input, .. } => self.clean(input),
            InputDropped { message, .. } => opt(message),
            TextDelta { text, phase, .. } => {
                self.clean(text);
                opt(phase);
            }
            Reasoning {
                content: ReasoningContent::Text { text },
                ..
            } => self.clean(text),
            ToolCallStarted {
                call_id,
                tool,
                server,
                tool_name,
                input,
            } => {
                self.clean(call_id);
                self.clean(tool);
                opt(server);
                opt(tool_name);
                opt(input);
            }
            ToolCallInput { call_id, input }
            | ToolCallInputDelta {
                call_id,
                delta: input,
            } => {
                self.clean(call_id);
                self.clean(input);
            }
            ToolCallProgress {
                call_id,
                output,
                output_delta,
            } => {
                self.clean(call_id);
                opt(output);
                opt(output_delta);
            }
            ToolCallEnded {
                call_id,
                content,
                file_changes,
                output,
                ..
            } => {
                self.clean(call_id);
                opt(output);
                for part in content.iter_mut().flatten() {
                    match part {
                        ToolOutputPart::Text { text } => self.clean(text),
                        ToolOutputPart::Image { media_type, data } => {
                            self.clean(media_type);
                            self.clean(data);
                        }
                        ToolOutputPart::Other { value } => self.value(value),
                    }
                }
                for change in file_changes.iter_mut().flatten() {
                    self.clean(&mut change.path);
                    opt(&mut change.move_to);
                }
            }
            TurnEnded {
                outcome,
                fork_anchor,
                ..
            } => {
                opt(fork_anchor);
                match outcome {
                    TurnOutcome::Completed {
                        structured_output: Some(output),
                    } => self.value(output),
                    TurnOutcome::Failed {
                        reason,
                        rate_limit_type,
                        resets_at,
                        ..
                    } => {
                        self.clean(reason);
                        opt(rate_limit_type);
                        opt(resets_at);
                    }
                    _ => {}
                }
            }
            CompactionStarted { trigger, .. } => opt(trigger),
            CompactionEnded {
                trigger, reason, ..
            } => {
                opt(trigger);
                opt(reason);
            }
            Exited { reason, .. } | Retry { reason, .. } => opt(reason),
            Model { model } => self.clean(model),
            Effort { effort } => opt(effort),
            ServiceTier { service_tier } => self.clean(service_tier),
            TaskStarted {
                task_id,
                native_type,
                description,
                tool_call_id,
                model,
                ..
            } => {
                self.clean(task_id);
                opt(native_type);
                opt(description);
                opt(tool_call_id);
                opt(model);
            }
            TaskUpdated {
                task_id,
                description,
                error,
                ..
            } => {
                self.clean(task_id);
                opt(description);
                opt(error);
            }
            TaskEnded {
                task_id,
                output,
                summary,
                output_file,
                ..
            } => {
                self.clean(task_id);
                opt(output);
                opt(summary);
                opt(output_file);
            }
            ControlRejected { reason, .. } => self.clean(reason),
            AppRequest { ty, .. } => self.clean(ty),
            AppRequestCancelled { .. }
            | AppAnswered { .. }
            | Released { .. }
            | SessionLinked { .. }
            | TurnActive { .. }
            | InputQueued { .. }
            | InputHandled { .. }
            | InputWithdrawn { .. }
            | Usage { .. }
            | Reasoning { .. }
            | GoalChanged { goal: None } => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shared_credentials_are_combined_without_cross_session_pollution() {
        let client = Redactor::default();
        client.add("client-secret");
        client.add("test");
        client.add("dev");
        let mut o = SessionOptions::default().env("API_KEY", "session-1");
        o.mcp_servers = serde_json::from_value(serde_json::json!([
            {"name":"tool","type":"http","url":"https://example.invalid",
             "headers":{"Authorization":"Bearer tool-secret"}}
        ]))
        .unwrap();
        for id in ["morph", "cybion"] {
            let first = client.for_session(id, &o);
            let second = client.for_session(id, &SessionOptions::default());
            let sample = "dev test client-secret session-1 tool-secret";
            assert_eq!(
                first.text(sample),
                "dev test [redacted] [redacted] [redacted]"
            );
            assert_eq!(
                second.text(sample),
                "dev test [redacted] session-1 tool-secret"
            );
        }
    }
}
