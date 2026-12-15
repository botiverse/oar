/**
 * Local readiness evidence for Android Linux/proot hosts. No login, model
 * listing, prompt or tool call. By default only installation probes run.
 * Set OAR_ANDROID_PROOT_SESSION=open-dispose to open and immediately dispose
 * sessions for the named runtimes (or every installed default runtime):
 *
 *   pnpm tsx experiments/android-proot/probe.ts
 *   OAR_ANDROID_PROOT_SESSION=open-dispose pnpm tsx experiments/android-proot/probe.ts pi kimi opencode
 *
 * Run in a trusted cwd. Native session startup can read its own configuration
 * and create empty session metadata. Output intentionally omits commands,
 * account data, environment values, native errors and session identifiers.
 */
/* oxlint-disable eslint/no-await-in-loop -- native startups are deliberately serial on a small device. */
/* oxlint-disable promise/avoid-new -- the open deadline has no native abort signal. */
import { once } from "node:events";
import { constants } from "node:fs";
import { access, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { defaultRuntimes, type InstallationSnapshot, type Session } from "../../packages/oar/src/index.js";
import { extractSemver } from "../../packages/oar/src/shared/semver.js";

interface Check { readonly ok: boolean; readonly detail: string }
type CheckStage = "temp" | "loopbackIpv4" | "procfs";
type SessionOutcome = "not_requested" | "opened_and_disposed" | "failed";

export function checkReport(stage: CheckStage, result: { readonly ok: boolean; readonly error?: unknown }): Check {
  if (!result.ok) { return { ok: false, detail: `${stage}_failed` }; }
  const detail = {
    temp: "private directory, write, atomic rename and symlink passed",
    loopbackIpv4: "IPv4 listen and connect passed",
    procfs: "/proc/self/stat is readable",
  } as const;
  return { ok: true, detail: detail[stage] };
}

export function publicSession(outcome: SessionOutcome, _error?: unknown): SessionOutcome {
  return outcome;
}

export function versionToken(raw: string | undefined): string | undefined {
  const token = extractSemver(raw);
  if (token === undefined || raw === undefined) { return undefined; }
  return raw.split(/\s+/u).some((field) => field === token || field === `v${token}`) ? token : undefined;
}

export function publicInstallation(installation: InstallationSnapshot | "failed" | undefined): Record<string, unknown> | undefined | "failed" {
  if (installation === undefined || installation === "failed") { return installation; }
  const report: Record<string, unknown> = { kind: installation.kind };
  if (installation.kind === "available") {
    report.via = installation.via;
    if (installation.via === "executable") {
      const version = versionToken(installation.version);
      if (version !== undefined) { report.version = version; }
    }
  }
  if (installation.kind === "unsupported") {
    report.code = installation.code;
    if ("installedVersion" in installation) {
      const version = versionToken(installation.installedVersion);
      if (version !== undefined) { report.installedVersion = version; }
    }
    if ("requiredVersion" in installation) {
      const version = versionToken(installation.requiredVersion);
      if (version !== undefined) { report.requiredVersion = version; }
    }
  }
  return report;
}

export function publicRuntimeReport(input: {
  readonly runtime: string;
  readonly installation: InstallationSnapshot | "failed" | undefined;
  readonly elapsedMs: number;
  readonly session: SessionOutcome;
}): Record<string, unknown> {
  return {
    runtime: input.runtime,
    installation: publicInstallation(input.installation),
    elapsedMs: input.elapsedMs,
    session: input.session,
  };
}

async function tempCheck(): Promise<Check> {
  const base = path.resolve(os.tmpdir());
  if (base === "/sdcard" || base.startsWith("/sdcard/")) {
    return { ok: false, detail: "shared_storage" };
  }
  let directory: string | undefined = undefined;
  let result = checkReport("temp", { ok: false });
  try {
    await access(base, constants.W_OK | constants.X_OK);
    directory = await mkdtemp(path.join(base, "oar-android-proot-"));
    const source = path.join(directory, "source");
    const renamed = path.join(directory, "renamed");
    const link = path.join(directory, "link");
    await writeFile(source, "probe", { mode: 0o600 });
    await rename(source, renamed);
    await symlink("renamed", link);
    await readFile(link, "utf8");
    result = checkReport("temp", { ok: true });
  } catch (error) {
    result = checkReport("temp", { ok: false, error });
  } finally {
    if (directory !== undefined) {
      try { await rm(directory, { recursive: true, force: true }); }
      catch (error) { result = checkReport("temp", { ok: false, error }); }
    }
  }
  return result;
}

async function withDeadline<T>(operation: () => Promise<T>, timeoutMs: number): Promise<T> {
  const deadline = Promise.withResolvers<T>();
  const timer = setTimeout(() => { deadline.reject(new Error("host check timed out")); }, timeoutMs);
  try {
    return await Promise.race([operation(), deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function closeServer(server: net.Server, timeoutMs: number): Promise<boolean> {
  server.unref();
  if (!server.listening) { return true; }
  try {
    await withDeadline(async () => {
      const closed = once(server, "close");
      server.close();
      await closed;
    }, timeoutMs);
    return true;
  } catch {
    server.unref();
    return false;
  }
}

export async function loopbackCheck(timeoutMs = 3000, connect = net.createConnection, createServer = net.createServer): Promise<Check> {
  const server = createServer();
  server.unref();
  const peers = new Set<net.Socket>();
  let client: net.Socket | undefined = undefined;
  let finished = false;
  const listenState = { started: false };
  const closeLate = (): void => { if (finished) { void closeServer(server, timeoutMs); } };
  server.once("listening", closeLate);
  server.on("connection", (peer) => {
    peer.unref();
    peer.on("error", () => {});
    if (finished) { peer.destroy(); return; }
    peers.add(peer);
    peer.on("close", () => { peers.delete(peer); });
  });
  let result = checkReport("loopbackIpv4", { ok: false });
  try {
    await withDeadline(async () => {
      const listening = once(server, "listening");
      server.listen(0, "127.0.0.1");
      listenState.started = true;
      await listening;
    }, timeoutMs);
    const address = server.address();
    if (address === null || typeof address === "string") { throw new Error("invalid loopback address"); }
    const connecting = connect({ host: "127.0.0.1", port: address.port });
    client = connecting;
    await withDeadline(async () => { await once(connecting, "connect"); }, timeoutMs);
    result = checkReport("loopbackIpv4", { ok: true });
  } catch (error) {
    result = checkReport("loopbackIpv4", { ok: false, error });
  } finally {
    finished = true;
    if (!listenState.started) {
      server.off("listening", closeLate);
    }
    client?.destroy();
    for (const peer of peers) { peer.destroy(); }
    if (!await closeServer(server, timeoutMs)) { result = checkReport("loopbackIpv4", { ok: false }); }
  }
  return result;
}

async function procfsCheck(): Promise<Check> {
  try {
    const value = await readFile("/proc/self/stat", "utf8");
    return value.trim() === "" ? { ok: false, detail: "procfs_empty" } : checkReport("procfs", { ok: true });
  } catch (error) {
    return checkReport("procfs", { ok: false, error });
  }
}

async function disposeLate(opening: Promise<Session>): Promise<void> {
  try {
    const session = await opening;
    await session.dispose();
  } catch {}
}

async function hostReport(): Promise<Record<string, unknown>> {
  const status = await readFile("/proc/self/status", "utf8").catch(() => "");
  const flag = (name: string): number => Number(new RegExp(`^${name}:\\s*(\\d+)$`, "mu").exec(status)?.[1] ?? 0);
  const androidKernel = /android/iu.test(os.release());
  return {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    androidKernel,
    prootLikely: androidKernel && (flag("TracerPid") !== 0 || flag("NoNewPrivs") !== 0 || flag("Seccomp") !== 0),
    checks: {
      temp: await tempCheck(),
      loopbackIpv4: await loopbackCheck(),
      procfs: await procfsCheck(),
    },
  };
}

async function installationReport(runtimeId: string): Promise<Record<string, unknown>> {
  const runtime = defaultRuntimes.require(runtimeId);
  const started = Date.now();
  try {
    const installation = await runtime.installation?.({ timeoutMs: 20_000 });
    const report = publicRuntimeReport({
      runtime: runtime.id,
      installation,
      elapsedMs: Date.now() - started,
      session: publicSession("not_requested"),
    });
    if (installation?.kind !== "available" || process.env.OAR_ANDROID_PROOT_SESSION !== "open-dispose") { return report; }
    let session: Session | undefined = undefined;
    let disposed = false;
    let timer: NodeJS.Timeout | undefined = undefined;
    const opening = runtime.session(installation, { cwd: process.cwd() });
    try {
      session = await Promise.race([
        opening,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => { reject(new Error("session open exceeded 90 seconds")); }, 90_000);
        }),
      ]);
      await session.dispose();
      disposed = true;
      report.session = publicSession("opened_and_disposed");
    } catch (error) {
      report.session = publicSession("failed", error);
    } finally {
      clearTimeout(timer);
      if (session !== undefined && !disposed) { await session.dispose().catch(() => {}); }
      if (session === undefined) { void disposeLate(opening); }
    }
    report.elapsedMs = Date.now() - started;
    return report;
  } catch {
    return publicRuntimeReport({ runtime: runtime.id, installation: "failed", elapsedMs: Date.now() - started, session: publicSession("not_requested") });
  }
}

async function main(): Promise<void> {
  process.stdout.write(`${JSON.stringify({ kind: "host", ...(await hostReport()) })}\n`);
  for (const runtimeId of process.argv.slice(2).length > 0 ? process.argv.slice(2) : defaultRuntimes.list().map((runtime) => runtime.id)) {
    process.stdout.write(`${JSON.stringify({ kind: "runtime", ...(await installationReport(runtimeId)) })}\n`);
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
