import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { createMiniMaxCodeRuntime } from "../../../packages/oar/src/community/minimax-code/index.js";
import { writeFakeNodeBin } from "../../fixtures/fake-node-bin.js";

const runtime = createMiniMaxCodeRuntime();
const prompt = async (): Promise<string> => { throw new Error("No paste-back expected"); };
const challenge = 'console.error("Open: https://example.org/device?user_code=TEST\\nCode: TEST\\nWaiting for authorization…");';
function fixture(body: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "mcode-login-"));
  const command = writeFakeNodeBin(dir, "mcode", body);
  return { installation: { kind: "available", via: "executable", command } as const, remove: () => { rmSync(dir, { recursive: true, force: true }); } };
}

test("mcode remote login delivers the challenge once and waits for native confirmation", async () => {
  const f = fixture(`
    import assert from "node:assert/strict";
    assert.deepEqual(process.argv.slice(2), ["login", "--no-browser", "--region", "global"]);
    assert.equal(process.env.MINIMAX_PROFILE, "test");
    ${challenge}
    ${challenge}
    console.log("Signed in with MiniMax.");
  `);
  const events: unknown[] = [];
  try {
    expect(await runtime.login(f.installation, { prompt, onEvent(event) { events.push(event); } },
      { region: "global", openBrowser: false, env: { MINIMAX_PROFILE: "test" } })).toEqual({ kind: "logged_in" });
    expect(events).toEqual([{ kind: "device_code", verificationUri: "https://example.org/device?user_code=TEST", userCode: "TEST" }]);
  } finally { f.remove(); }
});

test("mcode can confirm an existing login without issuing a challenge", async () => {
  const f = fixture('if (process.argv.slice(2).join(" ") === "login") console.log("Already signed in with MiniMax.");');
  try {
    expect(await runtime.login(f.installation, { prompt, onEvent() { throw new Error(); } })).toEqual({ kind: "logged_in" });
  } finally { f.remove(); }
});

test("an exit without confirmation never reports success or echoes output", async () => {
  const f = fixture('console.error("Open: file:///tmp/x\\nCode: TEST\\nSigned in with MiniMax."); console.log("private-text");');
  try {
    const result = await runtime.login(f.installation, { prompt, onEvent() { throw new Error(); } });
    expect(result).toMatchObject({ kind: "failed", reason: "process_failed" });
    expect(JSON.stringify(result)).not.toMatch(/TEST|private-text/u);
  } finally { f.remove(); }
});

test.each(["abort", "timeout", "throw"])("mcode cleans up a waiting login on %s", async (stop) => {
  const f = fixture(`${challenge} setInterval(() => {}, 1000);`);
  const controller = new AbortController();
  try {
    const result = await runtime.login(f.installation, {
      prompt, signal: controller.signal,
      onEvent() {
        if (stop === "abort") { controller.abort(); }
        if (stop === "throw") { throw new Error("private-text"); }
      },
    }, { timeoutMs: stop === "timeout" ? 50 : 5000 });
    if (stop === "abort") { expect(result).toEqual({ kind: "cancelled" }); }
    else { expect(result).toMatchObject({ kind: "failed", reason: stop === "throw" ? "interaction_failed" : "timed_out" }); }
    expect(JSON.stringify(result)).not.toContain("private-text");
  } finally { f.remove(); }
});
