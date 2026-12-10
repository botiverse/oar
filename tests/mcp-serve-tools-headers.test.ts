/* oxlint-disable eslint/max-statements -- Raw TCP requests verify server-side header validation directly. */
import { createConnection } from "node:net";
import { expect, test } from "vitest";
import { serveMcpTools } from "../packages/oar/src/mcp/serve-tools.js";

async function sendRawHttp(url: string, rawRequest: Buffer): Promise<string> {
  const { hostname, port } = new URL(url);
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const socket = createConnection({ host: hostname, port: Number(port) });
  const chunks: Buffer[] = [];
  socket.on("connect", () => { socket.write(rawRequest); });
  socket.on("data", (chunk: Buffer) => { chunks.push(chunk); });
  socket.on("end", () => { resolve(Buffer.concat(chunks).toString("latin1")); });
  socket.on("error", reject);
  return promise;
}

test("serveMcpTools rejects invalid mcp-session-id headers on GET SSE and POST without crashing the server", async () => {
  const served = await serveMcpTools({
    name: "host",
    tools: [{ name: "ping_tool", inputSchema: { type: "object" }, handler: () => "pong" }],
  });
  try {
    const auth = served.server.headers?.Authorization ?? "";
    const invalidByte = Buffer.from([0xFF]);
    // Non-ASCII byte (0xFF) in mcp-session-id previously threw ERR_INVALID_CHAR synchronously on GET SSE.
    const badGet = Buffer.concat([
      Buffer.from(`GET /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: ${auth}\r\nAccept: text/event-stream\r\nmcp-session-id: bad-`, "ascii"),
      invalidByte,
      Buffer.from("\r\nConnection: close\r\n\r\n", "ascii"),
    ]);
    const getReply = await sendRawHttp(served.server.url, badGet);
    expect(getReply).toMatch(/^HTTP\/1\.1 400 /u);

    const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const payloadLength = Buffer.byteLength(payload);
    const badPostHead = `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: ${auth}\r\nContent-Type: application/json\r\nContent-Length: ${String(payloadLength)}\r\nmcp-session-id: bad-`;
    const badPost = Buffer.concat([
      Buffer.from(badPostHead, "ascii"),
      invalidByte,
      Buffer.from(`\r\nConnection: close\r\n\r\n${payload}`, "ascii"),
    ]);
    const postReply = await sendRawHttp(served.server.url, badPost);
    expect(postReply).toMatch(/^HTTP\/1\.1 400 /u);

    // Server remains healthy and serves normal requests.
    const ok = await fetch(served.server.url, {
      method: "POST",
      headers: { ...served.server.headers, "content-type": "application/json" },
      body: payload,
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  } finally {
    await served.close();
  }
});
