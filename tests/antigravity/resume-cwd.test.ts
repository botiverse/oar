import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { ResumeCwdError } from "../../packages/oar/src/contracts/resume-cwd-error.js";
import { antigravityAcpProfile } from "../../packages/oar/src/runtimes/antigravity/session.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";

const fixture = fileURLToPath(new URL("../fixtures/fake-acp-missing-resume.mjs", import.meta.url));
const open = acpSession({ ...antigravityAcpProfile, args: [fixture] });
const resume = "missing-session";

function workspace() {
  const temp = mkdtempSync(path.join(tmpdir(), "oar-agy-resume-"));
  const root = realpathSync(temp);
  const decoded = path.join(root, "小米 project");
  const literal = path.join(root, encodeURIComponent("小米 project"));
  mkdirSync(decoded);
  mkdirSync(literal);
  return { root, decoded, literal };
}

interface Reader {
  readonly version: string | undefined;
  readonly capability: "resume" | "load";
}

async function attempt(cwd: string, listed: string, { version, capability }: Reader) {
  const log = path.join(cwd, "calls.txt");
  const agentInfo = version === undefined ? undefined : { name: "Antigravity ACP Server", version };
  const sessions = [{ sessionId: resume, cwd: listed }];
  const scenario = { succeed: true, capability, agentInfo, pages: [{ result: { sessions } }] };
  // Deliberately stale installation metadata. Only this connection knows how it lists old sessions.
  const installation = { kind: "available", via: "executable", command: process.execPath, version: version === "1.5.31" ? "1.5.32" : "1.5.31" } as const;
  const opening = open(installation, { cwd, resume, env: { FAKE_RESUME_CASE: JSON.stringify(scenario), FAKE_ACP_CALL_LOG: log } });
  const failure: unknown = await opening.then(async (session) => session.dispose(), (error: unknown) => error);
  return { failure, calls: readFileSync(log, "utf8").trim().split("\n") };
}

async function expectMismatch(cwd: string, listed: string, version: string) {
  const { failure, calls } = await attempt(cwd, listed, { version, capability: "resume" });
  expect(failure).toBeInstanceOf(ResumeCwdError);
  expect(failure).toMatchObject({ reason: "other_cwd", requestedCwd: cwd, savedCwd: listed });
  expect(calls).toEqual(["initialize", "session/list"]);
}

test.each(["1.5.31", "1.5.32"])("reader %s accepts the saved directory's alias and refuses the other sibling", async (version) => {
  const { root, decoded, literal } = workspace();
  try {
    const legacy = version === "1.5.31";
    const listed = legacy ? pathToFileURL(decoded).pathname : literal;
    const alias = path.join(root, "alias");
    symlinkSync(legacy ? decoded : literal, alias, process.platform === "win32" ? "junction" : "dir");
    await expectMismatch(legacy ? literal : decoded, listed, version);
    expect(await attempt(alias, listed, { version, capability: "resume" })).toEqual({ failure: undefined, calls: ["initialize", "session/list", "session/resume"] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.each([
  { version: undefined, capability: "resume", request: "literal" },
  { version: undefined, capability: "load", request: "decoded" },
  { version: "1.5.32-rc.1", capability: "load", request: "literal" },
  { version: "1.5.32-rc.1", capability: "resume", request: "decoded" },
] as const)("ambiguous listing with reader $version refuses $request before $capability", async ({ version, capability, request }) => {
  const { root, decoded, literal } = workspace();
  try {
    const cwd = request === "literal" ? literal : decoded;
    const { failure, calls } = await attempt(cwd, pathToFileURL(decoded).pathname, { version, capability });
    expect(failure).toBeInstanceOf(ResumeCwdError);
    expect(failure).toMatchObject({ option: "cwd", sessionId: resume, requestedCwd: cwd, reason: "listing_unavailable" });
    expect(failure).not.toHaveProperty("savedCwd");
    expect(calls).toEqual(["initialize", "session/list"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
