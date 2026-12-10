/* oxlint-disable eslint/max-statements -- Verifies shell quoting and HTTP security guards end-to-end. */
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { handleDaemonRequest, shellQuote, writeBin } from "../apps/harbor/daemon.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

async function statusOf(url: string, init: RequestInit): Promise<number> {
  const response = await fetch(url, init);
  return response.status;
}

test.skipIf(process.platform === "win32")("writeBin single-quotes paths so /bin/sh never expands $(...) or backticks", () => {
  const base = mkdtempSync(path.join(tmpdir(), "oar-harbor-shell-"));
  dirs.push(base);
  const marker = path.join(base, "pwned");
  const trickyDir = path.join(base, `dir-$(touch ${marker})-'quoted'`);
  const script = writeBin(trickyDir, "agent-1");
  const content = readFileSync(script, "utf8");
  expect(content).toContain(`HARBOR_DIR=${shellQuote(trickyDir)}`);

  // Execute only the variable assignment line under /bin/sh to verify zero command substitution.
  const assignment = content.split("\n")[1]?.split(" exec ")[0] ?? "";
  const probe = spawnSync("/bin/sh", ["-c", `${assignment}; printf '%s' "$HARBOR_DIR"`], { encoding: "utf8" });
  expect(probe.status).toBe(0);
  expect(probe.stdout).toBe(trickyDir);
  expect(existsSync(marker)).toBe(false);
});

test("handleDaemonRequest enforces origin, bearer auth, POST method, own routes, and body size limits", async () => {
  const token = "secret-test-token";
  let downCalled = false;
  const routes = {
    "/status": (body: Readonly<Record<string, unknown>>) => ({ ok: true, echo: body.ping ?? null }),
    "/down": () => { downCalled = true; return { stopping: true }; },
  };
  const server = createServer((req, res) => { void handleDaemonRequest(routes, token, req, res); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${String(port)}`;
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  try {
    expect(await statusOf(`${baseUrl}/status`, { method: "POST", headers: { ...auth, origin: "https://evil.example" }, body: "{}" })).toBe(403);
    expect(await statusOf(`${baseUrl}/status`, { method: "POST", body: "{}" })).toBe(401);
    expect(await statusOf(`${baseUrl}/status`, { method: "POST", headers: { authorization: "Bearer wrong" }, body: "{}" })).toBe(401);
    expect(await statusOf(`${baseUrl}/down`, { method: "GET", headers: auth })).toBe(405);
    expect(downCalled).toBe(false);
    expect(await statusOf(`${baseUrl}/toString`, { method: "POST", headers: auth, body: "{}" })).toBe(400);
    expect(await statusOf(`${baseUrl}/status`, { method: "POST", headers: auth, body: "x".repeat(5 * 1024 * 1024) })).toBe(413);

    const ok = await fetch(`${baseUrl}/status`, { method: "POST", headers: auth, body: JSON.stringify({ ping: "pong" }) });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, echo: "pong" });
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
