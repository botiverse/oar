/**
 * Probe Pi's live model and thinking-level setters without a provider request.
 *
 * The probe answers the Session.configure design question in roadmap section 4
 * with the current Pi SDK. It uses the static model catalog, a temporary
 * agentDir, and an in-memory session. Pi's setters still check provider auth,
 * so the probe supplies a successful offline checkAuth result on the SDK
 * model runtime. No model turn or account credential is used.
 *
 * Run with `node --import tsx experiments/pi-live-configure-settings.ts`.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  VERSION,
  SessionManager,
  SettingsManager,
  createAgentSessionFromServices,
  createAgentSessionServices,
} from "@earendil-works/pi-coding-agent";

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
  if (initial === undefined || target === undefined) {
    throw new Error("Pi's static catalog did not contain openai/gpt-4.1 and openai/gpt-5.5");
  }

  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: SessionManager.inMemory(cwd),
    model: initial,
    thinkingLevel: "low",
    noTools: "all",
  });
  await session.setModel(target, { persist: false });
  session.setThinkingLevel("high", { persist: false });
  await settings.flush();
  const afterSessionOnly = await readFile(settingsPath, "utf8");
  console.log(JSON.stringify({
    sdk: VERSION,
    sessionOnly: {
      model: `${session.model?.provider}/${session.model?.id}`,
      thinkingLevel: session.thinkingLevel,
      globalDefaults: { model: settings.getDefaultModel(), effort: settings.getDefaultThinkingLevel() },
      settingsUnchanged: afterSessionOnly === before,
    },
  }, null, 2));

  await session.setModel(initial, { persist: true });
  session.setThinkingLevel("medium", { persist: true });
  await settings.flush();
  const afterPersist = await readFile(settingsPath, "utf8");
  console.log(JSON.stringify({
    explicitPersistence: {
      globalDefaults: { model: settings.getDefaultModel(), effort: settings.getDefaultThinkingLevel() },
      settingsChanged: afterPersist !== afterSessionOnly,
    },
  }, null, 2));
  session.dispose();
} finally {
  await rm(cwd, { recursive: true, force: true });
  await rm(agentDir, { recursive: true, force: true });
}
