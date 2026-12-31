//! Experimental account voice settings and thread voice catalogs.
use super::*;
use crate::account::usage::codex::{Answer, request};
use AccountUsageReauthReason as Reauth;
use AccountUsageUnsupportedReason as Unsupported;
use serde::{Deserialize, Serialize};
pub type CodexVoiceQueryOptions = QueryOptions;
#[derive(Default, Clone)]
pub struct CodexWriteVoiceSettingsOptions {
    pub query: QueryOptions,
    pub voice: String,
}
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq, Clone)]
pub struct CodexVoiceOption {
    pub voice: String,
    pub name: String,
}
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq, Clone)]
pub struct CodexVoiceSettings {
    pub selected: String,
    pub voices: Vec<CodexVoiceOption>,
}
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CodexRealtimeVoicesList {
    pub v1: Vec<String>,
    pub v2: Vec<String>,
    #[serde(default)]
    pub v3: Vec<String>,
    pub default_v1: String,
    pub default_v2: String,
}
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq, Clone)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CodexVoiceSettingsReadOutcome {
    Ok(CodexVoiceSettings),
    ReauthRequired { reason: Reauth },
    Unsupported { reason: Unsupported },
}
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq, Clone)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CodexVoiceSettingsWriteOutcome {
    Ok,
    ReauthRequired { reason: Reauth },
    Unsupported { reason: Unsupported },
}
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq, Clone)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CodexRealtimeVoicesListOutcome {
    Ok { voices: CodexRealtimeVoicesList },
    Unsupported { reason: Unsupported },
}
pub fn project_codex_voice_settings(v: &Value) -> Result<CodexVoiceSettings> {
    serde_json::from_value(v.clone()).map_err(|_| {
        Error::protocol("Codex account/voiceSettings/read returned invalid voice settings")
    })
}
pub fn project_codex_realtime_voices(v: &Value) -> Result<CodexRealtimeVoicesList> {
    serde_json::from_value(v["voices"].clone()).map_err(|_| {
        Error::protocol("Codex thread/realtime/listVoices returned invalid voice lists")
    })
}
fn clean(mut v: Value, q: &QueryOptions) -> Value {
    let redactor = Redactor::from_options(&q.session());
    redactor.remember_runtime("codex", &q.env);
    redactor.value(&mut v);
    v
}
pub async fn experimental_codex_read_voice_settings(
    ins: &Installation,
    q: &CodexVoiceQueryOptions,
) -> Result<CodexVoiceSettingsReadOutcome> {
    use CodexVoiceSettingsReadOutcome as O;
    if ins.command().is_err() {
        return Ok(O::Unsupported {
            reason: Unsupported::UnsupportedInstallation,
        });
    }
    let answer = q
        .run(
            "Codex read voice settings",
            15,
            request(ins, q, "account/voiceSettings/read", Value::Null, false),
        )
        .await?;
    Ok(match answer {
        Answer::Data(v, _) => O::Ok(project_codex_voice_settings(&clean(v, q))?),
        Answer::Missing => O::Unsupported {
            reason: Unsupported::EndpointUnavailable,
        },
        Answer::Auth => O::ReauthRequired {
            reason: Reauth::NotAuthenticated,
        },
        Answer::Mode => O::Unsupported {
            reason: Unsupported::UnsupportedAuthMode,
        },
    })
}
pub async fn experimental_codex_write_voice_settings(
    ins: &Installation,
    o: &CodexWriteVoiceSettingsOptions,
) -> Result<CodexVoiceSettingsWriteOutcome> {
    use CodexVoiceSettingsWriteOutcome as O;
    if o.voice.trim().is_empty() {
        return Err(Error::invalid("voice must not be empty"));
    }
    if ins.command().is_err() {
        return Ok(O::Unsupported {
            reason: Unsupported::UnsupportedInstallation,
        });
    }
    let q = &o.query;
    let answer = q
        .run(
            "Codex write voice settings",
            15,
            request(
                ins,
                q,
                "account/voiceSettings/write",
                json!({"voice":o.voice}),
                false,
            ),
        )
        .await?;
    Ok(match answer {
        Answer::Data(..) => O::Ok,
        Answer::Missing => O::Unsupported {
            reason: Unsupported::EndpointUnavailable,
        },
        Answer::Auth => O::ReauthRequired {
            reason: Reauth::NotAuthenticated,
        },
        Answer::Mode => O::Unsupported {
            reason: Unsupported::UnsupportedAuthMode,
        },
    })
}
pub async fn experimental_codex_list_realtime_voices(
    ins: &Installation,
    q: &CodexVoiceQueryOptions,
) -> Result<CodexRealtimeVoicesListOutcome> {
    use CodexRealtimeVoicesListOutcome as O;
    if ins.command().is_err() {
        return Ok(O::Unsupported {
            reason: Unsupported::UnsupportedInstallation,
        });
    }
    q.run("Codex realtime voices", 15, async {
        let w = discovery::codex_client(ins, &q.session(), "oar").await?;
        let response = w.call("thread/realtime/listVoices", json!({})).await;
        w.close().await?;
        match response {
            Ok(data) => Ok(O::Ok {
                voices: project_codex_realtime_voices(&clean(data, q))?,
            }),
            Err(e)
                if !e.native.is_null()
                    && (e.native["code"] == -32601
                        || e.message.to_lowercase().contains("method not found")
                        || e.message.contains("unknown variant")
                            && e.message.contains("thread/realtime/listVoices")) =>
            {
                Ok(O::Unsupported {
                    reason: Unsupported::EndpointUnavailable,
                })
            }
            Err(_) => Err(Error::protocol("Failed to list Codex realtime voices")),
        }
    })
    .await
}
