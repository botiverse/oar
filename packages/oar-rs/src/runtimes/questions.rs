use super::wire::Codec;
use super::*;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
#[serde_with::skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuestionChoice {
    pub label: String,
    pub description: Option<String>,
}
#[serde_with::skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserQuestionItem {
    pub id: String,
    pub question: String,
    pub header: Option<String>,
    pub options: Option<Vec<QuestionChoice>>,
    pub multi_select: bool,
    pub allow_other: bool,
    pub secret: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserQuestionPrompt {
    pub questions: Vec<UserQuestionItem>,
}
impl UserQuestionPrompt {
    pub(crate) fn validate_answer(&self, answer: &UserQuestionAnswer) -> Result<()> {
        let UserQuestionAnswer::Answered { answers } = answer else {
            return Ok(());
        };
        // Never echo untrusted answer text or option labels in a rejection.
        let invalid = |reason| Error::unsupported("userQuestions", reason);
        for (id, given) in answers {
            let Some(item) = self.questions.iter().find(|q| q.id == *id) else {
                return Err(invalid("the request has no question with this id"));
            };
            let selected = given.selected.as_deref().unwrap_or_default();
            if !item.multi_select && selected.len() > 1 {
                return Err(invalid("the question takes only one selected option"));
            }
            let options = item.options.as_deref().unwrap_or_default();
            if selected
                .iter()
                .any(|label| !options.iter().any(|o| o.label == *label))
            {
                return Err(invalid("the question has no such option"));
            }
            if !item.allow_other
                && !options.is_empty()
                && given.text.as_ref().is_some_and(|t| !t.is_empty())
            {
                return Err(invalid("the question accepts only its own options"));
            }
        }
        Ok(())
    }
}
pub fn user_question_of(ty: &str, body: &Value) -> Option<UserQuestionPrompt> {
    let request = body.get("request").unwrap_or(body);
    let claude = ty == "can_use_tool" && request["tool_name"] == "AskUserQuestion";
    let muse = matches!(ty, "userInput/request" | "userInput/requested");
    if !claude && !muse && ty != "item/tool/requestUserInput" {
        return None;
    }
    let asked = if claude { &request["input"] } else { body };
    let mut ids = HashSet::new();
    let mut questions = vec![];
    for q in list(&asked["questions"]) {
        let question = text(q, "question").filter(|s| !s.trim().is_empty())?;
        let id = if claude {
            question.clone()
        } else {
            text(q, "id").filter(|s| !s.trim().is_empty())?
        };
        if !ids.insert(id.clone()) {
            return None;
        }
        let options: Vec<_> = list(&q["options"])
            .iter()
            .filter_map(|v| {
                Some(QuestionChoice {
                    label: text(v, "label").filter(|s| !s.trim().is_empty())?,
                    description: text(v, "description"),
                })
            })
            .collect();
        questions.push(UserQuestionItem {
            id,
            question,
            header: text(q, "header"),
            allow_other: claude || muse || options.is_empty() || q["isOther"] == true,
            multi_select: (muse && q["selection"]["mode"] == "multiple")
                || (claude && q["multiSelect"] == true),
            secret: !muse && !claude && q["isSecret"] == true,
            options: (!options.is_empty()).then_some(options),
        });
    }
    (!questions.is_empty()).then_some(UserQuestionPrompt { questions })
}
pub(super) struct Question {
    pub native_id: Value,
    pub prompt: UserQuestionPrompt,
    pub input: Value,
    pub item_id: Option<String>,
    pub at: RecordAt,
}

impl Question {
    pub fn new(native_id: Value, prompt: UserQuestionPrompt, data: &Value) -> Self {
        Self {
            native_id,
            prompt,
            input: data["input"].clone(),
            item_id: text(data, "itemId"),
            at: RecordAt::default(),
        }
    }
}

pub(super) fn reply(
    codec: Codec,
    question: &Question,
    answer: &UserQuestionAnswer,
    redactor: &Redactor,
) -> (Value, Value) {
    let mut actual = json!({});
    let mut recorded = json!({});
    let answers = match answer {
        UserQuestionAnswer::Answered { answers } => answers,
        UserQuestionAnswer::Declined { reason } => {
            let response = if codec == Codec::Stream {
                let message = reason.as_deref().unwrap_or("The user declined to answer.");
                json!({"subtype":"success","response":{"behavior":"deny","message":message}})
            } else {
                json!({"result":{"answers":{}}})
            };
            return (response.clone(), response);
        }
    };
    for (id, given) in answers {
        let secret = question
            .prompt
            .questions
            .iter()
            .any(|q| q.id == *id && q.secret);
        let mut words = given.selected.clone().unwrap_or_default();
        // Option labels are public in the prompt. Scrub the selected values
        // in this reply and its tool echo, without hiding later uses of "Yes".
        if let Some(text) = &given.text
            && !text.is_empty()
        {
            if secret {
                redactor.add(text)
            }
            words.push(if codec == Codec::Codex {
                format!("user_note: {text}")
            } else {
                text.clone()
            })
        }
        if codec == Codec::Stream {
            if !words.is_empty() {
                actual[id] = words.join(", ").into();
            }
        } else {
            actual[id] = json!({"answers":words});
            recorded[id] = if secret {
                json!({"answers":vec!["[redacted]";words.len()]})
            } else {
                actual[id].clone()
            };
        }
    }
    if codec == Codec::Stream {
        let mut input = question.input.clone();
        input["answers"] = actual;
        let r = json!({"subtype":"success","response":{"behavior":"allow","updatedInput":input}});
        return (r.clone(), r);
    }
    (
        json!({"result":{"answers":actual}}),
        json!({"result":{"answers":recorded}}),
    )
}

/// The app-server re-emits a serialized function result after a host answer.
/// Redact by call and question identity before this nested JSON reaches the
/// general record redactor (escaped text alone is not a reliable match).
#[derive(Default)]
pub(super) struct SecretOutputs(std::collections::HashMap<String, HashSet<String>>);
impl SecretOutputs {
    pub fn remember(&mut self, question: &Question, answer: &UserQuestionAnswer) {
        if !matches!(answer, UserQuestionAnswer::Answered { .. }) {
            return;
        }
        let Some(call) = question.item_id.as_ref().filter(|id| !id.is_empty()) else {
            return;
        };
        let ids = question
            .prompt
            .questions
            .iter()
            .filter(|q| q.secret)
            .map(|q| q.id.clone())
            .collect::<HashSet<_>>();
        if !ids.is_empty() {
            self.0.insert(call.clone(), ids);
        }
    }
    pub fn scrub(&mut self, p: &mut Value) {
        let item = &p["item"];
        if item["type"] != "function_call_output" {
            return;
        }
        let Some(call) = item["call_id"].as_str() else {
            return;
        };
        let Some(ids) = self.0.remove(call) else {
            return;
        };
        fn scrub_text(raw: &str, ids: &HashSet<String>) -> Option<String> {
            let mut parsed: Value = serde_json::from_str(raw).ok()?;
            let answers = parsed.get_mut("answers")?.as_object_mut()?;
            for (id, entry) in answers.iter_mut() {
                if ids.contains(id) {
                    let n = entry["answers"].as_array().map_or(1, Vec::len);
                    *entry = json!({"answers":vec!["[redacted]";n]})
                }
            }
            Some(json!({"answers":answers}).to_string())
        }
        let out = &mut p["item"]["output"];
        let rewrite = |text: &str| {
            Value::String(scrub_text(text, &ids).unwrap_or_else(|| "[redacted]".into()))
        };
        match out {
            Value::String(s) => *out = rewrite(s),
            Value::Array(parts) if parts.iter().all(|part| part["text"].is_string()) => {
                for part in parts {
                    part["text"] = rewrite(part["text"].as_str().unwrap())
                }
            }
            _ => *out = json!("[redacted]"),
        }
    }
}
