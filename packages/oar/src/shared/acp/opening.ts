import { methods, type AnyMessage, type JsonRpcId } from "@agentclientprotocol/sdk";

export interface AcpOpening {
  outgoing(message: AnyMessage): void;
  incoming(message: AnyMessage): void;
  afterOpen(params: object): boolean;
}

/** Preserve the wire's opening boundary across the SDK's asynchronous notification routing. */
export function createAcpOpening(): AcpOpening {
  const requests = new Set<JsonRpcId>();
  const live = new WeakSet<object>();
  let opened = false;
  return {
    outgoing(message: AnyMessage): void {
      if ("id" in message && "method" in message
        && (message.method === methods.agent.session.new || message.method === methods.agent.session.resume || message.method === methods.agent.session.load)) {
        requests.add(message.id);
      }
    },
    incoming(message: AnyMessage): void {
      if ("id" in message && !("method" in message) && requests.delete(message.id) && "result" in message) { opened = true; }
      if (!("id" in message) && "method" in message && opened) {
        const { params } = message;
        if (params !== null && typeof params === "object") { live.add(params); }
      }
    },
    afterOpen(params: object): boolean { return live.has(params); },
  };
}
