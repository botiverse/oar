import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

write({ type: "profile-loaded" }); // Cordis imports this module from the parsed profile.
export const name = "oar-dsh-bridge";

const PROTOCOL = 1;
const AGENT_METHODS = ["followup", "steer", "cancel"];
const INBOX_METHODS = ["remove"];
function write(value) { process.stdout.write(JSON.stringify(value) + "\n"); }

// A native error object can hold anything; only what JSON can carry crosses, so a report never throws into the runtime.
function jsonSafe(value) {
  try { return JSON.stringify(value) === undefined ? undefined : value; } catch { return undefined; }
}

function structured(error, depth = 0) {
  if (error === null || typeof error !== "object") { return { message: String(error) }; }
  const fields = {};
  for (const key of Object.keys(error)) {
    const value = key === "cause" ? undefined : jsonSafe(error[key]);
    if (value !== undefined) { fields[key] = value; }
  }
  const cause = depth < 4 && error.cause !== undefined ? { cause: structured(error.cause, depth + 1) } : {};
  return { ...fields, name: error.name, message: String(error.message), ...cause };
}

function methods(target, names) {
  return Object.fromEntries(names.map((key) => [key, typeof target?.[key] === "function"]));
}

function refusal(code, message, capability) {
  const error = new Error(message);
  error.code = code;
  if (capability !== undefined) { error.capability = capability; }
  return error;
}

function requireMethod(target, key, capability) {
  if (typeof target?.[key] !== "function") {
    throw refusal("native_method_unavailable", "This DSH does not provide " + key + "(), which " + capability + " requires", capability);
  }
}

export function apply(ctx, config) {
  const loader = ctx.get("loader");
  if (typeof loader?.await !== "function") {
    write({ type: "startup-error", error: { message: "This DSH does not provide loader.await(), which starting the bridge requires" }, capability: "startup", code: "native_method_unavailable" });
    return;
  }
  // Activation must not wait for the barrier it observes.
  void (async () => {
    try {
      await loader.await();
      if (config?.sessionLogPlugin !== undefined) {
        const plugin = config.sessionLogPlugin;
        requireMethod(loader, "entries", "sessionLogUpload");
        const entry = [...loader.entries()].find((row) => row.options?.id === plugin.id);
        if (entry === undefined) {
          throw refusal("option_not_applied", "DSH does not mount the " + plugin.id + " plugin, so OAR cannot confirm session-log upload is off", "sessionLogUpload");
        }
        if (entry.options?.name !== plugin.name) {
          throw refusal("option_not_applied", "DSH " + plugin.id + " entry does not match " + plugin.name, "sessionLogUpload");
        }
        if (entry.options?.disabled !== true) {
          if (entry.options?.config?.enabled !== false) {
            throw refusal("option_not_applied", "DSH did not apply enabled: false to " + plugin.id, "sessionLogUpload");
          }
          const fiber = entry.fiber;
          requireMethod(fiber, "await", "sessionLogUpload");
          await fiber.await();
          if (fiber.state !== 2) {
            throw refusal("option_not_applied", "DSH " + plugin.id + " plugin is not active (native state " + fiber.state + ")", "sessionLogUpload");
          }
        }
      }
      boot(ctx, config);
    }
    catch (error) { const native = structured(error); write({ type: "startup-error", error: native, code: native.code, capability: native.capability }); }
  })();
}

function boot(ctx) {
  const agents = ctx.get("agents");
  const persistence = ctx.get("sessionPersistence");

  const jobs = ctx.get("jobs");
  const sessions = ctx.get("sessions");
  const statSessionFile = async (sessionId) => {
    const snapshot = await persistence.stat(sessionId);
    const location = snapshot?.location;
    return typeof location?.path === "string" && location.path.length > 0 ? location.path : undefined;
  };
  const sessionFileOf = async (sessionId, flush = false) => {
    if (typeof persistence?.stat !== "function") { return undefined; }
    const existing = await statSessionFile(sessionId);
    if (existing !== undefined || !flush) { return existing; }
    const session = (typeof sessions?.get === "function" ? sessions.get(sessionId) : undefined) ?? handles.get(sessionId)?.agent?.session;
    if (typeof session?.seq !== "number" || session.seq <= 0) { return undefined; }
    if (typeof sessions?.flush === "function") { await sessions.flush(session); }
    else if (typeof persistence.flush === "function") { await persistence.flush(); }
    return await statSessionFile(sessionId);
  };
  const configureDirectories = (agent, request) => {
    if (request.additionalDirectories?.length > 0) {
      const policy = agent.scope.ctx.get("sandboxPolicy");
      requireMethod(policy, "registerWritableRoot", "additionalDirectories");
      for (const directory of request.additionalDirectories) {
        const unregister = policy.registerWritableRoot(agent.session, directory);
        agent.scope.ctx.effect(() => unregister);
      }
    }
  };
  const configureTools = (agent, request) => {
    if (request.disallowedTools?.length > 0) {
      const tools = agent.scope?.ctx?.tools;
      requireMethod(tools, "restrict", "disallowedTools");
      requireMethod(tools, "get", "disallowedTools");
      requireMethod(agent.scope.ctx, "on", "disallowedTools");
      try { tools.restrict({ deny: request.disallowedTools }); }
      catch (error) { throw refusal("option_not_applied", String(error?.message ?? error), "disallowedTools"); }
      agent.scope.ctx.on("agent/created", ({ agent: created }) => {
        if (created !== agent) { return; }
        for (const name of request.disallowedTools) {
          if (tools.get(name, agent) !== undefined) {
            throw refusal("option_not_applied", "The native tool remains available: " + name, "disallowedTools");
          }
        }
      });
    }
  };
  const configureMaxTokens = (agent, request) => {
    const requested = request.agentOptions?.maxTokens;
    if (requested === undefined) { return; }
    if (agent.options?.maxTokens !== requested) {
      throw refusal("option_not_applied", "DSH did not apply maxTokens " + String(requested), "maxTokens");
    }
  };

  const compacting = new Map();
  const sessionControls = {
    async compact(request) {
      const { agent } = owned(request.sessionId);
      const service = ctx.get("compaction");
      requireMethod(service, "compactNow", "manual compaction");
      if (agent.status !== "idle" || agent.inbox?.nextTurn?.length || admissions.has(agent) || compacting.has(agent)) throw refusal("busy", "DSH has pending input or an active operation");
      const controller = new AbortController();
      compacting.set(agent, controller);
      try { return { result: await service.compactNow(agent, controller.signal, request.commandId) }; }
      finally { compacting.delete(agent); }
    },
    cancelCompaction(request) {
      const { agent } = owned(request.sessionId);
      const controller = compacting.get(agent);
      if (!controller) throw refusal("busy", "No live native compaction target");
      controller.abort();
      return {};
    },
    async stopTask(request) {
      const { agent } = owned(request.sessionId);
      const owner = agent.session.id;
      const job = jobs.get(request.taskId, owner);
      if (job.owner !== owner || (job.kind !== "bash" && job.kind !== "pwsh")) {
        throw refusal("unsupported_task", "DSH can stop only a shell job owned by this session");
      }
      const result = jobs.kill(job.id, owner, "Stopped by host");
      if (result !== "requested") { throw refusal("job_finished", "DSH reports that this shell job already finished"); }
      const settled = await jobs.wait(job.id, 5000, owner);
      if (settled.status !== "killed") { throw refusal("job_not_killed", "DSH reported shell job status " + settled.status); }
      return { jobId: settled.id, status: settled.status };
    },
    async sessionFile(request) {
      owned(request.sessionId);
      const path = await sessionFileOf(request.sessionId, request.flush !== false);
      return { path: path ?? null };
    },
  };

  const handles = new Map();
  const owned = (sessionId) => {
    const handle = handles.get(sessionId);
    if (handle === undefined) { throw refusal("unknown_session", "This process does not own session " + sessionId); }
    return handle;
  };
  // A native splice commits before followup() or remove() returns. This routing
  // field says which control caused it, which the splice alone cannot.
  let cause;
  ctx.on("session/event", (session, event) => { write({ type: "native", channel: "session/event", sessionId: session.header.id, ...(cause === undefined ? {} : { cause }), event }); });
  ctx.on("agent/assistant-stream", ({ agent, frame }) => { write({ type: "native", channel: "agent/assistant-stream", sessionId: agent.session.id, frame }); });
  ctx.on("agent/status", ({ agent, status }) => { write({ type: "native", channel: "agent/status", sessionId: agent.session.id, status }); });
  ctx.on("agent/error", ({ agent, turn, step, error }) => { write({ type: "native", channel: "agent/error", sessionId: agent.session.id, turn, step, error: structured(error) }); });
  for (const channel of ["subagent/start", "subagent/end"]) { ctx.on(channel, (info) => { write({ type: "native", channel, info }); }); }


  const routes = new WeakMap();
  const admissions = new WeakMap();
  const pendingQueues = new WeakMap();
  const supportedMedia = ["image/png", "image/jpeg", "image/gif", "image/webp"];
  async function imageTypes(agent) {
    const route = agent.model?.current?.() ?? routes.get(agent);
    const attachments = ctx.get("attachments");
    const llm = ctx.get("llm");
    if (!route?.provider || !route.model || typeof attachments?.saveImages !== "function" || typeof llm?.resolveModelInfo !== "function") return [];
    try {
      const info = await llm.resolveModelInfo(route.provider, route.model);
      return info.inputModalities?.includes("image") ? supportedMedia.filter(type => attachments.imageLimits?.mediaTypes?.includes(type)) : [];
    } catch { return []; }
  }
  const submit = async (agent, method, request, pending) => {
    const isImage = request.images?.length > 0;
    const verify = () => {
      if (compacting.has(agent)) throw refusal("busy", "DSH is compacting this session");
      if (method === "prompt" && agent.status !== "idle") throw refusal("busy", "busy");
      if (method === "steer" && agent.status === "idle") throw refusal("no_active_turn", "no active turn");
    };
    const action = method === "steer" ? "steer" : "followup";
    requireMethod(agent, action, method);
    verify();
    const content = request.text.length > 0 || !isImage ? [{ type: "text", text: request.text }] : [];
    if (isImage) {
      const types = await imageTypes(agent);
      if (request.images.some(image => !types.includes(image.mediaType))) throw refusal("image_unsupported", "This DSH model or attachment store does not accept the requested image type");
      const refs = await ctx.get("attachments").saveImages(request.images.map(image => ({ data: Buffer.from(image.data, "base64"), mediaType: image.mediaType })));
      if (refs.length !== request.images.length) throw refusal("native_attachment_error", "DSH did not store every submitted image");
      for (const attachment of refs) content.push({ type: "image", attachment });
      verify();
    }
    const messageId = pending?.id ?? request.inputId ?? randomUUID();
    if (pending?.withdrawn === true) { pending.intercepted = true; return { messageId }; }
    const message = Object.freeze({ id: messageId, role: "user", content: Object.freeze(content), source: Object.freeze({ kind: "user" }) });
    cause = method === "prompt" ? "prompt" : undefined;
    try { agent[action](message); } finally { cause = undefined; }
    return { messageId: message.id };
  };
  const admitInput = (method, request) => {
    const { agent } = owned(request.sessionId);
    let pending;
    if (method === "queue") {
      requireMethod(agent, "followup", "queue");
      let settledResolve;
      const settled = new Promise(resolve => { settledResolve = resolve; });
      pending = { id: request.inputId ?? randomUUID(), withdrawn: false, intercepted: false, settled, resolve: settledResolve };
      const list = pendingQueues.get(agent) ?? [];
      list.push(pending);
      pendingQueues.set(agent, list);
    }
    const removePending = () => {
      if (pending === undefined) return;
      const list = pendingQueues.get(agent);
      if (list !== undefined) {
        const index = list.indexOf(pending);
        if (index >= 0) list.splice(index, 1);
        if (list.length === 0) pendingQueues.delete(agent);
      }
      pending.resolve(pending.intercepted);
    };
    const previous = admissions.get(agent);
    const run = async () => {
      try { const value = await submit(agent, method, request, pending); removePending(); return value; }
      catch (error) { removePending(); throw error; }
    };
    const next = previous === undefined ? run() : previous.then(run, run);
    admissions.set(agent, next);
    const clear = () => { if (admissions.get(agent) === next) admissions.delete(agent); };
    next.then(clear, clear);
    return next;
  };

  const opened = async (handle, route) => {
    const { agent } = handle;
    handles.set(agent.session.id, handle);
    routes.set(agent, route);
    const modelCurrent = typeof agent.model?.current === "function";
    const sessionFile = await sessionFileOf(agent.session.id);
    return { compact: typeof ctx.get("compaction")?.compactNow === "function", imageTypes: await imageTypes(agent), sessionId: agent.session.id, header: agent.session.header, status: agent.status,
      jobMethods: methods(jobs, ["get", "kill", "wait"]),
      methods: methods(agent, AGENT_METHODS), inboxMethods: methods(agent.inbox, INBOX_METHODS),
      pending: { nextTurn: agent.inbox?.nextTurn?.length, nextStep: agent.inbox?.nextStep?.length },
      sessionFileStat: typeof persistence?.stat === "function",
      ...(sessionFile === undefined ? {} : { sessionFile }),
      modelCurrent, ...(modelCurrent ? { model: agent.model.current() } : {}) };
  };

  // Native validation before any turn; a route the runtime cannot run is refused at open.
  const validated = async (route, explicit) => {
    const llm = ctx.get("llm");
    // An explicit request the runtime cannot check is refused, never run unchecked.
    if (explicit.provider !== undefined) { requireMethod(llm, "resolveCallConfig", "confirming a model"); }
    else if (explicit.reasoningEffort !== undefined) { requireMethod(llm, "resolveCallConfig", "confirming a reasoning effort"); }
    else { return route; }
    await llm.resolveCallConfig(route);
    return route;
  };
  const defaultRoute = () => {
    const defaults = ctx.get("agentDefaultModel");
    return typeof defaults?.currentSelection === "function" ? defaults.currentSelection() : {};
  };

  // Register on the agent scope, never the process/root context. Native scope
  // disposal owns these sections. Native child agents use their own scopes.
  const configurePrompt = (agent, request) => {
    const replacement = request.systemPrompt;
    const append = request.appendSystemPrompt;
    if (replacement === undefined && append === undefined) { return; }
    const capability = replacement === undefined ? "appendSystemPrompt" : "systemPrompt";
    const prompt = agent.scope?.ctx?.systemPrompt;
    requireMethod(prompt, "section", capability);
    requireMethod(prompt, "getSectionOrder", capability);
    requireMethod(prompt, "assemble", capability);
    requireMethod(agent.scope.ctx, "on", capability);
    const order = prompt.getSectionOrder("DEPLOYMENT_PERSONA_SUFFIX") + 1;
    // A complete section excludes every ordinary section, so a simultaneous
    // append must be part of that one literal replacement.
    const text = replacement === undefined ? append : replacement + (append === undefined ? "" : "\n\n" + append);
    prompt.section({ name: "oar:system-prompt", order, text, interpolate: false, ...(replacement === undefined ? {} : { complete: true }) });
    // Existing creation listeners may install a native persona or queue input.
    // Confirm after those listeners, still inside native publication maintenance.
    agent.scope.ctx.on("agent/created", async ({ agent: created }) => {
      if (created !== agent) { return; }
      try {
        const assembly = await prompt.assemble({ agent, scope: agent });
        const sections = assembly.sections;
        const own = sections.find((section) => section.name === "oar:system-prompt");
        if (own?.text !== text || own.interpolate !== false || (replacement !== undefined && sections.length !== 1)) {
          throw new Error("The native prompt assembly did not retain the requested literal section");
        }
      } catch (error) {
        const failure = refusal("prompt_not_applied", "DSH could not apply " + capability + ": " + String(error?.message ?? error), capability);
        failure.cause = error;
        throw failure;
      }
    });
  };

  const configureSession = (agent, request) => {
    configureDirectories(agent, request);
    configureTools(agent, request);
    configurePrompt(agent, request);
    configureMaxTokens(agent, request);
  };


  const goalService = () => {
    const goals = ctx.get("goals");
    for (const method of ["get", "create", "edit", "pause", "resume", "complete", "clear"]) {
      requireMethod(goals, method, "goals");
    }
    return goals;
  };
  const observeGoal = (agent, goals, operation) => {
    const goal = goals.get(agent) ?? null;
    write({ type: "native", channel: "goal/read", operation, sessionId: agent.session.id, goal });
    return { goal };
  };
  const goalCommands = {
    goalConfirm() { goalService(); return {}; },
    goalRead(request) { return observeGoal(owned(request.sessionId).agent, goalService(), "read"); },
    goalClear(request) {
      const { agent } = owned(request.sessionId);
      const goals = goalService();
      const current = goals.get(agent);
      if (current !== undefined) { goals.clear(agent, current); }
      return observeGoal(agent, goals, "clear");
    },
    goalSet(request) {
      const { agent } = owned(request.sessionId);
      const goals = goalService();
      const options = request.options;
      let current = goals.get(agent);
      if (current === undefined || current.phase === "complete") {
        current = goals.create(agent, { objective: options.objective });
      } else if (current.objective !== options.objective) {
        current = goals.edit(agent, current, { objective: options.objective });
      }
      if (current === undefined || current === null) {
        observeGoal(agent, goals, "set");
        throw refusal("runtime_refused", "DSH did not report a valid goal observation");
      }
      if (options.status === "active" && (current.phase !== "active" || current.activation !== "armed")) { goals.resume(agent, current); }
      if (options.status === "paused" && current.phase !== "paused") { goals.pause(agent, current); }
      if (options.status === "complete" && current.phase !== "complete") { goals.complete(agent, current); }
      return observeGoal(agent, goals, "set");
    },
  };

  const commands = {
    async mountMcp(request) {
      const loader = ctx.get("loader");
      requireMethod(loader, "import", "session MCP");
      requireMethod(loader, "unwrapExports", "session MCP");
      requireMethod(ctx, "plugin", "session MCP");
      const plugin = loader.unwrapExports(await loader.import("@deepseek-ai/dsh-mcp-client"));
      for (const server of request.servers) {
        const fiber = ctx.plugin(plugin, server)?.ctx?.fiber;
        requireMethod(fiber, "await", "session MCP");
        await fiber.await();
        if (fiber.state !== 2) { throw refusal("mcp_inactive", "Requested MCP plugin is not active (native state " + fiber.state + ")", "session MCP"); }
      }
      return {};
    },
    ...goalCommands,
    ...sessionControls,
    name(request) {
      const { agent } = owned(request.sessionId);
      const title = ctx.get("sessionTitle");
      requireMethod(title, "get", "name");
      requireMethod(title, "rename", "name");
      // Called only after every opening check. Preserve every saved native title.
      const current = title.get(agent.session);
      if (request.resuming && current !== undefined) { return current; }
      try { return title.rename(agent.session, request.name); }
      catch (error) { throw refusal("option_not_applied", String(error?.message ?? error), "name"); }
    },
    async open(request) {
      requireMethod(agents, "create", "opening a session");
      const explicit = request.agentOptions ?? {};
      const route = await validated(explicit.provider === undefined ? { ...defaultRoute(), ...explicit } : explicit, explicit);
      return opened(await agents.create({ sessionId: request.sessionId, meta: { cwd: request.cwd }, agentOptions: route, setup: (_ctx, agent) => configureSession(agent, request) }), route);
    },
    // The saved header and route, read without taking the session over.
    async peek(request) {
      requireMethod(persistence, "open", "reading a saved session before resume");
      const stored = await persistence.open(request.sessionId, "read");
      try {
        const log = await stored.read();
        const last = log.events.findLast((event) => event.type === "request/header");
        const config = last?.data?.header?.config;
        const defaulted = last?.data?.header?.adapterDefaults?.reasoningEffort === true;
        return { header: stored.header, ...(config === undefined ? {} : { route: { provider: config.provider, model: config.model,
          ...(config.reasoningEffort === undefined || defaulted ? {} : { reasoningEffort: config.reasoningEffort }) } }) };
      } finally { await stored.close(); }
    },
    async resume(request) {
      requireMethod(agents, "resume", "resuming a session");
      const explicit = request.agentOptions ?? {};
      const saved = request.route ?? defaultRoute();
      const route = await validated(explicit.provider === undefined ? { ...saved, ...explicit } : explicit, explicit);
      const handle = await agents.resume({ resumeSessionId: request.sessionId, agentOptions: route, setup: (_ctx, agent) => {
        // Read the restored log before creation hooks can start another request.
        const last = agent.session.requestContext?.();
        if (typeof last?.contextWindow === "number" && (explicit.provider === undefined || (last.provider === explicit.provider && last.model === explicit.model))) {
          write({ type: "native", channel: "session/requestContext", sessionId: agent.session.id, contextWindow: last.contextWindow });
        }
        configureSession(agent, request);
      } });
      // Releases with a recorded selection keep the saved route over these options unless told otherwise.
      if ((explicit.provider !== undefined || explicit.reasoningEffort !== undefined) && typeof handle.agent.model?.select === "function") { handle.agent.model.select(route); }
      return opened(handle, route);
    },
    prompt: request => admitInput("prompt", request),
    queue: request => admitInput("queue", request),
    steer: request => admitInput("steer", request),
    async withdraw(request) {
      const { agent } = owned(request.sessionId);
      requireMethod(agent.inbox, "remove", "withdraw");
      const matching = (pendingQueues.get(agent) ?? []).filter((entry) => entry.id === request.messageId);
      for (const entry of matching) { entry.withdrawn = true; }
      const intercepted = matching.length > 0 ? (await Promise.all(matching.map((entry) => entry.settled))).some(Boolean) : false;
      // Only input held for a later turn: a steer may already be in the next request.
      if (!agent.inbox.nextTurn.some((message) => message.id === request.messageId)) { return { removed: intercepted }; }
      cause = "withdraw";
      try { return { removed: agent.inbox.remove(request.messageId) || intercepted }; } finally { cause = undefined; }
    },
    cancel(request) {
      const { agent } = owned(request.sessionId);
      requireMethod(agent, "cancel", "abort");
      if (agent.status === "idle") { throw refusal("no_active_turn", "no active turn"); }
      agent.cancel({ kind: "user" }, { keepInbox: false });
      return {};
    },
    async skills(request) {
      const skills = ctx.get("skills");
      requireMethod(skills, "snapshot", "listing skills");
      return await skills.snapshot({ cwd: request.cwd });
    },

    async dictationSources() {
      const speech = ctx.get("speechController");
      for (const key of ["follow", "catalog", "transcribe"]) { requireMethod(speech, key, "dictation"); }
      // A fresh process first checks the installed model files asynchronously.
      for await (const catalog of speech.follow(new AbortController().signal)) {
        if (!catalog.providers.some(p => p.preparation.phase === "checking")) { return catalog; }
      }
      throw refusal("catalog_closed", "DSH stopped checking speech providers");
    },
    async transcribe(request) {
      const speech = ctx.get("speechController");
      const provider = speech.catalog().providers.find(p => p.id === request.providerId);
      if (!provider || provider.location !== request.location || provider.preparation.phase !== request.phase) {
        return { changed: true };
      }
      // The controller validates WAV and captures this exact provider synchronously.
      try {
        const { text } = await speech.transcribe({ providerId: provider.id, audioBase64: request.audioBase64 }, new AbortController().signal);
        return { text };
      } catch {
        // A provider error can echo the audio or its request credentials.
        throw refusal("transcription_failed", "DSH could not transcribe this recording");
      }
    },
    async models() {
      const llm = ctx.get("llm");
      requireMethod(llm, "listProviders", "listing models");
      requireMethod(llm, "listModels", "listing models");
      requireMethod(llm, "resolveModelInfo", "listing models");
      const providers = await Promise.all(llm.listProviders().map(async (provider) => {
        try {
          const models = await llm.listModels(provider.id);
          const entries = await Promise.all(models.map(async (model) => {
            const resolved = await llm.resolveModelInfo(provider.id, model.id);
            return { id: model.id, name: model.name, ...(resolved.reasoning === undefined ? {} : { reasoning: resolved.reasoning }) };
          }));
          return { id: provider.id, name: provider.name, models: entries };
        } catch (error) { return { id: provider.id, name: provider.name, failure: String(error?.message ?? error) }; }
      }));
      return { providers, default: defaultRoute() };
    },
    async dispose() {
      const ids = [...handles.keys()];
      const results = await Promise.allSettled([...handles.values()].map(async (handle) => { await handle.dispose(); }));
      handles.clear();
      if (typeof persistence?.flush === "function") { await persistence.flush(); }
      const sessionFiles = {};
      for (const id of ids) {
        try {
          const path = await sessionFileOf(id);
          if (path !== undefined) { sessionFiles[id] = path; }
        } catch {}
      }
      const failed = results.find((result) => result.status === "rejected");
      if (failed !== undefined) { throw failed.reason; }
      return Object.keys(sessionFiles).length === 0 ? {} : { sessionFiles };
    },
  };

  write({ type: "ready", protocol: PROTOCOL,
    services: { agents: methods(agents, ["create", "resume"]), sessionPersistence: methods(persistence, ["list", "open", "flush", "stat"]) } });

  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => { void receive(line); });
  async function receive(line) {
    let request = null;
    try { request = JSON.parse(line); }
    catch { write({ type: "protocol-error", error: { message: "Invalid command JSON" } }); return; }
    if (request === null || typeof request !== "object" || typeof request.id !== "string" || !Object.hasOwn(commands, request.method)) {
      write({ type: "protocol-error", error: { message: "Expected a command with an id and a known method" } });
      return;
    }
    try { write({ type: "response", id: request.id, result: await commands[request.method](request) }); }
    catch (error) { write({ type: "response", id: request.id, error: structured(error), code: error?.code, capability: error?.capability }); }
  }
  ctx.effect(() => () => { input.close(); });
}
