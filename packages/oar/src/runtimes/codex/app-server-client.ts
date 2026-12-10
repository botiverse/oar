import { sessionEnvironment } from "../../shared/environment.js";
import { closeLineProcess } from "../../shared/executable/close.js";
import { spawnLineProcess, type LineProcessOptions } from "../../shared/executable/index.js";
import { reportedProcessFailure, sessionExitReason } from "../../shared/executable/reported-stderr.js";
import type { CancellationObservation } from "../../shared/executable/process-cancellation.js";
import { asRecord, parseJson, type JsonRecord } from "../../shared/json.js";
import { nativeErrorCause } from "../../shared/native-error.js";
import { coordinateHomeInitialization } from "./home-initialization.js";
import type { SessionResources } from "../../contracts/session.js";

/**
 * Minimal persistent JSON-RPC client over codex app-server's stdio JSONL
 * transport. Local to the codex runtime until a second consumer earns a
 * shared promotion; process mechanics live in shared/executable.
 */
/** How a request settled, delivered synchronously as the reply line is read. */
export type RpcOutcome =
  | { readonly kind: "result"; readonly result: JsonRecord }
  | { readonly kind: "error"; readonly error: Error; readonly native?: JsonRecord }
  | { readonly kind: "exited"; readonly error: Error };

export interface AppServerHandlers {
  readonly onNotification: (method: string, params: JsonRecord) => void;
  readonly onServerRequest: (id: string, method: string, params: JsonRecord) => void;
}

export interface AppServerClient {
  readonly spawned: Promise<void>;
  readonly exited: Promise<number | null>;
  /** The spawned root's pid: the app-server, or the launcher in front of it. Undefined before it spawns. */
  rootPid(): number | undefined;
  /** One fresh, bounded observation staged before a turn/interrupt (`LineProcess.observeCancellation`). */
  observeCancellation(): Promise<CancellationObservation>;
  /**
   * Send a request. `onSettled`, when given, runs SYNCHRONOUSLY at the moment
   * the reply line (or the exit) is processed, before any later line in the
   * same chunk, so a caller can record the reply in stream order; the
   * returned promise settles afterwards, on the microtask queue.
   */
  request(method: string, params?: JsonRecord, onSettled?: (outcome: RpcOutcome) => void): Promise<JsonRecord>;
  notify(method: string, params: JsonRecord): void;
  /** Answer a server request, by the id `onServerRequest` was given. */
  respond(id: string, reply: { readonly result: JsonRecord } | { readonly error: { readonly code: number; readonly message: string } }): void;
  /**
   * Register the inbound handlers, once. Notifications and server-initiated
   * requests (frames with both `id` and `method`: approvals, user input,
   * dynamic tools; the client does not answer them) that arrive before this
   * call (the app-server talks right after `initialize`, before the thread
   * exists) are held in ONE queue and delivered here synchronously, in wire
   * order across both kinds: nothing the server said is lost or reordered
   * by registration timing.
   */
  handle(handlers: AppServerHandlers): void;
  /**
   * Place a callback in wire order: while frames are still being held (before
   * `handle`) it joins the held queue and runs at flush, after every frame
   * read before it and before every frame read after; once released it runs
   * immediately. Called from a request's synchronous `onSettled`, it pins a
   * record exactly where the reply sat on the wire.
   */
  mark(callback: () => void): void;
  onExit(handler: (code: number | null, reason?: string) => void): void;
  /** End an idle app-server through stdin EOF, escalating to kill after the grace period. */
  close?(): Promise<void>;
  kill(): void;
  /** The app-server's memory with everything it started (`LineProcess.resources`). */
  readonly resources: () => Promise<SessionResources | null>;
}

interface Pending {
  readonly method: string;
  resolve(result: JsonRecord): void;
  reject(error: Error): void;
  settled(outcome: RpcOutcome): void;
}

/** How the app-server process is handled: whether its stderr may reach the host's, and whether a kill takes its Windows process tree. */
export interface AppServerProcessOptions extends Pick<LineProcessOptions, "inheritStderr" | "killTree" | "shutdown"> {
  /** Applied to the text of every error the client reports (codex's error message, the exit's stderr tail): a session's MCP credentials must never reach one. */
  readonly redact?: (text: string) => string;
  /** The host's own `app-server` arguments (SessionOptions.launchArgs), unchecked, after oar's `-c` overrides and before `--listen`. */
  readonly launchArgs?: readonly string[];
}

export function startAppServerClient(
  command: string,
  env?: Readonly<Record<string, string | null>>,
  configOverrides: Readonly<Record<string, string>> = {},
  cwd?: string,
  processOptions: AppServerProcessOptions = {},
): AppServerClient {
  const environment = sessionEnvironment(env);
  const directory = cwd ?? process.cwd();
  return coordinateHomeInitialization(environment, directory, () => createAppServerClient(command, environment, configOverrides, directory, processOptions));
}

function createAppServerClient(
  command: string,
  env: NodeJS.ProcessEnv,
  configOverrides: Readonly<Record<string, string>>,
  cwd: string,
  processOptions: AppServerProcessOptions,
): AppServerClient {
  // -c KEY=VALUE injects config at launch, for every thread of this process
  // (session.ts sets sandbox_mode this way). thread/start can also set the
  // sandbox per thread, but its field is `sandbox`: an unknown field such as
  // `sandboxMode` is ignored without an error.
  const overrideArgs = Object.entries(configOverrides).flatMap(([key, value]) => ["-c", `${key}=${value}`]);
  const { launchArgs = [], ...lineOptions } = processOptions;
  const child = spawnLineProcess(
    command,
    ["app-server", ...overrideArgs, ...launchArgs, "--listen", "stdio://"],
    { cwd, env, killTree: true, ...lineOptions },
  );
  // Session initialization observes spawn failures through its pending RPC.
  // Mark this parallel promise handled while preserving its rejection for
  // callers that explicitly await spawned.
  // oxlint-disable-next-line promise/prefer-await-to-then -- client construction remains synchronous
  void child.spawned.catch(() => {});
  const pending = new Map<number, Pending>();
  // Inbound frames and marks share one queue until `handle` registers the
  // handlers, so their relative order is the wire's whatever kind they are.
  const held: ((handlers: AppServerHandlers) => void)[] = [];
  let handlers: AppServerHandlers | null = null;
  const deliver = (delivery: (handlers: AppServerHandlers) => void): void => {
    if (handlers === null) {
      held.push(delivery);
    } else {
      delivery(handlers);
    }
  };
  let nextId = 1;
  let exitFailure: Error | null = null;
  const redact = processOptions.redact ?? ((text: string): string => text);

  // Recorded ids are strings; the reply carries codex's own id, of its own type.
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
        const failure = new Error(redact(typeof error.message === "string" ? error.message : "app-server error"), { cause });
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
    exitFailure = reportedProcessFailure("app-server exited", child.diagnostics(), redact);
    for (const waiter of pending.values()) {
      const error = exitFailure;
      waiter.settled({ kind: "exited", error });
      waiter.reject(error);
    }
    // Keep these already-settled callbacks until any remaining stdout drains.
    // A late native reply is still observable, but cannot answer a control twice.
  });

  return {
    spawned: child.spawned,
    exited: child.exited,
    rootPid: () => child.pid,
    observeCancellation: async () => { const observation = await child.observeCancellation(); return observation; },
    async request(method, params, onSettled) {
      const settled = onSettled ?? ((): void => {});
      if (exitFailure !== null) {
        const error = exitFailure;
        settled({ kind: "exited", error });
        throw error;
      }
      const id = nextId;
      nextId += 1;
      // oxlint-disable-next-line promise/avoid-new -- settlement is driven by the response pump
      const result = await new Promise<JsonRecord>((resolve, reject) => {
        pending.set(id, { method, resolve, reject, settled });
        try {
          child.write(`${JSON.stringify(params === undefined ? { id, method } : { id, method, params })}\n`);
        } catch (error) {
          pending.delete(id);
          throw error;
        }
      });
      return result;
    },
    notify(method, params) {
      child.write(`${JSON.stringify({ method, params })}\n`);
    },
    respond(id, reply) {
      const nativeId = serverRequestIds.get(id);
      serverRequestIds.delete(id);
      child.write(`${JSON.stringify({ id: nativeId, ...reply })}\n`);
    },
    handle(registered) {
      if (handlers !== null) {
        throw new Error("app-server handlers are already registered");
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
      child.onExit((code, reason) => { handler(code, sessionExitReason(child, reason, redact)); });
    },
    close: async () => { await closeLineProcess(child); },
    kill() {
      child.kill();
    },
    resources: child.resources,
  };
}
