/* oxlint-disable max-statements -- Sequential socket handshake assertions across bad and authenticated clients. */
import { once } from "node:events";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { expect, test } from "vitest";
import { openPiRpcIpcServer } from "../../packages/oar/src/runtimes/pi/rpc/ipc.js";
import { privateSocketTempDir } from "../../packages/oar/src/shared/private-temp.js";

interface TestClient {
  readonly socket: Socket;
  send(line: string): Promise<string>;
  waitForClose(): Promise<void>;
}

async function connectClient(endpoint: string): Promise<TestClient> {
  const socket = createConnection(endpoint);
  await once(socket, "connect");
  const lines = createInterface({ input: socket, crlfDelay: Infinity });
  const queue: ((line: string) => void)[] = [];
  lines.on("error", () => {});
  lines.on("line", (line) => {
    const next = queue.shift();
    next?.(line);
  });
  return {
    socket,
    async send(line: string): Promise<string> {
      const deferred = Promise.withResolvers<string>();
      const onErr = (err: Error): void => { deferred.reject(err); };
      socket.once("error", onErr);
      queue.push((reply) => {
        socket.off("error", onErr);
        deferred.resolve(reply);
      });
      socket.write(`${line}\n`);
      return deferred.promise;
    },
    async waitForClose(): Promise<void> {
      if (socket.destroyed) {
        return;
      }
      await once(socket, "close");
    },
  };
}

async function assertUnauthenticatedProbesRejected(endpoint: string): Promise<void> {
  const badToken = await connectClient(endpoint);
  badToken.socket.on("error", () => {});
  badToken.socket.write(`${JSON.stringify({ type: "config", token: "wrong-token" })}\n`);
  await badToken.waitForClose();

  const oversized = await connectClient(endpoint);
  oversized.socket.on("error", () => {});
  oversized.socket.write("x".repeat(5000));
  await oversized.waitForClose();
}

test("openPiRpcIpcServer rejects unauthenticated probes without burning config, then closes listener after single valid client", async () => {
  const remembered: string[] = [];
  let failures = 0;
  const config = JSON.stringify({ agentDir: "/tmp/pi-agent", servers: [{ name: "s", config: { headers: { Authorization: "Bearer secret" } } }] });
  const ipc = await openPiRpcIpcServer({
    config,
    remember: (key) => { remembered.push(key); },
    failed: () => { failures += 1; },
  });
  try {
    await assertUnauthenticatedProbesRejected(ipc.endpoint);
    expect(failures).toBe(0);
    expect(remembered).toEqual([]);

    const good = await connectClient(ipc.endpoint);
    const receivedConfig = await good.send(JSON.stringify({ type: "config", token: ipc.token }));
    expect(receivedConfig).toBe(config);
    if (process.platform !== "win32") {
      expect(existsSync(ipc.endpoint)).toBe(false);
      expect(existsSync(path.dirname(ipc.endpoint))).toBe(false);
    }

    // On POSIX, the unlinked socket fails immediately with ENOENT. On Windows,
    // NPFS keeps the pipe name busy (0 listening instances, ERROR_PIPE_BUSY)
    // until the authenticated handle closes, then wakes WaitNamedPipe with ENOENT.
    let secondConnected = false;
    const secondOutcome = (async (): Promise<"connected" | "rejected"> => {
      try {
        const unexpected = await connectClient(ipc.endpoint);
        secondConnected = true;
        unexpected.socket.destroy();
        return "connected";
      } catch {
        return "rejected";
      }
    })();

    expect(await good.send(JSON.stringify("provider-key-1"))).toBe("ok");
    expect(await good.send(JSON.stringify("provider-key-2"))).toBe("ok");
    expect(secondConnected).toBe(false);
    expect(remembered).toEqual(["provider-key-1", "provider-key-2"]);
    expect(failures).toBe(0);
    good.socket.destroy();
    ipc.close();
    expect(await secondOutcome).toBe("rejected");
    await expect(connectClient(ipc.endpoint)).rejects.toThrow();
  } finally {
    ipc.close();
  }
});

test("openPiRpcIpcServer supports pipelined auth and provider key in a single write", async () => {
  const remembered: string[] = [];
  const config = JSON.stringify({ ok: true });
  const ipc = await openPiRpcIpcServer({
    config,
    remember: (key) => { remembered.push(key); },
    failed: () => {},
  });
  try {
    const socket = createConnection(ipc.endpoint);
    await once(socket, "connect");
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    const deferred = Promise.withResolvers<string[]>();
    const out: string[] = [];
    socket.once("error", (err: Error) => { deferred.reject(err); });
    lines.on("line", (line) => {
      out.push(line);
      if (out.length === 2) {
        socket.destroy();
        deferred.resolve(out);
      }
    });
    socket.write(`${JSON.stringify({ type: "config", token: ipc.token })}\n${JSON.stringify("pipelined-key")}\n`);
    const replies = await deferred.promise;
    expect(replies).toEqual([config, "ok"]);
    expect(remembered).toEqual(["pipelined-key"]);
  } finally {
    ipc.close();
  }
});

test.skipIf(process.platform === "win32")("privateSocketTempDir falls back to a short root when TMPDIR exceeds sun_path limit", async () => {
  const rootTmp = path.join(tmpdir(), `oar-long-tmpdir-${String(process.pid)}`);
  const deepBase = path.join(rootTmp, "a".repeat(55), "b".repeat(55));
  mkdirSync(deepBase, { recursive: true });
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = deepBase;
  try {
    const dir = await privateSocketTempDir("oar-pi-ipc-", "s");
    const byteLen = Buffer.byteLength(path.join(dir.path, "s"), "utf8");
    dir.remove();
    expect(byteLen).toBeLessThanOrEqual(100);
  } finally {
    if (previous === undefined) { delete process.env.TMPDIR; } else { process.env.TMPDIR = previous; }
    rmSync(rootTmp, { recursive: true, force: true });
  }
});
