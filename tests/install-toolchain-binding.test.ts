/* oxlint-disable import/max-dependencies, eslint/max-statements, eslint/max-lines-per-function -- Regression tests for cross-platform npm progress env and shared managed-prefix toolchain binding. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { codebuddyInstallMethod } from "../packages/oar/src/runtimes/codebuddy/install.js";
import { piUpdateCheck, piUpgrade } from "../packages/oar/src/runtimes/pi/update.js";
import {
  oarManagedNpmCandidate,
  oarManagedNpmDirectory,
  oarManagedNpmPackagesPrefix,
  oarNodeToolchainsDirectory,
  readBoundManagedNpmNodeBinDir,
  syncManagedNpmLaunchers,
} from "../packages/oar/src/shared/install-managed-paths.js";
import { executeManagedNpmStep, withNpmProgressEnv } from "../packages/oar/src/shared/install-npm-run.js";
import { npmInstallPlan } from "../packages/oar/src/shared/install-npm.js";
import type { InstallHost } from "../packages/oar/src/shared/install.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const created = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(created);
  return created;
}

function writeExecutable(filePath: string, body: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, body, { mode: 0o755 });
  chmodSync(filePath, 0o755);
}

beforeEach(() => {
  for (const name of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) {
    vi.stubEnv(name, "");
  }
  vi.stubEnv("NO_PROXY", "127.0.0.1");
  vi.stubEnv("no_proxy", "127.0.0.1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("withNpmProgressEnv preserves silly loglevel and logs_max=0 on Windows and POSIX unless overridden", () => {
  const win = withNpmProgressEnv({ KEEP: "1", npm_config_loglevel: "" }, "win32");
  expect(win.injectedSilly).toBe(true);
  expect(win.env.NPM_CONFIG_LOGLEVEL ?? win.env.npm_config_loglevel).toBe("silly");
  expect(win.env.NPM_CONFIG_LOGS_MAX ?? win.env.npm_config_logs_max).toBe("0");
  expect(win.env.KEEP).toBe("1");

  const posix = withNpmProgressEnv({ KEEP: "1" }, "linux");
  expect(posix.injectedSilly).toBe(true);
  expect(posix.env.npm_config_loglevel).toBe("silly");
  expect(posix.env.NPM_CONFIG_LOGLEVEL).toBe("silly");

  const preserved = withNpmProgressEnv({ NPM_CONFIG_LOGLEVEL: "warn" }, "win32");
  expect(preserved.injectedSilly).toBe(false);
  expect(preserved.env.NPM_CONFIG_LOGLEVEL).toBe("warn");
});

test.skipIf(process.platform === "win32")(
  "shared managed npm prefix prefers existing OAR Node 24 toolchain and refuses to downgrade an already-bound newer Node",
  async () => {
    const root = makeTempDir("oar-toolchain-bind-");
    const oarDataDir = path.join(root, "oar-data");
    vi.stubEnv("OAR_DATA_DIR", oarDataDir);

    const managedBin = path.join(oarNodeToolchainsDirectory(process.env, "linux"), "node-v24.24.0", "bin");
    writeExecutable(path.join(managedBin, "node"), "#!/bin/sh\necho v24.24.0\n");
    writeExecutable(path.join(managedBin, "npm"), "#!/bin/sh\necho 11.6.0\n");

    const sys22Dir = path.join(root, "sys-node22", "bin");
    writeExecutable(path.join(sys22Dir, "node"), "#!/bin/sh\necho v22.20.0\n");
    writeExecutable(path.join(sys22Dir, "npm"), "#!/bin/sh\necho /usr/local\n");

    const host: InstallHost = {
      platform: "linux",
      arch: "x64",
      locate: (tool) => (tool === "npm" || tool === "node" ? path.join(sys22Dir, tool) : null),
      unwritable: (dir) => (dir.startsWith("/usr/local") ? "/usr/local" : null),
      nodeVersion: async () => {
        await Promise.resolve();
        return "22.20.0";
      },
    };
    const plan = await npmInstallPlan(codebuddyInstallMethod, host)();
    assert.equal(plan.kind, "plan");
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]?.reason).toContain("using OAR-managed Node.js v24.24.0");

    // Also verify non-downgrade when no managed toolchain exists, only two system Nodes (v24 already bound, v22 runs next).
    rmSync(oarNodeToolchainsDirectory(process.env, "linux"), { recursive: true, force: true });
    const sys24Dir = path.join(root, "O'Reilly node24", "bin");
    writeExecutable(path.join(sys24Dir, "node"), "#!/bin/sh\necho v24.24.0\n");

    const oarNpmDir = oarManagedNpmDirectory(process.env, "linux");
    const packagesPrefix = oarManagedNpmPackagesPrefix(process.env, "linux");
    writeExecutable(path.join(packagesPrefix, "bin", "dsh"), "#!/usr/bin/env node\n");
    syncManagedNpmLaunchers(oarNpmDir, sys24Dir, "linux");
    expect(readBoundManagedNpmNodeBinDir(oarNpmDir, "linux")).toBe(sys24Dir);

    const fakeNpm22 = path.join(sys22Dir, "npm");
    writeExecutable(
      fakeNpm22,
      `#!/bin/sh\nmkdir -p "${packagesPrefix}/bin"\nprintf '#!/usr/bin/env node\\n' > "${packagesPrefix}/bin/codebuddy"\nchmod 755 "${packagesPrefix}/bin/codebuddy"\n`,
    );
    const stepResult = await executeManagedNpmStep(
      {
        platform: "linux",
        oarNpmDir,
        packagesPrefix,
        packageName: "@tencent-ai/codebuddy-code",
        ignoreScripts: false,
        nodeLines: [{ min: "20.0.0" }],
        pinnedSystemToolchain: { npmCommand: fakeNpm22, nodeBinDir: sys22Dir },
      },
      15_000,
      15_000,
      { ...process.env, OAR_DATA_DIR: oarDataDir },
      () => undefined,
    );
    expect(stepResult.outcome).toBe("completed");
    expect(readBoundManagedNpmNodeBinDir(oarNpmDir, "linux")).toBe(sys24Dir);
    expect(readFileSync(oarManagedNpmCandidate("dsh", process.env, "linux"), "utf8")).toContain(String.raw`O'\''Reilly node24`);
    expect(readFileSync(oarManagedNpmCandidate("codebuddy", process.env, "linux"), "utf8")).toContain(String.raw`O'\''Reilly node24`);
  },
);

test.skipIf(process.platform === "win32")(
  "piUpgrade preserves install-time compatible Node binding across symlinks when PATH puts Node 18 first",
  async () => {
    const root = makeTempDir("oar-pi-upgrade-");
    const oarDataDir = path.join(root, "oar-data");
    const sys24Dir = path.join(root, "node24", "bin");
    const sys18Dir = path.join(root, "node18", "bin");
    writeExecutable(path.join(sys24Dir, "node"), `${process.execPath === "" ? "#!/bin/sh" : "#!/bin/sh"}\nexec '${process.execPath}' "$@"\n`);
    writeExecutable(path.join(sys18Dir, "node"), "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo v18.19.0; exit 0; fi\nexit 42\n");

    vi.stubEnv("OAR_DATA_DIR", oarDataDir);
    vi.stubEnv("PATH", `${sys18Dir}:/usr/bin:/bin`);

    const oarNpmDir = oarManagedNpmDirectory(process.env, "linux");
    const packagesPrefix = oarManagedNpmPackagesPrefix(process.env, "linux");
    const stateFile = path.join(root, "pi-version.txt");
    const envCaptureFile = path.join(root, "pi-upgrade-env.txt");
    writeFileSync(stateFile, "1.9.0", "utf8");

    writeExecutable(
      path.join(packagesPrefix, "bin", "pi"),
      [
        "#!/usr/bin/env node",
        "const fs = require('node:fs');",
        `const stateFile = ${JSON.stringify(stateFile)};`,
        `const envFile = ${JSON.stringify(envCaptureFile)};`,
        "const args = process.argv.slice(2);",
        "if (args.includes('--version')) { console.log(fs.readFileSync(stateFile, 'utf8').trim()); process.exit(0); }",
        "if (args[0] === 'update') {",
        "  fs.writeFileSync(envFile, String(process.env.NPM_CONFIG_PREFIX ?? ''));",
        "  fs.writeFileSync(stateFile, '1.10.0');",
        "  process.exit(0);",
        "}",
        "process.exit(1);",
      ].join("\n"),
    );
    syncManagedNpmLaunchers(oarNpmDir, sys24Dir, "linux");

    const userBinDir = path.join(root, "user-bin");
    mkdirSync(userBinDir, { recursive: true });
    const symlinkedPi = path.join(userBinDir, "pi");
    symlinkSync(oarManagedNpmCandidate("pi", process.env, "linux"), symlinkedPi);

    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: "1.10.0" }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const addr = server.address();
      assert.ok(addr !== null && typeof addr === "object");
      const checkUrl = `http://127.0.0.1:${String(addr.port)}/latest`;
      const checkBefore = await piUpdateCheck(checkUrl)({
        kind: "available",
        command: symlinkedPi,
        via: "executable",
        version: "1.9.0",
      });
      expect(checkBefore.kind).toBe("ok");

      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        await Promise.resolve();
        return Response.json({ ok: true, version: "1.10.0" }, { status: 200 });
      });
      const upgraded = await piUpgrade({
        kind: "available",
        command: symlinkedPi,
        via: "executable",
        version: "1.9.0",
      });
      expect(upgraded.kind).toBe("upgraded");
      if (upgraded.kind === "upgraded") {
        expect(upgraded.from).toBe("1.9.0");
        expect(upgraded.to).toBe("1.10.0");
      }
      expect(readFileSync(envCaptureFile, "utf8")).toBe(packagesPrefix);
      expect(readBoundManagedNpmNodeBinDir(oarNpmDir, "linux")).toBe(sys24Dir);
    } finally {
      server.close();
    }
  },
);
