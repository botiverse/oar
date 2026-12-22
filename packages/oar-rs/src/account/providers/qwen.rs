use super::*;
use crate::process::{Message, Process};
use serde_json::Map;
pub type QwenProviderAuthOptions = QueryOptions;
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QwenProvider {
    pub id: String,
    pub label: String,
    pub protocol: String,
    pub existing_config: Option<Map<String, Value>>,
    #[serde(flatten)]
    pub native: Map<String, Value>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QwenProtocol {
    Openai,
    Anthropic,
    Gemini,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum QwenWireApi {
    ChatCompletions,
    Responses,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QwenConfigScope {
    User,
    Workspace,
}
#[skip_serializing_none]
#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QwenProviderConnectOptions {
    pub provider_id: String,
    pub api_key: Option<String>,
    pub base_url: Option<String>,
    pub protocol: Option<QwenProtocol>,
    pub wire_api: Option<QwenWireApi>,
    pub model_ids: Option<Vec<String>>,
    pub scope: Option<QwenConfigScope>,
}
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QwenProviderConnectResult {
    pub success: bool,
    pub provider_id: String,
    pub provider_label: String,
    pub auth_type: String,
    pub model_id: Option<String>,
    pub base_url: Option<String>,
}
#[derive(Clone)]
pub struct QwenProviderAuth {
    ins: Installation,
    options: QueryOptions,
    redactor: Redactor,
}
pub async fn create_qwen_provider_auth(
    ins: &Installation,
    o: &QwenProviderAuthOptions,
) -> Result<QwenProviderAuth> {
    if ins.command().is_err() {
        return Err(Error::unsupported(
            "installation",
            "Qwen provider management requires an executable",
        ));
    }
    if o.timeout.is_some_and(|d| !valid_timeout(d, false)) {
        return Err(Error::invalid("invalid Qwen provider timeout"));
    }
    Ok(QwenProviderAuth {
        ins: ins.clone(),
        options: o.clone(),
        redactor: Redactor::from_options(&o.session()),
    })
}
const LIST: &str = "qwen/providers/list";
const CONNECT: &str = "qwen/providers/connect";
fn failure(method: &str, kind: QwenProviderAuthErrorKind, code: Option<i64>) -> Error {
    QwenProviderAuthError {
        method: method.into(),
        kind,
        code,
    }
    .into()
}
fn invalid(method: &str) -> Error {
    failure(method, QwenProviderAuthErrorKind::InvalidResponse, None)
}
fn redact_keys(v: &mut Value, r: &Redactor) {
    match v {
        Value::Object(m) => m.retain(|key, v| {
            if r.text(key) != *key {
                return false;
            }
            if matches!(
                key.to_ascii_lowercase().as_str(),
                "apikey"
                    | "api_key"
                    | "access_token"
                    | "accesstoken"
                    | "refresh_token"
                    | "refreshtoken"
                    | "password"
                    | "secret"
            ) && v.is_string()
            {
                *v = Value::String("[redacted]".into())
            } else {
                redact_keys(v, r)
            }
            true
        }),
        Value::Array(a) => {
            for x in a {
                redact_keys(x, r)
            }
        }
        Value::String(s) => *s = r.text(s),
        _ => {}
    }
}
impl QwenProviderAuth {
    async fn request(&self, method: &str, params: Value) -> Result<Value> {
        self.options.run("Qwen provider request",30,async{
            let mut launch=query_launch(&self.ins,&self.options)?.args(["--acp"]);
            launch.redactor=self.redactor.clone();
            let (child,mut rx)=Process::open(&launch)?;
            let mut result=Value::Null;
            for (id,command,params) in [
                (1,"initialize",json!({"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false}})),
                (2,method,params)
            ]{
                child.send(&json!({"jsonrpc":"2.0","id":id,"method":command,"params":params}))
                    .await.map_err(|e| match e {
                        Error::Io(_) | Error::Unavailable(_) => failure(method,QwenProviderAuthErrorKind::ProcessExited,None),
                        other => other,
                    })?;
                loop{
                    let Some(Message::Line(line))=rx.recv().await else{return Err(failure(method,QwenProviderAuthErrorKind::ProcessExited,None))};
                    let Ok(mut message)=serde_json::from_str::<Value>(&line)else{continue};
                    if message["jsonrpc"]!="2.0"||message["id"]!=id||message.get("method").is_some(){continue}
                    if let Some(code)=message["error"]["code"].as_i64(){return Err(failure(method,QwenProviderAuthErrorKind::Native,Some(code)))}
                    if message["error"].is_object()||message.get("result").is_none(){continue}
                    result=message["result"].take();
                    break
                }
            }
            child.stop();let _=child.close().await;
            redact_keys(&mut result,&self.redactor);Ok(result)
        }).await.map_err(|e|match e{
            Error::QwenProviderAuth(_)|Error::Cancelled=>e,
            Error::Timeout(_)=>failure(method,QwenProviderAuthErrorKind::Timeout,None),
            _=>failure(method,QwenProviderAuthErrorKind::LaunchFailed,None)
        })
    }
    pub async fn list_providers(&self) -> Result<Vec<QwenProvider>> {
        let result = self.request(LIST, json!({})).await?;
        list_checked(&result["providers"])?
            .iter()
            .map(|v| {
                if v.get("existingConfig").is_some_and(|v| !v.is_object()) {
                    return Err(invalid(LIST));
                }
                serde_json::from_value(v.clone()).map_err(|_| invalid(LIST))
            })
            .collect()
    }
    pub async fn connect(
        &self,
        params: &QwenProviderConnectOptions,
    ) -> Result<QwenProviderConnectResult> {
        provider_id(&params.provider_id)?;
        if let Some(secret) = &params.api_key {
            self.redactor.add(secret);
            self.redactor.add(secret.trim());
        }
        let value = self.request(CONNECT, serde_json::to_value(params)?).await?;
        if value["success"] != true
            || ["modelId", "baseUrl"]
                .iter()
                .any(|k| value.get(*k).is_some_and(|v| !v.is_string()))
        {
            return Err(invalid(CONNECT));
        }
        serde_json::from_value(value).map_err(|_| invalid(CONNECT))
    }
}
fn list_checked(v: &Value) -> Result<&Vec<Value>> {
    v.as_array().ok_or_else(|| invalid(LIST))
}
