import { reportedStderr, reportedProcessFailure } from "../../../shared/executable/reported-stderr.js";
import type { RpcCommand, RpcResponse } from "@earendil-works/pi-coding-agent";
import type { LineProcess } from "../../../shared/executable/index.js";
import { asRecord, parseJson } from "../../../shared/json.js";

/** Internal limits, injectable by unit tests without adding a host option. */
export interface PiRpcControlLimits {
  readonly requestMs: number;
  readonly compactionMs: number;
}

export const piRpcControlLimits: PiRpcControlLimits = {
  requestMs: 30_000,
  compactionMs: 600_000,
};

interface Waiter {
  readonly command: RpcCommand["type"];
  readonly resolve: (value: RpcResponse) => void;
  readonly reject: (error: Error) => void;
  remainingMs: number;
  compactionBudgetMs: number;
  updatedAt: number;
  timer: NodeJS.Timeout | undefined;
}

function formatDuration(ms: number): string {
  return ms >= 1000 && ms % 1000 === 0 ? `${String(ms / 1000)} seconds` : `${String(ms)} ms`;
}

function accountWaiter(waiter: Waiter, paused: boolean): void {
  const now = performance.now();
  const elapsed = Math.max(0, now - waiter.updatedAt);
  if (paused) { waiter.compactionBudgetMs -= elapsed; }
  else { waiter.remainingMs -= elapsed; }
  waiter.updatedAt = now;
}

/** Native Pi JSONL correlation. Event observers never wait for a command response. */
export function piRpcControl(
  child: LineProcess,
  receive: (message: Record<string, unknown>) => void,
  redact?: (text: string) => string,
  limits: PiRpcControlLimits = piRpcControlLimits,
): {
  request(command: RpcCommand, issued?: (id: string) => void): Promise<RpcResponse>;
} {
  const stderr = (): string => reportedStderr(child.diagnostics(), redact);
  let sequence = 0;
  let ended = false;
  let compacting = false;
  const pending = new Map<string, Waiter>();
  const isPaused = (waiter: Waiter): boolean => waiter.command === "prompt" && compacting;
  const arm = (id: string, waiter: Waiter): void => {
    clearTimeout(waiter.timer);
    waiter.timer = undefined;
    // Compact is a native operation, not a short query. Caller wait limits must not kill it.
    if (waiter.command === "compact") { return; }
    const paused = isPaused(waiter);
    const delay = paused ? waiter.compactionBudgetMs : waiter.remainingMs;
    if (delay <= 0) {
      pending.delete(id);
      const message = paused
        ? `Pi RPC ${waiter.command} did not reply while compacting within ${formatDuration(limits.compactionMs)}: ${stderr()}`
        : `Pi RPC ${waiter.command} did not reply within ${formatDuration(limits.requestMs)}: ${stderr()}`;
      waiter.reject(new Error(message));
      child.kill();
      return;
    }
    waiter.updatedAt = performance.now();
    waiter.timer = setTimeout(() => {
      accountWaiter(waiter, paused);
      arm(id, waiter);
    }, delay);
  };
  const setCompacting = (next: boolean): void => {
    if (compacting === next) { return; }
    const previous = compacting;
    compacting = next;
    for (const [id, waiter] of pending) {
      if (waiter.command !== "prompt") { continue; }
      accountWaiter(waiter, previous);
      arm(id, waiter);
    }
  };
  child.onLine((line) => {
    const message = asRecord(parseJson(line));
    if (message === null) { return; }
    receive(message);
    if (message.type === "compaction_start") { setCompacting(true); return; }
    if (message.type === "compaction_end") { setCompacting(false); return; }
    if (message.type !== "response" || typeof message.id !== "string") { return; }
    const waiter = pending.get(message.id);
    if (waiter === undefined) { return; }
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    // This is the bundled version's own protocol, not an arbitrary remote server.
    // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- The pinned bundled RPC encoder owns this response union.
    waiter.resolve(message as unknown as RpcResponse);
  });
  child.onExit(() => {
    ended = true;
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(reportedProcessFailure("Pi RPC exited", child.diagnostics(), redact));
    }
    pending.clear();
  });
  return {
    request: async (command, issued) => {
      if (ended) { throw new Error("Pi RPC has exited"); }
      const id = `oar-pi-${sequence++}`;
      const { promise, resolve, reject } = Promise.withResolvers<RpcResponse>();
      const waiter: Waiter = {
        command: command.type,
        resolve,
        reject,
        remainingMs: limits.requestMs,
        compactionBudgetMs: limits.compactionMs,
        updatedAt: performance.now(),
        timer: undefined,
      };
      pending.set(id, waiter);
      arm(id, waiter);
      // Associate the OAR attempt before the write: a response can arrive
      // synchronously in a transport implementation or fixture.
      try {
        issued?.(id);
        child.write(`${JSON.stringify({ ...command, id })}\n`);
      } catch (error) {
        pending.delete(id);
        clearTimeout(waiter.timer);
        throw error;
      }
      const response = await promise;
      return response;
    },
  };
}
