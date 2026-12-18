//! Standalone speech to text. Recording data is only sent once the selected
//! recognizer and its processing location have both been reconfirmed.
use crate::runtimes::dsh;
use crate::*;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;

pub type DictationOptions = QueryOptions;

/// DSH accepts a canonical RIFF header with one 16 kHz mono PCM16 data chunk.
fn pcm16_wav_data_bytes(wav: &[u8]) -> Option<usize> {
    let header = wav.get(..44)?;
    let data = wav.len() - 44;
    if data == 0 || !data.is_multiple_of(2) {
        return None;
    }
    let riff_len = u32::try_from(wav.len() - 8).ok()?;
    let data_len = u32::try_from(data).ok()?;
    (&header[0..4] == b"RIFF"
        && header[4..8] == riff_len.to_le_bytes()
        && &header[8..16] == b"WAVEfmt "
        && header[16..20] == 16_u32.to_le_bytes()
        && header[20..22] == 1_u16.to_le_bytes()
        && header[22..24] == 1_u16.to_le_bytes()
        && header[24..28] == 16_000_u32.to_le_bytes()
        && header[28..32] == 32_000_u32.to_le_bytes()
        && header[32..34] == 2_u16.to_le_bytes()
        && header[34..36] == 16_u16.to_le_bytes()
        && &header[36..40] == b"data"
        && header[40..44] == data_len.to_le_bytes())
    .then_some(data)
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DictationLocation {
    HostLocal,
    Cloud,
    Unknown,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DictationState {
    Ready,
    SignInRequired,
    NeedsPreparation,
    Unavailable,
    Unknown,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DictationSource {
    pub id: String,
    pub display_name: String,
    pub location: DictationLocation,
    pub state: DictationState,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum DictationCatalog {
    Unsupported {
        reason: String,
    },
    Ok {
        sources: Vec<DictationSource>,
        max_audio_bytes: u64,
        max_duration_seconds: f64,
    },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DictationCode {
    SourceChanged,
    NotReady,
    InvalidAudio,
    TranscriptionFailed,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DictationResult {
    Unsupported { reason: String },
    Unavailable { code: DictationCode },
    Ok { text: String },
}

fn catalog(v: &Value) -> Result<(DictationCatalog, HashMap<String, String>)> {
    let invalid = || Error::protocol("invalid DSH speech catalog");
    let max_audio_bytes = v["maxAudioBytes"]
        .as_u64()
        .filter(|v| *v > 0)
        .ok_or_else(invalid)?;
    let max_duration_seconds = v["maxDurationSeconds"]
        .as_f64()
        .filter(|v| *v > 0.)
        .ok_or_else(invalid)?;
    let mut phases = HashMap::new();
    let mut sources = vec![];
    for p in v["providers"].as_array().ok_or_else(invalid)? {
        let id = p["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(invalid)?
            .to_string();
        let display_name = p["name"].as_str().ok_or_else(invalid)?.to_string();
        let location = match p["location"].as_str() {
            Some("cloud") => DictationLocation::Cloud,
            Some("host-local") => DictationLocation::HostLocal,
            _ => return Err(invalid()),
        };
        let prep = &p["preparation"];
        let phase = prep["phase"].as_str().ok_or_else(invalid)?;
        if phases.insert(id.clone(), phase.to_owned()).is_some() {
            return Err(invalid());
        }
        let state = match phase {
            "ready" | "standby" | "waking" => DictationState::Ready,
            "unprepared" => DictationState::NeedsPreparation,
            "unavailable" if prep["reason"] == "sign-in-required" => DictationState::SignInRequired,
            "failed" | "cancelled" | "unavailable" => DictationState::Unavailable,
            _ => DictationState::Unknown,
        };
        sources.push(DictationSource {
            id,
            display_name,
            location,
            state,
        })
    }
    Ok((
        DictationCatalog::Ok {
            sources,
            max_audio_bytes,
            max_duration_seconds,
        },
        phases,
    ))
}
struct Audio<'a> {
    id: &'a str,
    location: DictationLocation,
    wav: &'a [u8],
}
impl Runtime {
    pub async fn dictation_sources(
        &self,
        ins: &Installation,
        o: &DictationOptions,
    ) -> Result<DictationCatalog> {
        o.run("dictation sources", 60, async {
            Ok(self.speech(ins, o, None).await?.0)
        })
        .await
    }
    pub async fn transcribe(
        &self,
        ins: &Installation,
        o: &DictationOptions,
        id: &str,
        location: DictationLocation,
        wav: &[u8],
    ) -> Result<DictationResult> {
        o.run("dictation", 60, async {
            Ok(self
                .speech(ins, o, Some(Audio { id, location, wav }))
                .await?
                .1)
        })
        .await
    }
    async fn speech(
        &self,
        ins: &Installation,
        o: &DictationOptions,
        audio: Option<Audio<'_>>,
    ) -> Result<(DictationCatalog, DictationResult)> {
        let unsupported = |s: &str| {
            Ok((
                DictationCatalog::Unsupported { reason: s.into() },
                DictationResult::Unsupported { reason: s.into() },
            ))
        };
        if self.id != "dsh" || ins.command().is_err() {
            return unsupported("requires a DSH executable");
        }
        let opts = o.session();
        if !version_at_least(Some(&dsh::version(ins, &opts).await?), "0.3.0-rc.2") {
            return unsupported("DSH dictation requires 0.3.0-rc.2 or newer");
        }
        let conn = dsh::connect(ins, &opts, true).await?;
        let raw = match conn.wire.call("dictationSources", json!({})).await {
            Ok(v) => v,
            Err(e) if e.native["code"] == "native_method_unavailable" => {
                return unsupported("DSH speech methods unavailable");
            }
            Err(_) => return Err(Error::protocol("speech catalog query failed")),
        };
        let (catalog, phases) = catalog(&raw)?;
        let mut outcome = DictationResult::Unavailable {
            code: DictationCode::SourceChanged,
        };
        if let (
            Some(Audio { id, location, wav }),
            DictationCatalog::Ok {
                sources,
                max_audio_bytes,
                max_duration_seconds,
            },
        ) = (audio, &catalog)
            && let Some(s) = sources
                .iter()
                .find(|s| s.id == id && s.location == location)
        {
            let unavailable = |code| DictationResult::Unavailable { code };
            outcome = if s.state != DictationState::Ready {
                unavailable(DictationCode::NotReady)
            } else if wav.len() as u64 > *max_audio_bytes
                || pcm16_wav_data_bytes(wav)
                    .is_none_or(|n| n as f64 > *max_duration_seconds * 32_000.)
            {
                unavailable(DictationCode::InvalidAudio)
            } else {
                let data = base64::engine::general_purpose::STANDARD.encode(wav);
                let body = json!({"providerId":id,"location":location,"phase":phases[id],"audioBase64":data});
                match conn
                    .wire
                    .request(
                        "transcribe",
                        body,
                        false,
                        None,
                        std::time::Duration::from_secs(2147483),
                    )
                    .await
                {
                    Ok(v) if v["changed"] == true => unavailable(DictationCode::SourceChanged),
                    Ok(v) if v["text"].is_string() => DictationResult::Ok {
                        text: Redactor::from_options(&opts)
                            .text(v["text"].as_str().unwrap_or_default()),
                    },
                    _ => unavailable(DictationCode::TranscriptionFailed),
                }
            }
        }
        conn.close().await?;
        Ok((catalog, outcome))
    }
}
