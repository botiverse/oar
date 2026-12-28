import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import type { InstallPlanner } from "../../packages/oar/src/contracts/install.js";
import { executableInstallation } from "../../packages/oar/src/shared/installation.js";
import guardedFixtureArgs from "./guard-processes.js";

type Mode = "install" | "elsewhere" | "fail" | "fail-after" | "prompt" | "hang";

interface FakeInstall {
  /** Where the fake installer puts the runtime, and where the probe looks. */
  readonly target: string;
  readonly plan: InstallPlanner;
  readonly probe: ReturnType<typeof executableInstallation>;
  readonly read: () => Record<string, unknown>;
}

export const fakeInstaller = path.join(import.meta.dirname, "fake-installer.mjs");

/** A vendor installer (fixtures/fake-installer.mjs) and a probe that looks only where it installs. */
export function fakeInstall(dir: string, name: string, mode: Mode): FakeInstall {
  const stateFile = path.join(dir, `${name}.json`);
  const target = path.join(dir, process.platform === "win32" ? `${name}.cmd` : name);
  writeFileSync(stateFile, JSON.stringify({ target, mode }));
  const plan: InstallPlanner = async () => {
    await Promise.resolve();
    return {
      kind: "plan",
      steps: [{ command: [process.execPath, ...guardedFixtureArgs(fakeInstaller, stateFile)], display: `install ${name}` }],
      source: "https://example.invalid/install",
      network: true,
      privileges: false,
    };
  };
  const read = (): Record<string, unknown> => {
    const parsed: unknown = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.ok(typeof parsed === "object" && parsed !== null);
    return Object.fromEntries(Object.entries(parsed));
  };
  return { target, plan, probe: executableInstallation("OAR_FIXTURE_INSTALL_BIN", "oar-fixture-not-on-path", [target]), read };
}

type HttpHandler = (req: IncomingMessage, res: ServerResponse) => void;

export async function withDistServer(handler: HttpHandler, run: (baseUrl: string) => Promise<void>): Promise<void> {
  const server: Server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    await run(`http://127.0.0.1:${String(address.port)}`);
  } finally {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  }
}
