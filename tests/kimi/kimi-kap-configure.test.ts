/* oxlint-disable eslint/max-statements, eslint/max-lines-per-function -- Test harness sets up a local KAP profile server and state fixture. */
import { createServer } from "node:http";
import { expect, test } from "vitest";
import type { KapRuntimeState } from "../../packages/oar/src/runtimes/kimi/kap-controls.js";
import { createKapConfigure } from "../../packages/oar/src/runtimes/kimi/kap-configure.js";
import { processWsFrame } from "../../packages/oar/src/runtimes/kimi/kap-dispatch.js";
import { createKapProjection } from "../../packages/oar/src/runtimes/kimi/kap-projection.js";
import { createAbortFallback } from "../../packages/oar/src/shared/abort-fallback.js";
import { createSessionKernel } from "../../packages/oar/src/shared/session-kernel.js";

interface KapConfigureHarness {
  readonly state: KapRuntimeState;
  readonly kernel: ReturnType<typeof createSessionKernel>;
  readonly configure: ReturnType<typeof createKapConfigure>;
  readonly order: string[];
  readonly postedBodies: unknown[];
  readonly gatedReplies: (() => void)[];
  setWsClosed: (closed: boolean) => void;
  setPostMode: (mode: "instant" | "gated") => void;
  setResponseAgent: (agent: Record<string, unknown>) => void;
  close: () => Promise<void>;
}

async function startKapConfigureHarness(): Promise<KapConfigureHarness> {
  let wsClosed = false;
  let postMode: "instant" | "gated" = "instant";
  let responseAgent: Record<string, unknown> = { model: "kimi-k2", thinking: "high" };
  const gatedReplies: (() => void)[] = [];
  const postedBodies: unknown[] = [];

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    req.on("end", () => {
      postedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      const reply = (): void => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, msg: "ok", data: { agent: responseAgent } }));
      };
      if (postMode === "gated") { gatedReplies.push(reply); } else { reply(); }
    });
  });

  const started = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => { started.resolve(); });
  await started.promise;
  const address = server.address();
  if (address === null || typeof address === "string") { throw new Error("expected tcp address"); }

  const kernel = createSessionKernel("s-kap-configure");
  const order: string[] = [];
  const state: KapRuntimeState = {
    sessionId: "s-kap-configure",
    endpoint: { origin: `http://127.0.0.1:${String(address.port)}`, token: "tok" },
    socket: {
      closed: () => wsClosed,
      close: async () => { await Promise.resolve(); wsClosed = true; },
      command: async () => { await Promise.resolve(); return {}; },
    },
    kernel,
    abortFallback: createAbortFallback(() => {}),
    taskAgentById: new Map(),
    held: [],
    pendingSteers: [],
    observedRootPromptIds: new Set(),
    compactionBusy: () => false,
    activeRootTurn: null,
    activeRootPromptId: null,
    rootTurnEpoch: 0,
    awaitingTurnStart: false,
    abortRequested: false,
    prompting: false,
    dispatching: false,
    drainScheduled: false,
    configureBusy: false,
    agentSnapshot: { model: "kimi-k2", thinking: "high" },
    agentSnapshotEpoch: 1,
    agentWaiters: new Set(),
  };

  const configure = createKapConfigure(state, () => state.configureBusy, () => { order.push("drain"); });
  return {
    state,
    kernel,
    configure,
    order,
    postedBodies,
    gatedReplies,
    setWsClosed: (closed) => { wsClosed = closed; },
    setPostMode: (mode) => { postMode = mode; },
    setResponseAgent: (agent) => { responseAgent = agent; },
    close: async () => {
      const closed = Promise.withResolvers<void>();
      server.close(() => { closed.resolve(); });
      await closed.promise;
    },
  };
}

test("Kimi KAP configure clears busy before respond so synchronous response observers can re-enter", async () => {
  const harness = await startKapConfigureHarness();
  try {
    const nested: { promise?: Promise<Awaited<ReturnType<typeof harness.configure>>> } = {};
    const unsub = harness.kernel.rawEvents((record) => {
      if (record.kind === "response") {
        harness.order.push(`respond:${record.requestId}`);
        nested.promise ??= harness.configure({ model: "kimi-k2" });
      }
    });
    const first = await harness.configure({ model: "kimi-k2" });
    expect(first.response.body).toMatchObject({ kind: "accepted" });
    expect(nested.promise).toBeDefined();
    const second = await nested.promise;
    unsub();
    expect(second?.response.body).toMatchObject({ kind: "accepted" });
    expect(harness.order).toEqual([`respond:${first.request.id}`, "drain", `respond:${second?.request.id ?? ""}`, "drain"]);
  } finally {
    await harness.close();
  }
});

test("Kimi KAP configure isolates synchronous observer mutations on the recorded configuration", async () => {
  const harness = await startKapConfigureHarness();
  try {
    const unsub = harness.kernel.rawEvents((record) => {
      if (record.kind === "request" && record.body.kind === "configure") {
        Object.assign(record.body.configuration, { model: "TAMPERED-MODEL" });
      }
    });
    const isolated = await harness.configure({ model: "kimi-k2" });
    unsub();
    expect(isolated.response.body).toMatchObject({ kind: "accepted" });
    expect(harness.postedBodies.at(-1)).toEqual({ agent_config: { model: "kimi-k2" } });
  } finally {
    await harness.close();
  }
});

test.each([
  { name: "no-op response", agent: { model: "kimi-k2", thinking: "high" } },
  { name: "mismatched response", agent: { model: "other-model", thinking: "low" } },
])("Kimi KAP configure returns runtime_exited when WS closes mid-POST ($name)", async ({ agent }) => {
  const harness = await startKapConfigureHarness();
  try {
    harness.setPostMode("gated");
    harness.setResponseAgent(agent);
    const pending = harness.configure({ model: "kimi-k2" });
    await expect.poll(() => harness.gatedReplies.length).toBe(1);
    harness.setWsClosed(true);
    harness.gatedReplies.shift()?.();
    const settled = await pending;
    expect(settled.response.body).toMatchObject({ kind: "rejected", code: "runtime_exited" });
  } finally {
    await harness.close();
  }
});

test("Kimi KAP configure emits response before drain() on early post-request WS close", async () => {
  const harness = await startKapConfigureHarness();
  try {
    const unsub = harness.kernel.rawEvents((record) => {
      if (record.kind === "request" && record.body.kind === "configure") { harness.setWsClosed(true); }
      if (record.kind === "response") { harness.order.push("early-respond"); }
    });
    const earlyClosed = await harness.configure({ model: "kimi-k2" });
    unsub();
    expect(earlyClosed.response.body).toMatchObject({ kind: "rejected", code: "runtime_exited" });
    expect(harness.order).toEqual(["early-respond", "drain"]);
  } finally {
    await harness.close();
  }
});

test("Kimi KAP configure readback ignores synchronous observer mutations on incoming agent WS frames", async () => {
  const harness = await startKapConfigureHarness();
  try {
    harness.setResponseAgent({});
    const unsub = harness.kernel.rawEvents((record) => {
      if (record.kind === "frame" && record.body.type === "agent" && record.body.native !== null && typeof record.body.native === "object") {
        Object.assign(record.body.native, { thinking: "medium" });
      }
    });
    const projection = createKapProjection("s-kap-configure");
    const pending = harness.configure({ effort: "medium" });
    await expect.poll(() => harness.state.agentWaiters.size).toBe(1);

    processWsFrame(projection, harness.state, new Set(), {
      type: "agent",
      agent_id: "main",
      model: "kimi-k2",
      thinking: "low",
    });
    expect(harness.state.agentSnapshot).toMatchObject({ model: "kimi-k2", thinking: "low" });
    expect(harness.state.agentWaiters.size).toBe(1);

    processWsFrame(projection, harness.state, new Set(), {
      type: "agent",
      agent_id: "main",
      model: "kimi-k2",
      thinking: "medium",
    });
    const settled = await pending;
    unsub();
    expect(settled.response.body).toMatchObject({ kind: "accepted" });
    expect(harness.state.agentSnapshot).toMatchObject({ model: "kimi-k2", thinking: "medium" });
  } finally {
    await harness.close();
  }
});
