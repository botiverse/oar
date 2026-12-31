//! OpenCode interpolates placeholders in raw JSON *before* parsing it.
//! Preserve everything except the inserted entries, including duplicate keys,
//! escapes and number lexemes. Only our new strings are interpolation-proof.
use super::{Error, Result, Value, json, list, text};
use serde_json::value::RawValue;
use std::collections::BTreeMap;

const SYSTEM: &str = "systemPrompt";
const APPEND: &str = "appendSystemPrompt";

fn invalid(option: &str) -> Error {
    Error::unsupported(option, "OPENCODE_CONFIG_CONTENT must be a JSON object")
}

fn root<'a>(source: &'a str, option: &str) -> Result<&'a str> {
    let value: &RawValue = serde_json::from_str(source).map_err(|_| invalid(option))?;
    value
        .get()
        .starts_with('{')
        .then_some(value.get())
        .ok_or_else(|| invalid(option))
}

fn members<'a>(object: &'a str, option: &str) -> Result<BTreeMap<String, &'a RawValue>> {
    // Deserializing to a map retains the last property with this decoded name.
    serde_json::from_str(object).map_err(|_| invalid(option))
}

fn literal(text: &str) -> String {
    json!(text)
        .to_string()
        .replace("{env:", "\\u007benv:")
        .replace("{file:", "\\u007bfile:")
}

fn insert(source: &str, container: &str, entry: &str) -> String {
    // Every container is a RawValue borrowed directly from source. The offset
    // selects the correct occurrence even when several objects look identical.
    let end = container.as_ptr() as usize - source.as_ptr() as usize + container.len() - 1;
    let sep = if container[1..container.len() - 1].trim().is_empty() {
        ""
    } else {
        ","
    };
    format!("{}{sep}{entry}{}", &source[..end], &source[end..])
}

fn add_prompt(source: &str, agent: &str, prompt: &str, v2: bool) -> Result<String> {
    let path = if v2 {
        ["agents", agent, "system"]
    } else {
        ["agent", agent, "prompt"]
    };
    let mut parent = root(source, SYSTEM)?;
    for (i, name) in path.iter().enumerate() {
        let map = members(parent, SYSTEM)?;
        let Some(child) = map.get(*name) else {
            let mut value = literal(prompt);
            for key in path[i + 1..].iter().rev() {
                value = format!("{{{}:{value}}}", literal(key));
            }
            return Ok(insert(
                source,
                parent,
                &format!("{}:{value}", literal(name)),
            ));
        };
        if i == path.len() - 1 || !child.get().starts_with('{') {
            return Err(Error::unsupported(
                SYSTEM,
                format!(
                    "OPENCODE_CONFIG_CONTENT already sets {}",
                    path[..=i].join(".")
                ),
            ));
        }
        parent = child.get();
    }
    Err(invalid(SYSTEM))
}

fn add_instructions(source: &str, file: &str) -> Result<String> {
    let object = root(source, APPEND)?;
    let file = literal(file);
    match members(object, APPEND)?.get("instructions") {
        None => Ok(insert(
            source,
            object,
            &format!("\"instructions\":[{file}]"),
        )),
        Some(items) if items.get().starts_with('[') => Ok(insert(source, items.get(), &file)),
        _ => Err(Error::unsupported(
            APPEND,
            "OPENCODE_CONFIG_CONTENT.instructions must be an array",
        )),
    }
}

pub(super) fn validate(source: &str, system: Option<&str>) -> Result<()> {
    root(source, if system.is_some() { SYSTEM } else { APPEND })?;
    if system == Some("") {
        return Err(Error::unsupported(
            SYSTEM,
            "OpenCode treats an empty agent prompt as its built-in prompt",
        ));
    }
    Ok(())
}

pub(super) fn overlay(
    source: &str,
    v2: bool,
    agents: &[String],
    system: Option<&str>,
    file: Option<&str>,
) -> Result<String> {
    let mut result = source.to_owned();
    if let Some(prompt) = system {
        for agent in agents {
            result = add_prompt(&result, agent, prompt, v2)?;
        }
    }
    if let Some(file) = file {
        result = add_instructions(&result, file)?;
    }
    Ok(result)
}

pub(super) fn saved_agent(export: &Value) -> Option<String> {
    if let Some(agent) = text(&export["info"], "agent") {
        return Some(agent);
    }
    let has_model = |model: &Value| model["providerID"].is_string() && model["modelID"].is_string();
    let mut last = list(&export["messages"]).iter().rev().map(|m| &m["info"]);
    if let Some(user) = last
        .clone()
        .find(|m| m["role"] == "user" && has_model(&m["model"]))
    {
        return text(user, "agent");
    }
    let answer = last.find(|m| has_model(m))?;
    text(
        answer,
        if answer["mode"].is_null() {
            "agent"
        } else {
            "mode"
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inserts_into_last_decoded_object_without_reencoding_any_existing_value() {
        let source = r#"  {"x":"\u007benv:HOME}","other":"{env:HOME}","n":98765432109876543210987,"agent":{"build":{}},"ag\u0065nt":{"plan":{}, "build":{ }},"instructions":["\u007bfile:abc}" ]} "#;
        let encoded = overlay(
            source,
            false,
            &["build".into()],
            Some("{env:HOME}"),
            Some("中文/{file:x}"),
        )
        .unwrap();
        assert_eq!(
            encoded,
            r#"  {"x":"\u007benv:HOME}","other":"{env:HOME}","n":98765432109876543210987,"agent":{"build":{}},"ag\u0065nt":{"plan":{}, "build":{ "prompt":"\u007benv:HOME}"}},"instructions":["\u007bfile:abc}" ,"中文/\u007bfile:x}"]} "#
        );
    }

    #[test]
    fn handles_nested_paths_and_rejects_conflicts_without_echoing_contents() {
        let agents = ["A{file:foo}".to_owned(), "B".to_owned()];
        let encoded = overlay("{}", true, &agents, Some(" \n{env:X}"), None).unwrap();
        assert_eq!(
            encoded,
            r#"{"agents":{"A\u007bfile:foo}":{"system":" \n\u007benv:X}"},"B":{"system":" \n\u007benv:X}"}}}"#
        );
        for conflict in [
            r#"{"agents":null}"#,
            r#"{"agents":{"B":false}}"#,
            r#"{"agents":{"B":{"system":"secret"}}}"#,
        ] {
            let error = overlay(conflict, true, &agents, Some("secret"), None).unwrap_err();
            assert!(matches!(&error, Error::UnsupportedOption{option,..} if option==SYSTEM));
            assert!(!error.to_string().contains("secret"));
        }
        for invalid in ["[]", r#"{"instructions":{},}"#, r#"{/*comment*/}"#, ""] {
            assert!(
                matches!(validate(invalid, None),Err(Error::UnsupportedOption{option,..}) if option==APPEND)
            );
        }
        assert!(
            matches!(overlay(r#"{"instructions":false}"#, false, &[], None, Some("path")),Err(Error::UnsupportedOption{option,..}) if option==APPEND)
        );
    }

    #[test]
    fn saved_user_model_determines_agent_before_assistant_or_default() {
        let mut export = json!({"messages":[{"info":{"agent":"hidden","providerID":"p","modelID":"m"}},{"info":{"role":"user","model":{"modelID":"m"},"agent":"plan"}}]});
        assert_eq!(saved_agent(&export).as_deref(), Some("hidden"));
        export["messages"][1]["info"]["model"]["providerID"] = "p".into();
        assert_eq!(saved_agent(&export).as_deref(), Some("plan"));
        export["messages"][1]["info"]["agent"] = Value::Null;
        assert_eq!(saved_agent(&export), None);
        export["info"] = json!({"agent":"build"});
        assert_eq!(saved_agent(&export).as_deref(), Some("build"));
    }
}
