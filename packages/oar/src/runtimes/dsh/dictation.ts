/* oxlint-disable import/max-dependencies -- Dictation composes native startup, validation, catalog, and transcription boundaries. */
import path from "node:path";
import type { Dictation, DictationCatalog, DictationOptions, DictationResult, DictationSource } from "../../contracts/dictation.js";
import type { AvailableInstallation } from "../../contracts/installation.js";
import { readExecutableVersion } from "../../shared/executable/index.js";
import { withQueryDeadline } from "../../shared/executable/query.js";
import { asNumber, asRecord, asRecordList, type JsonRecord } from "../../shared/json.js";
import { semverAtLeast } from "../../shared/semver.js";
import { DSH_READY_TIMEOUT_MS, DshCommandError, dshControl, type DshControl } from "./control.js";
import { dshEnvironment, launchDsh } from "./launch.js";
import { dshHome } from "./profile-startup.js";
import { pcm16WavDataBytes } from "./wav.js";

// DSH's voice-input bundle without the client UI. Never mount these for a coding session.
function speechPlugins(home: string): readonly object[] {
  return [
    { id: "speech-to-text", name: "@deepseek-ai/dsh-experimental-speech-to-text", config: { defaultProvider: "auto", autoOrder: ["deepseek-asr", "sensevoice-local"] } },
    { id: "speech-to-text-sensevoice", name: "@deepseek-ai/dsh-experimental-speech-to-text-sensevoice", config: { dataRoot: path.join(home, "speech-to-text", "sensevoice") } },
    { id: "speech-to-text-deepseek", name: "@deepseek-ai/dsh-speech-to-text-deepseek" },
    { id: "api-speech-to-text", name: "@deepseek-ai/dsh-experimental-api-speech-to-text" },
  ];
}

function stateOf(preparation: JsonRecord): DictationSource["state"] {
  switch (preparation.phase) {
    case "ready": case "standby": case "waking": return "ready";
    case "unprepared": return "needs_preparation";
    case "unavailable": return preparation.reason === "sign-in-required" ? "sign_in_required" : "unavailable";
    case "failed": case "cancelled": return "unavailable";
    default: return "unknown";
  }
}

type Catalog = Extract<DictationCatalog, { kind: "ok" }>;

function readCatalog(raw: JsonRecord): { catalog: Catalog; phases: Map<string, string> } {
  const maxAudioBytes = asNumber(raw.maxAudioBytes);
  const maxDurationSeconds = asNumber(raw.maxDurationSeconds);
  if (!Array.isArray(raw.providers) || maxAudioBytes === null || maxAudioBytes <= 0 || maxDurationSeconds === null || maxDurationSeconds <= 0) {
    throw new Error("Invalid DSH speech catalog");
  }
  const phases = new Map<string, string>();
  const entries = asRecordList(raw.providers).map((provider): DictationSource => {
    const { id, name, location } = provider;
    const preparation = asRecord(provider.preparation);
    if (typeof id !== "string" || !id || phases.has(id) || typeof name !== "string" ||
      (location !== "cloud" && location !== "host-local") || typeof preparation?.phase !== "string") {
      throw new Error("Invalid DSH speech provider");
    }
    phases.set(id, preparation.phase);
    return { id, displayName: name, location, state: stateOf(preparation) };
  });
  return { catalog: { kind: "ok", sources: entries, maxAudioBytes, maxDurationSeconds }, phases };
}

async function withSpeech<T extends Catalog | DictationResult>(
  installation: AvailableInstallation, options: DictationOptions,
  run: (control: DshControl, data: ReturnType<typeof readCatalog>) => Promise<T> | T,
): Promise<T | Extract<DictationCatalog, { kind: "unsupported" }>> {
  if (installation.via !== "executable") { return { kind: "unsupported", reason: "DSH dictation requires its executable" }; }
  try {
    return await withQueryDeadline("DSH dictation", options.timeoutMs ?? DSH_READY_TIMEOUT_MS, async (signal, own) => {
      const env = dshEnvironment(options.env);
      const version = installation.version ?? await readExecutableVersion(installation.command, options.timeoutMs ?? 15_000, undefined, env, signal);
      signal.throwIfAborted();
      if (!semverAtLeast(version, "0.3.0-rc.2")) { return { kind: "unsupported" as const, reason: "DSH dictation requires 0.3.0-rc.2 or newer" }; }
      const cwd = path.resolve(options.cwd);
      const launched = await launchDsh(installation.command, cwd, env, { signal, speechPlugins: speechPlugins(dshHome(env, cwd)) });
      own(launched.child);
      const control = dshControl(launched.child, () => {}, () => "", launched.profileLoaded);
      await control.ready;
      const data = readCatalog(await control.request("dictationSources", {}, null));
      signal.throwIfAborted();
      return run(control, data);
    }, undefined, options.signal);
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof DshCommandError && error.code === "native_method_unavailable") { return { kind: "unsupported", reason: error.message }; }
    throw error;
  }
}

export const sources: Dictation["sources"] = async (installation, options) => {
  const result = await withSpeech(installation, options, (_control, { catalog }) => catalog);
  return result;
};

export const transcribe: Dictation["transcribe"] = async (installation, options) => {
  const { source, wav } = options;
  const { id, location } = source;
  const outcome = await withSpeech<DictationResult>(installation, options, async (control, { catalog, phases }) => {
    const current = catalog.sources.find(entry => entry.id === id);
    if (current === undefined || current.location !== location) { return { kind: "unavailable", code: "source_changed" }; }
    if (current.state !== "ready") { return { kind: "unavailable", code: "not_ready" }; }
    const dataBytes = pcm16WavDataBytes(wav);
    if (dataBytes === null || wav.byteLength > catalog.maxAudioBytes || dataBytes > catalog.maxDurationSeconds * 32_000) {
      return { kind: "unavailable", code: "invalid_audio" };
    }
    try {
      const result = await control.request("transcribe", { providerId: id, location, phase: phases.get(id), audioBase64: Buffer.from(wav).toString("base64") }, null);
      if (result.changed === true) { return { kind: "unavailable", code: "source_changed" }; }
      if (typeof result.text === "string") { return { kind: "ok", text: result.text }; }
    } catch (error) {
      if (!(error instanceof DshCommandError && error.code === "transcription_failed")) { throw error; }
    }
    return { kind: "unavailable", code: "transcription_failed" };
  });
  return outcome;
};
