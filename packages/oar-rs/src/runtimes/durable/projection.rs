use super::*;
use indexmap::IndexSet;

pub(super) fn live(v: &Value) -> &Value {
    &v["docs"]["pi.live"]
}
pub(super) fn agent(v: &Value) -> &Value {
    &v["docs"]["pi.agent"]
}
pub(super) fn inputs(v: &Value) -> Vec<u64> {
    list(&live(v)["run"]["inputs"])
        .iter()
        .filter_map(Value::as_u64)
        .collect()
}
pub(super) fn inbox(v: &Value) -> IndexSet<u64> {
    list(&v["docs"]["pi.inbox"]["items"])
        .iter()
        .filter(|i| i["mode"] != "write")
        .filter_map(|i| i["id"].as_u64().filter(|id| *id > 0))
        .collect()
}
pub fn submission_outcome(records: &[Value]) -> Option<TurnOutcome> {
    if let Some(r) = records.iter().find(|r| r["status"] == "unanswered") {
        return Some(if r["reason"] == "aborted" {
            TurnOutcome::Aborted
        } else {
            failure(first_string(r, &["detail", "reason"]).unwrap_or_else(|| "unanswered".into()))
        });
    }
    (!records.is_empty() && records.iter().all(|r| r["status"] == "done"))
        .then(TurnOutcome::completed)
}
fn usage(v: &Value) -> TokenTotals {
    let u = &v["docs"]["pi.usage"];
    let mut total = TokenTotals {
        cache_read: Some(0),
        cache_write: Some(0),
        ..Default::default()
    };
    if !u["models"].is_object() || !u["tools"].is_object() {
        return total;
    }
    for ledger in [&u["models"], &u["tools"]] {
        for item in ledger.as_object().into_iter().flat_map(|m| m.values()) {
            let get = |field: &str| item[field].as_i64().unwrap_or(0);
            let read = get("cacheRead");
            let write = get("cacheWrite");
            total = total
                + TokenTotals {
                    input: get("input").saturating_add(read).saturating_add(write),
                    output: get("output"),
                    cache_read: Some(read),
                    cache_write: Some(write),
                    reasoning: item["reasoning"].as_i64(),
                };
        }
    }
    total
}
pub fn appended_entries<'a>(previous: &Value, call: &'a Value) -> Vec<&'a Value> {
    let entries: Vec<_> = list(&call["ops"])
        .iter()
        .filter(|op| op[0] == "p" && op[1] == json!(["entries"]))
        .flat_map(|op| list(&op[4]))
        .filter(|e| e["id"].is_u64() && e["conversationId"].is_u64() && e["kind"].is_string())
        .collect();
    if !entries.is_empty() {
        return entries;
    }
    let last = list(&previous["entries"])
        .last()
        .and_then(|e| e["id"].as_u64())
        .or_else(|| previous["before"].as_u64())
        .unwrap_or(0);
    list(&call["value"]["entries"])
        .iter()
        .filter(|e| e["id"].as_u64().is_some_and(|n| n > last))
        .collect()
}
pub fn run_ended(previous: &Value, call: &Value) -> bool {
    let before = &live(previous)["run"];
    let now = live(&call["value"]);
    let after = &now["run"];
    if before.is_null() {
        return false;
    }
    if after.is_null() {
        return true;
    }
    let mut replaced = call["retired"] == true;
    for op in list(&call["ops"]) {
        let path = &op[1];
        if op[0] == "d" && *path == json!(["docs", "pi.live", "run"]) {
            return true;
        }
        replaced |= op[0] == "r"
            || op[0] == "s"
                && [
                    json!(["docs"]),
                    json!(["docs", "pi.live"]),
                    json!(["docs", "pi.live", "run"]),
                ]
                .contains(path)
    }
    if !replaced || before["taskId"] == after["taskId"] {
        return false;
    }
    let a = list(&before["inputs"]);
    let b = list(&after["inputs"]);
    (!before["first"].is_null() && !after["first"].is_null() && before["first"] != after["first"])
        || (!a.is_empty() && !b.is_empty() && !a.iter().any(|id| b.contains(id)))
        || (!before["afterRun"].is_null() && after["afterRun"].is_null())
        || now["runFailure"]["taskId"] == before["taskId"]
}
#[derive(Default)]
struct Message(HashMap<usize, (String, String)>);
impl Message {
    fn read(&mut self, m: &Value, events: &mut Vec<E>) {
        for (idx, part) in list(&m["content"]).iter().enumerate() {
            let ty = key(part, "type");
            if !matches!(ty, "text" | "thinking") {
                continue;
            }
            let text = key(part, ty);
            let before = self.0.insert(idx, (ty.into(), text.into()));
            let prior = before
                .as_ref()
                .filter(|(kind, _)| kind == ty)
                .map_or("", |(_, s)| s);
            let suffix = text.strip_prefix(prior).unwrap_or("");
            if !suffix.is_empty() || ty == "thinking" && before.is_none() {
                events.push(if ty == "thinking" {
                    reasoning(Some(suffix.into()), None)
                } else {
                    E::TextDelta {
                        text: suffix.into(),
                        message_id: None,
                        phase: None,
                    }
                })
            }
        }
    }
}
fn slots(v: &Value) -> impl Iterator<Item = &Value> {
    let l = live(v);
    list(&l["tools"]).iter().chain(list(&l["nestedTools"]))
}
fn tool_end(slot: &Value, result: Option<&Value>, summary: Option<&Value>) -> Option<E> {
    let content = result.and_then(|v| tool_content(&v["content"]));
    let result = result.or(summary).map(|v| {
        if v["isError"] == true {
            ToolResult::Failed
        } else {
            ToolResult::Ok
        }
    });
    Some(E::ToolCallEnded {
        call_id: text(slot, "callId")?,
        content,
        result,
        exit_code: None,
        file_changes: None,
        output: None,
    })
}
fn same(a: &Value, b: &Value) -> bool {
    a["callId"] == b["callId"] && a["taskId"] == b["taskId"]
}
fn removed_tools(previous: &Value, v: &Value, entries: &[&Value], events: &mut Vec<E>) {
    for slot in slots(previous) {
        if slot["status"] == "done" || slots(v).any(|s| same(s, slot)) {
            continue;
        }
        let result = entries
            .iter()
            .filter(|e| {
                slot["taskId"].is_null()
                    || e["byTaskId"].is_null()
                    || e["byTaskId"] == slot["taskId"]
            })
            .flat_map(|e| list(&e["model"]))
            .find(|m| m["role"] == "toolResult" && m["toolCallId"] == slot["callId"]);
        if slot["status"] == "pending" && result.is_none() {
            continue;
        }
        events.extend(tool_end(slot, result, None))
    }
}
fn tool_updates(
    previous: &Value,
    v: &Value,
    entries: &[&Value],
    initial: bool,
    events: &mut Vec<E>,
) {
    for slot in slots(v) {
        let Some(id) = text(slot, "callId") else {
            continue;
        };
        let status = key(slot, "status");
        if status == "pending" || initial && status == "done" {
            continue;
        }
        let prior = slots(previous)
            .find(|s| !initial && same(s, slot))
            .unwrap_or(&Value::Null);
        if prior.is_null() || prior["status"] == "pending" {
            let args = slot.get("arguments").or_else(|| {
                list(&v["entries"])
                    .iter()
                    .flat_map(|e| list(&e["model"]))
                    .filter(|m| m["role"] == "assistant")
                    .flat_map(|m| list(&m["content"]))
                    .find(|c| c["type"] == "toolCall" && c["id"] == id)?
                    .get("arguments")
            });
            events.push(E::tool_start(
                id.clone(),
                key(slot, "name"),
                args.map(Value::to_string),
            ))
        }
        if status == "running" && slot["output"] != prior["output"] {
            events.push(E::ToolCallProgress {
                call_id: id,
                output: text(slot, "output"),
                output_delta: None,
            });
        }
        if status == "done" && prior["status"] != "done" {
            let result = entries
                .iter()
                .copied()
                .chain(list(&v["entries"]))
                .find(|e| e["id"] == slot["entry"])
                .and_then(|e| list(&e["model"]).iter().find(|m| m["role"] == "toolResult"));
            events.extend(tool_end(slot, result, slot.get("summary")));
        }
    }
}
pub struct DurableProjection {
    pub view: Value,
    baseline: TokenTotals,
    message: Message,
    pub run_inputs: IndexSet<u64>,
}
impl DurableProjection {
    pub fn new(view: Value) -> (Self, FrameBody) {
        let run_inputs = inputs(&view).into_iter().collect();
        let mut p = Self {
            baseline: usage(&view),
            view: view.clone(),
            message: Message::default(),
            run_inputs,
        };
        let f = p.project(
            json!({"value":view,"ops":[],"retired":false}),
            &[],
            true,
            None,
            vec![],
        );
        (p, f)
    }
    pub fn fold(
        &mut self,
        call: Value,
        receipts: &[Value],
        outcome: Option<TurnOutcome>,
        dropped: Vec<E>,
    ) -> FrameBody {
        self.project(call, receipts, false, outcome, dropped)
    }
    fn project(
        &mut self,
        call: Value,
        receipts: &[Value],
        initial: bool,
        outcome: Option<TurnOutcome>,
        dropped: Vec<E>,
    ) -> FrameBody {
        let v = &call["value"];
        let previous = &self.view;
        let mut ev = vec![];
        let a = agent(v);
        let prior = agent(previous);
        if !a["model"].is_null()
            && (initial || a["model"] != prior["model"])
            && let Some(model) = model_id(a)
        {
            ev.push(E::Model { model })
        }
        if initial && !a["thinkingLevel"].is_null()
            || !initial && a["thinkingLevel"] != prior["thinkingLevel"]
        {
            ev.push(E::Effort {
                effort: text(a, "thinkingLevel"),
            })
        }
        let current = usage(v);
        if initial || current != usage(previous) {
            ev.push(E::Usage {
                usage: UsageReport {
                    tokens: Some(current - self.baseline),
                    ..Default::default()
                },
            })
        }
        let before = live(previous);
        let l = live(v);
        let entries = if initial {
            vec![]
        } else {
            appended_entries(previous, &call)
        };
        for entry in &entries {
            for msg in list(&entry["model"]) {
                match key(msg, "role") {
                    "assistant" => {
                        let mut message = if entry["byTaskId"] == before["run"]["taskId"] {
                            std::mem::take(&mut self.message)
                        } else {
                            Message::default()
                        };
                        message.read(msg, &mut ev);
                    }
                    "user" => {
                        let input_id = receipts
                            .iter()
                            .find(|r| r["entry"] == entry["id"])
                            .and_then(|r| text(r, "requestId"));
                        ev.push(E::UserMessage {
                            input: read_text(&msg["content"]),
                            native_message_id: Some(identifier(&entry["id"])),
                            input_id,
                            turn_id: None,
                            evidence: InputEvidence::Conversation,
                        });
                    }
                    _ => {}
                }
            }
        }
        if !initial {
            removed_tools(previous, v, &entries, &mut ev)
        }
        ev.extend(dropped);
        if let Some(outcome) = outcome {
            ev.push(E::TurnEnded {
                outcome,
                input_id: None,
                input_ids: None,
                fork_anchor: None,
            })
        }
        let new_run = l["run"].is_object()
            && (initial || before["run"].is_null() || run_ended(previous, &call));
        if new_run {
            ev.push(E::TurnActive { input_id: None })
        }
        let gen_now = &l["generation"];
        if gen_now["message"].is_null()
            || before["run"]["taskId"] != l["run"]["taskId"]
            || before["generation"]["attempt"] != gen_now["attempt"]
        {
            self.message = Message::default()
        }
        self.message.read(&gen_now["message"], &mut ev);
        tool_updates(previous, v, &entries, initial, &mut ev);
        for item in list(&l["compactions"]) {
            if item["blocking"] == true
                && (initial
                    || !list(&before["compactions"])
                        .iter()
                        .any(|i| i["taskId"] == item["taskId"]))
            {
                ev.push(E::CompactionStarted {
                    compaction_id: None,
                    trigger: text(item, "trigger"),
                })
            }
        }
        if gen_now["retry"].is_object()
            && (initial || gen_now["retry"]["at"] != before["generation"]["retry"]["at"])
        {
            ev.push(E::Retry {
                attempt: gen_now["attempt"].as_u64().unwrap_or(0),
                reason: text(&gen_now["retry"], "error"),
                max_attempts: None,
                delay_ms: None,
            })
        }
        if new_run || l["run"].is_null() {
            self.run_inputs.clear()
        }
        self.run_inputs.extend(inputs(v));
        let native = if initial {
            v.clone()
        } else {
            json!({"ops":call["ops"],"retired":call["retired"]})
        };
        self.view = v.clone();
        FrameBody::new(
            if initial {
                "snapshot"
            } else {
                "pi-durable/view"
            },
            native,
            ev,
        )
    }
}
