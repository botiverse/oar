/* oxlint-disable typescript/promise-function-async -- Forward the writer's promises and pause only at a tracked response. */
import { methods, type AnyMessage, type JsonRpcId, type Stream } from "@agentclientprotocol/sdk";
import type { AcpOpening } from "./opening.js";

export type { AcpOpening } from "./opening.js";

interface SessionStream extends Stream {
  readonly hold: (params: object) => () => void;
  close(): void;
}

/** Let the SDK dispatch through a prompt answer, then wait for its owner to publish the frame. */
export function observeAcpSession(stream: Stream, opening?: AcpOpening): SessionStream {
  // The SDK puts the original params object on its queued write. Match by identity
  // until its id is visible, including concurrent prompts for the same session.
  const queued = new WeakMap<object, (id: JsonRpcId) => void>();
  const pending = new Map<JsonRpcId, PromiseWithResolvers<void>>();
  const writer = stream.writable.getWriter();
  const close = (): void => {
    for (const entry of pending.values()) { entry.resolve(); }
    pending.clear();
  };
  return {
    hold(params: object): () => void {
      const recorded = Promise.withResolvers<void>();
      let requestId: JsonRpcId | undefined = undefined;
      queued.set(params, id => { requestId = id; pending.set(id, recorded); });
      return () => {
        queued.delete(params);
        if (requestId !== undefined) { pending.delete(requestId); }
        recorded.resolve();
      };
    },
    close,
    writable: new WritableStream<AnyMessage>({
      async write(message): Promise<void> {
        opening?.outgoing(message);
        if ("id" in message && "method" in message && message.method === methods.agent.session.prompt
          && typeof message.params === "object" && message.params !== null) {
          queued.get(message.params)?.(message.id);
        }
        try { await writer.write(message); }
        catch (error) { close(); throw error; }
      },
      close(): Promise<void> { close(); return writer.close(); },
      abort(reason: unknown): Promise<void> { close(); return writer.abort(reason); },
    }),
    readable: stream.readable.pipeThrough(new TransformStream<AnyMessage, AnyMessage>({
      transform(message, controller): Promise<void> | undefined {
        opening?.incoming(message);
        controller.enqueue(message);
        // A reverse request can use the same id. Only a response settles our prompt.
        return "id" in message && !("method" in message) ? pending.get(message.id)?.promise : undefined;
      },
      flush: close,
    })),
  };
}
