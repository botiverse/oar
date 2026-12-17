import { parseArgs } from "node:util";

export const defaultBackends = [
  "mock", "mock-shared", "mock-isolated", "claude-aimock", "codex-aimock", "pi-aimock", "pi-rpc-aimock",
  "pi-durable-aimock", "qwen-aimock", "qoder-native", "codebuddy-aimock", "dsh-aimock", "factory-aimock",
  "grok-aimock", "kimi-aimock", "opencode-aimock", "bottega-aimock",
] as const;

export const seaTrialHelp = `Usage: pnpm sea-trial [<case>...] [options]

Run the shared behavior suite against OAR_TEST (default: mock).

Options:
  --backend <id>       select a backend instead of OAR_TEST
  --case <id>          run a case; repeatable and combinable with positional ids
  --concurrency <n>    maximum concurrent cases (overrides OAR_TEST_CONCURRENCY)
  --json               write the single-backend result as JSON to stdout
  --require-available  fail instead of skipping an unavailable backend
  --no-require-available
                       override OAR_TEST_REQUIRE_AVAILABLE=1 and allow skipping
  --list               list selected case ids without starting a backend
  --list-backends      list every supported backend id without starting one
  --help               show this help without starting a backend
`;

export const allHelp = `Usage: pnpm tsx sea-trial/all.ts [<backend>...] [options]

Run isolated backend processes and write one combined report.

Options:
  --backend <id>       select a backend; repeatable and combinable with positional ids
  --case <id>          run only this case in every backend; repeatable
  --concurrency <n>    maximum concurrent backend processes (overrides OAR_TEST_BATCH_CONCURRENCY)
                       default: half the cores, capped at 4
  --fail-fast          do not launch new backends after a failure; active backends finish
  --no-fail-fast       override OAR_TEST_FAIL_FAST=1 and launch every backend
  --json               write the combined report as JSON to stdout
  --require-available  fail instead of skipping an unavailable backend
  --no-require-available
                       override OAR_TEST_REQUIRE_AVAILABLE=1 and allow skipping
  --list               list the default backends without starting them
  --list-backends      list every supported backend id without starting one
  --help               show this help without starting a backend
`;

interface RunSelection {
  readonly kind: "run";
  readonly cases: readonly string[];
  readonly concurrency: number | undefined;
  readonly json: boolean;
  readonly requireAvailable: boolean;
}

export interface SeaTrialSelection extends RunSelection {
  readonly backend: string;
}

export interface AllSelection extends RunSelection {
  readonly backends: readonly string[];
  readonly failFast: boolean;
}

type InformationArgs = { readonly kind: "help" } | { readonly kind: "list-backends" };
interface BackendListArgs { readonly kind: "list" }
export interface CaseListArgs { readonly kind: "list"; readonly cases: readonly string[] }

export type SeaTrialArgs = SeaTrialSelection | CaseListArgs | InformationArgs;
export type AllArgs = AllSelection | BackendListArgs | InformationArgs;

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function positiveInteger(value: string, source: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new RangeError(`${source} must be a positive safe integer`);
  }
  return parsed;
}

function environmentConcurrency(value: string | undefined, source = "OAR_TEST_CONCURRENCY"): number | undefined {
  return value === undefined || value === "" ? undefined : positiveInteger(value, source);
}

interface OptionToken {
  readonly kind: string;
  readonly name?: string;
}

function availabilitySelection(tokens: readonly OptionToken[], env: NodeJS.ProcessEnv): boolean {
  let selected: boolean | undefined = undefined;
  for (const token of tokens) {
    if (token.kind !== "option") { continue; }
    if (token.name === "require-available") { selected = true; }
    if (token.name === "no-require-available") { selected = false; }
  }
  return selected ?? env.OAR_TEST_REQUIRE_AVAILABLE === "1";
}

function failFastSelection(tokens: readonly OptionToken[], env: NodeJS.ProcessEnv): boolean {
  let selected: boolean | undefined = undefined;
  for (const token of tokens) {
    if (token.kind !== "option") { continue; }
    if (token.name === "fail-fast") { selected = true; }
    if (token.name === "no-fail-fast") { selected = false; }
  }
  return selected ?? env.OAR_TEST_FAIL_FAST === "1";
}

export function parseSeaTrialArgs(args: readonly string[], env: NodeJS.ProcessEnv): SeaTrialArgs {
  const { values, positionals, tokens } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    tokens: true,
    options: {
      backend: { type: "string" },
      case: { type: "string", multiple: true },
      concurrency: { type: "string" },
      json: { type: "boolean" },
      "require-available": { type: "boolean" },
      "no-require-available": { type: "boolean" },
      list: { type: "boolean" },
      "list-backends": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help === true) { return { kind: "help" }; }
  if (values["list-backends"] === true) { return { kind: "list-backends" }; }
  const cases = unique([...positionals, ...values.case ?? []]);
  if (values.list === true) { return { kind: "list", cases }; }
  return {
    kind: "run",
    backend: values.backend ?? env.OAR_TEST ?? "mock",
    cases,
    concurrency: values.concurrency === undefined
      ? environmentConcurrency(env.OAR_TEST_CONCURRENCY)
      : positiveInteger(values.concurrency, "--concurrency"),
    json: values.json === true,
    requireAvailable: availabilitySelection(tokens, env),
  };
}

export function parseAllArgs(args: readonly string[], env: NodeJS.ProcessEnv): AllArgs {
  const { values, positionals, tokens } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    tokens: true,
    options: {
      backend: { type: "string", multiple: true },
      case: { type: "string", multiple: true },
      concurrency: { type: "string" },
      "fail-fast": { type: "boolean" },
      "no-fail-fast": { type: "boolean" },
      json: { type: "boolean" },
      "require-available": { type: "boolean" },
      "no-require-available": { type: "boolean" },
      list: { type: "boolean" },
      "list-backends": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help === true) { return { kind: "help" }; }
  if (values["list-backends"] === true) { return { kind: "list-backends" }; }
  if (values.list === true) { return { kind: "list" }; }
  const backends = unique([...positionals, ...values.backend ?? []]);
  environmentConcurrency(env.OAR_TEST_CONCURRENCY);
  return {
    kind: "run",
    backends: backends.length === 0 ? [...defaultBackends] : backends,
    cases: unique(values.case ?? []),
    concurrency: values.concurrency === undefined
      ? environmentConcurrency(env.OAR_TEST_BATCH_CONCURRENCY, "OAR_TEST_BATCH_CONCURRENCY")
      : positiveInteger(values.concurrency, "--concurrency"),
    requireAvailable: availabilitySelection(tokens, env),
    failFast: failFastSelection(tokens, env),
    json: values.json === true,
  };
}
