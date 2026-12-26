// Codex WebRTC ordering, termination and voice settings over local stdio.
import { createInterface } from "node:readline";

const mode = process.env.FAKE_REALTIME_MODE;
const secret = process.env.OPENAI_API_KEY ?? "";
const threadId = "thread-rt-1";
let starts = 0;
const send = message => process.stdout.write(JSON.stringify(message) + "\n");
const notify = (type, data) => send({ method: "thread/realtime/" + type, params: { threadId, ...data } });

function start(params, ok) {
  starts += 1;
  const version = params.version ?? "v1";
  const started = id => notify("started", { realtimeSessionId: id, version });
  const answer = sdp => notify("sdp", { sdp });
  if (mode === "hang_rpc") return;
  if (mode === "early_notifications") {
    started("rt-early");
    answer("v=0\r\nanswer-early\r\n");
    return ok();
  }
  ok();
  switch (mode) {
    case "exit_mid_start": return setTimeout(() => process.exit(1), 20);
    case "start_error": return notify("error", { message: "upstream rejected " + secret });
    case "close_before_sdp":
      started("rt-drop");
      return notify("closed", { reason: "transport_closed" });
    case "empty_sdp":
      started("rt-empty");
      return answer("");
    case "sdp_before_started":
      answer("v=0\r\nanswer-reversed\r\n");
      return started("rt-rev");
    case "late_close_then_start":
      notify("closed", { reason: "requested" });
      started("rt-after-close");
      return answer("v=0\r\nanswer-after-close\r\n");
  }

  started("rt-" + starts);
  answer("v=0\r\nanswer-for:" + params.transport.sdp.slice(0, 12) + "\r\n");
  notify("transcript/delta", { role: "assistant", delta: "hi " + secret });
  notify("transcript/done", { role: "assistant", text: "hi done" });
  notify("item/started", { item: { id: "it-1" } });
  notify("item/transcript/delta", { itemId: "it-1", delta: "chunk" });
  notify("item/completed", { item: { id: "it-1" } });
  notify("futureNotice", { extra: 42 });
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const ok = (result = {}) => send({ id, result });
  const error = (code, message) => send({ id, error: { code, message } });
  switch (method) {
    case "initialize": ok({ userAgent: "codex/0.174.0" }); break;
    case "account/read":
      ok({ account: mode === "signed_out" ? null : { type: mode === "api_key_auth" ? "apiKey" : "chatgpt" },
        requiresOpenaiAuth: true });
      break;
    case "account/voiceSettings/read":
    case "account/voiceSettings/write":
    case "thread/realtime/listVoices":
      if (method === "account/voiceSettings/read" && params !== undefined) error(-32602, "expected unit");
      else if (mode === "signed_out") error(-32600, "ChatGPT authentication required for voice settings");
      else if (mode === "endpoint_unavailable") error(-32601, "method not found");
      else if (mode === "secret_error") error(-32000, "backend failed with " + secret);
      else if (method === "thread/realtime/listVoices") ok({ voices: {
        v1: ["cove","sol"], v2: ["marin","alloy"], v3: ["cove","sol","marin"], defaultV1: "cove", defaultV2: "marin" } });
      else if (method === "account/voiceSettings/write") ok();
      else ok({ selected: "glimmer", voices: [{ voice: "glimmer", name: "Sol" }, { voice: "cove", name: "Cove" }] });
      break;
    case "thread/start": ok({ thread: { id: threadId }, model: "gpt-5.4" }); break;
    case "thread/realtime/start": start(params, ok); break;
    case "thread/realtime/stop": ok(); notify("closed", { reason: "requested" }); break;
    default: ok();
  }
}
