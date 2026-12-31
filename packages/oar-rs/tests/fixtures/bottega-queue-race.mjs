// Bottega serve peer for held-input retry and mid-control exit tests.
import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
send({ type: "ready", protocol: 1, version: "0.3.1" });
let pendingSteer = null;
let turn = null;
let promptCallsForQueued = 0;
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === process.env.OAR_FIXTURE_EXIT_ON) {
    process.stderr.write("unrelated diagnostic\n");
    process.exit(37);
  }
  if (msg.method === "open") {
    send({ type: "response", id: msg.id, result: { sessionId: "race-1", provider: "fake", model: "m1", thinking: "medium" } });
  } else if (msg.method === "prompt") {
    if (msg.text === "queued-after-steer") { promptCallsForQueued += 1; }
    if (turn !== null || pendingSteer !== null) {
      send({ type: "response", id: msg.id, error: { code: "busy", message: "busy" } });
      continue;
    }
    send({ type: "response", id: msg.id, result: { as: "line" } });
    turn = { inputId: msg.inputId };
    send({ type: "said", id: "u-" + msg.id, step: 1, who: "user", text: msg.text, ...(msg.inputId ? { inputId: msg.inputId } : {}) });
    send({ type: "turn_started", step: 1, ...(msg.inputId ? { inputId: msg.inputId } : {}) });
    if (msg.text === "queued-after-steer") {
      send({ type: "said", id: "a-" + msg.id, step: 1, who: "agent", text: "delivered:" + String(promptCallsForQueued) });
      turn = null;
      send({ type: "turn_ended", step: 1, outcome: "completed", inputIds: msg.inputId ? [msg.inputId] : [] });
    }
  } else if (msg.method === "steer") {
    pendingSteer = { text: msg.text, inputId: msg.inputId };
    send({ type: "response", id: msg.id, result: { as: "line" } });
  } else if (msg.method === "cancel") {
    send({ type: "response", id: msg.id, result: {} });
    const endedId = turn?.inputId;
    turn = null;
    send({ type: "turn_ended", step: 1, outcome: "aborted", inputIds: endedId ? [endedId] : [] });
    // Mirror real bottega: start Turn 2 for the pre-abort steer after a short gap while busy is already true.
    setTimeout(() => {
      const steer = pendingSteer;
      pendingSteer = null;
      turn = { inputId: steer.inputId };
      send({ type: "said", id: "u-steer", step: 2, who: "user", text: steer.text, inputId: steer.inputId });
      send({ type: "turn_started", step: 2, inputId: steer.inputId });
      setTimeout(() => {
        turn = null;
        send({ type: "said", id: "a-steer", step: 2, who: "agent", text: "steer-done" });
        send({ type: "turn_ended", step: 2, outcome: "completed", inputIds: [steer.inputId] });
      }, 60);
    }, 40);
  } else if (msg.method === "dispose") {
    send({ type: "response", id: msg.id, result: {} });
    break;
  }
}
