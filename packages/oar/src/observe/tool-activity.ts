import { asNumber, asRecord, parseJson } from "../shared/json.js";
import { filePathsOf } from "./tool-paths.js";

/**
 * Cross-runtime tool classification: the friendly-Activity utility. Each
 * runtime names the same action differently (claude "Bash", codex
 * "commandExecution", pi "bash"); only OAR knows the mapping, so it lives
 * here. Pure: raw tool_call events stay the source of truth; a friendly rendering
 * derives labels via this (same pattern as reduceStatus / aggregateDeltas).
 *
 * The tool set is OPEN (custom + MCP tools have arbitrary names), so unknown
 * tools fall back to "other" rather than being force-fit.
 */

export type ToolActionKind =
  | "run_command"
  | "read_file"
  | "edit_file"
  | "search"
  | "web"
  | "fetch"
  | "subagent"
  | "mcp"
  | "wait"
  | "other";

export interface ToolAction {
  readonly kind: ToolActionKind;
  /**
   * A short target extracted from the tool input: the command text, a file path, a query.
   * On `read_file` and `edit_file` it is the first of `paths` when there are any.
   * On `search`, a nonempty `pattern` or `query` precedes the search path.
   */
  readonly detail?: string;
  /**
   * `read_file` / `edit_file`: every file path the call involves, in the runtime's order,
   * each once; absent when the input names none. A file tool's one path (claude `Read` /
   * `Edit` / `Write` / `NotebookEdit`, the pi, opencode and cursor read and write tools), or
   * each change of a codex `fileChange` with a rename's target after its source. For `ls`
   * tools (pi, cursor) it is the listed directory; whether to list it is the host's call.
   * How to show several is the host's call too: `detail` stays the first, and `kind` stays
   * `edit_file` for a `fileChange` that adds, updates and deletes at once.
   */
  readonly paths?: readonly string[];
  /**
   * `run_command`: the command line as the runtime reported it. Set only for runtimes whose
   * shell input shape is recorded (claude `Bash` and `PowerShell`, codex `commandExecution`, pi `bash`, cursor `shell`,
   * grok `run_terminal_command`, kimi / qoder / codebuddy `Bash`, opencode `bash` / `shell`,
   * qwen `run_shell_command`, antigravity `run_command`, dsh `bash`, factory `Execute`).
   */
  readonly command?: string;
  /**
   * The agent's own one-line account of the call, where the runtime sends one (claude `Bash`
   * and `PowerShell`, grok `run_terminal_command`, antigravity `run_command`, dsh `bash`, factory `Execute`). On a `subagent` call (claude `Agent` or `Task`, opencode `subagent`) it is
   * the subagent's task, also its `detail`.
   */
  readonly description?: string;
  /**
   * `wait`: how long the agent asked to wait, in ms, as the runtime reported it (codex
   * `sleep`'s `durationMs`). How long it waited, as OAR saw it, is the tool part's
   * `endedAt - startedAt` (when OAR observed the call start and end): a steer can end a
   * wait early.
   */
  readonly durationMs?: number;
}

// Per-runtime tool name → kind. Names are what the tool_call_started event
// carries (codex uses its item type; claude/pi use the tool name; the ACP
// runtimes the opening `tool_call`'s `title`, shared/acp/projection.ts). The
// input is the latest one reported for the call (`tool_call_started.input`,
// replaced by each `tool_call_input`; the view's tool part keeps it).
const BY_RUNTIME: Record<string, Record<string, ToolActionKind>> = {
  claude: {
    Bash: "run_command",
    // Claude's shell tool on Windows without Git Bash, or wherever
    // CLAUDE_CODE_USE_POWERSHELL_TOOL is set; same input shape as Bash.
    PowerShell: "run_command",
    Read: "read_file",
    Edit: "edit_file",
    Write: "edit_file",
    NotebookEdit: "edit_file",
    Grep: "search",
    Glob: "search",
    WebFetch: "fetch",
    WebSearch: "web",
    Agent: "subagent",
    Task: "subagent", // Agent's alias in 2.1.292: a call the model makes as `Task` is recorded as `Task`.
  },
  codex: {
    commandExecution: "run_command",
    fileChange: "edit_file",
    webSearch: "web",
    mcpToolCall: "mcp",
    collabAgentToolCall: "subagent",
    sleep: "wait",
  },
  pi: {
    bash: "run_command",
    read: "read_file",
    ls: "read_file",
    edit: "edit_file",
    write: "edit_file",
    grep: "search",
    find: "search",
  },
  // The opening `tool_call` titles recorded in tests/replay/fixtures/<id>-acp-v1.vendor.json
  // (grok 1.0.5, kimi 0.38.0, opencode 1.18.30) and opencode-acp-v1-files.vendor.json
  // (opencode 1.18.30's file tools); ACP's `kind` is no help (grok sends none, kimi and
  // opencode a category, opencode's `write` the same `edit` as its `edit`).
  // Additional names and arguments: experiments/tool-activity-audit/results/.
  grok: { run_terminal_command: "run_command", search_replace: "edit_file", use_tool: "mcp", read_file: "read_file", grep: "search" },
  kimi: { Bash: "run_command", Edit: "edit_file", Write: "edit_file", Read: "read_file", Grep: "search", Glob: "search", Agent: "subagent", FetchURL: "fetch", WebSearch: "web", WaitFor: "wait" },
  qwen: { run_shell_command: "run_command", edit: "edit_file", read_file: "read_file", grep_search: "search" },
  qoder: { Bash: "run_command", Edit: "edit_file", Read: "read_file", Grep: "search" },
  codebuddy: { Bash: "run_command", Edit: "edit_file", Read: "read_file", Grep: "search" },
  // agy's MCP dispatcher (ServerName, ToolName, Arguments) calls only MCP tools: every server from 1.5.26, the user's before.
  antigravity: { run_command: "run_command", edit_file: "edit_file", read_file: "read_file", call_mcp_tool: "mcp" },
  dsh: { bash: "run_command", edit: "edit_file", read: "read_file", grep: "search" },
  opencode: {
    bash: "run_command",
    shell: "run_command",
    subagent: "subagent",
    execute: "other", // Native Code Mode can run MCP tools or plain JavaScript/fetch; its name alone proves neither.
    read: "read_file",
    write: "edit_file",
    edit: "edit_file",
    grep: "search",
    glob: "search",
  },
  // The `toolCall.type` of `@cursor/sdk` 1.0.35's tool updates.
  cursor: {
    shell: "run_command",
    read: "read_file",
    ls: "read_file",
    edit: "edit_file",
    write: "edit_file",
    delete: "edit_file",
    grep: "search",
    glob: "search",
    semSearch: "search",
    webSearch: "web",
    webFetch: "fetch",
    mcp: "mcp",
  },
  // Factory droid 1.17.2 (`script_only` repl-tool-call + outer tools recorded live on 2026-11-22). Script wrapper proves no single category.
  factory: { Execute: "run_command", Read: "read_file", Create: "edit_file", Edit: "edit_file", Grep: "search", Glob: "search", Script: "other" },
};

/** Tool names are open, including names also present on Object.prototype. */
function recorded<T>(table: Record<string, Record<string, T>>, runtime: string, tool: string): T | undefined {
  const tools = Object.hasOwn(table, runtime) ? table[runtime] : undefined;
  return tools !== undefined && Object.hasOwn(tools, tool) ? tools[tool] : undefined;
}

function kindOf(runtimeId: string, tool: string, inputJson?: string): ToolActionKind {
  const runtime = runtimeId.replace(/-aimock$/u, "");
  const direct = recorded(BY_RUNTIME, runtime, tool);
  if (direct !== undefined) { return direct; }
  // MCP tools are conventionally prefixed on claude (mcp__server__tool).
  if (tool.startsWith("mcp__")) {
    return "mcp";
  }
  // Antigravity's observed native MCP namespace uses single underscores.
  if (runtime === "antigravity" && /^mcp_.+_.+/u.test(tool)) {
    return "mcp";
  }
  // Factory exposes session MCP server tools under `<server>___<tool>`, from droid 1.32.2 `<server>__<tool>`.
  if (runtime === "factory" && !/[\r\n]/u.test(tool)
    && ["___", "__"].some(join => tool.includes(join) && !tool.startsWith(join) && !tool.endsWith(join))) { return "mcp"; }
  // Qwen's deferred-tool dispatcher is not specific to MCP. Only the
  // recorded MCP target namespace proves that category.
  if (runtime === "qwen" && tool === "tool_call" && inputJson !== undefined) {
    const name = asRecord(parseJson(inputJson))?.name;
    if (typeof name === "string" && name.startsWith("mcp__")) { return "mcp"; }
  }
  return "other";
}

type InputFields = Pick<ToolAction, "command" | "description" | "durationMs">;

/** The recorded keys' string values: `command` and, where the shape has one, `description`. */
function stringFields(inputJson: string, withDescription: boolean, commandKey = "command", descriptionKey = "description"): InputFields {
  const input = asRecord(parseJson(inputJson));
  const pick = (key: string): string | undefined => {
    const value = input?.[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  const command = pick(commandKey);
  const description = withDescription ? pick(descriptionKey) : undefined;
  return {
    ...(command === undefined ? {} : { command }),
    ...(description === undefined ? {} : { description }),
  };
}

/** A subagent call's task: the input's `description` only, never a `command` it does not run. */
function taskFields(inputJson: string): InputFields {
  const { description } = stringFields(inputJson, true);
  return description === undefined ? {} : { description };
}

/** A wait's asked duration: the input's `durationMs`, when a finite positive number. */
function waitFields(inputJson: string): InputFields {
  const durationMs = asNumber(asRecord(parseJson(inputJson))?.durationMs);
  return durationMs !== null && durationMs > 0 ? { durationMs } : {};
}

/**
 * Where each runtime's tools keep the fields a host shows, from recorded inputs
 * (tests/replay/fixtures/*-tool-round.raw.jsonl, claude's `PowerShell` in
 * claude-powershell-tool-round.raw.jsonl, and the input keys of
 * *-acp-v1*.vendor.json): a shell tool's command (and description), a wait's
 * duration, a subagent call's task (claude `Agent` and opencode `subagent`
 * `{description, prompt, …}`, tests/replay/fixtures/claude-background-tasks.raw.jsonl
 * and opencode-acp-v2-child.json). A runtime with no recorded shape gets none. codex's
 * `commandExecution` input is the bare command line, not JSON
 * (codex/item-detail.ts). grok's opening `tool_call` carries `rawInput`
 * `{command, description}`. kimi's opening frame carries none and opencode's
 * only `cwd`: their arguments arrive on a later update, read as
 * `tool_call_input` (kimi `{command}`; opencode `{command, cwd}` or
 * `{command, workdir}`, no description in any recording), so the command is
 * there once the call's latest input is passed in.
 */
const FIELDS: Record<string, Record<string, (input: string) => InputFields>> = {
  claude: { Bash: (input) => stringFields(input, true), PowerShell: (input) => stringFields(input, true), Agent: taskFields, Task: taskFields },
  codex: {
    commandExecution: (input) =>
      input.length === 0 || asRecord(parseJson(input)) !== null ? {} : { command: input },
    sleep: waitFields,
  },
  pi: { bash: (input) => stringFields(input, false) },
  cursor: { shell: (input) => stringFields(input, false) },
  grok: { run_terminal_command: (input) => stringFields(input, true) },
  kimi: { Bash: (input) => stringFields(input, false), Agent: taskFields },
  opencode: { bash: (input) => stringFields(input, false), shell: (input) => stringFields(input, false), subagent: taskFields },
  qwen: { run_shell_command: (input) => stringFields(input, false) },
  qoder: { Bash: (input) => stringFields(input, false) },
  codebuddy: { Bash: (input) => stringFields(input, false) },
  antigravity: { run_command: (input) => stringFields(input, true, "CommandLine", "toolSummary") },
  dsh: { bash: (input) => stringFields(input, true) },
  factory: { Execute: (input) => stringFields(input, true, "command", "summary") },
};

const FIRST_STRING_KEYS = ["command", "cmd", "path", "file_path", "filePath", "file", "pattern", "query", "url"];

function detailOf(inputJson: string | undefined, kind: ToolActionKind): string | undefined {
  if (inputJson === undefined) {
    return undefined;
  }
  const input = asRecord(parseJson(inputJson));
  if (input === null) {
    return undefined;
  }
  const keys = kind === "search" ? ["pattern", "query", ...FIRST_STRING_KEYS] : FIRST_STRING_KEYS;
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
    // codex nests the shell command as ["bash","-lc", "<cmd>"] sometimes.
    if (Array.isArray(value)) {
      const last: unknown = value.at(-1);
      if (typeof last === "string" && last.length > 0) {
        return last;
      }
    }
  }
  return undefined;
}

/** Classify one tool call into a cross-runtime semantic action plus an extracted detail (and, for a file tool, its paths). Pass only complete input; omit inputJson while a view part has inputPartial. */
export function classifyTool(runtimeId: string, tool: string, inputJson?: string): ToolAction {
  const kind = kindOf(runtimeId, tool, inputJson);
  const runtime = runtimeId.replace(/-aimock$/u, "");
  const fields = inputJson === undefined ? {} : (recorded(FIELDS, runtime, tool)?.(inputJson) ?? {});
  const paths = inputJson === undefined || (kind !== "read_file" && kind !== "edit_file") ? [] : filePathsOf(runtime, tool, inputJson);
  const detail = paths[0] ?? detailOf(inputJson, kind) ?? fields.command ?? (kind === "subagent" ? fields.description : undefined) ?? (kind === "other" ? tool : undefined);
  return { kind, ...(detail === undefined ? {} : { detail }), ...(paths.length === 0 ? {} : { paths }), ...fields };
}

/** `writing`: the call's arguments are still streaming (claude), before it runs. */
const LABELS: Record<ToolActionKind, { writing: string; running: string; done: string; failed: string }> = {
  run_command: { writing: "Preparing command", running: "Running command", done: "Ran command", failed: "Command failed" },
  read_file: { writing: "Preparing file read", running: "Reading file", done: "Read file", failed: "Read failed" },
  edit_file: { writing: "Preparing file edit", running: "Editing file", done: "Edited file", failed: "Edit failed" },
  search: { writing: "Preparing search", running: "Searching", done: "Searched", failed: "Search failed" },
  web: { writing: "Preparing web search", running: "Searching the web", done: "Searched the web", failed: "Web search failed" },
  fetch: { writing: "Preparing page fetch", running: "Fetching page", done: "Fetched page", failed: "Fetch failed" },
  subagent: { writing: "Preparing subagent", running: "Running subagent", done: "Ran subagent", failed: "Subagent failed" },
  mcp: { writing: "Preparing a tool call", running: "Using a tool", done: "Used a tool", failed: "Tool failed" },
  wait: { writing: "Preparing to wait", running: "Waiting", done: "Waited", failed: "Wait failed" },
  other: { writing: "Preparing", running: "Working", done: "Done", failed: "Failed" },
};

/** The human label for an action in a given lifecycle state; tense centralized here so events stay consistent. */
export function toolActionLabel(kind: ToolActionKind, state: "writing" | "running" | "done" | "failed"): string {
  return LABELS[kind][state];
}
