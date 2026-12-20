/* oxlint-disable import/max-dependencies, eslint/max-statements, eslint/max-lines-per-function -- End-to-end multistage toolchain bootstrap, launcher binding, and CLI progress bar verification. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { InstallProgress } from "../packages/oar/src/contracts/install.js";
import { dshInstallMethod } from "../packages/oar/src/runtimes/dsh/install.js";
import { dshInstallation } from "../packages/oar/src/runtimes/dsh/installation.js";
import { runExecutable } from "../packages/oar/src/shared/executable/index.js";
import { oarDataDirectory, oarManagedNpmCandidate, oarNodeToolchainsDirectory } from "../packages/oar/src/shared/install-managed-paths.js";
import { resolveArchiveExtractor } from "../packages/oar/src/shared/install-node-archive.js";
import { npmInstallPlan } from "../packages/oar/src/shared/install-npm.js";
import { defaultInstallHost, planInstaller, scriptInstallPlan, type InstallHost } from "../packages/oar/src/shared/install.js";
import { clearInstallationCache } from "../packages/oar/src/shared/installation.js";
import { renderInstallReport } from "../packages/cli/src/install.js";
import {
  createCliInstallProgressSink,
  formatInstallProgressLine,
  renderDeterminateBar,
  renderIndeterminateBar,
} from "../packages/cli/src/install-progress.js";

type HttpHandler = (req: IncomingMessage, res: ServerResponse) => void;
const tempDirs: string[] = [];
const shellQuote = (val: string): string => `'${val.replaceAll("'", String.raw`'\''`)}'`;

function makeTempDir(prefix: string): string {
  const created = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(created);
  return created;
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
  clearInstallationCache();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function buildFakeNodeDistArchive(
  buildDir: string,
  version: string,
  installedCliVersion: string,
): Promise<{ readonly archiveName: string; readonly archiveBytes: Buffer; readonly sha256: string }> {
  const folderName = `node-v${version}-linux-${process.arch}`;
  const binDir = path.join(buildDir, folderName, "bin");
  mkdirSync(binDir, { recursive: true });

  const fakeNode = path.join(binDir, "node");
  writeFileSync(
    fakeNode,
    `#!/bin/sh\nif [ "$1" = "--version" ] || [ "$1" = "-v" ]; then printf 'v${version}\\n'; exit 0; fi\nOAR_ACTIVE_NODE_VERSION='${version}' exec ${shellQuote(process.execPath)} "$@"\n`,
    { mode: 0o755 },
  );
  chmodSync(fakeNode, 0o755);

  const fakeNpmScript = path.join(binDir, "fake-npm.mjs");
  writeFileSync(
    fakeNpmScript,
    [
      "import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';",
      "import path from 'node:path';",
      "const args = process.argv.slice(2);",
      "const prefixIdx = args.indexOf('--prefix');",
      "const prefix = prefixIdx >= 0 ? args[prefixIdx + 1] : process.env.npm_config_prefix;",
      "if (!prefix) { console.error('missing prefix'); process.exit(1); }",
      "if (process.env.npm_config_loglevel === 'silly') {",
      "  console.error('npm silly placeDep ROOT @deepseek-ai/dsh@0.3.0 OK for: want: 0.3.0');",
      "  console.error('npm silly placeDep ROOT @deepseek-ai/dsh-core@0.3.0 OK for: want: 0.3.0');",
      "  console.error('npm silly reify moves {}');",
      "  console.error('npm silly ADD node_modules/@deepseek-ai/dsh-core');",
      "  console.error('npm silly ADD node_modules/@deepseek-ai/dsh');",
      "}",
      "const outBin = path.join(prefix, 'bin'); mkdirSync(outBin, { recursive: true });",
      "const dshEntry = path.join(outBin, 'dsh');",
      `const body = "#!/usr/bin/env node\\nconst a = process.argv[2];\\nif (a === '--help') { console.log('Usage: dsh [options]'); process.exit(0); }\\nif (a === '--version') { if (process.env.OAR_ACTIVE_NODE_VERSION !== '${version}') { console.error('wrong node'); process.exit(9); } console.log('${installedCliVersion}'); process.exit(0); }\\n";`,
      "writeFileSync(dshEntry, body, { mode: 0o755 }); chmodSync(dshEntry, 0o755);",
      "console.log('added 2 packages in 0.2s');",
    ].join("\n"),
  );
  const fakeNpm = path.join(binDir, "npm");
  writeFileSync(fakeNpm, `#!/usr/bin/env node\nimport(${JSON.stringify(fakeNpmScript)});\n`, { mode: 0o755 });
  chmodSync(fakeNpm, 0o755);

  const archiveName = `${folderName}.tar.gz`;
  const archivePath = path.join(buildDir, archiveName);
  const tarResult = await runExecutable("tar", ["-czf", archivePath, "-C", buildDir, folderName], { timeoutMs: 15_000 });
  assert.equal(tarResult.ok, true, tarResult.stderr);
  const archiveBytes = readFileSync(archivePath);
  const sha256 = createHash("sha256").update(archiveBytes).digest("hex");
  return { archiveName, archiveBytes, sha256 };
}

async function withDistServer(handler: HttpHandler, run: (baseUrl: string) => Promise<void>): Promise<void> {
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

test.skipIf(process.platform !== "linux" || (process.arch !== "x64" && process.arch !== "arm64"))(
  "multistage npm install bootstraps Node 24 LTS when node is too old, reports byte and package progress, and binds #!/usr/bin/env node",
  async () => {
    const scratch = makeTempDir("oar-multistage-e2e-");
    const home = path.join(scratch, "home");
    const oarData = path.join(scratch, "oar-data");
    const oldToolsBin = path.join(scratch, "old-tools");
    const distBuild = path.join(scratch, "dist-build");
    for (const d of [home, oldToolsBin, distBuild]) { mkdirSync(d, { recursive: true }); }

    const oldNode = path.join(oldToolsBin, "node");
    writeFileSync(oldNode, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'v18.19.0'; exit 0; fi\nexit 42\n", { mode: 0o755 });
    chmodSync(oldNode, 0o755);
    const oldNpm = path.join(oldToolsBin, "npm");
    writeFileSync(oldNpm, "#!/bin/sh\nexit 43\n", { mode: 0o755 });
    chmodSync(oldNpm, 0o755);

    const dist = await buildFakeNodeDistArchive(distBuild, "24.24.0", "0.3.0");
    // Pre-create an incomplete/empty `node-v24.24.0` directory to ensure recovery from partial state!
    mkdirSync(path.join(oarData, "toolchains", "node", "node-v24.24.0"), { recursive: true });
    await withDistServer((req, res) => {
      if (req.url === "/SHASUMS256.txt") {
        res.writeHead(200, { "content-type": "text/plain" }).end(`${dist.sha256}  ${dist.archiveName}\n`);
        return;
      }
      if (req.url === `/${dist.archiveName}`) {
        res.writeHead(200, { "content-type": "application/gzip", "content-length": String(dist.archiveBytes.byteLength) });
        const mid = Math.floor(dist.archiveBytes.byteLength / 2);
        res.write(dist.archiveBytes.subarray(0, mid));
        res.end(dist.archiveBytes.subarray(mid));
        return;
      }
      res.writeHead(404).end("not found");
    }, async (baseUrl) => {
      const systemPath = `${oldToolsBin}:/usr/bin:/bin`;
      vi.stubEnv("HOME", home);
      vi.stubEnv("OAR_DATA_DIR", oarData);
      vi.stubEnv("PATH", systemPath);
      vi.stubEnv("OAR_DSH_BIN", "");

      const planner = npmInstallPlan(dshInstallMethod, { ...defaultInstallHost, nodeDistBaseUrl: baseUrl });
      const planned = await planner();
      assert.equal(planned.kind, "plan");
      assert.equal(planned.steps.length, 2);
      expect(planned.steps[0]).toMatchObject({
        stage: "node-toolchain",
        label: "Install Node.js 24 LTS toolchain",
        reason: "node v18.19.0 on PATH does not satisfy ^24.22.3 || >=26.13.1",
      });

      const renderedPlan = renderInstallReport({ runtimeId: "dsh", plan: planned });
      expect(renderedPlan[0]).toBe("dsh\twould run (2 stages):");
      expect(renderedPlan[1]).toContain("1. Install Node.js 24 LTS toolchain");
      expect(renderedPlan[3]).toContain("2. Install @deepseek-ai/dsh via npm");

      const events: InstallProgress[] = [];
      const result = await planInstaller(dshInstallation, planner)({ timeoutMs: 25_000.5, onProgress: (event) => { events.push(event); } });
      assert.equal(result.kind, "installed", JSON.stringify(result));
      assert.equal(result.installation.via, "executable");
      const expectedLauncher = oarManagedNpmCandidate("dsh", process.env, "linux");
      assert.equal(result.installation.command, expectedLauncher);
      assert.doesNotMatch(readFileSync(expectedLauncher, "utf8"), /NPM_CONFIG_PREFIX/u);
      assert.equal(result.installation.version, "0.3.0");
      assert.doesNotMatch(result.output, /npm silly/u);

      expect(events.some((e) => e.stageIndex === 0 && e.unit === "bytes" && e.completed === dist.archiveBytes.byteLength && e.total === dist.archiveBytes.byteLength)).toBe(true);
      expect(events.some((e) => e.stageIndex === 1 && e.unit === "packages" && e.completed === 2 && e.total === 2)).toBe(true);

      clearInstallationCache();
      const probed = await dshInstallation({ env: { HOME: home, OAR_DATA_DIR: oarData, PATH: systemPath } });
      expect(probed).toEqual({
        kind: "available",
        via: "executable",
        command: oarManagedNpmCandidate("dsh", { OAR_DATA_DIR: oarData }, "linux"),
        version: "0.3.0",
      });

      const toolchainsRoot = oarNodeToolchainsDirectory(process.env, "linux");
      expect(existsSync(path.join(toolchainsRoot, "node-v24.24.0"))).toBe(true);
      const secondPlan = await planner();
      assert.equal(secondPlan.kind, "plan");
      assert.equal(secondPlan.steps.length, 1);
      expect(secondPlan.steps[0]?.reason).toContain("using OAR-managed Node.js v24.24.0");
    });
  },
);

test.skipIf(process.platform !== "linux" || (process.arch !== "x64" && process.arch !== "arm64"))(
  "tampered Node toolchain archive fails closed with checksum_mismatch before extraction or npm execution",
  async () => {
    const scratch = makeTempDir("oar-multistage-tamper-");
    const oarData = path.join(scratch, "oar-data");
    const archiveName = `node-v24.24.0-linux-${process.arch}.tar.gz`;
    const tamperedBytes = Buffer.from("tampered-payload");

    await withDistServer((req, res) => {
      if (req.url === "/SHASUMS256.txt") {
        res.writeHead(200, { "content-type": "text/plain" }).end(`${"0".repeat(64)}  ${archiveName}\n`);
        return;
      }
      res.writeHead(200, { "content-type": "application/gzip", "content-length": String(tamperedBytes.length) }).end(tamperedBytes);
    }, async (baseUrl) => {
      vi.stubEnv("OAR_DATA_DIR", oarData);
      const host: InstallHost = { ...defaultInstallHost, locate: (tool) => (tool === "tar" ? "/usr/bin/tar" : null), nodeDistBaseUrl: baseUrl };
      const planner = npmInstallPlan(dshInstallMethod, host);
      const phases: string[] = [];
      const result = await planInstaller(async () => ({ kind: "not_found" }), planner)({
        onProgress: (p) => { phases.push(`${String(p.stageIndex)}:${p.phase}`); },
      });
      expect(result).toMatchObject({ kind: "failed", reason: "checksum_mismatch", exitCode: null });
      assert.match(result.kind === "failed" ? result.output : "", /SHA-256 mismatch/u);
      expect(phases.some((entry) => entry.startsWith("1:"))).toBe(false);
    });
  },
);

test.skipIf(process.platform === "win32")(
  "script installer streams percent progress and isolates throwing or rejecting onProgress callbacks",
  async () => {
    const scratch = makeTempDir("oar-script-progress-");
    const installedBin = path.join(scratch, "tool");
    const scriptBody = `#!/bin/sh\nprintf 'Downloading release...\\n'\nprintf '######## 100.0%%\\n' >&2\nprintf '#!/bin/sh\\necho 1.2.3\\n' > ${JSON.stringify(installedBin)}\nchmod +x ${JSON.stringify(installedBin)}\n`;

    await withDistServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" }).end(scriptBody);
    }, async (baseUrl) => {
      const method = { source: "https://example.invalid/docs", line: `curl -fsSL ${baseUrl}/install.sh | sh`, tools: ["curl", "sh"], writes: () => [scratch], windows: "PowerShell" };
      const probe = async () => (existsSync(installedBin) ? { kind: "available" as const, via: "executable" as const, command: installedBin, version: "1.2.3" } : { kind: "not_found" as const });
      const seen: InstallProgress[] = [];
      let call = 0;
      const onProgress = (event: InstallProgress): unknown => {
        seen.push(event);
        call += 1;
        if (call % 2 === 1) { throw new Error("sync observer crash"); }
        return Promise.reject(new Error("async observer crash"));
      };
      const result = await planInstaller(probe, scriptInstallPlan(method))({ onProgress });
      assert.equal(result.kind, "installed");
      expect(seen.some((e) => e.unit === "percent" && e.completed === 100 && e.total === 100)).toBe(true);
      expect(seen.some((e) => e.message === "Downloading release...")).toBe(true);
    });
  },
);

test("CLI progress bar formatting and TTY / non-TTY sinks render determinate and indeterminate stages cleanly", () => {
  expect(renderDeterminateBar(0.5, 10)).toBe("[█████░░░░░]  50%");
  expect(renderIndeterminateBar(2, 10)).toContain("████");
  const step = { stage: "node-toolchain", label: "Install Node.js 24 LTS toolchain", command: ["oar-node"], display: "oar-node" };
  const line = formatInstallProgressLine({ stageIndex: 0, totalStages: 2, step, phase: "progress", completed: 10 * 1024 * 1024, total: 20 * 1024 * 1024, unit: "bytes", message: "Downloading node" }, 0, 120);
  expect(line).toContain("50%");
  expect(line).toContain("(10.0 MB / 20.0 MB)");

  const ttyChunks: string[] = [];
  const ttySink = createCliInstallProgressSink({ isTTY: true, columns: 100, write: (chunk) => { ttyChunks.push(chunk); return true; } });
  ttySink.onProgress({ stageIndex: 0, totalStages: 2, step, phase: "started" });
  ttySink.onProgress({ stageIndex: 0, totalStages: 2, step, phase: "progress", completed: 50, total: 100, unit: "percent" });
  ttySink.stop();
  expect(ttyChunks.some((chunk) => chunk.includes("50%"))).toBe(true);
  expect(ttyChunks.at(-1)).toBe("\r\u001B[2K");

  const logChunks: string[] = [];
  const logSink = createCliInstallProgressSink({ isTTY: false, write: (chunk) => { logChunks.push(chunk); return true; } });
  logSink.onProgress({ stageIndex: 0, totalStages: 2, step, phase: "started" });
  logSink.onProgress({ stageIndex: 0, totalStages: 2, step, phase: "progress", completed: 5, total: 20, unit: "packages" });
  logSink.onProgress({ stageIndex: 0, totalStages: 2, step, phase: "progress", completed: 20, total: 20, unit: "packages" });
  logSink.stop();
  expect(logChunks).toEqual(["[1/2] Install Node.js 24 LTS toolchain\n", "[1/2] 25% (5/20 packages)\n", "[1/2] 100% (20/20 packages)\n"]);

  const psPath = String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`;
  expect(resolveArchiveExtractor("win32", (tool) => (tool === "tar" ? String.raw`C:\Git\usr\bin\tar.exe` : psPath))).toEqual({
    kind: "powershell",
    command: psPath,
  });
  expect(path.isAbsolute(oarDataDirectory({ OAR_DATA_DIR: "relative-oar-data" }, process.platform))).toBe(true);
});
