/* oxlint-disable max-statements -- Live Grok background shell and monitor checks, end to end. */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vitest";
import { grokRuntime, promptAndWait, tasksOf, type Session, type TaskView } from "../../packages/oar/src/index.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { startGrokAimock } from "../harness/aimock-acp.js";

const grokInstallation = grokRuntime.installation;
const grokSession = grokRuntime.session;
const SHORT_WAIT = process.platform === "win32" ? "ping -n 2 127.0.0.1" : "sleep 1";

const hasTools = (request: unknown): boolean => {
  const tools = asRecord(request)?.tools;
  return Array.isArray(tools) && tools.length > 0;
};
const lastMessage = (request: unknown) => {
  const messages = asRecord(request)?.messages;
  return Array.isArray(messages) ? asRecord(messages.at(-1)) : null;
};
const isUserTrigger = (request: unknown, marker: string): boolean => (
  lastMessage(request)?.role === "user" && JSON.stringify(lastMessage(request)?.content ?? "").includes(marker)
);

async function waitForTask(session: Session, nativeType: "bash" | "monitor", timeoutMs = 30_000): Promise<TaskView> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = tasksOf(session.records(), session.id).value.find((task) => task.nativeType === nativeType && task.status !== "running");
    if (view !== undefined && session.status().value.kind === "idle") { return view; }
    // oxlint-disable-next-line no-await-in-loop -- Poll until Grok emits task_completed and finishes its wake turn.
    await delay(100);
  }
  throw new Error(`Timed out waiting for completed ${nativeType} task`);
}

async function retain(name: string, session: Session | undefined): Promise<void> {
  if (session === undefined) { return; }
  const out = path.resolve(process.env.OAR_TRIAL_RUN_DIR ?? "oar-trial-run", "grok-background-tasks");
  await mkdir(out, { recursive: true });
  await writeFile(path.join(out, `${name}.json`), JSON.stringify(session.records(), null, 1));
}

test.skipIf(process.env.OAR_TEST !== "grok-aimock")("Grok projects background shell and monitor lifecycle to task_started and task_ended", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "oar-grok-bg-tasks-"));
  const provider = await startGrokAimock((mock) => {
    mock.on({ predicate: (request) => !hasTools(request) }, { content: "title" });
    mock.on({ predicate: (request) => isUserTrigger(request, "BG_BASH") }, {
      toolCalls: [{ id: "bg-bash-call", name: "run_terminal_command", arguments: JSON.stringify({ command: SHORT_WAIT, description: "background shell probe", block_until_ms: 0 }) }],
    });
    mock.on({ predicate: (request) => isUserTrigger(request, "BG_MONITOR") }, {
      toolCalls: [{ id: "bg-mon-call", name: "monitor", arguments: JSON.stringify({ command: SHORT_WAIT, description: "background monitor probe" }) }],
    });
    mock.on({ predicate: (request) => lastMessage(request)?.role === "tool" }, { content: "started-ok" });
    mock.on({ predicate: () => true }, { content: "woke-ok" });
  });
  let session: Session | undefined = undefined;
  try {
    const installation = await grokInstallation();
    if (installation.kind !== "available") { throw new Error("Grok unavailable"); }
    session = await grokSession(installation, { cwd: root, env: provider.env });
    await promptAndWait(session, "BG_BASH");
    const bashTask = await waitForTask(session, "bash");
    expect(bashTask).toMatchObject({
      taskType: "shell", nativeType: "bash", background: true, status: "completed",
      description: "background shell probe", toolCallId: "bg-bash-call",
    });
    expect(typeof bashTask.outputFile).toBe("string");

    await promptAndWait(session, "BG_MONITOR");
    const monitorTask = await waitForTask(session, "monitor");
    expect(monitorTask).toMatchObject({
      taskType: "shell", nativeType: "monitor", background: true, status: "completed",
      description: "background monitor probe", toolCallId: "bg-mon-call",
    });
    expect(typeof monitorTask.outputFile).toBe("string");
  } catch (error) {
    await retain("background-tasks", session);
    throw error;
  } finally {
    await session?.dispose();
    await provider.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
