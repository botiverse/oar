use super::*;
use reqwest::{Client, Method};
#[derive(Clone)]
pub(super) struct Api {
    client: Client,
    base: String,
    key: String,
    pub redactor: Redactor,
}
struct Reply {
    body: Value,
    status: u16,
}
impl Reply {
    fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
    fn reason(&self) -> String {
        first_string(&self.body, &["error"]).unwrap_or_else(|| format!("HTTP {}", self.status))
    }
    fn rejected(self, cancel: bool) -> ResponseBody {
        let code = match self.status {
            404 => RejectionCode::SessionNotFound,
            400..=499 => RejectionCode::RuntimeRefused,
            _ => RejectionCode::Error,
        };
        let failure = if cancel {
            None
        } else {
            match self.status {
                401 | 403 => Some(FailureClass::Auth),
                429 => Some(FailureClass::RateLimited),
                500.. => Some(FailureClass::Provider),
                _ => None,
            }
        };
        ResponseBody::Rejected {
            code,
            failure,
            reason: self.reason(),
            native: Some(self.body),
        }
    }
}
impl Api {
    pub fn new(options: CybionOptions) -> Result<Self> {
        let parsed = url::Url::parse(&options.base_url)
            .map_err(|_| Error::invalid("invalid Cybion base URL"))?;
        if !matches!(parsed.scheme(), "http" | "https")
            || parsed.host().is_none()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            return Err(Error::invalid("invalid Cybion base URL"));
        }
        if options.api_key.is_empty() {
            return Err(Error::invalid("missing Cybion API key"));
        }
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|_| Error::protocol("invalid HTTP client"))?;
        let redactor = Redactor::default();
        redactor.add_secret(&options.api_key);
        Ok(Self {
            client,
            base: options.base_url.trim_end_matches('/').to_owned(),
            key: options.api_key,
            redactor,
        })
    }
    async fn call(&self, path: &str, data: Option<Value>) -> Result<Reply> {
        let method = if data.is_some() {
            Method::POST
        } else {
            Method::GET
        };
        let mut req = self
            .client
            .request(method, format!("{}{path}", self.base))
            .header("Accept", "application/json")
            .bearer_auth(&self.key);
        if let Some(data) = data {
            req = req.json(&data)
        }
        let result = req
            .send()
            .await
            .map_err(|_| Error::protocol("Cybion request failed"))?;
        let status = result.status().as_u16();
        let bytes = result
            .bytes()
            .await
            .map_err(|_| Error::protocol("Cybion response interrupted"))?;
        Ok(Reply {
            body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
            status,
        })
    }
    pub async fn thread(&self, o: &SessionOptions) -> Result<Value> {
        let r = if let Some(id) = &o.resume {
            let reply = self
                .call(&format!("/v1/threads/{}", segment(id)), None)
                .await?;
            if reply.status == 404 {
                return Err(Error::SessionNotFound(id.clone()));
            }
            reply
        } else {
            let mut data = json!({});
            set(&mut data, "title", o.name.as_ref());
            set(&mut data, "model", o.model.as_ref());
            set(&mut data, "reasoning_effort", o.effort.as_ref());
            self.call("/v1/threads", Some(data)).await?
        };
        if !r.ok() {
            return Err(Error::protocol(self.redactor.text(&r.reason())));
        }
        for (name, field, requested) in [
            ("model", "model", &o.model),
            ("effort", "reasoning_effort", &o.effort),
        ] {
            if let Some(requested) = requested
                && let Some(actual) = first_string(&r.body, &[field])
                && *requested != actual
            {
                return Err(Error::unsupported(
                    name,
                    "Cybion returned a different setting",
                ));
            }
        }
        Ok(r.body)
    }
    pub async fn history(&self, id: &str) -> Result<Value> {
        let r = self
            .call(&format!("/v1/threads/{}/history", segment(id)), None)
            .await?;
        if !r.ok() {
            return Err(Error::protocol(self.redactor.text(&r.reason())));
        }
        Ok(r.body)
    }
    pub async fn status(&self, id: &str) -> Result<Value> {
        let r = self
            .call(&format!("/v1/threads/{}", segment(id)), None)
            .await?;
        if !r.ok() || r.body["id"] != id {
            return Err(Error::protocol("could not read Cybion thread"));
        }
        Ok(r.body)
    }
    pub async fn post(&self, id: &str, data: Option<Value>) -> Result<ResponseBody> {
        let cancel = data.is_none();
        let id = segment(id);
        let path = if cancel {
            format!("/api/threads/{id}/cancel")
        } else {
            format!("/v1/threads/{id}/inputs")
        };
        let r = self
            .call(&path, Some(data.unwrap_or_else(|| json!({}))))
            .await?;
        Ok(if r.ok() {
            ResponseBody::Accepted {
                native: Some(r.body),
                queued: None,
            }
        } else {
            r.rejected(cancel)
        })
    }
}
