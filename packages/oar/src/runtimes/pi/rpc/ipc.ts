import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import { privateSocketTempDir, type PrivateTempDir } from "../../../shared/private-temp.js";
import { readPiRpcCredentials } from "./credentials.js";

const MAX_AUTH_BYTES = 4096;
const AUTH_TIMEOUT_MS = 10_000;
const MAX_PENDING_SOCKETS = 64;

export interface PiRpcIpcHandlers {
  readonly config: string;
  readonly remember: (key: string) => void;
  readonly failed: () => void;
}

export interface PiRpcIpcServer {
  readonly endpoint: string;
  readonly token: string;
  close(): void;
}

function validConfigAuth(line: string, expectedToken: Buffer): boolean {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(line);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return false;
  }
  if (!("type" in parsed) || parsed.type !== "config" || !("token" in parsed) || typeof parsed.token !== "string") {
    return false;
  }
  if (Object.keys(parsed).length !== 2) {
    return false;
  }
  const actual = Buffer.from(parsed.token, "utf8");
  return actual.byteLength === expectedToken.byteLength && timingSafeEqual(actual, expectedToken);
}

async function listenExclusive(server: Server, endpoint: string): Promise<void> {
  const ready = Promise.withResolvers<void>();
  const onError = (error: Error): void => {
    server.off("listening", onListening);
    ready.reject(error);
  };
  const onListening = (): void => {
    server.off("error", onError);
    ready.resolve();
  };
  server.once("error", onError);
  server.once("listening", onListening);
  server.listen({ path: endpoint, readableAll: false, writableAll: false, exclusive: true });
  await ready.promise;
}

/**
 * Start a wrapper-safe private local IPC server (`AF_UNIX` inside a `0700`
 * temp directory on POSIX; per-launch Windows named pipe with Windows's default
 * named-pipe DACL, restricting write access to owner/administrators/SYSTEM, and
 * `FILE_FLAG_FIRST_PIPE_INSTANCE` on Windows). Only the first client presenting
 * the 256-bit `token` receives `config` and may register runtime provider keys;
 * the listener closes as soon as that single client authenticates.
 */
export async function openPiRpcIpcServer(handlers: PiRpcIpcHandlers): Promise<PiRpcIpcServer> {
  const token = randomBytes(32).toString("base64url");
  const expectedToken = Buffer.from(token, "utf8");
  let socketDir: PrivateTempDir | null = null;
  const endpoint = process.platform === "win32"
    ? `\\\\.\\pipe\\oar-pi-rpc-${String(process.pid)}-${randomBytes(16).toString("hex")}`
    : path.join((socketDir = await privateSocketTempDir("oar-pi-ipc-", "s")).path, "s");

  let claimed = false;
  let closed = false;
  let listenerOpen = false;
  let authenticatedSocket: Socket | null = null;
  const pending = new Set<Socket>();

  const server = createServer((socket) => {
    socket.unref();
    if (claimed || closed) {
      socket.destroy();
      return;
    }
    if (pending.size >= MAX_PENDING_SOCKETS) {
      const oldest = pending.values().next().value;
      oldest?.destroy();
    }
    pending.add(socket);
    let buffered = Buffer.alloc(0);
    const timer = setTimeout(() => { socket.destroy(); }, AUTH_TIMEOUT_MS);
    timer.unref();
    const detach = (): void => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onEnd);
      socket.off("close", onEnd);
      pending.delete(socket);
    };
    const onEnd = (): void => { detach(); };
    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      const newline = buf.indexOf(0x0A);
      if (newline === -1) {
        if (buffered.byteLength + buf.byteLength > MAX_AUTH_BYTES) {
          detach();
          socket.destroy();
          return;
        }
        buffered = Buffer.concat([buffered, buf]);
        return;
      }
      const lineBytes = Buffer.concat([buffered, buf.subarray(0, newline)]);
      if (lineBytes.byteLength > MAX_AUTH_BYTES || claimed || closed || !validConfigAuth(lineBytes.toString("utf8").replace(/\r$/u, ""), expectedToken)) {
        detach();
        socket.destroy();
        return;
      }
      const remainder = buf.subarray(newline + 1);
      claimed = true;
      detach();
      socket.pause();
      authenticatedSocket = socket;
      closeListener();
      readPiRpcCredentials(socket, handlers.remember, handlers.failed);
      try {
        socket.write(`${handlers.config}\n`);
      } catch {
        handlers.failed();
        socket.destroy();
        return;
      }
      if (remainder.byteLength > 0) {
        socket.unshift(remainder);
      }
      socket.resume();
    };
    socket.on("data", onData);
    socket.on("error", onEnd);
    socket.on("close", onEnd);
  });

  const closeListener = (): void => {
    if (listenerOpen) {
      listenerOpen = false;
      try { server.close(); } catch { /* Already closed. */ }
    }
    for (const candidate of pending) {
      candidate.destroy();
    }
    pending.clear();
    if (socketDir !== null) {
      const dir = socketDir;
      socketDir = null;
      try { dir.remove(); } catch { /* Best-effort private socket dir removal. */ }
    }
  };

  try {
    await listenExclusive(server, endpoint);
    listenerOpen = true;
    server.unref();
    server.on("error", () => { closeListener(); });
  } catch (error) {
    closeListener();
    throw error;
  }

  return {
    endpoint,
    token,
    close() {
      if (closed) {
        return;
      }
      closed = true;
      closeListener();
      authenticatedSocket?.destroy();
      authenticatedSocket = null;
    },
  };
}
