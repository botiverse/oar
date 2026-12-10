import type { SessionResources } from "../../contracts/session.js";
import { sessionEnvironment } from "../../shared/environment.js";
import { closeLineProcess } from "../../shared/executable/close.js";
import { spawnLineProcess, type LineProcessOptions } from "../../shared/executable/index.js";
import type { CancellationObservation } from "../../shared/executable/process-cancellation.js";
import { reportedProcessFailure, sessionExitReason } from "../../shared/executable/reported-stderr.js";
import { asRecord, parseJson, type JsonRecord } from "../../shared/json.js";
import { nativeErrorCause } from "../../shared/native-error.js";

/** How an MSP JSON-RPC request settled, delivered synchronously as the reply line is read. */
export type MspRpcOutcome =
  | { readonly kind: "result"; readonly result: JsonRecord }
  | { readonly kind: "error"; readonly error: Error; readonly native?: JsonRecord }
  | { readonly kind: "exited"; readonly error: Error };

export interface MspHandlers {
  readonly onNotification: (method: string, params: JsonRecord) => void;
  readonly onServerRequest: (id: string, method: string, params: JsonRecord) => void;
}

export interface MspClient {
  readonly spawned: Promise<void>;
  readonly exited: Promise<number | null>;
  rootPid(): number | undefined;
  observeCancellation(): Promise<CancellationObservation>;
  request(method: string, params?: JsonRecord, onSettled?: (outcome: MspRpcOutcome) => void): Promise<JsonRecord>;
  notify(method: string, params?: JsonRecord): void;
  respond(id: string, reply: { readonly result: JsonRecord } | { readonly error: { readonly code: number; readonly message: string } }): void;
  handle(handlers: MspHandlers): void;
  mark(callback: () => void): void;
  onExit(handler: (code: number | null, reason?: string) => void): void;
  close(): Promise<void>;
  kill(): void;
  readonly resources: () => Promise<SessionResources | null>;
}

interface Pending {
  readonly method: string;
  resolve(result: JsonRecord): void;
  reject(error: Error): void;
  settled(outcome: MspRpcOutcome): void;
}

export interface MspProcessOptions extends Pick<LineProcessOptions, "inheritStderr" | "killTree" | "shutdown"> {
  readonly redact?: (text: string) => string;
  readonly serveArgs?: readonly string[];
}

/**
 * Minimal persistent JSON-RPC 2.0 client over `muse serve`'s stdio JSONL
 * transport (Muse Session Protocol).
 */
export function startMspClient(
  command: string,
  env?: Readonly<Record<string, string | null>>,
  cwd?: string,
  processOptions: MspProcessOptions = {},
): MspClient {
  const environment = sessionEnvironment(env);
  const directory = cwd ?? process.cwd();
  const { serveArgs = [], redact = (text: string): string => text, ...lineOptions } = processOptions;
  const child = spawnLineProcess(
    command,
    ["serve", ...serveArgs],
    { cwd: directory, env: environment, killTree: true, ...lineOptions },
  );
  // oxlint-disable-next-line promise/prefer-await-to-then -- client construction stays synchronous while spawn errors surface on RPCs
  void child.spawned.catch(() => {});

  const pending = new Map<number, Pending>();
  const held: ((handlers: MspHandlers) => void)[] = [];
  let handlers: MspHandlers | null = null;
  const deliver = (delivery: (target: MspHandlers) => void): void => {
    if (handlers === null) {
      held.push(delivery);
    } else {
      delivery(handlers);
    }
  };
  let nextId = 1;
  let exitFailure: Error | null = null;
  const serverRequestIds = new Map<string, unknown>();

  child.onLine((line) => {
    const message = asRecord(parseJson(line));
    if (message === null) {
      return;
    }
    const hasId = typeof message.id === "number" || typeof message.id === "string";
    if (typeof message.method === "string") {
      const params = asRecord(message.params) ?? {};
      const { method } = message;
      if (hasId) {
        const id = String(message.id);
        serverRequestIds.set(id, message.id);
        deliver((target) => {
          target.onServerRequest(id, method, params);
        });
      } else {
        deliver((target) => {
          target.onNotification(method, params);
        });
      }
      return;
    }
    if (typeof message.id === "number" && pending.has(message.id)) {
      const waiter = pending.get(message.id);
      if (waiter === undefined) { return; }
      pending.delete(message.id);
      const error = asRecord(message.error);
      if (error !== null) {
        const cause = nativeErrorCause(waiter.method, error, redact);
        const failure = new Error(redact(typeof error.message === "string" ? error.message : "muse serve error"), { cause });
        waiter.settled({ kind: "error", error: failure, native: cause.native });
        waiter.reject(failure);
      } else {
        const result = asRecord(message.result) ?? {};
        waiter.settled({ kind: "result", result });
        waiter.resolve(result);
      }
    }
  });

  child.onExit(() => {
    exitFailure = reportedProcessFailure("muse serve exited", child.diagnostics(), redact);
    const waiters = [...pending.values()];
    pending.clear();
    serverRequestIds.clear();
    for (const waiter of waiters) {
      const error = exitFailure;
      waiter.settled({ kind: "exited", error });
      waiter.reject(error);
    }
  });

  return {
    spawned: child.spawned,
    exited: child.exited,
    rootPid: () => child.pid,
    observeCancellation: async () => {
      const observation = await child.observeCancellation();
      return observation;
    },
    async request(method, params, onSettled) {
      const settled = onSettled ?? ((): void => {});
      if (exitFailure !== null) {
        const error = exitFailure;
        settled({ kind: "exited", error });
        throw error;
      }
      const id = nextId;
      nextId += 1;
      // oxlint-disable-next-line promise/avoid-new -- settlement is driven by the line response pump
      const result = await new Promise<JsonRecord>((resolve, reject) => {
        pending.set(id, { method, resolve, reject, settled });
        const payload = params === undefined
          ? { jsonrpc: "2.0", id, method }
          : { jsonrpc: "2.0", id, method, params };
        try {
          child.write(`${JSON.stringify(payload)}\n`);
        } catch (error) {
          pending.delete(id);
          throw error;
        }
      });
      return result;
    },
    notify(method, params) {
      const payload = params === undefined
        ? { jsonrpc: "2.0", method }
        : { jsonrpc: "2.0", method, params };
      child.write(`${JSON.stringify(payload)}\n`);
    },
    respond(id, reply) {
      if (!serverRequestIds.has(id)) {
        return;
      }
      const nativeId = serverRequestIds.get(id);
      serverRequestIds.delete(id);
      child.write(`${JSON.stringify({ jsonrpc: "2.0", id: nativeId, ...reply })}\n`);
    },
    handle(registered) {
      if (handlers !== null) {
        throw new Error("muse serve handlers are already registered");
      }
      handlers = registered;
      for (const delivery of held.splice(0)) {
        delivery(registered);
      }
    },
    mark(callback) {
      deliver(() => {
        callback();
      });
    },
    onExit(handler) {
      child.onExit((code, reason) => {
        handler(code, sessionExitReason(child, reason, redact));
      });
    },
    close: async () => {
      await closeLineProcess(child);
    },
    kill() {
      child.kill();
    },
    resources: child.resources,
  };
}

export interface MspInitializeOptions {
  readonly experimentalApi?: boolean;
  readonly requestedCapabilities?: readonly string[];
  readonly userInputDialogs?: boolean;
}

/** Run the MSP `initialize` + `initialized` handshake. */
export async function initializeMspClient(
  client: MspClient,
  clientName = "oar",
  experimentalOrOptions: boolean | MspInitializeOptions = true,
): Promise<JsonRecord> {
  const opts: MspInitializeOptions = typeof experimentalOrOptions === "boolean"
    ? { experimentalApi: experimentalOrOptions }
    : experimentalOrOptions;
  const capabilities: Record<string, unknown> = {};
  if (opts.experimentalApi === true) { capabilities.experimentalApi = true; }
  if (opts.requestedCapabilities !== undefined && opts.requestedCapabilities.length > 0) {
    capabilities.requestedCapabilities = [...opts.requestedCapabilities];
  }
  if (opts.userInputDialogs !== undefined) { capabilities.userInputDialogs = opts.userInputDialogs; }
  const result = await client.request("initialize", {
    clientInfo: { name: clientName, version: "0.0.0" },
    ...(Object.keys(capabilities).length === 0 ? {} : { capabilities }),
  });
  client.notify("initialized");
  return result;
}
