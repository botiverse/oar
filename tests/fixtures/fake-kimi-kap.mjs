/* oxlint-disable eslint/max-statements, eslint/max-lines, eslint/max-lines-per-function, eslint/complexity, typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-return, typescript/no-unsafe-argument, typescript/strict-boolean-expressions -- Standalone untyped fixture executable. */
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { attachKapWsServer } from "./fake-kimi-kap-ws.mjs";

const args = process.argv.slice(2);
const scenario = process.env.FAKE_KIMI_SCENARIO ?? "normal";
const logFile = process.env.FAKE_KIMI_LOG;
const bearer = process.env.FAKE_KIMI_TOKEN ?? "secret-kap-bearer-token-123";

function recordLog(entry) {
  if (logFile) { appendFileSync(logFile, `${JSON.stringify(entry)}\n`); }
}

function runAcpStub() {
  recordLog({ mode: "acp", args });
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const req = JSON.parse(line);
    if (req.method === "initialize") {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: {} } })}\n`);
    } else if (req.method === "session/new") {
      const availableModes = scenario === "acp_missing_default" ? [{ id: "yolo" }] : [{ id: "default" }, { id: "yolo" }];
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { sessionId: "acp-fallback-session-1", modes: { availableModes } } })}\n`);
    } else if (req.method === "session/set_mode") {
      recordLog({ mode: "acp", method: req.method, params: req.params });
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} })}\n`);
    } else if (req.method === "session/prompt") {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } })}\n`);
    }
  });
}

function sendOk(res, data) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ code: 0, msg: "ok", data }));
}

function sendErr(res, code, msg) {
  let status = 200;
  if (code === 40_100) { status = 401; } else if (code === 40_400) { status = 404; }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ code, msg, data: null }));
}

function emitPromptTurn(ctx, promptId, texts) {
  const now = new Date().toISOString();
  const turnId = `turn-${promptId}`;
  ctx.state.activeTurnId = turnId;
  ctx.state.activePromptId = promptId;
  ctx.state.activeTexts = texts;
  ctx.state.liveTurns.push({ turn_id: turnId, ordinal: 0, kind: "agent", status: "running", steps: [] });
  ctx.wsHub.broadcast({ type: "turn.started", session_id: "kap-sess-1", agent_id: "main", event_created_at: now, turn: { turn_id: turnId, ordinal: 0, kind: "agent", status: "running", steps: [] } });
  ctx.wsHub.broadcast({ type: "item.ended", session_id: "kap-sess-1", agent_id: "main", turn_id: turnId, event_created_at: now, item: { type: "user_message", item_id: `um-${promptId}`, status: "ended", created_at: now, prompt_ids: [promptId], placement: "opener", origin: { kind: "user" }, text: texts, attachments: [], skills: [] } });
  if (texts.includes("DROP_WS_MID_TURN")) {
    setTimeout(() => { ctx.wsHub.closeAll(); }, 15);
  }
}

function emitTurnCompletion({ wsHub, turnId, promptId, texts }) {
  if (texts.includes("INTERACT_QUESTION")) {
    const pending = { type: "interaction", session_id: "kap-sess-1", agent_id: "main", status: "pending" };
    // This extension is deliberately not an approval. A client must not POST to it.
    wsHub.broadcast({ ...pending, interaction_id: "int-extension", kind: "custom", request: { action: "future action" } });
    wsHub.broadcast({
      ...pending, interaction_id: "int-question", kind: "question", tool_call_id: "call-ask",
      request: { questions: [{
        id: "q_0", header: "Color", question: "Select a test color", multi_select: false, allow_other: true,
        options: [{ id: "opt_0_0", label: "Red", description: "red" }, { id: "opt_0_1", label: "Blue", description: "blue" }],
      }] },
    });
    return;
  }
  if (texts.includes("INTERACT")) {
    wsHub.broadcast({
      type: "interaction", session_id: "kap-sess-1", agent_id: "main", interaction_id: "int-approval-1", kind: "approval", status: "pending", tool_call_id: "call-1",
      request: { tool_name: "Bash", action: "Running: echo ok", tool_input_display: { kind: "command", command: "echo ok", cwd: process.cwd(), description: "Create marker" } },
    });
    if (texts.includes("INTERACT_EXTERNAL_CANCEL")) {
      setTimeout(() => {
        wsHub.broadcast({ type: "interaction", session_id: "kap-sess-1", agent_id: "main", interaction_id: "int-approval-1", kind: "approval", status: "ended", outcome: "cancelled" });
      }, 15);
      return;
    }
    if (texts.includes("INTERACT_TURN_END")) {
      const now = new Date().toISOString();
      setTimeout(() => {
        wsHub.broadcast({ type: "turn.ended", session_id: "kap-sess-1", agent_id: "main", event_created_at: now, turn: { turn_id: turnId, ordinal: 0, kind: "agent", status: "ended", outcome: "completed", steps: [] } });
      }, 15);
    }
    return;
  }
  const now = new Date().toISOString();
  wsHub.broadcast({ type: "item.ended", session_id: "kap-sess-1", agent_id: "main", turn_id: turnId, event_created_at: now, item: { type: "assistant_message", item_id: `am-${promptId}`, status: "ended", created_at: now, text: `reply:${texts}` } });
  wsHub.broadcast({ type: "turn.ended", session_id: "kap-sess-1", agent_id: "main", event_created_at: now, turn: { turn_id: turnId, ordinal: 0, kind: "agent", status: "ended", outcome: "completed", steps: [], usage: { input_other: 5, output: 2, input_cache_read: 0, input_cache_creation: 0 } } });
}

function handleGetSession(url, res) {
  const sid = decodeURIComponent(url.slice("/api/v1/sessions/".length));
  if (scenario === "resume_not_found") { sendErr(res, 40_401, "Session not found"); return; }
  if (scenario === "resume_archived") { sendOk(res, { id: sid, cwd: process.cwd(), archived: true }); return; }
  if (scenario === "resume_other_cwd") { sendOk(res, { id: sid, cwd: "/some/other/dir" }); return; }
  sendOk(res, { id: sid, cwd: process.cwd() });
}

function handleResumeSession(ctx, res) {
  const sid = decodeURIComponent(ctx.url.slice("/api/v1/sessions/".length, -":resume".length));
  if (scenario === "resume_in_use") { sendErr(res, 40_931, "Session is in use"); return; }
  if (scenario === "effort_rejected") { sendErr(res, 40_001, "Unsupported thinking level"); return; }
  ctx.sessions.set(sid, { id: sid, cwd: process.cwd(), model: ctx.body.agent_config?.model ?? "default-model", thinking: ctx.body.agent_config?.thinking ?? "off", permission_mode: ctx.body.agent_config?.permission_mode ?? "yolo" });
  sendOk(res, { id: sid, cwd: process.cwd() });
}

function handlePostSession(ctx, res) {
  const id = "kap-sess-1";
  ctx.sessions.set(id, { id, cwd: process.cwd(), model: ctx.body.agent_config?.model ?? "default-model", thinking: ctx.body.agent_config?.thinking ?? "off", permission_mode: ctx.body.agent_config?.permission_mode ?? "yolo" });
  sendOk(res, { id, cwd: process.cwd() });
}

function handleProfile(ctx, res) {
  const sid = decodeURIComponent(ctx.url.slice("/api/v1/sessions/".length, -"/profile".length));
  const current = ctx.sessions.get(sid) ?? { id: sid, cwd: process.cwd(), model: "default-model", thinking: "off", permission_mode: "yolo" };
  const requested = ctx.body.agent_config ?? {};
  if (scenario === "profile_rejected") {
    sendErr(res, 40_001, "Unsupported KAP profile");
    return;
  }
  const next = {
    ...current,
    ...(typeof requested.model === "string" ? { model: requested.model } : {}),
    ...(typeof requested.thinking === "string" ? { thinking: requested.thinking } : {}),
  };
  ctx.sessions.set(sid, next);
  const agent = scenario === "profile_mismatch"
    ? { status: "idle", model: "wrong-model", thinking: "wrong-effort", permission_mode: next.permission_mode }
    : { status: "idle", model: next.model, thinking: next.thinking, permission_mode: next.permission_mode };
  const send = () => {
    sendOk(res, scenario === "profile_no_agent" ? { session: { id: sid, cwd: current.cwd } } : { session: { id: sid, cwd: current.cwd }, agent });
    if (scenario === "profile_no_push") { return; }
    if (scenario === "profile_intermediate") {
      setTimeout(() => {
        ctx.wsHub.broadcast({ type: "agent", session_id: sid, agent_id: "main", event_created_at: new Date().toISOString(), ...agent, thinking: "on" });
      }, 5);
      setTimeout(() => {
        ctx.wsHub.broadcast({ type: "agent", session_id: sid, agent_id: "main", event_created_at: new Date().toISOString(), ...agent });
      }, 15);
      return;
    }
    setTimeout(() => {
      ctx.wsHub.broadcast({ type: "agent", session_id: sid, agent_id: "main", event_created_at: new Date().toISOString(), ...agent });
    }, 5);
  };
  if (scenario === "profile_delay") { setTimeout(send, 80); }
  else { send(); }
}

// Kimi 2.11.1 announces a compaction in the agent's state, often before the HTTP reply. The state is sent again once it ended.
function broadcastCompacting(wsHub, compacting) {
  const now = new Date().toISOString();
  wsHub.broadcast({ type: "agent", session_id: "kap-sess-1", agent_id: "main", event_created_at: now, status: "idle", compacting, ...(compacting ? { compacting_started_at: now } : {}) });
}

// What Kimi 2.11.1 sends for a compaction that did not finish: a failed one has an item, then the notice; a cancelled one only the notice.
function emitUnfinishedCompaction(wsHub, error) {
  const base = { session_id: "kap-sess-1", agent_id: "main", event_created_at: new Date().toISOString() };
  if (error !== undefined) {
    wsHub.broadcast({ ...base, type: "turn.started", turn: { turn_id: "sys-compact-1", ordinal: 1, kind: "system", status: "ended", outcome: "completed", steps: [] } });
    wsHub.broadcast({ ...base, type: "item.ended", turn_id: "sys-compact-1", item: { type: "system", kind: "compaction", item_id: "cmp-1", status: "ended", outcome: "failed", trigger: "manual", error } });
  }
  wsHub.broadcast({ ...base, type: "notice", level: "warning", title: "Context compaction did not finish", code: "compaction.cancelled" });
  broadcastCompacting(wsHub, false);
}

function handleCompact(wsHub, res) {
  broadcastCompacting(wsHub, true);
  sendOk(res, { compacting: true });
  if (scenario === "held_compact" || scenario === "held_compact_late_reply") { return; }
  if (scenario === "failed_compact") {
    setTimeout(() => { emitUnfinishedCompaction(wsHub, { code: "compaction.failed", message: "APIStatusError: Controlled summary failure", name: "Error2", status_code: 400, retryable: false }); }, 20);
    return;
  }
  setTimeout(() => {
    const now = new Date().toISOString();
    wsHub.broadcast({ type: "turn.started", session_id: "kap-sess-1", agent_id: "main", event_created_at: now, turn: { turn_id: "sys-compact-1", ordinal: 1, kind: "system", status: "ended", outcome: "completed", steps: [] } });
    wsHub.broadcast({ type: "item.ended", session_id: "kap-sess-1", agent_id: "main", turn_id: "sys-compact-1", event_created_at: now, item: { type: "system", kind: "compaction", item_id: "cmp-1", status: "ended", outcome: "completed", trigger: "manual", created_at: now } });
    broadcastCompacting(wsHub, false);
  }, scenario === "slow_compact" ? 100 : 20);
}

function handleInteraction(ctx, res) {
  if ((ctx.body.kind === "approval" && !["approved", "rejected", "cancelled"].includes(ctx.body.decision)) || (ctx.body.kind !== "approval" && ctx.body.kind !== "question")) {
    sendErr(res, 40_001, "Unsupported KAP approval decision");
    return;
  }
  if (scenario === "interaction_external_cancel_inflight" && ctx.body.kind === "approval") {
    ctx.wsHub.broadcast({ type: "interaction", session_id: "kap-sess-1", agent_id: "main", interaction_id: "int-approval-1", kind: "approval", status: "ended", outcome: "cancelled" });
    setTimeout(() => { sendErr(res, 40_902, "Interaction already resolved"); }, 20);
    return;
  }
  if (scenario === "interaction_drop_ws_inflight" && ctx.body.kind === "approval") {
    ctx.wsHub.closeAll();
    setTimeout(() => { res.destroy(); }, 20);
    return;
  }
  if (ctx.body.kind === "approval") {
    ctx.wsHub.broadcast({ type: "interaction", session_id: "kap-sess-1", agent_id: "main", interaction_id: "int-approval-1", kind: "approval", status: "ended", outcome: ctx.body.decision });
  }
  sendOk(res, { resolved: true });
  setTimeout(() => {
    const now = new Date().toISOString();
    const turnId = ctx.state.activeTurnId ?? `turn-${ctx.state.latestPromptId}`;
    ctx.wsHub.broadcast({ type: "item.ended", session_id: "kap-sess-1", agent_id: "main", turn_id: turnId, event_created_at: now, item: { type: "assistant_message", item_id: `am-after-int-${ctx.state.latestPromptId}`, status: "ended", created_at: now, text: "after-interaction" } });
    ctx.wsHub.broadcast({ type: "turn.ended", session_id: "kap-sess-1", agent_id: "main", event_created_at: now, turn: { turn_id: turnId, ordinal: 0, kind: "agent", status: "ended", outcome: "completed", steps: [] } });
  }, 15);
}

function handlePrompt(ctx, res) {
  const { prompt_id: promptId, content = [] } = ctx.body;
  ctx.state.latestPromptId = promptId;
  ctx.state.activePromptId = promptId;
  const turnId = `turn-${promptId}`;
  const texts = content.filter((p) => p.type === "text").map((p) => p.text).join("");
  if (texts.includes("CHILD_END_BEFORE_START")) {
    setTimeout(() => {
      ctx.wsHub.broadcast({ type: "turn.ended", session_id: "kap-sess-1", agent_id: "agent-child-1", event_created_at: new Date().toISOString(), turn: { turn_id: "child-turn-1", ordinal: 0, kind: "agent", status: "ended", outcome: "completed", steps: [] } });
    }, 10);
    setTimeout(() => { emitPromptTurn(ctx, promptId, texts); }, 60);
    setTimeout(() => { emitTurnCompletion({ wsHub: ctx.wsHub, turnId, promptId, texts }); }, 100);
    sendOk(res, { prompt_id: promptId });
    return;
  }
  if (texts.includes("DELAYED_START_ABORT")) {
    setTimeout(() => { emitPromptTurn(ctx, promptId, texts); }, 80);
    sendOk(res, { prompt_id: promptId });
    return;
  }
  const emitBeforeHttp = texts.includes("RACE_WS_FIRST");
  if (emitBeforeHttp) { emitPromptTurn(ctx, promptId, texts); } else { setTimeout(() => { emitPromptTurn(ctx, promptId, texts); }, 10); }
  if (texts.includes("HOLD_FOR_CONTROLS")) {
    ctx.state.heldPromptRelease = () => { ctx.state.heldPromptRelease = null; emitTurnCompletion({ wsHub: ctx.wsHub, turnId, promptId, texts }); };
  } else if (!texts.includes("HANG_ABORT") && !texts.includes("DROP_WS_MID_TURN")) {
    setTimeout(() => { emitTurnCompletion({ wsHub: ctx.wsHub, turnId, promptId, texts }); }, 30);
  }
  if (emitBeforeHttp) { setTimeout(() => { sendOk(res, { prompt_id: promptId }); }, 40); } else { sendOk(res, { prompt_id: promptId }); }
}

function dispatchRoute(ctx, res) {
  if (ctx.method === "GET" && ctx.url === "/api/v1/meta") {
    const capabilities = scenario === "missing_cap"
      ? { websocket: true, tasks: true, session_ephemeral_mcp: true }
      : { websocket: true, tasks: true, session_ephemeral_mcp: true, session_append_system_prompt: true, steer_parent_correlation: true };
    sendOk(res, { server_version: "2.7.2-botiverse.1", capabilities });
    return;
  }
  if (ctx.method === "GET" && ctx.url === "/api/v1/auth") {
    sendOk(res, scenario === "auth_missing" ? { models_ready: false, message: `No credentials configured for ${bearer}` } : { models_ready: true });
    return;
  }
  if (ctx.method === "POST" && ctx.url === "/api/v1/workspaces") {
    sendOk(res, { id: "ws-1", root: ctx.body.root, additional_dirs: ctx.body.additional_dirs ?? [] });
    return;
  }
  if (ctx.method === "POST" && ctx.url === "/api/v1/sessions") { handlePostSession(ctx, res); return; }
  if (ctx.method === "POST" && ctx.url.endsWith("/profile")) { handleProfile(ctx, res); return; }
  if (ctx.method === "GET" && ctx.url.startsWith("/api/v1/sessions/")) { handleGetSession(ctx.url, res); return; }
  if (ctx.method === "POST" && ctx.url.endsWith(":resume")) { handleResumeSession(ctx, res); return; }
  if (ctx.method === "POST" && ctx.url.endsWith("/prompts")) { handlePrompt(ctx, res); return; }
  if (ctx.method === "POST" && ctx.url.includes("/interactions/")) { handleInteraction(ctx, res); return; }
  dispatchSecondaryRoute(ctx, res);
}

function handleSteer(ctx, res) {
  const { prompt_id: steerPromptId, content = [] } = ctx.body;
  const steerTexts = content.filter((p) => p.type === "text").map((p) => p.text).join("");
  const parentTurnId = ctx.state.activeTurnId ?? `turn-${ctx.state.latestPromptId}`;
  const parentPromptId = ctx.state.activePromptId ?? ctx.state.latestPromptId;
  if (steerTexts.includes("SERVER_INTERRUPT_PARENT")) {
    sendOk(res, { prompt_id: steerPromptId });
    setTimeout(() => {
      ctx.state.heldPromptRelease = null;
      ctx.wsHub.broadcast({ type: "turn.ended", session_id: "kap-sess-1", agent_id: "main", event_created_at: new Date().toISOString(), turn: { turn_id: parentTurnId, ordinal: 0, kind: "agent", status: "ended", outcome: "interrupted", end_reason: "user_cancelled", steps: [] } });
    }, 15);
    return;
  }
  if (steerTexts.includes("STAY_ON_PARENT")) {
    sendOk(res, { prompt_id: steerPromptId });
    return;
  }
  if (steerTexts.includes("HOLD_STEER_GAP")) {
    const steerTurnId = `turn-steer-${++ctx.state.steerSeq}`;
    ctx.state.heldPromptRelease = null;
    ctx.state.activeTurnId = steerTurnId;
    ctx.state.activePromptId = steerPromptId;
    ctx.state.latestPromptId = steerPromptId;
    sendOk(res, { prompt_id: steerPromptId });
    setTimeout(() => {
      ctx.wsHub.broadcast({ type: "turn.ended", session_id: "kap-sess-1", agent_id: "main", event_created_at: new Date().toISOString(), turn: { turn_id: parentTurnId, ordinal: 0, kind: "agent", status: "ended", outcome: "completed", steps: [] } });
    }, 10);
    return;
  }
  const steerTurnId = `turn-steer-${++ctx.state.steerSeq}`;
  ctx.state.heldPromptRelease = null;
  ctx.state.activeTurnId = steerTurnId;
  ctx.state.activePromptId = steerPromptId;
  ctx.state.activeTexts = steerTexts;
  ctx.state.latestPromptId = steerPromptId;
  sendOk(res, { prompt_id: steerPromptId });
  setTimeout(() => {
    const endNow = new Date().toISOString();
    ctx.wsHub.broadcast({ type: "turn.ended", session_id: "kap-sess-1", agent_id: "main", event_created_at: endNow, turn: { turn_id: parentTurnId, ordinal: 0, kind: "agent", status: "ended", outcome: "completed", steps: [] } });
    setTimeout(() => {
      const startNow = new Date().toISOString();
      ctx.wsHub.broadcast({ type: "turn.started", session_id: "kap-sess-1", agent_id: "main", event_created_at: startNow, turn: { turn_id: steerTurnId, ordinal: 1, kind: "agent", status: "running", steered_from_turn_id: parentTurnId, steered_from_prompt_id: parentPromptId, steps: [] } });
      if (!steerTexts.includes("NO_STEER_USER_MSG")) {
        ctx.wsHub.broadcast({ type: "item.ended", session_id: "kap-sess-1", agent_id: "main", turn_id: steerTurnId, event_created_at: startNow, item: { type: "user_message", item_id: `um-${steerPromptId}`, status: "ended", created_at: startNow, prompt_ids: [steerPromptId], placement: "opener", origin: { kind: "user" }, text: steerTexts, attachments: [], skills: [] } });
      }
      if (!steerTexts.includes("HOLD_STEER")) {
        setTimeout(() => { emitTurnCompletion({ wsHub: ctx.wsHub, turnId: steerTurnId, promptId: steerPromptId, texts: steerTexts }); }, 15);
      }
    }, 25);
  }, 10);
}

function dispatchSecondaryRoute(ctx, res) {
  if (ctx.method === "POST" && ctx.url.endsWith("/steer")) { handleSteer(ctx, res); return; }
  if (ctx.method === "POST" && ctx.url.endsWith(":compact")) { handleCompact(ctx.wsHub, res); return; }
  if (ctx.method === "POST" && ctx.url.endsWith(":cancel")) {
    if (scenario === "cancel_false") { sendOk(res, { cancelled: false }); return; }
    if (scenario === "held_compact_late_reply") {
      emitUnfinishedCompaction(ctx.wsHub);
      setTimeout(() => { sendOk(res, { cancelled: true }); }, 60);
      return;
    }
    if (scenario === "late_cancel_reply") {
      ctx.state.heldPromptRelease = null;
      const turnId = ctx.state.activeTurnId ?? `turn-${ctx.state.latestPromptId}`;
      ctx.wsHub.broadcast({ type: "turn.ended", session_id: "kap-sess-1", agent_id: "main", event_created_at: new Date().toISOString(), turn: { turn_id: turnId, ordinal: 0, kind: "agent", status: "ended", outcome: "interrupted", end_reason: "user_cancelled", steps: [] } });
      setTimeout(() => { sendOk(res, { cancelled: true }); }, 60);
      return;
    }
    sendOk(res, { cancelled: true });
    if (scenario === "held_compact") {
      setTimeout(() => { emitUnfinishedCompaction(ctx.wsHub); }, 15);
      return;
    }
    if (scenario !== "abort_hang") {
      setTimeout(() => {
        ctx.state.heldPromptRelease = null;
        const turnId = ctx.state.activeTurnId ?? `turn-${ctx.state.latestPromptId}`;
        if (scenario === "gap_cancel_starts_steer") {
          const now = new Date().toISOString();
          ctx.wsHub.broadcast({ type: "turn.started", session_id: "kap-sess-1", agent_id: "main", event_created_at: now, turn: { turn_id: turnId, ordinal: 1, kind: "agent", status: "running", steps: [] } });
        }
        ctx.wsHub.broadcast({ type: "turn.ended", session_id: "kap-sess-1", agent_id: "main", event_created_at: new Date().toISOString(), turn: { turn_id: turnId, ordinal: 0, kind: "agent", status: "ended", outcome: "interrupted", end_reason: "user_cancelled", steps: [] } });
      }, scenario === "delayed_cancel_after_start" ? 120 : 15);
    }
    return;
  }
  if (ctx.method === "POST" && ctx.url === "/api/v1/shutdown") {
    recordLog({ shutdownWsOpen: ctx.wsHub.size() > 0 });
    sendOk(res, { shutting_down: true });
    setTimeout(() => { ctx.server.close(() => { process.exit(0); }); }, 10);
    return;
  }
  sendErr(res, 40_400, `Unhandled route ${ctx.url}`);
}

function runKapStub() {
  if (scenario === "unknown_json_flag") {
    process.stderr.write("error: unknown option '--json'\n");
    process.exit(2);
  }
  const sessions = new Map();
  const state = { heldPromptRelease: null, activeTurnId: null, activePromptId: null, activeTexts: "", latestPromptId: null, liveTurns: [], steerSeq: 0 };
  let wsHub = null;
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${bearer}`) { sendErr(res, 40_100, "Unauthorized"); return; }
    const chunks = [];
    req.on("data", (c) => { chunks.push(c); });
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? JSON.parse(rawBody) : {};
      const url = req.url ?? "";
      recordLog({ method: req.method, url, body });
      dispatchRoute({ method: req.method ?? "GET", url, body, sessions, state, wsHub, server }, res);
    });
  });
  wsHub = attachKapWsServer(server, { bearer, scenario, sessions, state, recordLog });
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    process.stdout.write(`${JSON.stringify({ origin: `http://127.0.0.1:${addr.port}`, ws_url: `ws://127.0.0.1:${addr.port}/api/v1/ws`, token: bearer, kimi_agent_protocol_version: "1.0.0" })}\n`);
  });
}

if (args[0] === "acp") { runAcpStub(); } else { runKapStub(); }
