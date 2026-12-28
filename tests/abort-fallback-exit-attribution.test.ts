import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { bottegaSession } from "../packages/oar/src/runtimes/bottega/session.js";
import { createKapControls, type KapRuntimeState } from "../packages/oar/src/runtimes/kimi/kap-controls.js";
import { createAbortFallback } from "../packages/oar/src/shared/abort-fallback.js";
import { createSessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import { writeFakeNodeBin } from "./fixtures/fake-node-bin.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeBottegaBin(dir: string, exitOnMethod: "cancel" | "prompt" | "steer"): string {
  return writeFakeNodeBin(dir, `fake-bottega-${exitOnMethod}`, [
    "import readline from 'node:readline';",
    String.raw`process.stdout.write(JSON.stringify({ type: 'ready', protocol: 1, version: '0.1.0' }) + '\n');`,
    "const rl = readline.createInterface({ input: process.stdin });",
    "rl.on('line', (line) => {",
    "  const msg = JSON.parse(line);",
    "  if (msg.method === 'open') {",
    String.raw`    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, result: { sessionId: 'bot-1', provider: 'p', model: 'm' } }) + '\n');`,
    "    return;",
    "  }",
    `  if (msg.method === ${JSON.stringify(exitOnMethod)}) { process.exit(1); }`,
    "  if (msg.method === 'prompt') {",
    String.raw`    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, result: {} }) + '\n');`,
    String.raw`    process.stdout.write(JSON.stringify({ type: 'turn_started' }) + '\n');`,
    "  }",
    "});",
  ].join("\n"));
}

async function startKapServer(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => { listening.resolve(); });
  await listening.promise;
  const address = server.address();
  if (address === null || typeof address === "string") { throw new Error("unexpected server address"); }
  return `http://127.0.0.1:${String(address.port)}`;
}

function makeKapState(origin: string, socket: KapRuntimeState["socket"]): KapRuntimeState {
  const kernel = createSessionKernel("kimi-s1");
  return {
    sessionId: "kimi-s1",
    endpoint: { origin, token: "tok" },
    socket,
    kernel,
    abortFallback: createAbortFallback(() => {}, 5000),
    taskAgentById: new Map(),
    held: [],
    pendingSteers: [],
    observedRootPromptIds: new Set(),
    compactionBusy: () => false,
    activeRootTurn: "turn-1",
    activeRootPromptId: "p-1",
    rootTurnEpoch: 1,
    awaitingTurnStart: false,
    abortRequested: false,
    prompting: false,
    dispatching: false,
    drainScheduled: false,
    configureBusy: false,
    agentSnapshot: null,
    agentSnapshotEpoch: 0,
    agentWaiters: new Set(),
  };
}

function makeFakeKapSocket(isClosed: () => boolean, onCommand: () => never): KapRuntimeState["socket"] {
  return {
    closed: isClosed,
    close: async () => { await Promise.resolve(); },
    command: async () => { await Promise.resolve(); return onCommand(); },
  };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => {
    const closed = Promise.withResolvers<void>();
    server.close(() => { closed.resolve(); });
    await closed.promise;
  }));
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bottegaSession reports runtime_exited when child exits during cancel and settles later controls/dispose", async () => {
  const dir = makeTempDir("oar-bottega-cancel-exit-");
  const command = makeFakeBottegaBin(dir, "cancel");
  const session = await bottegaSession({ kind: "available", via: "executable", command }, { cwd: dir });
  await session.prompt("hello");
  const aborted = await session.abort();
  const after = await session.prompt("after");
  await session.dispose();
  expect(aborted.response.body).toMatchObject({ kind: "rejected", code: "runtime_exited" });
  expect(after.response.body).toMatchObject({ kind: "rejected", code: "runtime_exited" });
  expect(session.records().some((record) => record.kind === "response" && record.body.kind === "exited")).toBe(true);
});

test("bottegaSession reports runtime_exited when child exits during prompt or steer", async () => {
  const dir = makeTempDir("oar-bottega-input-exit-");
  const promptSession = await bottegaSession({ kind: "available", via: "executable", command: makeFakeBottegaBin(dir, "prompt") }, { cwd: dir });
  const promptResult = await promptSession.prompt("hello");
  await promptSession.dispose();
  expect(promptResult.response.body).toMatchObject({ kind: "rejected", code: "runtime_exited" });

  const steerSession = await bottegaSession({ kind: "available", via: "executable", command: makeFakeBottegaBin(dir, "steer") }, { cwd: dir });
  await steerSession.prompt("hello");
  const steerResult = await steerSession.steer?.("nudge");
  await steerSession.dispose();
  expect(steerResult?.response.body).toMatchObject({ kind: "rejected", code: "runtime_exited" });
});

test("Kimi KAP abort reports runtime_exited when child exits while :cancel is in flight", async () => {
  const origin = await startKapServer((req) => {
    setTimeout(() => { state.kernel.processExited(null, "killed by abortFallback"); req.socket.destroy(); }, 25);
  });
  const state = makeKapState(origin, makeFakeKapSocket(() => false, () => { throw new Error("ws closed"); }));
  const controls = createKapControls(state);
  const aborted = await controls.abort();
  const after = await controls.prompt("after");
  const configure = await controls.configure?.({ model: "m2" });
  expect(aborted.response.body).toMatchObject({ kind: "rejected", code: "runtime_exited" });
  expect(after.response.body).toMatchObject({ kind: "rejected", code: "runtime_exited" });
  expect(configure?.response.body).toMatchObject({ kind: "rejected", code: "runtime_exited" });
});

test("Kimi KAP keeps code error on ordinary transport failures when socket and kernel stay open", async () => {
  const origin = await startKapServer((req) => {
    setTimeout(() => { req.socket.destroy(); }, 15);
  });
  const state = makeKapState(origin, makeFakeKapSocket(() => false, () => { throw new Error("ws down"); }));
  const controls = createKapControls(state);
  const plainError = await controls.abort();
  expect(plainError.response.body).toMatchObject({ kind: "rejected", code: "error" });
});

/* oxlint-disable-next-line eslint/max-statements -- this lifecycle regression exercises multiple controls before child.onExit. */
test("Kimi KAP controls report runtime_exited when WebSocket closes before child.onExit", async () => {
  let wsClosed = false;
  const origin = await startKapServer((req) => {
    setTimeout(() => { wsClosed = true; req.socket.destroy(); }, 15);
  });
  const socket = makeFakeKapSocket(() => wsClosed, () => { wsClosed = true; throw new Error("ws dropped"); });
  const controls = createKapControls(makeKapState(origin, socket));
  const steerResult = await controls.steer?.("nudge");
  wsClosed = false;
  const stopResult = await controls.stopTask?.("task-1");
  expect(steerResult?.response.body).toMatchObject({ kind: "rejected", code: "runtime_exited" });
  expect(stopResult?.response.body).toMatchObject({ kind: "rejected", code: "runtime_exited" });

  wsClosed = false;
  const configureState = makeKapState(origin, socket);
  configureState.activeRootTurn = null;
  const configureResult = await createKapControls(configureState).configure?.({ model: "m2" });
  expect(configureResult?.response.body).toMatchObject({ kind: "rejected", code: "runtime_exited" });
});

test("Kimi KAP configure reports runtime_exited immediately if WebSocket closes while POST /profile returns 200 OK", async () => {
  let wsClosed = false;
  const origin = await startKapServer((_req, res) => {
    setTimeout(() => {
      wsClosed = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, msg: "ok", data: { session: { id: "kimi-s1", cwd: "/tmp" } } }));
    }, 10);
  });
  const socket = makeFakeKapSocket(() => wsClosed, () => { wsClosed = true; throw new Error("ws dropped"); });
  const configureState = makeKapState(origin, socket);
  configureState.activeRootTurn = null;
  const configureResult = await createKapControls(configureState).configure?.({ model: "m2" });
  expect(configureResult?.response.body).toMatchObject({ kind: "rejected", code: "runtime_exited" });
});

function listNonCommunityTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "community") { out.push(...listNonCommunityTsFiles(full)); }
    } else if (entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

/** Every non-community createAbortFallback() site mapped to its exit-attribution / abort-fallback regression test. */
const COVERED_ABORT_FALLBACK_SITES: Readonly<Record<string, string>> = {
  "runtimes/bottega/session.ts": "tests/abort-fallback-exit-attribution.test.ts",
  "runtimes/codex/session.ts": "tests/codex/codex-abort-refusal.test.ts",
  "runtimes/cursor/session.ts": "tests/cursor/cursor-abort-edge-cases.test.ts",
  "runtimes/dsh/session.ts": "tests/dsh/session.test.ts",
  "runtimes/factory/session.ts": "tests/factory/factory-abort-fallback.test.ts",
  "runtimes/kimi/kap-dispatch.ts": "tests/abort-fallback-exit-attribution.test.ts",
  "runtimes/muse/session.ts": "tests/muse/session.test.ts",
  "runtimes/pi/rpc/session.ts": "tests/pi/pi-rpc-abort-dispose.test.ts",
  "shared/stream-json/session.ts": "tests/stream-json/cancellation-observation.test.ts",
};

const ACP_ABORT_FALLBACK_SITE = {
  source: "shared/acp/session.ts",
  lifecycle: "shared/process-session.ts",
  test: "tests/process-release.test.ts",
} as const;

test("coverage guard: all 9 createAbortFallback sites plus shared ACP abortFallback are accounted for", () => {
  const srcRoot = path.resolve("packages/oar/src");
  const discovered = listNonCommunityTsFiles(srcRoot)
    .filter((file) => path.relative(srcRoot, file).replaceAll("\\", "/") !== "shared/abort-fallback.ts")
    .filter((file) => /\bcreateAbortFallback\(/u.test(readFileSync(file, "utf8")))
    .map((file) => path.relative(srcRoot, file).replaceAll("\\", "/"))
    .toSorted();

  expect(discovered).toEqual(Object.keys(COVERED_ABORT_FALLBACK_SITES).toSorted());
  for (const [site, testPath] of Object.entries(COVERED_ABORT_FALLBACK_SITES)) {
    expect(existsSync(path.resolve(testPath)), `${site} references missing test ${testPath}`).toBe(true);
  }
  expect(readFileSync(path.join(srcRoot, ACP_ABORT_FALLBACK_SITE.source), "utf8")).toContain("abortFallback(");
  expect(readFileSync(path.join(srcRoot, ACP_ABORT_FALLBACK_SITE.lifecycle), "utf8")).toContain("kernel.processExited(");
  expect(existsSync(path.resolve(ACP_ABORT_FALLBACK_SITE.test))).toBe(true);
});
