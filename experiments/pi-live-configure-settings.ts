/**
 * Probe Pi's live model and thinking-level setters without a provider request.
 *
 * The probe answers the Session.configure persistence question in
 * docs/runtimes/live-configure.md on the current Pi SDK and RPC CLI. It uses
 * the static model catalog, a temporary agentDir, an in-memory SDK session,
 * and a `--no-session` RPC subprocess. No model turn or real account credential
 * is used.
 *
 * Run with `node --import tsx experiments/pi-live-configure-settings.ts`.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  RpcClient,
  SessionManager,
  SettingsManager,
  VERSION,
  createAgentSessionFromServices,
  createAgentSessionServices,
} from "@earendil-works/pi-coding-agent";
import { configurePiSdk } from "../packages/oar/src/runtimes/pi/live-configure.js";

async function probeRpcSetters(cwd: string, agentDir: string): Promise<{
  readonly model: string;
  readonly thinkingLevel: string;
}> {
  const cliPath = fileURLToPath(new URL("cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
  const rpc = new RpcClient({
    cliPath,
    cwd,
    env: { PI_CODING_AGENT_DIR: agentDir, OPENAI_API_KEY: "sk-offline-probe" },
    provider: "openai",
    model: "gpt-4.1",
    args: ["--no-session", "--no-tools", "--thinking", "low"],
  });
  await rpc.start();
  try {
    await rpc.setModel("openai", "gpt-5.5");
    await rpc.setThinkingLevel("high");
    const state = await rpc.getState();
    return {
      model: `${String(state.model?.provider)}/${String(state.model?.id)}`,
      thinkingLevel: state.thinkingLevel,
    };
  } finally {
    await rpc.stop();
  }
}

const cwd = await mkdtemp(join(tmpdir(), "oar-pi-live-configure-cwd-"));
const agentDir = await mkdtemp(join(tmpdir(), "oar-pi-live-configure-agent-"));
const settingsPath = join(agentDir, "settings.json");

try {
  const settings = SettingsManager.create(cwd, agentDir);
  settings.setDefaultModelAndProvider("openai", "gpt-4.1");
  settings.setDefaultThinkingLevel("low");
  await settings.flush();
  const before = await readFile(settingsPath, "utf8");

  const services = await createAgentSessionServices({
    cwd,
    agentDir,
    settingsManager: settings,
    resourceLoaderOptions: { noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true },
  });
  const { modelRuntime } = services;
  // oxlint-disable-next-line typescript/promise-function-async -- The offline probe returns an already-settled auth result.
  modelRuntime.checkAuth = (): Promise<{ type: "api_key"; source: "probe" }> => Promise.resolve({ type: "api_key", source: "probe" });
  const initial = modelRuntime.getModel("openai", "gpt-4.1");
  const target = modelRuntime.getModel("openai", "gpt-5.5");
  const secondReasoning = modelRuntime.getModel("openai", "o3");
  if (initial === undefined || target === undefined || secondReasoning === undefined) {
    throw new Error("Pi's static catalog did not contain openai/gpt-4.1, openai/gpt-5.5, and openai/o3");
  }

  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: SessionManager.inMemory(cwd),
    model: initial,
    thinkingLevel: "low",
    noTools: "all",
  });
  try {
    await session.setModel(target);
    session.setThinkingLevel("high");
    await settings.flush();
    const afterDefaultOmitted = await readFile(settingsPath, "utf8");
    const defaultOmitted = {
      model: `${session.model?.provider}/${session.model?.id}`,
      thinkingLevel: session.thinkingLevel,
      globalDefaults: { model: settings.getDefaultModel(), effort: settings.getDefaultThinkingLevel() },
      settingsUnchanged: afterDefaultOmitted === before,
    };
    assert.deepStrictEqual(defaultOmitted, {
      model: "openai/gpt-5.5",
      thinkingLevel: "high",
      globalDefaults: { model: "gpt-4.1", effort: "low" },
      settingsUnchanged: true,
    });

    // When settings.json defines a defaultThinkingLevel, setModel re-reads that
    // configured default instead of keeping an unpersisted session level.
    await session.setModel(secondReasoning);
    const modelSwitchThinkingReset = {
      model: `${session.model?.provider}/${session.model?.id}`,
      thinkingLevelAfterModelSwitch: session.thinkingLevel,
    };
    assert.deepStrictEqual(modelSwitchThinkingReset, {
      model: "openai/o3",
      thinkingLevelAfterModelSwitch: "low",
    });

    await session.setModel(initial, { persist: false });
    await session.setModel(target, { persist: false });
    session.setThinkingLevel("high", { persist: false });
    await settings.flush();
    const afterSessionOnly = await readFile(settingsPath, "utf8");
    const sessionOnly = {
      model: `${session.model?.provider}/${session.model?.id}`,
      thinkingLevel: session.thinkingLevel,
      globalDefaults: { model: settings.getDefaultModel(), effort: settings.getDefaultThinkingLevel() },
      settingsUnchanged: afterSessionOnly === before,
    };
    assert.deepStrictEqual(sessionOnly, defaultOmitted);

    // Inject one failure at Pi's transcript boundary. The real SDK has
    // already changed its in-memory model when it attempts this write.
    const manager = session.sessionManager;
    const append = manager.appendModelChange.bind(manager);
    const modelsAtWrite: string[] = [];
    manager.appendModelChange = (provider, id): string => {
      modelsAtWrite.push(`${session.model?.provider}/${session.model?.id}`);
      if (modelsAtWrite.length === 1) { throw new Error("probe transcript failure"); }
      return append(provider, id);
    };
    try {
      await assert.rejects(configurePiSdk(session, { model: "openai/o3" }), /probe transcript failure/u);
    } finally {
      manager.appendModelChange = append;
    }
    assert.deepStrictEqual(modelsAtWrite, ["openai/o3", "openai/gpt-5.5"]);
    assert.equal(session.model?.id, target.id);
    assert.equal(session.thinkingLevel, "high");
    await settings.flush();
    assert.equal(await readFile(settingsPath, "utf8"), before);

    const rpcState = await probeRpcSetters(cwd, agentDir);
    const afterRpc = await readFile(settingsPath, "utf8");
    const rpcSubprocess = {
      ...rpcState,
      settingsUnchanged: afterRpc === before,
    };
    assert.deepStrictEqual(rpcSubprocess, {
      model: "openai/gpt-5.5",
      thinkingLevel: "high",
      settingsUnchanged: true,
    });

    // Persist values distinct from the initial ("gpt-4.1" / "low") defaults so
    // both setModel and setThinkingLevel persistence are independently checked.
    await session.setModel(initial, { persist: false });
    await session.setModel(target, { persist: true });
    session.setThinkingLevel("medium", { persist: true });
    await settings.flush();
    const afterPersist = await readFile(settingsPath, "utf8");
    const reloaded = SettingsManager.create(cwd, agentDir);
    const explicitPersistence = {
      globalDefaults: { model: reloaded.getDefaultModel(), effort: reloaded.getDefaultThinkingLevel() },
      settingsChanged: afterPersist !== afterSessionOnly,
    };
    assert.deepStrictEqual(explicitPersistence, {
      globalDefaults: { model: "gpt-5.5", effort: "medium" },
      settingsChanged: true,
    });

    console.log(JSON.stringify({
      sdk: VERSION,
      defaultOmitted,
      modelSwitchThinkingReset,
      sessionOnly,
      modelsAtWrite,
      rpcSubprocess,
      explicitPersistence,
    }, null, 2));
  } finally {
    session.dispose();
  }
} finally {
  await rm(cwd, { recursive: true, force: true });
  await rm(agentDir, { recursive: true, force: true });
}
