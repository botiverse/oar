import { automaticAppReply } from "./automatic-app-reply.js";
import { asRecord, type JsonRecord } from "./json.js";
import type { RecordAt, SessionKernel } from "./session-kernel.js";

/** Ordinary MCP input. Marked tool approvals and vendor-specific challenges have separate policies. */
export type McpElicitation = {
  readonly requestId: string;
  readonly serverName: string;
  readonly message: string;
} & (
  | { readonly mode: "form"; readonly requestedSchema: Readonly<JsonRecord> }
  | { readonly mode: "url"; readonly url: string }
);

export type McpElicitationResult =
  | { readonly action: "accept"; readonly content?: Readonly<Record<string, string | number | boolean | readonly string[]>> }
  | { readonly action: "decline" | "cancel" };

export type McpElicitationHandler = (prompt: McpElicitation, signal: AbortSignal) => McpElicitationResult | Promise<McpElicitationResult>;

export interface McpElicitationControl {
  /** Register before prompting. Null restores automatic decline for future requests.
   * The host validates form input and obtains consent before opening a URL.
   * Withdrawal aborts the signal and discards any late answer. */
  setMcpElicitationHandler(handler: McpElicitationHandler | null): void;
}

interface Pending {
  readonly controller: AbortController;
  readonly at: RecordAt;
}

export function promptFor(requestId: string, request: JsonRecord): McpElicitation | null {
  const { serverName, message, mode, url } = request;
  if (typeof serverName !== "string" || serverName.trim() === "" || typeof message !== "string" || message.trim() === "") { return null; }
  if (mode === "url" && typeof url === "string" && /^https?:\/\//iu.test(url) && URL.canParse(url)) {
    return { requestId, serverName, message, mode, url };
  }
  const schema = asRecord(request.requestedSchema);
  if (mode !== "form" || schema?.type !== "object") { return null; }
  return { requestId, serverName, message, mode, requestedSchema: structuredClone(schema) };
}

function field(value: unknown): boolean {
  return typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))
    || (Array.isArray(value) && value.every(entry => typeof entry === "string"));
}

function resultFor(mode: McpElicitation["mode"], result: McpElicitationResult): JsonRecord {
  const { action } = result;
  if (action === "cancel") { return { action }; }
  if (action !== "accept") { return { action: "decline" }; }
  if (mode === "url") { return { action }; }
  const content = result.content === undefined ? {} : asRecord(structuredClone(result.content));
  return content !== null && Object.values(content).every(value => field(value)) ? { action, content } : { action: "decline" };
}

/** Handler failures and invalid answers always produce a native refusal. */
export async function resolveElicitation(handler: McpElicitationHandler, prompt: McpElicitation, signal: AbortSignal): Promise<JsonRecord> {
  try {
    return resultFor(prompt.mode, await handler(prompt, signal));
  } catch {
    return { action: "decline" };
  }
}

/** Pending entries belong to one native connection. Reserve synchronously before
 * publishing the request, then run the callback after observer fan-out. */
export class McpElicitations implements McpElicitationControl {
  private handler: McpElicitationHandler | null = null;
  private readonly pending = new Map<string, Pending>();
  private readonly redact: (value: JsonRecord) => JsonRecord;

  constructor(redact: (value: JsonRecord) => JsonRecord) { this.redact = redact; }

  setMcpElicitationHandler(handler: McpElicitationHandler | null): void {
    this.handler = handler;
  }

  withdraw(id: string): boolean {
    const entry = this.pending.get(id);
    if (entry === undefined) { return false; }
    this.pending.delete(id);
    entry.controller.abort();
    return true;
  }

  clear(matches?: (at: RecordAt) => boolean): readonly string[] {
    const ids: string[] = [];
    for (const [id, entry] of this.pending) {
      if (matches === undefined || matches(entry.at)) {
        this.withdraw(id);
        ids.push(id);
      }
    }
    return ids;
  }

  hold(
    kernel: SessionKernel,
    id: string,
    request: JsonRecord,
    at: RecordAt,
    send: (result: JsonRecord, recorded: JsonRecord) => JsonRecord,
  ): boolean {
    const handler = this.handler;
    // Redaction preserves identity for clean inputs. Never hand a host a partial URL or schema.
    if (handler === null || this.redact(request) !== request) { return false; }
    const prompt = promptFor(id, request);
    if (prompt === null) { return false; }
    const entry = { controller: new AbortController(), at };
    this.pending.set(id, entry);
    const live = (): boolean => this.pending.get(id) === entry && kernel.unreachable() === null;
    const answer = async (): Promise<void> => {
      await Promise.resolve();
      if (!live()) { return; }
      const result = await resolveElicitation(handler, prompt, entry.controller.signal);
      if (!live()) { return; }
      this.pending.delete(id);
      // The native tool needs the fields. Replay and observers only need the decision.
      try {
        automaticAppReply(kernel, id, () => send(result, { action: result.action }), at);
      } catch {
        if (kernel.unreachable() === null) {
          kernel.respond(id, { kind: "rejected", code: "error", reason: "Could not deliver MCP elicitation response" }, at);
        }
      }
    };
    void answer();
    return true;
  }
}
