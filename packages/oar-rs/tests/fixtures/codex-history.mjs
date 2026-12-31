// Single-use, read-only app-server for native history queries.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.env.HISTORY_MODE;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  appendFileSync("wire.jsonl", JSON.stringify({ method, params }) + "\n");
  const send = reply => process.stdout.write(JSON.stringify({ id, ...reply }) + "\n");
  const refuse = (code, message) => send({ error: { code, message } });
  if (method === "initialize") {
    if (mode === "blocked") continue;
    if (mode === "failed-init") refuse(-32601, "method not found");
    else send({ result: {} });
    continue;
  }
  if (method === "initialized") continue;
  if (mode === "missing") refuse(-32601, "unavailable");
  else if (mode === "old") refuse(-32600, "unknown variant `" + method + "`");
  else if (mode === "refused") refuse(-32600, "native refusal " + process.env.OPENAI_API_KEY);
  else if (mode === "exit") {
    process.stderr.write("method not found\n");
    process.exit(7);
  } else {
    const result = JSON.parse(process.env.HISTORY_RESULT);
    send({ result });
  }
}
