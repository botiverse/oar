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
 * account data, environment values and native session identifiers.
 */
/* oxlint-disable eslint/no-await-in-loop -- native startups are deliberately serial on a small device. */
/* oxlint-disable promise/avoid-new -- the open deadline has no native abort signal. */
import { once } from "node:events";
import { constants } from "node:fs";
import { access, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { defaultRuntimes, type InstallationSnapshot, type Session } from "../../packages/oar/src/index.js";

interface Check { readonly ok: boolean; readonly detail: string }

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text.split("\n")[0] ?? "").replaceAll(os.homedir(), "~").slice(0, 300);
}

async function tempCheck(): Promise<Check> {
  const base = path.resolve(os.tmpdir());
  if (base === "/sdcard" || base.startsWith("/sdcard/")) {
    return { ok: false, detail: "TMPDIR is on Android shared storage; use a private Linux filesystem" };
  }
  let directory: string | undefined = undefined;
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
    return { ok: true, detail: "private directory, write, atomic rename and symlink passed" };
  } catch (error) {
    return { ok: false, detail: errorText(error) };
  } finally {
    if (directory !== undefined) { await rm(directory, { recursive: true, force: true }); }
  }
}

async function loopbackCheck(): Promise<Check> {
  const server = net.createServer();
  const peers = new Set<net.Socket>();
  let client: net.Socket | undefined = undefined;
  server.on("connection", (peer) => {
    peers.add(peer);
    peer.on("close", () => { peers.delete(peer); });
    peer.on("error", () => {});
  });
  try {
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    const address = server.address();
    if (address === null || typeof address === "string") { throw new Error("invalid loopback address"); }
    client = net.createConnection({ host: "127.0.0.1", port: address.port });
    await once(client, "connect");
    return { ok: true, detail: "IPv4 listen and connect passed" };
  } catch (error) {
    return { ok: false, detail: errorText(error) };
  } finally {
    client?.destroy();
    for (const peer of peers) { peer.destroy(); }
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
  }
}

async function procfsCheck(): Promise<Check> {
  try {
    const value = await readFile("/proc/self/stat", "utf8");
    return value.trim() === "" ? { ok: false, detail: "/proc/self/stat is empty" } : { ok: true, detail: "/proc/self/stat is readable" };
  } catch (error) {
    return { ok: false, detail: errorText(error) };
  }
}

function publicInstallation(installation: InstallationSnapshot | undefined): Record<string, unknown> | undefined {
  if (installation === undefined) { return undefined; }
  const report: Record<string, unknown> = { kind: installation.kind };
  if (installation.kind === "available") {
    report.via = installation.via;
    if (installation.via === "executable" && installation.version !== undefined) { report.version = installation.version; }
  }
  if (installation.kind === "unsupported") {
    report.code = installation.code;
    report.reason = errorText(installation.reason);
    if ("installedVersion" in installation) { report.installedVersion = installation.installedVersion; }
    if ("requiredVersion" in installation) { report.requiredVersion = installation.requiredVersion; }
  }
  return report;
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
    const report: Record<string, unknown> = {
      runtime: runtime.id,
      installation: publicInstallation(installation),
      elapsedMs: Date.now() - started,
      session: "not_requested",
    };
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
      report.session = "opened_and_disposed";
    } catch (error) {
      report.session = "failed";
      report.sessionError = errorText(error);
    } finally {
      clearTimeout(timer);
      if (session !== undefined && !disposed) { await session.dispose().catch(() => {}); }
      if (session === undefined) { void disposeLate(opening); }
    }
    report.elapsedMs = Date.now() - started;
    return report;
  } catch (error) {
    return { runtime: runtime.id, installation: "failed", error: errorText(error), elapsedMs: Date.now() - started, session: "not_requested" };
  }
}

process.stdout.write(`${JSON.stringify({ kind: "host", ...(await hostReport()) })}\n`);
for (const runtimeId of process.argv.slice(2).length > 0 ? process.argv.slice(2) : defaultRuntimes.list().map((runtime) => runtime.id)) {
  process.stdout.write(`${JSON.stringify({ kind: "runtime", ...(await installationReport(runtimeId)) })}\n`);
}
