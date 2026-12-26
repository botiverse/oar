import { afterEach, expect, test, vi } from "vitest";
import type { SessionOptions } from "../../packages/oar/src/contracts/session.js";
import { UnsupportedOptionError } from "../../packages/oar/src/index.js";
import { codexLaunchSandboxMode } from "../../packages/oar/src/runtimes/codex/options.js";
import { codexSession } from "../../packages/oar/src/runtimes/codex/session.js";
import { asRecord, type JsonRecord } from "../../packages/oar/src/shared/json.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";

const spawnLineProcess = vi.hoisted(() => vi.fn<(command: string, args: readonly string[]) => FakeLineProcess>());
vi.mock("../../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess }));

const installation = { kind: "available", via: "executable", command: "codex" } as const;
const savedSandboxEnv = process.env.OAR_CODEX_SANDBOX;

afterEach(() => {
  spawnLineProcess.mockReset();
  if (savedSandboxEnv === undefined) {
    delete process.env.OAR_CODEX_SANDBOX;
  } else {
    process.env.OAR_CODEX_SANDBOX = savedSandboxEnv;
  }
});

interface RecordedRequest {
  readonly method: string;
  readonly params: JsonRecord;
}

function replyFor(method: string, policy: JsonRecord): JsonRecord {
  if (method === "initialize") { return { userAgent: "codex_cli_rs/0.172.0 (Linux; x86_64)" }; }
  if (method === "config/read") { return { config: { features: { goals: true } } }; }
  if (method === "thread/fork") { return { thread: { id: "fork-thread" }, ...policy }; }
  return { thread: { id: "thread-1" }, ...policy };
}

function fakeAppServer(policy: JsonRecord = {}): { readonly fake: FakeLineProcess; readonly requests: RecordedRequest[]; readonly spawnArgs: () => readonly string[] } {
  const requests: RecordedRequest[] = [];
  const fake = fakeLineProcess((text, child) => {
    const message = asRecord(JSON.parse(text));
    if (typeof message?.id !== "number" || typeof message.method !== "string") { return; }
    const request: RecordedRequest = { method: message.method, params: asRecord(message.params) ?? {} };
    requests.push(request);
    child.emit(`${JSON.stringify({ id: message.id, result: replyFor(request.method, policy) })}\n`);
  });
  spawnLineProcess.mockReturnValue(fake);
  return {
    fake, requests,
    spawnArgs: () => spawnLineProcess.mock.calls[0]?.[1] ?? [],
  };
}

async function openAndDispose(options: Partial<SessionOptions>, policy?: JsonRecord): Promise<{
  readonly requests: RecordedRequest[];
  readonly args: readonly string[];
}> {
  const { requests, spawnArgs } = fakeAppServer(policy);
  const session = await codexSession(installation, { cwd: "/work", ...options });
  const args = spawnArgs();
  await session.dispose();
  return { requests, args };
}

const openModes = [
  ["start", {}, "thread/start"],
  ["resume", { resume: "thread-1" }, "thread/resume"],
  ["fork", { resume: "thread-1", fork: {} }, "thread/fork"],
] as const;

test.each(openModes)("default omits nativePermissions and sends danger-full-access plus approvalPolicy never (%s)", async (label, opts, method) => {
  delete process.env.OAR_CODEX_SANDBOX;
  const { requests, args } = await openAndDispose(opts);
  expect(args, label).toContain('sandbox_mode="danger-full-access"');
  const open = requests.find((request) => request.method === method);
  expect(open?.params.approvalPolicy, label).toBe("never");
  if (method === "thread/start") {
    expect(open?.params, label).not.toHaveProperty("sandbox");
  } else {
    expect(open?.params.sandbox, label).toBe("danger-full-access");
  }
});

test.each(openModes)("omitted nativePermissions still honors OAR_CODEX_SANDBOX while keeping approvalPolicy never (%s)", async (label, opts, method) => {
  process.env.OAR_CODEX_SANDBOX = "workspace-write";
  const { requests, args } = await openAndDispose(opts, { approvalPolicy: "never", sandbox: { type: "workspaceWrite", networkAccess: true } });
  expect(args, label).toContain('sandbox_mode="workspace-write"');
  const open = requests.find((request) => request.method === method);
  expect(open?.params.approvalPolicy, label).toBe("never");
  if (method === "thread/start") {
    expect(open?.params, label).not.toHaveProperty("sandbox");
  } else {
    expect(open?.params.sandbox, label).toBe("workspace-write");
  }
});

test.each(openModes)("OAR_CODEX_SANDBOX inherit omits sandbox_mode and RPC sandbox while keeping approvalPolicy never (%s)", async (label, opts, method) => {
  process.env.OAR_CODEX_SANDBOX = "inherit";
  const { requests, args } = await openAndDispose(opts);
  expect(args.some((arg) => arg.startsWith("sandbox_mode=")), label).toBe(false);
  const open = requests.find((request) => request.method === method);
  expect(open?.params.approvalPolicy, label).toBe("never");
  expect(open?.params, label).not.toHaveProperty("sandbox");
});

test.each(["", "custom-mode"])("unknown OAR_CODEX_SANDBOX %j does not send invalid RPC sandbox on resume or fork", async (mode) => {
  process.env.OAR_CODEX_SANDBOX = mode;
  const resumed = await openAndDispose({ resume: "thread-1" });
  expect(resumed.requests.find((request) => request.method === "thread/resume")?.params).not.toHaveProperty("sandbox");
  spawnLineProcess.mockReset();
  const forked = await openAndDispose({ resume: "thread-1", fork: {} });
  expect(forked.requests.find((request) => request.method === "thread/fork")?.params).not.toHaveProperty("sandbox");
});

test.each([
  ['-c sandbox_mode="workspace-write"', ["-c", 'sandbox_mode="workspace-write"']],
  ['--config default_permissions="read-only"', ["--config", ' default_permissions = "read-only"']],
  ['--config=sandbox_mode="read-only"', ['--config=sandbox_mode="read-only"']],
  ['-c=permissions.default="read-only"', ['-c=permissions.default="read-only"']],
  ['-csandbox_mode="workspace-write"', ['-csandbox_mode="workspace-write"']],
  ['-c permissions .default="read-only"', ["-c", 'permissions .default = "read-only"']],
  ['-c "sandbox_mode"="read-only"', ["-c", '"sandbox_mode"="read-only"']],
  ['-c -- -c sandbox_mode="read-only"', ["-c", "--", "-c", 'sandbox_mode="read-only"']],
  ["-s workspace-write", ["-s", "workspace-write"]],
  ["-s=read-only", ["-s=read-only"]],
  ["-sworkspace-write", ["-sworkspace-write"]],
  ["--sandbox workspace-write", ["--sandbox", "workspace-write"]],
  ["--sandbox=read-only", ["--sandbox=read-only"]],
  ["--full-auto", ["--full-auto"]],
  ["--dangerously-bypass-approvals-and-sandbox", ["--dangerously-bypass-approvals-and-sandbox"]],
])("launchArgs sandbox override %s suppresses RPC sandbox on resume and fork", async (_label, launchArgs) => {
  delete process.env.OAR_CODEX_SANDBOX;
  const resumed = await openAndDispose({ resume: "thread-1", launchArgs });
  expect(resumed.requests.find((request) => request.method === "thread/resume")?.params).not.toHaveProperty("sandbox");
  spawnLineProcess.mockReset();
  const forked = await openAndDispose({ resume: "thread-1", fork: {}, launchArgs });
  expect(forked.requests.find((request) => request.method === "thread/fork")?.params).not.toHaveProperty("sandbox");
});

test.each([
  ['-c shell_environment_policy.inherit="core"', ["-c", 'shell_environment_policy.inherit="core"']],
  ['-- -c sandbox_mode="read-only"', ["--", "-c", 'sandbox_mode="read-only"']],
  ["-c sandbox_workspace_write.network_access=true", ["-c", "sandbox_workspace_write.network_access=true"]],
])("unrelated launchArgs %s keep RPC sandbox danger-full-access on resume and fork", async (_label, launchArgs) => {
  delete process.env.OAR_CODEX_SANDBOX;
  const resumed = await openAndDispose({ resume: "thread-1", launchArgs });
  expect(resumed.requests.find((request) => request.method === "thread/resume")?.params.sandbox).toBe("danger-full-access");
  spawnLineProcess.mockReset();
  const forked = await openAndDispose({ resume: "thread-1", fork: {}, launchArgs });
  expect(forked.requests.find((request) => request.method === "thread/fork")?.params.sandbox).toBe("danger-full-access");
});

test.each(openModes)("nativePermissions inherit omits sandbox_mode, sandbox, and approvalPolicy, winning over OAR_CODEX_SANDBOX (%s)", async (label, opts, method) => {
  process.env.OAR_CODEX_SANDBOX = "danger-full-access";
  const { requests, args } = await openAndDispose({ ...opts, nativePermissions: "inherit" });
  expect(args.some((arg) => arg.startsWith("sandbox_mode=")), label).toBe(false);
  const open = requests.find((request) => request.method === method);
  expect(open?.params, label).not.toHaveProperty("approvalPolicy");
  expect(open?.params, label).not.toHaveProperty("sandbox");
});

test("nativePermissions inherit preserves goals and launchArgs while omitting sandbox_mode and approvalPolicy", async () => {
  process.env.OAR_CODEX_SANDBOX = "read-only";
  const { requests, args } = await openAndDispose({
    nativePermissions: "inherit",
    goals: true,
    launchArgs: ["-c", 'shell_environment_policy.inherit="core"'],
  });
  expect(args).toEqual([
    "app-server",
    "-c",
    "features.goals=true",
    "-c",
    'shell_environment_policy.inherit="core"',
    "--listen",
    "stdio://",
  ]);
  expect(requests.find((request) => request.method === "thread/start")?.params).not.toHaveProperty("approvalPolicy");
});

test("unexpected nativePermissions value rejects before spawning app-server", async () => {
  await expect(codexSession(installation, {
    cwd: "/work",
    // @ts-expect-error -- Verify runtime validation rejects values outside the union.
    nativePermissions: "auto",
  })).rejects.toSatisfy((error: unknown) => error instanceof UnsupportedOptionError && error.option === "nativePermissions");
  expect(spawnLineProcess).not.toHaveBeenCalled();
});

const readOnly = { type: "readOnly", networkAccess: false };

test.each(openModes)("workspace-write refuses full access before returning a session (%s)", async (_label, opts, method) => {
  const { fake } = fakeAppServer({ approvalPolicy: "never", sandbox: { type: "dangerFullAccess" } });
  await expect(codexSession(installation, { cwd: "/work", ...opts, env: { OAR_CODEX_SANDBOX: "workspace-write" } }))
    .rejects.toThrow(`codex ${method} did not confirm the requested workspace-write sandbox`);
  expect(fake.killed()).toBe(true);
});

test.each([
  {},
  { approvalPolicy: "never" },
  { approvalPolicy: "never", sandbox: { type: "externalSandbox" } },
  { approvalPolicy: "on-request", sandbox: { type: "workspaceWrite" } },
  { sandbox: readOnly },
])("workspace-write requires a known sandbox and unattended approvals %j", async policy => {
  fakeAppServer(policy);
  await expect(codexSession(installation, { cwd: "/work", env: { OAR_CODEX_SANDBOX: "workspace-write" } }))
    .rejects.toThrow("did not confirm the requested workspace-write sandbox");
});

test("workspace-write accepts a read-only fallback and respects native or host overrides", async () => {
  const env = { OAR_CODEX_SANDBOX: "workspace-write" };
  await openAndDispose({ env }, { approvalPolicy: "never", sandbox: readOnly });
  await openAndDispose({ env, nativePermissions: "inherit" });
  await openAndDispose({ env, launchArgs: ["--sandbox", "danger-full-access"] });
});

test.each(openModes)("read-only refuses an unconfirmed sandbox before returning a session (%s)", async (_label, opts, method) => {
  const { fake } = fakeAppServer({ approvalPolicy: "never", sandbox: { type: "workspaceWrite", networkAccess: false } });
  await expect(codexSession(installation, { cwd: "/work", ...opts, env: { OAR_CODEX_SANDBOX: "read-only" } }))
    .rejects.toThrow(`codex ${method} did not confirm the requested read-only sandbox (reported sandbox.type="workspaceWrite", networkAccess=false, approvalPolicy="never")`);
  expect(fake.killed()).toBe(true);
});

test.each([
  {},
  { approvalPolicy: "never", sandbox: { type: "readOnly" } },
  { approvalPolicy: "never", sandbox: { type: "readOnly", networkAccess: true } },
  { approvalPolicy: "on-request", sandbox: readOnly },
  { sandbox: readOnly },
])("process-wide read-only requires a complete policy reply %j", async policy => {
  process.env.OAR_CODEX_SANDBOX = "read-only";
  fakeAppServer(policy);
  await expect(codexSession(installation, { cwd: "/work" })).rejects.toThrow("did not confirm");
});

test.each(["host", "decline"] as const)("read-only keeps explicit %s approval routing", async approvals => {
  const options = { approvals, nativePermissions: "inherit" as const, env: { OAR_CODEX_SANDBOX: "read-only" } };
  const policy = { approvalPolicy: "on-request", approvalsReviewer: "user" };
  await openAndDispose(options, { ...policy, sandbox: readOnly });
  fakeAppServer(policy);
  await expect(codexSession(installation, { cwd: "/work", ...options })).rejects.toThrow("did not confirm");
});

test("host sandbox launch arguments take precedence over the read-only environment", async () => {
  await openAndDispose({ env: { OAR_CODEX_SANDBOX: "read-only" }, launchArgs: ["-c", 'sandbox_mode="workspace-write"'] });
});

test.each(openModes)("options.env.OAR_CODEX_SANDBOX overrides process.env per session (%s)", async (label, opts, method) => {
  process.env.OAR_CODEX_SANDBOX = "workspace-write";
  const { requests, args } = await openAndDispose({ ...opts, env: { OAR_CODEX_SANDBOX: "read-only" } }, { approvalPolicy: "never", sandbox: readOnly });
  expect(args, label).toContain('sandbox_mode="read-only"');
  const open = requests.find((request) => request.method === method);
  expect(open?.params.approvalPolicy, label).toBe("never");
  expect(open?.params.sandbox, label).toBe(method === "thread/start" ? undefined : "read-only");
});

test.each(openModes)("options.env.OAR_CODEX_SANDBOX inherit skips sandbox_mode and RPC sandbox while keeping approvalPolicy never (%s)", async (label, opts, method) => {
  process.env.OAR_CODEX_SANDBOX = "read-only";
  const { requests, args } = await openAndDispose({ ...opts, env: { OAR_CODEX_SANDBOX: "inherit" } });
  expect(args.some((arg) => arg.startsWith("sandbox_mode=")), label).toBe(false);
  const open = requests.find((request) => request.method === method);
  expect(open?.params.approvalPolicy, label).toBe("never");
  expect(open?.params, label).not.toHaveProperty("sandbox");
});

test.each(openModes)("options.env.OAR_CODEX_SANDBOX null clears inherited process.env back to danger-full-access (%s)", async (label, opts, method) => {
  process.env.OAR_CODEX_SANDBOX = "read-only";
  const { requests, args } = await openAndDispose({ ...opts, env: { OAR_CODEX_SANDBOX: null } });
  expect(args, label).toContain('sandbox_mode="danger-full-access"');
  const open = requests.find((request) => request.method === method);
  expect(open?.params.approvalPolicy, label).toBe("never");
  expect(open?.params.sandbox, label).toBe(method === "thread/start" ? undefined : "danger-full-access");
});

test.each(openModes)("nativePermissions inherit wins over options.env.OAR_CODEX_SANDBOX (%s)", async (label, opts, method) => {
  const { requests, args } = await openAndDispose({ ...opts, nativePermissions: "inherit", env: { OAR_CODEX_SANDBOX: "danger-full-access" } });
  expect(args.some((arg) => arg.startsWith("sandbox_mode=")), label).toBe(false);
  const open = requests.find((request) => request.method === method);
  expect(open?.params, label).not.toHaveProperty("approvalPolicy");
  expect(open?.params, label).not.toHaveProperty("sandbox");
});

test("codexLaunchSandboxMode applies options.env over the inherited env without mutating it", () => {
  const baseEnv: Readonly<NodeJS.ProcessEnv> = { OAR_CODEX_SANDBOX: "workspace-write" };
  expect(codexLaunchSandboxMode({ cwd: "/work" }, baseEnv)).toBe("workspace-write");
  expect(codexLaunchSandboxMode({ cwd: "/work", env: { OAR_CODEX_SANDBOX: "read-only" } }, baseEnv)).toBe("read-only");
  expect(codexLaunchSandboxMode({ cwd: "/work", env: { OAR_CODEX_SANDBOX: null } }, baseEnv)).toBe("danger-full-access");
  expect(codexLaunchSandboxMode({ cwd: "/work", nativePermissions: "inherit", env: { OAR_CODEX_SANDBOX: "read-only" } }, baseEnv)).toBe("inherit");
  expect(baseEnv.OAR_CODEX_SANDBOX).toBe("workspace-write");
});
