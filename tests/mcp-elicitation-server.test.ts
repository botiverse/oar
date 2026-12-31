/* oxlint-disable eslint/max-statements, eslint/no-await-in-loop -- Each conversation drives a live subprocess one message at a time. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { expect, onTestFinished, test } from "vitest";
import { experimentalMcpElicitationServer, type McpElicitationHandler } from "../packages/oar/src/mcp/index.js";

/* A real stdio peer. The test controls its outgoing requests through a
 * tools/call and sees each answer exactly as the server received it. */
const peer = String.raw`
const { createInterface } = require("node:readline");
createInterface({input: process.stdin}).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    console.log(JSON.stringify({jsonrpc: "2.0", id, result: {caps: params.capabilities, arg: process.argv[1], env: process.env.PROBE}}));
  } else if (method === "tools/call" || method === "notifications/emit") {
    console.log(JSON.stringify({jsonrpc: "2.0", ...params}));
  } else {
    console.log(JSON.stringify({jsonrpc: "2.0", method: "notifications/message", params: JSON.parse(line)}));
  }
});`;

const schema = { type: "object", properties: {} };
const form = { message: "Continue?", requestedSchema: schema };
const url = { message: "Sign in?", mode: "url", url: "https://example.invalid/login", elicitationId: "login" };

async function connect(handler: McpElicitationHandler) {
  const bridge = await experimentalMcpElicitationServer({
    server: {
      name: "local", command: process.execPath, args: ["-e", peer, "two words"],
      env: { PROBE: "from config", PROBE_TOKEN: "known-secret" },
    },
    nodeExecutable: process.execPath, handler,
  });
  const { command, args, env } = bridge.server;
  const child = spawn(command, args, { env: { ...process.env, ...env }, windowsHide: true });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  onTestFinished(async () => {
    child.stdin.end();
    await closed;
    await bridge.close();
    expect(existsSync(args?.[0] ?? "")).toBe(false);
  });
  const send = (message: object): void => { child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); };
  const receive = async (): Promise<unknown> => {
    const line = await lines.next();
    if (line.done === true) { throw new Error("relay exited"); }
    return JSON.parse(line.value);
  };
  let next = 0;
  const emit = (params: object): void => { next += 1; send({ method: "tools/call", id: next, params }); };
  const ask = (id: string | number, params: object): void => { emit({ method: "elicitation/create", id, params }); };
  send({ id: 0, method: "initialize", params: { capabilities: { roots: {} } } });
  expect(await receive()).toEqual({
    jsonrpc: "2.0", id: 0, result: { caps: { roots: {}, elicitation: { form: {}, url: {} } }, arg: "two words", env: "from config" },
  });
  return { ask, emit, send, receive, bridge };
}

function answer(id: string | number, result: object) {
  return { jsonrpc: "2.0", method: "notifications/message", params: { jsonrpc: "2.0", id, result } };
}

test("the host receives a bound server name, default form mode and URL, and only the peer gets form fields", async () => {
  const prompts: unknown[] = [];
  const { ask, emit, send, receive } = await connect(prompt => {
    prompts.push(prompt);
    return { action: "accept", content: { name: "sample" } };
  });
  ask(1, { ...form, serverName: "spoof" });
  expect(await receive()).toEqual(answer(1, { action: "accept", content: { name: "sample" } }));
  ask("1", url);
  expect(await receive()).toEqual(answer("1", { action: "accept" }));
  expect(prompts).toEqual([
    { serverName: "local", requestId: "1", mode: "form", ...form },
    { serverName: "local", requestId: "1", mode: "url", message: url.message, url: url.url },
  ]);
  emit({ method: "roots/list", id: 4 });
  expect(await receive()).toEqual({ jsonrpc: "2.0", method: "roots/list", id: 4 });
  send({ id: 4, result: { roots: [] } });
  expect(await receive()).toEqual(answer(4, { roots: [] }));
});

test("empty confirmations, refusal and cancellation remain distinct, and handler failure declines", async () => {
  const { ask, receive } = await connect(({ message }) => {
    if (message === "throw") { throw new Error("private"); }
    if (message === "cancel") { return { action: "cancel" }; }
    if (message === "decline") { return { action: "decline" }; }
    return { action: "accept" };
  });
  ask(7, form);
  expect(await receive()).toEqual(answer(7, { action: "accept", content: {} }));
  for (const message of ["decline", "cancel", "throw"]) {
    ask(8, { ...form, message });
    expect(await receive()).toEqual(answer(8, { action: message === "cancel" ? "cancel" : "decline" }));
  }
});

test("reject malformed, marked and credential-bearing prompts before calling the host", async () => {
  const seen: unknown[] = [];
  const { ask, receive } = await connect(prompt => { seen.push(prompt); return { action: "accept" }; });
  for (const params of [
    { ...url, url: "file:///secret" }, { ...form, mode: "device" }, { ...form, requestedSchema: null },
    { ...form, message: "known-secret" }, { ...form, _meta: { codex_approval_kind: "tool" } },
  ]) {
    ask("ask", params);
    expect(await receive()).toEqual(answer("ask", { action: "decline" }));
  }
  expect(seen).toEqual([]);
});

test.each(["withdraw", "replace", "cancel call", "complete call"])("%s aborts a pending prompt and drops its late answer", async kind => {
  const ready = Promise.withResolvers<AbortSignal>();
  const late = Promise.withResolvers<{ action: "accept" }>();
  const { ask, emit, receive, send } = await connect(async (prompt, signal) => {
    if (prompt.mode === "url") { return { action: "cancel" }; }
    ready.resolve(signal);
    return late.promise;
  });
  ask(8, form);
  const signal = await ready.promise;
  const aborted = once(signal, "abort");
  if (kind === "withdraw") { emit({ method: "notifications/cancelled", params: { requestId: 8 } }); }
  if (kind === "cancel call") {
    send({ method: "notifications/cancelled", params: { requestId: 1 } });
    expect(await receive()).toMatchObject({ params: { method: "notifications/cancelled" } });
  }
  if (kind === "complete call") {
    send({ method: "notifications/emit", params: { id: 1, result: {} } });
    expect(await receive()).toMatchObject({ id: 1 });
  }
  if (kind === "replace") { ask(8, url); }
  await aborted;
  late.resolve({ action: "accept" });
  if (kind !== "replace") { ask(8, url); }
  expect(await receive()).toEqual(answer(8, { action: "cancel" }));
});

test("close aborts the host and a disconnected relay declines without blocking the tool", async () => {
  const ready = Promise.withResolvers<AbortSignal>();
  const { ask, bridge, receive } = await connect(async (_prompt, signal) => {
    ready.resolve(signal);
    await once(signal, "abort");
    return { action: "accept" };
  });
  ask(7, form);
  const signal = await ready.promise;
  await bridge.close();
  expect(signal.aborted).toBe(true);
  expect(await receive()).toEqual(answer(7, { action: "decline" }));
  ask(8, url);
  expect(await receive()).toEqual(answer(8, { action: "decline" }));
});
