// Standalone app-server peer. Batch requests with resolutions and turn
// boundaries, preserving the original number/string JSON-RPC id.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const { READBACK, SCENARIO } = process.env;
const plan = JSON.parse(SCENARIO ?? "{}");
const log = msg => appendFileSync("wire.jsonl", JSON.stringify(msg) + "\n");
const send = (...batch) => process.stdout.write(batch.map(m => JSON.stringify(m) + "\n").join(""));
const complete = {method:"turn/completed", params:{threadId:"root",turn:{id:"t",status:"completed"}}};
let answers = 0;
log({args: process.argv.slice(2)});
for await (const line of createInterface({input:process.stdin})) {
  const msg = JSON.parse(line);
  log(msg);
  const {id,method,params} = msg;
  if (!method) {
    ++answers;
    send({method:"serverRequest/resolved",params:{requestId:id}});
    if (answers === plan.replies) send(complete);
  } else if (method === "initialize") {
    send({id,result:{userAgent:"codex/0.177.4 (fixture)"}});
  } else if (method.startsWith("thread/")) {
    const thread = { id: method === "thread/fork" ? "fork" : params.threadId ?? "root" };
    send({id,result:{thread, ...JSON.parse(READBACK ?? "{}")}});
  } else if (method === "turn/start") {
    const turn={id:"t"};
    send({method:"turn/started",params:{threadId:"root",turn}}, {id,result:{turn}},
      ...plan.batch, {method:"fixture/flushed",params:{}});
    if (plan.exit) process.stdout.write("", () => process.exit(9));
  } else if (method === "turn/interrupt") {
    send({id,result:{}},complete);
  } else if (id !== undefined) {
    send({id,result:{}});
  }
}
