/* oxlint-disable eslint/max-statements -- Contract inventory tests exercise multiple assertions in one scenario. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import type { AdapterSession, RawEvent, Session, SessionConfiguration } from "../packages/oar/src/contracts/session.js";
import { sealConfigureInput, snapshotSessionConfiguration } from "../packages/oar/src/shared/configure-request.js";
import { asRecord, parseJson } from "../packages/oar/src/shared/json.js";
import { sealSession } from "../packages/oar/src/shared/seal-session.js";
import { createSessionKernel } from "../packages/oar/src/shared/session-kernel.js";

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

/** Layer 1: all 6 non-community Session.configure request bindings that must snapshot inputs before recording. */
const COVERED_CONFIGURE_BINDINGS: readonly string[] = [
  "runtimes/codex/session.ts",
  "runtimes/kimi/kap-configure.ts",
  "runtimes/pi/rpc/session.ts",
  "runtimes/pi/session.ts",
  "shared/acp/session.ts",
  "shared/stream-json/session.ts",
];

/** Layer 2: all 8 non-community runtime paths (across 6 runtimes) mapped to their dedicated configure unit suites. */
const COVERED_CONFIGURE_PATHS: Readonly<Record<string, string>> = {
  "runtimes/antigravity/session.ts": "tests/acp/acp-antigravity-configure.test.ts",
  "runtimes/claude/session.ts": "tests/claude/claude-configure.test.ts",
  "runtimes/codex/session.ts": "tests/codex/codex-configure.test.ts",
  "runtimes/grok/session.ts": "tests/acp/acp-grok-configure.test.ts",
  "runtimes/kimi/kap-controls.ts": "tests/kimi/kimi-kap-configure.test.ts",
  "runtimes/kimi/session.ts": "tests/acp/acp-kimi-configure.test.ts",
  "runtimes/pi/rpc/session.ts": "tests/pi/pi-rpc-live-configure.test.ts",
  "runtimes/pi/session.ts": "tests/pi/pi-live-configure.test.ts",
};

async function unusedControl(): Promise<never> {
  await Promise.resolve();
  throw new Error("unused");
}

async function callUntypedConfigure(session: Session, arg: unknown): Promise<unknown> {
  const fn = session.configure?.bind(session);
  if (fn === undefined) { throw new Error("configure control missing"); }
  return await Reflect.apply(fn, session, [arg]);
}

test("Layer 1 & 2: dynamically discovered non-community Session.configure bindings and 8 runtime paths enforce snapshot isolation", () => {
  const srcRoot = path.resolve("packages/oar/src");
  const nonCommunity = listNonCommunityTsFiles(srcRoot)
    .map((file) => path.relative(srcRoot, file).replaceAll("\\", "/"));

  const discoveredBindings = nonCommunity
    .filter((rel) => {
      const source = readFileSync(path.join(srcRoot, rel), "utf8");
      return source.includes('kind: "configure"') && source.includes('.request("toRuntime"');
    })
    .toSorted();

  expect(discoveredBindings).toEqual([...COVERED_CONFIGURE_BINDINGS].toSorted());

  for (const rel of discoveredBindings) {
    const source = readFileSync(path.join(srcRoot, rel), "utf8");
    expect(source, `${rel} must isolate recorded vs wire configuration via snapshotSessionConfiguration()`).toContain("snapshotSessionConfiguration(");
    expect(source, `${rel} must record snapshot.recorded rather than the live configuration object`).toContain("configuration: snapshot.recorded");
  }

  const discoveredPaths = nonCommunity
    .filter((rel) => rel.startsWith("runtimes/"))
    .filter((rel) => {
      const source = readFileSync(path.join(srcRoot, rel), "utf8");
      return /\bliveConfigure\s*:|\bconfigureBusyReason\s*:|\bconfigure:\s*createKapConfigure\b|\bconfigure:\s*configureControl\b|\bconfigure:\s*async\s*\(configuration:\s*SessionConfiguration\)/u.test(source);
    })
    .toSorted();

  expect(discoveredPaths).toEqual(Object.keys(COVERED_CONFIGURE_PATHS).toSorted());

  for (const [runtimeFile, testPath] of Object.entries(COVERED_CONFIGURE_PATHS)) {
    expect(existsSync(path.resolve(testPath)), `${runtimeFile} references missing configure test ${testPath}`).toBe(true);
  }

  const kernelSource = readFileSync(path.join(srcRoot, "shared/session-kernel.ts"), "utf8");
  expect(kernelSource).toContain("cloneObservedNative(");
  const acpSessionSource = readFileSync(path.join(srcRoot, "shared/acp/session.ts"), "utf8");
  expect(acpSessionSource).toContain("cloneObservedRecord(");
});

test("snapshotSessionConfiguration reads getters once, strips non-plain/extra/BigInt fields, and decouples recorded from wire", () => {
  for (const invalid of [null, undefined, "opus", 42, ["opus"], new Date()]) {
    const snap = snapshotSessionConfiguration(invalid);
    expect(snap.recorded).toEqual({});
    expect(snap.wire).toEqual({});
    expect(snap.refusal).toMatchObject({ kind: "rejected", code: "unsupported" });
  }

  const bigIntModel = snapshotSessionConfiguration({ model: 123n, effort: "high" });
  expect(bigIntModel.recorded).toEqual({ effort: "high" });
  expect(() => JSON.stringify(bigIntModel.recorded)).not.toThrow();
  expect(bigIntModel.refusal).toMatchObject({ kind: "rejected", code: "unsupported" });

  const bigIntEffort = snapshotSessionConfiguration({ model: "opus", effort: 123n });
  expect(bigIntEffort.recorded).toEqual({ model: "opus" });
  expect(() => JSON.stringify(bigIntEffort.recorded)).not.toThrow();
  expect(bigIntEffort.refusal).toMatchObject({ kind: "rejected", code: "unsupported" });

  let modelReads = 0;
  let effortReads = 0;
  const withGetters = {
    get model() {
      modelReads += 1;
      if (modelReads > 1) { throw new Error("model getter read more than once"); }
      return "sonnet";
    },
    get effort() {
      effortReads += 1;
      if (effortReads > 1) { throw new Error("effort getter read more than once"); }
      return "medium";
    },
    extraSecret: 99n,
  };
  const sealedArg = sealConfigureInput(withGetters);
  const snap = snapshotSessionConfiguration(sealedArg);
  expect(modelReads).toBe(1);
  expect(effortReads).toBe(1);
  expect(snap.refusal).toBeUndefined();
  expect(snap.recorded).toEqual({ model: "sonnet", effort: "medium" });
  expect(snap.wire).toEqual({ model: "sonnet", effort: "medium" });
  expect(snap.recorded).not.toBe(snap.wire);
  Object.assign(snap.recorded, { model: "mutated" });
  expect(snap.wire.model).toBe("sonnet");
});

test("sealSession preserves unreachable priority and JSON-safe records for non-plain and extra-key configure inputs", async () => {
  const kernel = createSessionKernel("s-seal-configure");
  const seenWire: SessionConfiguration[] = [];
  const adapter: AdapterSession = {
    id: "s-seal-configure",
    capabilities: { queue: { durable: false }, attribution: "opaque", images: false },
    prompt: unusedControl,
    queue: unusedControl,
    abort: unusedControl,
    dispose: async () => { await kernel.dispose(async () => { await Promise.resolve(); }); },
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    configure: async (configuration) => {
      await Promise.resolve();
      const snapshot = snapshotSessionConfiguration(configuration);
      const blocked = kernel.unreachable() ?? snapshot.refusal ?? null;
      const request = kernel.request("toRuntime", { kind: "configure", configuration: snapshot.recorded });
      if (blocked !== null) {
        return { request, response: kernel.respond(request.id, blocked) };
      }
      seenWire.push(snapshot.wire);
      return { request, response: kernel.respond(request.id, { kind: "accepted" }) };
    },
  };
  const session = sealSession(adapter);

  expect(await callUntypedConfigure(session, "opus")).toMatchObject({ kind: "rejected", code: "unsupported" });
  expect(await callUntypedConfigure(session, { model: "opus", extra: 7n })).toMatchObject({ kind: "accepted" });
  expect(seenWire).toEqual([{ model: "opus" }]);
  expect(await callUntypedConfigure(session, { model: "opus", effort: 7n })).toMatchObject({ kind: "rejected", code: "unsupported" });

  await session.dispose();
  expect(await callUntypedConfigure(session, "opus")).toMatchObject({ kind: "rejected", code: "disposed" });

  const serialized = JSON.stringify(session.records());
  expect(serialized).not.toContain('"0":"o"');
  expect(serialized).not.toContain("extra");
});

function tamperObservedRecord(record: RawEvent): void {
  if (record.kind === "frame" && record.body.native !== null && typeof record.body.native === "object") {
    const nested = "nested" in record.body.native ? record.body.native.nested : null;
    if (nested !== null && typeof nested === "object") {
      Object.assign(nested, { model: "tampered" });
      if ("options" in nested && Array.isArray(nested.options)) { nested.options.push("tampered"); }
    }
    const observedNullProto = "nullProto" in record.body.native ? record.body.native.nullProto : null;
    if (observedNullProto !== null && typeof observedNullProto === "object") {
      Object.assign(observedNullProto, { effort: "high" });
    }
    const ownProtoDesc = Object.getOwnPropertyDescriptor(record.body.native, "__proto__");
    if (ownProtoDesc !== undefined && ownProtoDesc.value !== null && typeof ownProtoDesc.value === "object") {
      Object.assign(ownProtoDesc.value, { tag: "tampered" });
    }
  }
  if (record.kind === "request"
    && record.body.kind === "native"
    && record.body.native !== null
    && typeof record.body.native === "object"
    && "params" in record.body.native
    && record.body.native.params !== null
    && typeof record.body.native.params === "object") {
    Object.assign(record.body.native.params, { choices: ["tampered"] });
  }
  if (record.kind === "response" && "native" in record.body && record.body.native !== null && typeof record.body.native === "object") {
    Object.assign(record.body.native, { tampered: true });
  }
}

test("SessionKernel isolates native payloads on frame, toApp request and response records from observer mutations", () => {
  const kernel = createSessionKernel("s-native-isolation");
  const nullProto: Record<string, unknown> = { effort: "low" };
  Object.setPrototypeOf(nullProto, null);
  const cyclic: Record<string, unknown> = { items: ["alpha"] };
  cyclic.self = cyclic;
  const exotic = new Error("synthetic non-plain instance");
  const parsed = asRecord(parseJson('{"nested":{"model":"sonnet","options":["low","medium"]},"__proto__":{"tag":"wire"}}')) ?? {};
  const frameNative: Record<string, unknown> = { ...parsed, nullProto, cyclic, exotic };
  Object.defineProperty(frameNative, "__proto__", { value: { tag: "wire" }, enumerable: true, configurable: true, writable: true });

  const requestNative = { params: { choices: ["allow", "deny"] } };
  const answeredNative = { decision: { action: "decline" } };
  const acceptedNative = { reply: { model: "sonnet" } };
  const rejectedNative = { error: { code: 400 } };

  kernel.rawEvents(tamperObservedRecord);
  kernel.frame({ type: "update", native: frameNative, events: [] });
  kernel.request("toApp", { kind: "native", type: "approval", native: requestNative }, { id: "req-1" });
  kernel.respond("req-1", { kind: "answered", native: answeredNative });
  kernel.respond("req-2", { kind: "accepted", native: acceptedNative });
  kernel.respond("req-3", { kind: "rejected", code: "runtime_refused", reason: "refused", native: rejectedNative });

  expect(frameNative.nested).toEqual({ model: "sonnet", options: ["low", "medium"] });
  expect(nullProto.effort).toBe("low");
  expect(Object.getOwnPropertyDescriptor(frameNative, "__proto__")?.value).toEqual({ tag: "wire" });
  const [recordedFrame] = kernel.records();
  expect(recordedFrame?.kind === "frame" && recordedFrame.body.native !== null && typeof recordedFrame.body.native === "object"
    && Object.getPrototypeOf(recordedFrame.body.native) === Object.prototype
    && Object.hasOwn(recordedFrame.body.native, "__proto__")).toBe(true);
  expect(frameNative.exotic).toBe(exotic);
  expect(requestNative).toEqual({ params: { choices: ["allow", "deny"] } });
  expect(answeredNative).toEqual({ decision: { action: "decline" } });
  expect(acceptedNative).toEqual({ reply: { model: "sonnet" } });
  expect(rejectedNative).toEqual({ error: { code: 400 } });
});
