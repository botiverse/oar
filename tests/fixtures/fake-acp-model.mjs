/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-return, typescript/no-unsafe-member-access, typescript/no-unsafe-argument, typescript/no-unsafe-call -- Standalone untyped fixture module for fake-acp-agent.mjs. */
// The model the fixture "really" runs, regardless of what was requested: the
// silent-fallback shape both real agents have (grok falls back to the default
// when the requested model is not allowed; kimi keeps its own current id).
// Reported in both upstream spellings: kimi's configOptions row and grok's
// models.currentModelId.
import { existsSync } from "node:fs";

const EFFECTIVE_MODEL = "fixture-model-x";
const MODEL_IDS = JSON.parse(process.env.FAKE_ACP_AGY_MODEL_MENU ?? '["fixture-model-x","requested-y"]');
const EFFORT_MENUS = JSON.parse(process.env.FAKE_ACP_AGY_EFFORT_MENUS ?? "{}");
let selectedAgyModel = EFFECTIVE_MODEL;

function modelOption(currentValue) {
  return {
    type: "select",
    id: "model",
    name: "Model",
    category: "model",
    currentValue,
    options: MODEL_IDS.map(value => ({ value, name: value })),
  };
}

// The fixture's reasoning-effort selector, in ACP's `thought_level` category
// under an id of its own (grok says `reasoning_effort`, kimi `thinking`): the
// category is what oar looks for, never the id.
const EFFORT_ID = "fixture_effort";
const EFFORT_LEVELS = ["low", "medium", "high"];

function effortIdForMode(mode) {
  if (mode === "antigravity") { return "thought_level"; }
  if (mode === "kimi-live") { return "thinking"; }
  if (mode === "grok-live") { return "reasoning_effort"; }
  return EFFORT_ID;
}

function effortOption(currentValue, mode, model = selectedAgyModel) {
  return {
    type: "select",
    id: effortIdForMode(mode),
    name: "Effort",
    category: "thought_level",
    currentValue,
    options: (EFFORT_MENUS[model] ?? EFFORT_LEVELS).map((value) => ({ value, name: value })),
  };
}

function currentModelForMode(mode) {
  return mode === "antigravity" || mode === "kimi-live" || mode === "grok-live" ? selectedAgyModel : EFFECTIVE_MODEL;
}

/**
 * `mode` "no-thought-level": an agent that offers no effort selector at all.
 * Mode "antigravity" uses 1.5.0's thought_level id in the same category.
 */
export function modelReport(mode) {
  // "opencode": the open model has no variants, so no effort selector (opencode/big-pickle).
  const effort = mode !== "no-thought-level" && mode !== "opencode";
  const includeModelOption = !(mode === "grok-live" && process.env.FAKE_ACP_GROK_META_ONLY === "1");
  return {
    configOptions: [...(includeModelOption ? [modelOption(EFFECTIVE_MODEL)] : []), ...(effort ? [effortOption("medium", mode)] : [])],
    models: {
      currentModelId: EFFECTIVE_MODEL,
      availableModels: [
        { modelId: EFFECTIVE_MODEL, name: "Fixture X" },
        { modelId: "requested-y", name: "Requested Y" },
      ],
    },
  };
}

function pushedModel(currentValue) {
  return { sessionUpdate: "config_option_update", configOptions: [modelOption(currentValue)] };
}

/**
 * What `session/set_model <modelId>` does. `grok-meta`: the applied model
 * rides in the response `_meta` (xai-grok-shell). `kimi-push`: a
 * config_option_update is emitted BEFORE the request is answered, and the
 * answer itself is empty (kimi-code). Anything else: accepted with an empty
 * answer while the fixture keeps running EFFECTIVE_MODEL.
 */
let grokSetModelCalls = 0;

// oxlint-disable-next-line eslint/max-statements -- Native response variants stay together for the wire fixture.
export function setModelResponse(modelId, mode) {
  if (mode === "grok-live") {
    grokSetModelCalls += 1;
    selectedAgyModel = modelId;
    const reported = process.env.FAKE_ACP_GROK_META_WRAPPED === "1" ? { Ok: modelId } : modelId;
    const noEffort = process.env.FAKE_ACP_GROK_NO_EFFORT_MODEL === modelId;
    const configOptions = [modelOption(modelId), ...(noEffort ? [] : [effortOption("medium", mode, modelId)])];
    if (process.env.FAKE_ACP_GROK_META_ONLY === "1" || (process.env.FAKE_ACP_GROK_NO_OPEN_PUSH === "1" && grokSetModelCalls === 1)) {
      return { response: { _meta: { model: reported } } };
    }
    return {
      pushedUpdate: { sessionUpdate: "config_option_update", configOptions },
      response: { _meta: { model: reported } },
    };
  }
  if (modelId === "grok-meta") {
    return { response: { _meta: { model: "grok-applied" } } };
  }
  if (modelId === "kimi-push") {
    return { pushedUpdate: pushedModel("kimi-pushed"), response: {} };
  }
  if (modelId === "switch-to-z") {
    return { pushedUpdate: pushedModel("fixture-model-z"), response: {} };
  }
  if (mode === "kimi-live") {
    selectedAgyModel = modelId;
    return { pushedUpdate: { sessionUpdate: "config_option_update", configOptions: [modelOption(modelId), effortOption("medium", mode, modelId)] }, response: {} };
  }
  if (mode === "no-thought-level") {
    selectedAgyModel = modelId;
    return { pushedUpdate: { sessionUpdate: "config_option_update", configOptions: [modelOption(modelId)] }, response: {} };
  }
  return { response: {} };
}

/**
 * What `session/set_config_option {configId: "model", value}` does, the way
 * agy CLI 1.5.0 answers it: a known model is applied and answered with
 * the model and effort options, then publishes an asynchronous configuration update. An unknown
 * model is refused `-32602`. In mode
 * "opencode" (1.18.30) `requested-y` has variants, so the answer also lists
 * the effort selector the open model lacked.
 */
function setModelOption(value, mode) {
  if (MODEL_IDS.includes(value) !== true) {
    return { error: { code: -32_602, message: "Invalid params", data: `unknown model ${String(value)}` } };
  }
  const hasEffort = (mode === "antigravity" && EFFORT_MENUS[value] !== null) || (mode === "opencode" && value === "requested-y");
  const effort = hasEffort ? [effortOption("medium", mode, value)] : [];
  const response = { configOptions: [modelOption(value), ...effort] };
  if (mode === "antigravity") { selectedAgyModel = value; }
  return { response, ...(mode === "antigravity" ? { delayedUpdate: { sessionUpdate: "config_option_update", ...response } } : {}) };
}

/**
 * What `session/set_config_option {configId, value}` does to the effort
 * selector, the way grok 1.0.41 / kimi 2.0.0 answer: a known level is applied,
 * pushed as a `config_option_update` (kimi pushes before answering) and
 * answered with every option's current value; an unknown one is refused
 * `-32602 Invalid params`. `sticky` is a level the fixture accepts but does
 * not apply (answered at `medium`), the silent substitution oar must refuse.
 */
// oxlint-disable-next-line eslint/max-statements -- Keep the native refusal variants and successful response adjacent.
export function setConfigOption(params, mode) {
  if (params?.configId === "model") {
    return setModelOption(params.value, mode);
  }
  const effortId = effortIdForMode(mode);
  if (params?.configId !== effortId) {
    return { error: { code: -32_602, message: "Invalid params", data: `unknown config option ${String(params?.configId)}` } };
  }
  if (params.value === "sticky") {
    return { response: { configOptions: [modelOption(EFFECTIVE_MODEL), effortOption("medium")] } };
  }
  if (!EFFORT_LEVELS.includes(params.value)) {
    return { error: { code: -32_602, message: "Invalid params", data: `unknown ${effortId} value` } };
  }
  const configOptions = [modelOption(currentModelForMode(mode)), effortOption(params.value, mode, selectedAgyModel)];
  const update = { sessionUpdate: "config_option_update", configOptions };
  // FAKE_ACP_STALE_EFFORT_ANSWER: answer with the previous level and push the applied one (dim 0.1.0-alpha.29 after a model switch).
  const response = process.env.FAKE_ACP_STALE_EFFORT_ANSWER === "1" ? { configOptions: [configOptions[0], effortOption("low", mode)] } : { configOptions };
  return { ...(mode === "antigravity" ? { delayedUpdate: update } : { pushedUpdate: update }), response };
}

/**
 * Answer `session/set_model` or `session/set_config_option` on the wire:
 * any push first (kimi pushes before it answers), then the answer, or the
 * refusal as a JSON-RPC error.
 */
// oxlint-disable-next-line eslint/max-statements -- Keep the native rejection and exit controls adjacent to the response.
export function answerConfigRequest(message, wire, mode) {
  const outcome = message.method === "session/set_model"
    ? setModelResponse(message.params?.modelId, mode)
    : setConfigOption(message.params, mode);
  if (outcome.error !== undefined) {
    wire.error(message.id, outcome.error.code, outcome.error.message, outcome.error.data);
    return;
  }
  if (mode === "antigravity" && process.env.FAKE_ACP_CONFIG_FAILURE !== undefined) {
    wire.update({ sessionUpdate: "config_option_update", configOptions: [{ id: message.params.configId, currentValue: "previous" }] });
    if (process.env.FAKE_ACP_CONFIG_FAILURE === "rpc") { wire.error(message.id, -32_602, "configuration explicitly refused"); }
    else if (process.env.FAKE_ACP_CONFIG_FAILURE === "exit-after-response") {
      wire.result(message.id, outcome.response);
      setTimeout(() => { process.exit(17); }, 50);
    }
    else { process.exit(17); }
    return;
  }
  if (outcome.pushedUpdate !== undefined && process.env.FAKE_ACP_OMIT_KIMI_PUSH !== "1") {
    const releaseFile = process.env.FAKE_ACP_RELEASE_PUSH_FILE;
    if (releaseFile !== undefined && releaseFile !== "") {
      wire.result(message.id, outcome.response);
      const timer = setInterval(() => {
        if (existsSync(releaseFile) === true) {
          clearInterval(timer);
          wire.update(outcome.pushedUpdate);
        }
      }, 10);
      timer.unref();
      return;
    }
    wire.update(outcome.pushedUpdate);
  }
  wire.result(message.id, outcome.response);
  if (process.env.FAKE_ACP_CONFIG_EXIT_AFTER_REPLY === "1") {
    setTimeout(() => { process.exit(17); }, 20);
  }
  publishDelayedConfig(message, wire, outcome);
}

// oxlint-disable-next-line eslint/max-statements -- Notification variants intentionally share the same configured response.
function publishDelayedConfig(message, wire, outcome) {
  if (outcome.delayedUpdate !== undefined) {
    const model = message.params?.configId === "model";
    if (process.env.FAKE_ACP_OMIT_CONFIG_UPDATE === (model ? "model" : "effort")) { return; }
    let notification = outcome.delayedUpdate;
    if (model && process.env.FAKE_ACP_WRONG_MODEL_UPDATE === "1") {
      notification = { ...notification, configOptions: [modelOption("other-model"), effortOption("medium", "antigravity")] };
    }
    if (!model && process.env.FAKE_ACP_WRONG_EFFORT_UPDATE === "1") {
      notification = { ...notification, configOptions: [modelOption(selectedAgyModel), effortOption("low", "antigravity")] };
    }
    if (process.env.FAKE_ACP_CONFIG_PREFIX_WRONG === (model ? "model" : "effort")) {
      wire.update({ ...notification, configOptions: notification.configOptions.map(option => option.id === message.params.configId ? { ...option, currentValue: "previous" } : option) });
      setTimeout(() => { wire.update(notification); }, 50);
      return;
    }
    setTimeout(() => { wire.update(notification); }, model ? Number(process.env.FAKE_ACP_MODEL_UPDATE_DELAY_MS ?? "0") : 0);
  }
}
