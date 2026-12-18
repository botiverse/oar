/**
 * Probe Claude's live model and effort controls on the stream-json control channel.
 *
 * Phase 1 runs offline in an isolated temporary CLAUDE_CONFIG_DIR / HOME with
 * all host credentials cleared and no prompt turn, exercising built-in model
 * aliases, unknown effort levels, and concrete-model validation refusals
 * (`check_failed` without credentials, `check_unreachable` against a closed
 * loopback port). Phase 2 runs against OAR's local scripted provider
 * (claude-aimock) to exercise concrete model IDs (`claude-opus-4-6`,
 * `claude-haiku-4-5-20251001`), model-induced effort clamping (`xhigh -> high`),
 * effort clearing (`null`), retained flag-setting revival (`opus -> xhigh`),
 * 1-token `/v1/messages` model-validation probes and per-process validation
 * caching, next-turn wire delivery, and zero settings-file persistence.
 *
 * Run with `node --import tsx experiments/claude-live-configure-settings.ts`
 * (or set `OAR_CLAUDE_BIN` to a specific Claude Code executable).
 */
/* oxlint-disable eslint/no-await-in-loop -- Control probes execute sequentially on one live subprocess. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { claudeCredentials } from "../packages/oar/src/runtimes/claude/credentials.js";
import { claudeEnv } from "../packages/oar/src/runtimes/claude/environment.js";
import {
  closeLineProcess,
  readExecutableVersion,
  spawnLineProcess,
} from "../packages/oar/src/shared/executable/index.js";
import { type JsonRecord, asRecord, parseJson } from "../packages/oar/src/shared/json.js";
import { startClaudeAimock } from "../sea-trial/harness/aimock.js";

const claudeCommand = process.env.OAR_CLAUDE_BIN ?? "claude";
const clearedCredentials: Readonly<Record<string, null>> = Object.fromEntries(
  (claudeCredentials.env ?? []).map((entry) => [entry.name, null]),
);

function isolatedClaudeEnv(
  configDir: string,
  extraEnv: Readonly<Record<string, string | undefined>> = {},
): NodeJS.ProcessEnv {
  const overlay: Record<string, string | null> = {
    ...clearedCredentials,
    CLAUDE_CODE_EFFORT_LEVEL: null,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    HTTP_PROXY: null,
    HTTPS_PROXY: null,
    ALL_PROXY: null,
    http_proxy: null,
    https_proxy: null,
    all_proxy: null,
    NO_PROXY: "*",
    no_proxy: "*",
    HOME: configDir,
    USERPROFILE: configDir,
    XDG_CONFIG_HOME: configDir,
    APPDATA: configDir,
    ANTHROPIC_CONFIG_DIR: path.join(configDir, "anthropic"),
    CLAUDE_CONFIG_DIR: configDir,
  };
  for (const [key, value] of Object.entries(extraEnv)) {
    overlay[key] = value ?? null;
  }
  return claudeEnv(overlay);
}

interface AppliedReading {
  readonly model: unknown;
  readonly effort: unknown;
}

interface SpawnOptions {
  readonly cwd: string;
  readonly configDir: string;
  readonly extraEnv?: Readonly<Record<string, string | undefined>> | undefined;
}

interface JsonLinesChild {
  readonly nonControlFrames: JsonRecord[];
  send(message: JsonRecord): Promise<void>;
  next(predicate: (message: JsonRecord) => boolean, timeoutMs?: number): Promise<JsonRecord | null>;
  stderr(): string;
  stop(): Promise<void>;
}

function jsonLines(command: string, args: readonly string[], options: SpawnOptions): JsonLinesChild {
  const child = spawnLineProcess(command, [...args], {
    cwd: options.cwd,
    env: isolatedClaudeEnv(options.configDir, options.extraEnv),
    inheritStderr: false,
    killTree: true,
    shutdown: "stdin",
  });
  const nonControlFrames: JsonRecord[] = [];
  const waiters: { readonly predicate: (message: JsonRecord) => boolean; readonly resolve: (message: JsonRecord | null) => void }[] = [];
  let settledExit = false;

  child.onLine((line) => {
    const message = asRecord(parseJson(line));
    if (message === null) {
      return;
    }
    if (message.type !== "control_response") {
      nonControlFrames.push(message);
    }
    for (const waiter of waiters.filter((candidate) => candidate.predicate(message))) {
      const index = waiters.indexOf(waiter);
      if (index !== -1) {
        waiters.splice(index, 1);
      }
      waiter.resolve(message);
    }
  });
  child.onExit(() => {
    settledExit = true;
    for (const waiter of waiters.splice(0)) {
      waiter.resolve(null);
    }
  });

  return {
    nonControlFrames,
    async send(message): Promise<void> {
      await child.spawned;
      if (!settledExit) {
        child.write(`${JSON.stringify(message)}\n`);
      }
    },
    async next(predicate, timeoutMs = 30_000): Promise<JsonRecord | null> {
      if (settledExit) {
        return null;
      }
      const { promise, resolve } = Promise.withResolvers<JsonRecord | null>();
      const waiter = { predicate, resolve };
      waiters.push(waiter);
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index !== -1) {
          waiters.splice(index, 1);
        }
        resolve(null);
      }, timeoutMs);
      const result = await promise.finally(() => {
        clearTimeout(timer);
      });
      return result;
    },
    stderr(): string {
      return child.diagnostics().stderr.trim();
    },
    async stop(): Promise<void> {
      await closeLineProcess(child);
    },
  };
}

function claudeProcess(options: SpawnOptions): JsonLinesChild {
  return jsonLines(
    claudeCommand,
    [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--dangerously-skip-permissions",
      "--session-id",
      randomUUID(),
      "--model",
      "sonnet",
      "--effort",
      "low",
    ],
    options,
  );
}

async function control(child: JsonLinesChild, request: JsonRecord, sent: JsonRecord[]): Promise<JsonRecord> {
  const requestId = `oar-probe-${randomUUID()}`;
  sent.push(request);
  const answer = child.next((message) => message.type === "control_response" && asRecord(message.response)?.request_id === requestId);
  await child.send({ type: "control_request", request_id: requestId, request });
  const message = await answer;
  const response = asRecord(message?.response);
  assert.ok(response !== null, `Claude did not answer ${String(request.subtype)} (${child.stderr() || "no stderr"})`);
  return response;
}

function applied(answer: JsonRecord): AppliedReading {
  const settings = asRecord(answer.response);
  const actual = asRecord(settings?.applied);
  assert.ok(actual !== null, "get_settings did not return response.applied");
  return { model: actual.model, effort: actual.effort };
}

async function readApplied(child: JsonLinesChild, sent: JsonRecord[]): Promise<AppliedReading> {
  return applied(await control(child, { subtype: "get_settings" }, sent));
}

async function closedLoopbackUrl(): Promise<string> {
  const closed = await startClaudeAimock();
  const baseUrl = closed.env?.ANTHROPIC_BASE_URL;
  await closed.stop();
  assert.equal(typeof baseUrl, "string");
  return String(baseUrl);
}

async function probeUnreachableValidation(cwd: string, configDir: string): Promise<JsonRecord> {
  const baseUrl = await closedLoopbackUrl();
  const sent: JsonRecord[] = [];
  const child = claudeProcess({
    cwd,
    configDir,
    extraEnv: {
      ANTHROPIC_API_KEY: "sk-ant-offline-probe",
      ANTHROPIC_BASE_URL: baseUrl,
    },
  });
  try {
    const initial = await readApplied(child, sent);
    const refused = await control(child, { subtype: "set_model", model: "claude-haiku-4-5-20251001" }, sent);
    assert.equal(refused.subtype, "error");
    assert.equal(refused.error_code, "check_unreachable");
    const after = await readApplied(child, sent);
    assert.equal(after.model, initial.model);
    return {
      request: { subtype: "set_model", model: "claude-haiku-4-5-20251001" },
      acknowledged: refused.subtype,
      errorCode: refused.error_code,
      applied: after,
    };
  } finally {
    await child.stop();
  }
}

async function probeOffline(cwd: string, configDir: string, unreachableConfigDir: string): Promise<JsonRecord> {
  const sent: JsonRecord[] = [];
  const child = claudeProcess({ cwd, configDir });
  let sequence: readonly JsonRecord[] = [];
  try {
    const initial = await readApplied(child, sent);
    assert.equal(typeof initial.model, "string");
    assert.equal(initial.effort, "low");

    const modelAnswer = await control(child, { subtype: "set_model", model: "opus" }, sent);
    assert.equal(modelAnswer.subtype, "success");
    const opus = await readApplied(child, sent);
    assert.match(String(opus.model), /opus/iu);
    assert.equal(asRecord(modelAnswer.response)?.model, opus.model);
    assert.equal(opus.effort, "low");

    const effortAnswer = await control(child, { subtype: "apply_flag_settings", settings: { effortLevel: "high" } }, sent);
    assert.equal(effortAnswer.subtype, "success");
    const high = await readApplied(child, sent);
    assert.equal(high.effort, "high");

    // Claude acknowledges an unsupported effort level with `success` while keeping
    // the previous applied level.
    const unknownAnswer = await control(child, { subtype: "apply_flag_settings", settings: { effortLevel: "bogus" } }, sent);
    assert.equal(unknownAnswer.subtype, "success");
    const afterUnknown = await readApplied(child, sent);
    assert.equal(afterUnknown.effort, high.effort);

    const finalModelAnswer = await control(child, { subtype: "set_model", model: "haiku" }, sent);
    assert.equal(finalModelAnswer.subtype, "success");
    const haiku = await readApplied(child, sent);
    assert.match(String(haiku.model), /haiku/iu);
    assert.equal(asRecord(finalModelAnswer.response)?.model, haiku.model);
    assert.ok(haiku.effort === null || typeof haiku.effort === "string");

    // Concrete model IDs attempt provider validation and fail `check_failed`
    // without credentials, leaving the prior applied model intact.
    const unauthConcrete = await control(child, { subtype: "set_model", model: "claude-haiku-4-5-20251001" }, sent);
    assert.equal(unauthConcrete.subtype, "error");
    assert.equal(unauthConcrete.error_code, "check_failed");
    const afterUnauthConcrete = await readApplied(child, sent);
    assert.equal(afterUnauthConcrete.model, haiku.model);

    sequence = [
      { request: { subtype: "set_model", model: "opus" }, acknowledged: modelAnswer.subtype, response: modelAnswer.response ?? null, applied: opus },
      { request: { subtype: "apply_flag_settings", settings: { effortLevel: "high" } }, acknowledged: effortAnswer.subtype, applied: high },
      { request: { subtype: "apply_flag_settings", settings: { effortLevel: "bogus" } }, acknowledged: unknownAnswer.subtype, applied: afterUnknown },
      { request: { subtype: "set_model", model: "haiku" }, acknowledged: finalModelAnswer.subtype, response: finalModelAnswer.response ?? null, applied: haiku },
      {
        request: { subtype: "set_model", model: "claude-haiku-4-5-20251001" },
        acknowledged: unauthConcrete.subtype,
        errorCode: unauthConcrete.error_code,
        applied: afterUnauthConcrete,
      },
    ];
  } finally {
    await child.stop();
  }

  const unreachable = await probeUnreachableValidation(cwd, unreachableConfigDir);
  return {
    noModelTurn: true,
    sequence,
    unreachableValidation: unreachable,
    controlRequestSubtypes: sent.map((request) => request.subtype),
  };
}

async function probeAimock(cwd: string, configDir: string): Promise<JsonRecord> {
  const aimock = await startClaudeAimock(undefined, { captureRaw: true });
  try {
    const sent: JsonRecord[] = [];
    const child = claudeProcess({ cwd, configDir, extraEnv: aimock.env });
    try {
      await readApplied(child, sent);
      const transitions: JsonRecord[] = [];
      for (const request of [
        { subtype: "set_model", model: "opus" },
        { subtype: "apply_flag_settings", settings: { effortLevel: "xhigh" } },
        { subtype: "set_model", model: "claude-opus-4-6" },
        { subtype: "set_model", model: "claude-haiku-4-5-20251001" },
        { subtype: "set_model", model: "opus" },
        { subtype: "set_model", model: "claude-opus-4-6" },
      ] satisfies readonly JsonRecord[]) {
        const beforeRaw = aimock.raw.length;
        const ack = await control(child, request, sent);
        assert.equal(ack.subtype, "success");
        const state = await readApplied(child, sent);
        if (request.subtype === "set_model") {
          assert.equal(asRecord(ack.response)?.model, state.model);
        }
        const validationCalls = aimock.raw
          .slice(beforeRaw)
          .filter((entry) => entry.path.includes("/v1/messages"))
          .map((entry) => {
            const body = asRecord(entry.body);
            return { model: body?.model, maxTokens: body?.max_tokens };
          });
        transitions.push({
          request,
          acknowledged: ack.subtype,
          response: ack.response ?? null,
          applied: state,
          validationCalls,
        });
      }

      const [opusStep, xhighStep, clampedStep, clearedStep, revivedStep, reclampedStep] = transitions;
      assert.ok(
        opusStep !== undefined &&
          xhighStep !== undefined &&
          clampedStep !== undefined &&
          clearedStep !== undefined &&
          revivedStep !== undefined &&
          reclampedStep !== undefined,
        "expected six transitions",
      );

      // 1. Short alias `opus` skips provider validation; `xhigh` applies on Opus 5.5.
      assert.deepStrictEqual(opusStep.validationCalls, []);
      assert.equal(asRecord(xhighStep.applied)?.effort, "xhigh");
      // 2. Concrete `claude-opus-4-6` validates once with a 1-token `/v1/messages` probe and clamps `xhigh` to `high`.
      assert.deepStrictEqual(clampedStep.validationCalls, [{ model: "claude-opus-4-6", maxTokens: 1 }]);
      assert.deepStrictEqual(clampedStep.applied, { model: "claude-opus-4-6", effort: "high" });
      // 3. Concrete `claude-haiku-4-5-20251001` validates once with a 1-token probe and clears `applied.effort` to `null`.
      assert.deepStrictEqual(clearedStep.validationCalls, [{ model: "claude-haiku-4-5-20251001", maxTokens: 1 }]);
      assert.deepStrictEqual(clearedStep.applied, { model: "claude-haiku-4-5-20251001", effort: null });
      // 4. Switching back to `opus` revives `xhigh` from in-memory flagSettings; switching back to `claude-opus-4-6` reuses cached validation.
      assert.deepStrictEqual(revivedStep.validationCalls, []);
      assert.equal(asRecord(revivedStep.applied)?.effort, "xhigh");
      assert.deepStrictEqual(reclampedStep.validationCalls, []);
      assert.deepStrictEqual(reclampedStep.applied, { model: "claude-opus-4-6", effort: "high" });
      // 5. Validation probes emit no stream frames and leave session.model_usage empty.
      assert.deepStrictEqual(child.nonControlFrames, []);
      const usageBeforeTurn = await control(child, { subtype: "get_usage", skip_behaviors: true }, sent);
      assert.deepStrictEqual(asRecord(asRecord(usageBeforeTurn.response)?.session)?.model_usage, {});

      // 6. Next prompt turn carries the live-configured model and clamped effort on the wire.
      const beforeTurn = aimock.raw.length;
      const resultFrame = child.next((message) => message.type === "result");
      await child.send({ type: "user", message: { role: "user", content: "hello" } });
      const result = await resultFrame;
      assert.ok(result !== null, "Claude did not emit result frame for scripted turn");
      const turnRequests = aimock.raw
        .slice(beforeTurn)
        .filter((entry) => entry.path.includes("/v1/messages"))
        .map((entry) => {
          const body = asRecord(entry.body);
          return {
            model: body?.model,
            effort: asRecord(body?.output_config)?.effort ?? null,
          };
        });
      assert.deepStrictEqual(turnRequests, [{ model: "claude-opus-4-6", effort: "high" }]);

      const [configEntries, cwdEntries] = await Promise.all([readdir(configDir), readdir(cwd)]);
      const settingsFilesCreated = configEntries.includes("settings.json") || cwdEntries.includes(".claude");
      assert.equal(settingsFilesCreated, false, "live setters must not write user or project settings.json");

      return {
        transitions,
        nonControlFramesBeforeTurn: 0,
        sessionModelUsageBeforeTurn: {},
        nextTurnRequests: turnRequests,
        settingsFilesCreated,
      };
    } finally {
      await child.stop();
    }
  } finally {
    await aimock.stop();
  }
}

const root = await mkdtemp(path.join(tmpdir(), "oar-claude-live-configure-"));
try {
  const offlineCwd = path.join(root, "offline-cwd");
  const offlineCfg = path.join(root, "offline-cfg");
  const unreachableCfg = path.join(root, "unreachable-cfg");
  const aimockCwd = path.join(root, "aimock-cwd");
  const aimockCfg = path.join(root, "aimock-cfg");
  await Promise.all([
    mkdir(offlineCwd, { recursive: true }),
    mkdir(offlineCfg, { recursive: true }),
    mkdir(unreachableCfg, { recursive: true }),
    mkdir(aimockCwd, { recursive: true }),
    mkdir(aimockCfg, { recursive: true }),
  ]);

  const offline = await probeOffline(offlineCwd, offlineCfg, unreachableCfg);
  const aimock = await probeAimock(aimockCwd, aimockCfg);
  const version = await readExecutableVersion(claudeCommand, 15_000, undefined, isolatedClaudeEnv(offlineCfg));
  console.log(JSON.stringify({
    claudeVersion: version ?? "unknown",
    offline,
    aimock,
  }, null, 2));
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
