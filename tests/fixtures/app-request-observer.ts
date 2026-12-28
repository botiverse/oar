import { vi } from "vitest";
import type { AppServerClient } from "../../packages/oar/src/runtimes/codex/app-server-client.js";
import type { MspClient } from "../../packages/oar/src/runtimes/muse/msp-client.js";
import type { JsonRecord } from "../../packages/oar/src/shared/json.js";
import type { SessionKernel } from "../../packages/oar/src/shared/session-kernel.js";

interface SyncObserverProbe<T> {
  readonly seen: string[];
  readonly requestId: () => string;
  readonly outcome: () => Promise<T>;
}

export function attachSyncAnswer<T>(kernel: SessionKernel, answer: (requestId: string) => Promise<T>): SyncObserverProbe<T> {
  const outcomes: Promise<T>[] = [];
  let capturedId = "";
  kernel.rawEvents((record) => {
    if (record.kind === "request" && record.direction === "toApp") {
      capturedId = record.id;
      outcomes.push(answer(record.id));
    }
  });
  const seen: string[] = [];
  kernel.rawEvents((record) => {
    if (record.kind === "request" && record.direction === "toApp") { seen.push(`request:${record.id}`); }
    if (record.kind === "response") { seen.push(`response:${record.requestId}`); }
  });
  return {
    seen,
    requestId: () => capturedId,
    outcome: async () => {
      const [pending] = outcomes;
      if (pending === undefined) { throw new Error("expected observer to capture a toApp request"); }
      return pending;
    },
  };
}

export function stubMuseClient(): { readonly client: MspClient; readonly sent: { readonly method: string; readonly params: JsonRecord | undefined }[] } {
  const sent: { readonly method: string; readonly params: JsonRecord | undefined }[] = [];
  const client: MspClient = {
    spawned: Promise.resolve(),
    exited: Promise.resolve(0),
    rootPid: () => undefined,
    observeCancellation: async () => { throw new Error("unused"); },
    request: vi.fn(async (method: string, params?: JsonRecord) => {
      sent.push({ method, params });
      return { status: "accepted", terminal: true };
    }),
    notify: () => {},
    respond: () => {},
    handle: () => {},
    mark: () => {},
    onExit: () => {},
    close: async () => {},
    kill: () => {},
    resources: async () => null,
  };
  return { client, sent };
}

export function stubCodexClient(): { readonly client: AppServerClient; readonly replies: { readonly id: string; readonly reply: unknown }[] } {
  const replies: { readonly id: string; readonly reply: unknown }[] = [];
  const client: AppServerClient = {
    spawned: Promise.resolve(),
    exited: Promise.resolve(0),
    rootPid: () => undefined,
    observeCancellation: async () => { throw new Error("unused"); },
    request: async () => { throw new Error("unused"); },
    notify: () => {},
    respond: (id, reply) => { replies.push({ id, reply }); },
    handle: () => {},
    mark: () => {},
    onExit: () => {},
    kill: () => {},
    resources: async () => null,
  };
  return { client, replies };
}
