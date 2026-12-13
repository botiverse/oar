/**
 * HOST-OWNED WORKSPACE RESUME: resume a conversation across a real unmount
 * and remount at the same absolute `cwd`, using host-supplied shell commands.
 *
 * No provider interface is defined here (docs/design/decisions.md, #1485).
 * The host prepares and verifies the mount before calling `session()`, persists
 * `{ workspaceRef, cwd, runtimeId, nativeSessionId }` together, ensures no
 * writers remain after `dispose()`, persists the tree before unmounting, and
 * verifies the remounted tree carries the expected `.workspace-id` sentinel.
 *
 * To avoid the conversation-memory trap, Turn 1 writes `marker.txt` with
 * `marker1`; after `dispose()`, the host replaces `marker.txt` with `marker2`
 * (never shown in Turn 1) before releasing. Turn 2 must read `marker2` back
 * from the remounted tree.
 *
 * Run:
 *   pnpm tsx experiments/host-workspace-resume/probe.ts <runtime> \
 *     --cwd <abs-path> --ref <id> --wrong-ref <id> \
 *     --restore "<cmd>" --release "<cmd>" [--model <id>] [--state <file>] [--out <dir>]
 *
 * Each host command receives WS_REF and WS_CWD in its environment.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promptAndWait, toolResultText, type Session } from "../../packages/oar/src/index.js";
import { allRuntimes } from "../../sea-trial/harness/runtimes.js";

const SENTINEL_FILE = ".workspace-id";
const MARKER_FILE = "marker.txt";
const TURN_TIMEOUT_MS = 300_000;

interface SavedState {
  readonly workspaceRef: string;
  readonly cwd: string;
  readonly runtimeId: string;
  readonly nativeSessionId: string;
}

interface StepRecord {
  readonly step: string;
  readonly at: string;
  readonly ok: boolean;
  readonly detail: Record<string, unknown>;
}

interface Config {
  readonly runtimeId: string;
  readonly cwd: string;
  readonly ref: string;
  readonly wrongRef: string;
  readonly restore: string;
  readonly release: string;
  readonly model: string | undefined;
  readonly stateFile: string;
  readonly outDir: string;
}

interface VerifyResult {
  readonly ok: boolean;
  readonly reason: string;
  readonly isMountPoint: boolean;
  readonly sentinel: string | null;
}

function readFlag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) {
    return undefined;
  }
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }
  return value;
}

function requireFlag(args: readonly string[], name: string): string {
  const value = readFlag(args, name);
  if (value === undefined || value.length === 0) {
    throw new Error(`Missing required flag ${name}`);
  }
  return value;
}

function parseConfig(argv: readonly string[]): Config {
  const [runtimeId] = argv;
  if (runtimeId === undefined || runtimeId.startsWith("--")) {
    throw new Error("Usage: probe.ts <runtime> --cwd <abs> --ref <id> --wrong-ref <id> --restore <cmd> --release <cmd> [--model <id>] [--state <file>] [--out <dir>]");
  }
  const cwd = requireFlag(argv, "--cwd");
  if (!path.isAbsolute(cwd)) {
    throw new Error(`--cwd must be an absolute path: ${cwd}`);
  }
  const outDir = readFlag(argv, "--out")
    ?? path.join(process.cwd(), "oar-trial-run", `host-workspace-resume-${new Date().toISOString().replaceAll(":", "-")}`);
  const stateFile = readFlag(argv, "--state") ?? path.join(outDir, "state.json");
  return {
    runtimeId,
    cwd,
    ref: requireFlag(argv, "--ref"),
    wrongRef: requireFlag(argv, "--wrong-ref"),
    restore: requireFlag(argv, "--restore"),
    release: requireFlag(argv, "--release"),
    model: readFlag(argv, "--model"),
    stateFile,
    outDir,
  };
}

function runHostCommand(command: string, ref: string, cwd: string): { readonly exitCode: number; readonly output: string } {
  try {
    const out = execFileSync("/bin/sh", ["-c", command], {
      env: { ...process.env, WS_REF: ref, WS_CWD: cwd },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { exitCode: 0, output: out.trim() };
  } catch (error) {
    const status = typeof error === "object" && error !== null && "status" in error && typeof error.status === "number"
      ? error.status
      : 1;
    const stdout = typeof error === "object" && error !== null && "stdout" in error && typeof error.stdout === "string"
      ? error.stdout
      : "";
    const stderr = typeof error === "object" && error !== null && "stderr" in error && typeof error.stderr === "string"
      ? error.stderr
      : "";
    return { exitCode: status, output: `${stdout}\n${stderr}`.trim() };
  }
}

function isMountPoint(dir: string): boolean {
  if (!existsSync(dir)) {
    return false;
  }
  const parent = path.dirname(dir);
  if (parent === dir) {
    return true;
  }
  return lstatSync(dir).dev !== lstatSync(parent).dev;
}

function verifyWorkspace(ref: string, cwd: string): VerifyResult {
  const mounted = isMountPoint(cwd);
  if (!mounted) {
    return { ok: false, reason: "not_a_mount_point", isMountPoint: false, sentinel: null };
  }
  const sentinelPath = path.join(cwd, SENTINEL_FILE);
  if (!existsSync(sentinelPath)) {
    return { ok: false, reason: "missing_sentinel", isMountPoint: true, sentinel: null };
  }
  const sentinel = readFileSync(sentinelPath, "utf8").trim();
  if (sentinel !== ref) {
    return { ok: false, reason: "sentinel_mismatch", isMountPoint: true, sentinel };
  }
  return { ok: true, reason: "ok", isMountPoint: true, sentinel };
}

function saveState(file: string, state: SavedState): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function loadState(file: string): SavedState {
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Saved state is not an object");
  }
  const workspaceRef = "workspaceRef" in parsed ? parsed.workspaceRef : undefined;
  const cwd = "cwd" in parsed ? parsed.cwd : undefined;
  const runtimeId = "runtimeId" in parsed ? parsed.runtimeId : undefined;
  const nativeSessionId = "nativeSessionId" in parsed ? parsed.nativeSessionId : undefined;
  if (typeof workspaceRef !== "string" || typeof cwd !== "string" || typeof runtimeId !== "string" || typeof nativeSessionId !== "string") {
    throw new TypeError("Saved state is missing required string fields");
  }
  return { workspaceRef, cwd, runtimeId, nativeSessionId };
}

function textAfter(session: Session, seq: number): string {
  return session.records()
    .filter((entry) => entry.seq > seq && entry.kind === "frame" && entry.agentPath.length === 0)
    .flatMap((entry) => (entry.kind === "frame" ? entry.body.events : []))
    .flatMap((event) => (event.kind === "text_delta" ? [event.text] : []))
    .join("");
}

function toolOutputs(session: Session, seq: number): string[] {
  return session.records()
    .filter((entry) => entry.seq > seq && entry.kind === "frame")
    .flatMap((entry) => (entry.kind === "frame" ? entry.body.events : []))
    .flatMap((event) => (event.kind === "tool_call_ended" ? [toolResultText(event.content) ?? ""] : []));
}

function recordStep(steps: StepRecord[], entry: Omit<StepRecord, "at">): void {
  const full: StepRecord = { ...entry, at: new Date().toISOString() };
  steps.push(full);
  process.stdout.write(`${entry.step}: ${entry.ok ? "ok" : "fail"} ${JSON.stringify(entry.detail)}\n`);
}

function ensureOk(ok: boolean, message: string): void {
  if (!ok) {
    throw new Error(message);
  }
}

async function run(): Promise<void> {
  const config = parseConfig(process.argv.slice(2));
  if (config.runtimeId === "cybion") {
    throw new Error("cybion runs remotely and does not receive local cwd");
  }
  if (config.runtimeId === "pi-durable") {
    throw new Error("pi-durable dispose() only detaches an observer; confirm no remaining writers in the host before unmounting");
  }

  mkdirSync(config.outDir, { recursive: true });
  const steps: StepRecord[] = [];
  const runtime = allRuntimes.require(config.runtimeId);
  const installation = await runtime.installation?.();
  if (installation?.kind !== "available") {
    throw new Error(`Runtime ${config.runtimeId} is not available: ${installation?.kind ?? "no probe"}`);
  }
  const version = installation.via === "executable" ? installation.version : "unknown";
  recordStep(steps, { step: "probe-runtime", ok: true, detail: { runtimeId: config.runtimeId, version } });

  // Failure path 1: empty / unmounted directory must stop before session().
  const unmountedVerify = verifyWorkspace(config.ref, config.cwd);
  recordStep(steps, {
    step: "failure-unmounted-dir",
    ok: !unmountedVerify.ok,
    detail: { ...unmountedVerify, sessionOpened: false },
  });
  ensureOk(!unmountedVerify.ok, "Expected unmounted directory check to fail before session()");

  // Failure path 2: wrong workspace ref mounted at the same cwd must stop before session().
  const wrongRestore = runHostCommand(config.restore, config.wrongRef, config.cwd);
  ensureOk(wrongRestore.exitCode === 0, `restore wrongRef failed: ${wrongRestore.output}`);
  const wrongVerify = verifyWorkspace(config.ref, config.cwd);
  const wrongRelease = runHostCommand(config.release, config.wrongRef, config.cwd);
  recordStep(steps, {
    step: "failure-wrong-ref",
    ok: !wrongVerify.ok && wrongRelease.exitCode === 0,
    detail: { ...wrongVerify, releaseExitCode: wrongRelease.exitCode, sessionOpened: false },
  });
  ensureOk(!wrongVerify.ok, "Expected wrong-ref verification to fail before session()");
  ensureOk(wrongRelease.exitCode === 0, `release wrongRef failed: ${wrongRelease.output}`);

  // Restore target workspace and verify mount + sentinel before opening session.
  const firstRestore = runHostCommand(config.restore, config.ref, config.cwd);
  ensureOk(firstRestore.exitCode === 0, `restore failed: ${firstRestore.output}`);
  const firstVerify = verifyWorkspace(config.ref, config.cwd);
  recordStep(steps, { step: "restore-and-verify", ok: firstVerify.ok, detail: { ...firstVerify } });
  ensureOk(firstVerify.ok, `Mount verification failed before opening session: ${firstVerify.reason}`);

  // Open session and persist workspace ref + exact cwd + native session id together.
  const modelOption = config.model === undefined ? {} : { model: config.model };
  const session = await runtime.session(installation, { cwd: config.cwd, ...modelOption });
  saveState(config.stateFile, {
    workspaceRef: config.ref,
    cwd: config.cwd,
    runtimeId: config.runtimeId,
    nativeSessionId: session.id,
  });
  recordStep(steps, { step: "open-session", ok: true, detail: { sessionIdLength: session.id.length, stateSaved: true } });

  // Turn 1: agent writes marker1 to marker.txt.
  const marker1 = `turn1-${randomUUID()}`;
  const turn1 = await promptAndWait(
    session,
    `Write the exact text ${marker1} (with no extra commentary in the file) to ${MARKER_FILE} in the current working directory. Reply with ok.`,
    { timeoutMs: TURN_TIMEOUT_MS },
  );
  const marker1Path = path.join(config.cwd, MARKER_FILE);
  const marker1Disk = existsSync(marker1Path) ? readFileSync(marker1Path, "utf8").trim() : null;
  const turn1Ok = turn1.kind === "ended" && marker1Disk === marker1;
  recordStep(steps, {
    step: "turn-1-write",
    ok: turn1Ok,
    detail: {
      outcome: turn1.kind === "ended" ? turn1.outcome : turn1.kind,
      diskMatchesMarker1: marker1Disk === marker1,
    },
  });
  ensureOk(turn1Ok, `Turn 1 did not write expected marker1 (disk=${String(marker1Disk)})`);

  // Dispose ends the runtime process for process-owned runtimes (e.g. dsh, claude).
  await session.dispose();
  recordStep(steps, { step: "dispose", ok: true, detail: { execution: "process" } });

  // Replace marker.txt out-of-band with marker2 (unseen by the agent in Turn 1).
  const marker2 = `host-${randomUUID()}`;
  writeFileSync(marker1Path, `${marker2}\n`, "utf8");
  recordStep(steps, {
    step: "host-rotate-marker",
    ok: readFileSync(marker1Path, "utf8").trim() === marker2,
    detail: { marker2Length: marker2.length, differsFromMarker1: marker2 !== marker1 },
  });

  // Release: host persists changes (e.g. commit) and unmounts.
  const released = runHostCommand(config.release, config.ref, config.cwd);
  const markerVisibleAfterUnmount = existsSync(marker1Path);
  const stillMountedAfterUnmount = isMountPoint(config.cwd);
  const releaseOk = released.exitCode === 0 && !markerVisibleAfterUnmount && !stillMountedAfterUnmount;
  recordStep(steps, {
    step: "release-and-verify-unmounted",
    ok: releaseOk,
    detail: {
      exitCode: released.exitCode,
      markerVisibleAfterUnmount,
      stillMountedAfterUnmount,
    },
  });
  ensureOk(releaseOk, `Release failed or mount still visible: exit=${String(released.exitCode)}`);

  // Reload persisted state and restore at the exact saved cwd string.
  const saved = loadState(config.stateFile);
  const remount = runHostCommand(config.restore, saved.workspaceRef, saved.cwd);
  ensureOk(remount.exitCode === 0, `remount failed: ${remount.output}`);
  const remountVerify = verifyWorkspace(saved.workspaceRef, saved.cwd);
  recordStep(steps, { step: "remount-and-verify", ok: remountVerify.ok, detail: { ...remountVerify } });
  ensureOk(remountVerify.ok, `Remount verification failed before resuming: ${remountVerify.reason}`);

  // Resume with exact saved cwd and nativeSessionId.
  const resumed = await runtime.session(installation, {
    cwd: saved.cwd,
    resume: saved.nativeSessionId,
    ...modelOption,
  });
  const sameNativeSessionId = resumed.id === saved.nativeSessionId;
  recordStep(steps, {
    step: "resume-session",
    ok: sameNativeSessionId,
    detail: { sameNativeSessionId },
  });
  ensureOk(sameNativeSessionId, "Resumed session returned a different native session ID");

  const turn2 = await promptAndWait(
    resumed,
    `Read ${MARKER_FILE} from the current working directory right now using a tool (it may have changed since our last turn) and reply with its exact contents.`,
    { timeoutMs: TURN_TIMEOUT_MS },
  );
  const seq = turn2.kind === "rejected" ? -1 : turn2.result.seq;
  const reply = textAfter(resumed, seq);
  const outputs = toolOutputs(resumed, seq);
  const replyHasMarker2 = reply.includes(marker2);
  const toolSawMarker2 = outputs.some((output) => output.includes(marker2));
  const replyHasMarker1 = reply.includes(marker1);
  const turn2Ok = turn2.kind === "ended" && replyHasMarker2 && toolSawMarker2;
  recordStep(steps, {
    step: "turn-2-read-after-remount",
    ok: turn2Ok,
    detail: {
      outcome: turn2.kind === "ended" ? turn2.outcome : turn2.kind,
      replyHasMarker2,
      toolSawMarker2,
      replyHasStaleMarker1: replyHasMarker1,
    },
  });
  await resumed.dispose();

  // Final release (separate decision from publish/discard).
  const finalRelease = runHostCommand(config.release, saved.workspaceRef, saved.cwd);
  const stillMountedAfterFinalRelease = isMountPoint(saved.cwd);
  const finalReleaseOk = finalRelease.exitCode === 0 && !stillMountedAfterFinalRelease;
  recordStep(steps, {
    step: "final-release",
    ok: finalReleaseOk,
    detail: {
      exitCode: finalRelease.exitCode,
      stillMountedAfterFinalRelease,
    },
  });

  const summary = {
    runtimeId: config.runtimeId,
    version,
    model: config.model ?? null,
    passed: turn2Ok && releaseOk && sameNativeSessionId && finalReleaseOk && firstVerify.ok && remountVerify.ok && !unmountedVerify.ok && !wrongVerify.ok,
    steps,
  };
  writeFileSync(path.join(config.outDir, "results.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  process.stdout.write(`results: ${path.join(config.outDir, "results.json")}\n`);
  ensureOk(summary.passed, "One or more checks failed");
}

await run();
