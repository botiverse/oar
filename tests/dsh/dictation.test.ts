import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, test, vi } from "vitest";
import { dshRuntime } from "../../packages/oar/src/index.js";
import { fakeAgentBinary } from "../fixtures/process-tree.js";
import pcm16Wav from "../fixtures/wav.js";

const cwd = mkdtempSync(path.join(tmpdir(), "oar-dsh-speech-"));
const command = fakeAgentBinary(cwd, [path.resolve(import.meta.dirname, "../fixtures/fake-dsh.mjs")]);
const installation = { kind: "available", via: "executable", command, version: "0.3.0-rc.2" } as const;
const source = { id: "local", location: "host-local" } as const;
const wav = pcm16Wav();
const { dictation } = dshRuntime;
const env = { DSH_HOME: cwd, DEEPSEEK_API_KEY: null };
afterAll(async () => { await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); });

test("dictation waits for the native check and returns a draft from the selected provider only", async () => {
  const marker = path.join(cwd, "sent");
  const opts = { cwd, env: { ...env, FAKE_DSH_SPEECH: marker } };
  expect(await dictation.sources(installation, opts)).toEqual({
    kind: "ok", maxAudioBytes: 1024, maxDurationSeconds: 1,
    sources: [
      { ...source, displayName: "Local", state: "ready" },
      { id: "remote", location: "cloud", displayName: "Cloud", state: "sign_in_required" },
    ],
  });
  expect(existsSync(marker)).toBe(false);
  const selection = { id: "local", location: "host-local" as const };
  const draft = dictation.transcribe(installation, { ...opts, source: selection, wav });
  selection.id = "remote";
  expect(await draft).toEqual({ kind: "ok", text: "draft" });
  expect(readFileSync(marker, "utf8")).toBe("local\n");
});

test("no audio to a stale, replaced or unready source and no automatic fallback", async () => {
  const marker = path.join(cwd, "must-not-send");
  const opts = { cwd, env: { ...env, FAKE_DSH_SPEECH: marker }, wav, source };
  expect(await dictation.transcribe(installation, { ...opts, source: { id: "local", location: "cloud" } })).toMatchObject({ code: "source_changed" });
  expect(await dictation.transcribe(installation, { ...opts, source: { id: "remote", location: "cloud" } })).toMatchObject({ code: "not_ready" });
  expect(await dictation.transcribe(installation, { ...opts, env: { ...opts.env, FAKE_DSH_MODE: "moved" } })).toMatchObject({ code: "source_changed" });
  expect(await dictation.transcribe(installation, { ...opts, wav: new Uint8Array(64).fill(42) })).toMatchObject({ code: "invalid_audio" });
  expect(await dictation.transcribe(installation, { ...opts, wav: new Uint8Array(1025) })).toMatchObject({ code: "invalid_audio" });
  expect(existsSync(marker)).toBe(false);
});

test("dictation refuses old installations and missing methods and contains provider errors", async () => {
  const opts = { cwd, env };
  expect(await dictation.sources({ ...installation, version: "0.3.0-rc.1" }, opts)).toMatchObject({ kind: "unsupported" });
  expect(await dictation.sources(installation, { cwd, env: { ...env, FAKE_DSH_MODE: "no-speech" } })).toMatchObject({ kind: "unsupported" });
});

test("speech diagnostics stay private even with child stderr enabled", async () => {
  const opts = { cwd, env, source, wav };
  const stderr = vi.spyOn(process.stderr, "write");
  vi.stubEnv("OAR_CHILD_STDERR", "inherit");
  try {
    expect(await dictation.transcribe(installation, { ...opts, env: { ...env, FAKE_DSH_MODE: "speech-error" } })).toEqual({ kind: "unavailable", code: "transcription_failed" });
    expect(stderr.mock.calls.map(call => String(call[0])).join("")).not.toContain("private-speech-diagnostic");
  } finally { stderr.mockRestore(); vi.unstubAllEnvs(); }
  expect(await dictation.transcribe(installation, { ...opts, env: { ...env, DEEPSEEK_API_KEY: "sensitive-test-value" } })).toEqual({ kind: "ok", text: "[redacted]" });
});

test("cancel while the recognizer is running and distinguish a deadline", async () => {
  const marker = path.join(cwd, "pending");
  const controller = new AbortController();
  const pending = dictation.transcribe(installation, { cwd, wav, source, signal: controller.signal, env: { ...env, FAKE_DSH_MODE: "speech-hang", FAKE_DSH_SPEECH: marker } });
  try {
    await vi.waitFor(() => { expect(existsSync(marker)).toBe(true); }, { timeout: 5000 });
  } finally { controller.abort(); }
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await expect(dictation.sources(installation, { cwd, env, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
});

test("dictation budgets cover startup and reject overflow", async () => {
  await expect(dictation.sources(installation, { cwd, env, timeoutMs: 1 })).rejects.toMatchObject({ name: "TimeoutError" });
  await expect(dictation.sources(installation, { cwd, env, timeoutMs: 2 ** 31 })).rejects.toThrow(RangeError);
  await expect(dictation.transcribe(installation, { cwd, env, source, wav, timeoutMs: 2 ** 31 })).rejects.toThrow(RangeError);
});
