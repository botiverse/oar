import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { oiAcpProfile, oiRpcArgs } from "../../../packages/oar/src/community/oi/session.js";
import { acpSession } from "../../../packages/oar/src/shared/acp/session.js";
import { awaitTurnEnd } from "../../../packages/oar/src/observe/turns.js";

const peer = fileURLToPath(new URL("./approval-peer.mjs", import.meta.url));
const installation = { kind: "available", via: "executable", command: process.execPath, version: "0.1.22" } as const;
const start = acpSession({ ...oiAcpProfile, args: options => [peer, ...oiRpcArgs(options)] });

async function withPeer(scenario: string, run: (fixture: {
  readonly options: { cwd: string; env: { OI_PEER_SCENARIO: string } };
  readonly trace: () => Promise<string[]>;
}) => Promise<void>) {
  const cwd = await mkdtemp(path.join(tmpdir(), "oar-oi-peer-"));
  try {
    await run({
      options: { cwd, env: { OI_PEER_SCENARIO: scenario } },
      trace: async () => (await readFile(path.join(cwd, "wire.txt"), "utf8")).trim().split("\n"),
    });
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test.each(["host", "decline"] as const)("oi %s sets the model and confirms ask before dispatching the first prompt", async approvals => {
  await withPeer("ok", async ({ options, trace }) => {
    const session = await start(installation, { ...options, approvals, ephemeral: true, model: "demo/two" });
    try {
      expect("answerApproval" in session).toBe(approvals === "host");
      const prompt = await session.prompt("hello");
      expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
      expect(await trace()).toEqual([
        "rpc --no-save", "initialize", "session/new",
        "session/set_config_option oi-session model demo/two",
        "session/set_config_option oi-session mode ask",
        "session/prompt", "prompt demo/two ask",
      ]);
    } finally {
      await session.dispose();
    }
  });
}, 30_000);

test.each(["legacy", "stale", "error"])("oi fails closed with a %s peer even if a notification claimed success", async scenario => {
  await withPeer(scenario, async ({ options, trace }) => {
    const opening = start(installation, { ...options, approvals: "host" });
    if (scenario === "error") {
      await expect(opening).rejects.toThrow(/oi refused mode/u);
    } else {
      await expect(opening).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "approvals" });
    }
    const messages = await trace();
    expect(messages.filter(line => line !== "session/close")).toEqual([
      "rpc", "initialize", "session/new",
      ...(scenario === "legacy" ? [] : ["session/set_config_option oi-session mode ask"]),
    ]);
  });
}, 30_000);

test("a peer without a permission selector still opens when approvals are omitted", async () => {
  await withPeer("legacy", async ({ options, trace }) => {
    const session = await start(installation, options);
    try {
      expect("answerApproval" in session).toBe(false);
      expect(await trace()).toEqual(["rpc --yolo", "initialize", "session/new"]);
    } finally {
      await session.dispose();
    }
  });
}, 30_000);
