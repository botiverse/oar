import { addAbortListener } from "node:events";
import type { LineProcess } from "../../shared/executable/index.js";
import { reportedProcessFailure, reportedStderr } from "../../shared/executable/reported-stderr.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { createOmpFrameDecoder, supportsOmpProtocolV2 } from "./framing.js";

/** How long a control command may go unanswered: not a prompt's work, and not `compact`, answered once omp has the summary. */
const OMP_REQUEST_TIMEOUT_MS = 30_000;

export interface OmpRpcResponse {
  readonly type: "response";
  readonly command: string;
  readonly success: boolean;
  readonly id?: string;
  readonly data?: unknown;
  readonly error?: string;
  readonly code?: string;
}

export interface OmpRpcControl {
  /** Send one command and resolve with omp's `response` for it; `issued` sees the id before the write. */
  request(command: Readonly<Record<string, unknown>>, issued?: (id: string) => void): Promise<OmpRpcResponse>;
  /** Write a frame that expects no response (an `extension_ui_response`). */
  write(frame: Readonly<Record<string, unknown>>): void;
  /** Wait for `ready`, then negotiate protocol v2 when omp offers it. */
  handshake(): Promise<void>;
}

/**
 * omp's JSONL correlation. Every stdout line becomes one logical frame (v2
 * chunks reassembled by `createOmpFrameDecoder`) handed to `receive` before
 * its response settles a waiting `request`, so observers never wait on
 * control. A frame that breaks the transport (bad JSON, an invalid chunk
 * sequence) ends the process: the stream can no longer be trusted.
 */
export function ompRpcControl(child: LineProcess, receive: (frame: JsonRecord) => void, redact?: (text: string) => string): OmpRpcControl {
  const stderr = (): string => reportedStderr(child.diagnostics(), redact);
  const decoder = createOmpFrameDecoder();
  const listeners = new Set<(frame: JsonRecord) => void>();
  const pending = new Map<string, { resolve(value: OmpRpcResponse): void; reject(error: Error): void; timer: NodeJS.Timeout | undefined }>();
  const closed = new AbortController();
  let sequence = 0;

  child.onLine((line) => {
    if (line.trim() === "") { return; }
    let frame: JsonRecord | null = null;
    try {
      frame = decoder.decode(line);
    } catch (error) {
      receive({ type: "oar/transport_error", error: error instanceof Error ? error.message : String(error) });
      child.kill();
      return;
    }
    if (frame === null) { return; }
    receive(frame);
    for (const listener of listeners) { listener(frame); }
    if (frame.type !== "response" || typeof frame.id !== "string") { return; }
    const waiter = pending.get(frame.id);
    if (waiter === undefined) { return; }
    pending.delete(frame.id);
    clearTimeout(waiter.timer);
    waiter.resolve({
      type: "response",
      command: typeof frame.command === "string" ? frame.command : "",
      success: frame.success === true,
      id: frame.id,
      ...(frame.data === undefined ? {} : { data: frame.data }),
      ...(typeof frame.error === "string" ? { error: frame.error } : {}),
      ...(typeof frame.code === "string" ? { code: frame.code } : {}),
    });
  });

  child.onExit(() => {
    closed.abort(reportedProcessFailure("omp RPC exited", child.diagnostics(), redact));
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(reportedProcessFailure("omp RPC exited", child.diagnostics(), redact));
    }
    pending.clear();
  });

  const request: OmpRpcControl["request"] = async (command, issued) => {
    if (closed.signal.aborted) { throw new Error("omp RPC has exited"); }
    const id = `oar-omp-${String(sequence++)}`;
    const { promise, resolve, reject } = Promise.withResolvers<OmpRpcResponse>();
    const type = typeof command.type === "string" ? command.type : "command";
    const timer = type === "compact" ? undefined : setTimeout(() => {
      pending.delete(id);
      reject(new Error(`omp RPC ${type} did not reply within ${String(OMP_REQUEST_TIMEOUT_MS / 1000)} seconds: ${stderr()}`));
      child.kill();
    }, OMP_REQUEST_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    // Associate the OAR attempt before the write: a fixture can answer synchronously.
    try {
      issued?.(id);
      child.write(`${JSON.stringify({ ...command, id })}\n`);
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      throw error;
    }
    const response = await promise;
    return response;
  };

  const waitForReady = async (): Promise<JsonRecord> => {
    if (closed.signal.aborted) {
      throw closed.signal.reason instanceof Error ? closed.signal.reason : new Error("omp RPC exited before ready");
    }
    const { promise, resolve, reject } = Promise.withResolvers<JsonRecord>();
    let done = false;
    let onFrame: ((frame: JsonRecord) => void) | null = null;
    const finish = (settle: () => void): void => {
      if (done) { return; }
      done = true;
      clearTimeout(timer);
      if (onFrame !== null) { listeners.delete(onFrame); }
      closeListener[Symbol.dispose]();
      settle();
    };
    const timer = setTimeout(() => {
      finish(() => { reject(new Error(`omp RPC did not emit ready within ${String(OMP_REQUEST_TIMEOUT_MS / 1000)} seconds: ${stderr()}`)); });
    }, OMP_REQUEST_TIMEOUT_MS);
    const closeListener = addAbortListener(closed.signal, () => {
      finish(() => { reject(closed.signal.reason instanceof Error ? closed.signal.reason : new Error("omp RPC exited before ready")); });
    });
    onFrame = (frame: JsonRecord): void => {
      if (frame.type === "ready") { finish(() => { resolve(frame); }); }
    };
    listeners.add(onFrame);
    const ready = await promise;
    return ready;
  };

  return {
    request,
    write: (frame) => { child.write(`${JSON.stringify(frame)}\n`); },
    handshake: async () => {
      const ready = await waitForReady();
      if (!supportsOmpProtocolV2(ready)) { return; }
      const response = await request({ type: "negotiate_protocol", protocolVersion: 2 });
      if (!response.success) {
        throw new Error(`omp refused negotiate_protocol: ${response.error ?? "no reason given"}`);
      }
      if (asRecord(response.data)?.protocolVersion !== 2) {
        throw new Error("omp did not accept RPC protocol v2");
      }
    },
  };
}
