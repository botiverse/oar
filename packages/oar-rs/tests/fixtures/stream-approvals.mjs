// Isolated stream-json peer. Send a batch before waiting for host responses,
// including withdrawals and child messages in the same stdout write.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const plan = JSON.parse(process.env.SCENARIO);
const log = value => appendFileSync("wire.jsonl", JSON.stringify(value) + "\n");
const send = (...batch) => process.stdout.write(batch.map(m => JSON.stringify(m) + "\n").join(""));
const result = {type: "result", subtype: "success", result: "done"};
const sessionId = process.argv.find(a => a.startsWith("--session-id="))?.slice("--session-id=".length);
const init = process.argv.includes("--channel=SDK") ? {session_id: sessionId} : {};
let replies = 0;
log({args: process.argv.slice(2)});
for await (const line of createInterface({input: process.stdin})) {
  const msg = JSON.parse(line);
  log(msg);
  if (msg.type === "control_request") {
    send({type:"control_response", response:{subtype:"success", request_id:msg.request_id, response:init}});
  } else if (msg.type === "user") {
    send(...plan.batch, {type:"fixture_flushed"});
    if (plan.exit) {
      // readline keeps stdin alive even after the async iterator breaks.
      // Flush the final request before simulating an unexpected exit.
      process.stdout.write("", () => process.exit(2));
    }
    if (plan.replies === 0) send(result);
  } else if (msg.type === "control_response" && ++replies === plan.replies) {
    send(...(plan.after ?? []), result);
  }
}
