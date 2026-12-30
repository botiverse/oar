import path from "node:path";
import { Option, type Command } from "commander";
import { openVoyage, promptAndWait, type EventObserver, type RawEventObserver, type Session } from "@botiverse/oar";
import { kiroCreditsOf } from "@botiverse/oar/community";
import { exitWhenFinished } from "./exit.js";
import { createProgressRenderer, renderOpened } from "./progress.js";
import { runtimeNamed } from "./runtime-named.js";
import { runtimes } from "./runtimes.js";
import { readRunInputs, type RunInputFlags } from "./run-options.js";

export interface RunCommandFlags extends RunInputFlags {
  readonly model?: string;
  readonly effort?: string;
  readonly serviceTier?: string;
  readonly resume?: string;
  readonly json?: boolean;
  readonly record?: string;
  readonly image?: string[];
}

const jsonObserver: RawEventObserver = (record) => {
  process.stdout.write(`${JSON.stringify(record)}\n`);
};

function progressObserver(runtimeId: string): EventObserver {
  const render = createProgressRenderer(runtimeId);
  return (event) => {
    for (const line of render(event)) {
      process.stdout.write(`${line}\n`);
    }
  };
}

/** Run one prompt on an opened session with guaranteed disposal, signal teardown, and voyage close. */
export async function runOpenedSession(
  session: Session,
  id: string,
  prompt: string,
  flags: RunCommandFlags,
  version: string,
  onFinished: () => void = exitWhenFinished,
): Promise<void> {
  // The runtime leads its own process group, so terminal Ctrl-C or SIGTERM
  // reaches this process only. The first signal interrupts the turn (the
  // session is then disposed as usual), a later one disposes at once; handlers
  // stay until dispose settles, so the runtime and its tools are always stopped.
  const interrupt = new AbortController();
  let disposal: Promise<void> | null = null;
  const dispose = async (): Promise<void> => {
    disposal ??= session.dispose();
    await disposal;
  };
  const signalState: { name: "SIGINT" | "SIGTERM" | null } = { name: null };
  const onSignal = (signal: "SIGINT" | "SIGTERM"): void => {
    signalState.name ??= signal;
    if (interrupt.signal.aborted) {
      void dispose();
    } else {
      interrupt.abort();
    }
  };
  const onSigint = (): void => { onSignal("SIGINT"); };
  const onSigterm = (): void => { onSignal("SIGTERM"); };
  let recorder: ReturnType<typeof openVoyage> | undefined = undefined;
  let run: Awaited<ReturnType<typeof promptAndWait>> | undefined = undefined;
  try {
    recorder = flags.record === undefined
      ? undefined
      : openVoyage(flags.record, {
          runtime: id,
          ...(flags.model === undefined ? {} : { model: flags.model }),
          ...(flags.effort === undefined ? {} : { effort: flags.effort }),
          ...(flags.serviceTier === undefined ? {} : { serviceTier: flags.serviceTier }),
          cwd: process.cwd(),
          sessionId: session.id,
          startedAt: Date.now(),
          recorder: `oar-cli/${version}`,
        });
    // Replay from the start so the log and the output carry the records the
    // adapter stamped while opening (model, handshake frames), not only what
    // arrives after this subscription.
    const cursor = { sessionId: session.id, afterSeq: -1 };
    session.rawEvents((record) => {
      recorder?.record(record);
      if (flags.json === true) {
        jsonObserver(record);
      }
    }, cursor);
    if (flags.json !== true) {
      process.stdout.write(`${renderOpened({
        sessionId: session.id,
        resumed: flags.resume !== undefined,
        model: session.model().value,
        effort: session.effort().value,
        serviceTier: session.serviceTier().value,
      })}\n`);
      session.events(progressObserver(id), { cursor, coalesceText: { maxHoldMs: 250 } });
    }
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    const images = flags.image?.map((file) => ({ path: path.resolve(file) }));
    const credits: Partial<Record<"turn" | "session", number>> = {};
    // Only listen live, after the opening replay of a resumed session.
    if (id === "kiro" && flags.json !== true) {
      session.rawEvents(record => {
        if (record.sessionId !== session.id) { return; }
        const usage = kiroCreditsOf(record);
        if (usage !== null) { credits[usage.scope] = usage.credits; }
      });
    }
    run = await promptAndWait(session, prompt, { signal: interrupt.signal, ...(images === undefined ? {} : { images }) });
    if (credits.turn !== undefined) {
      const total = credits.session === undefined ? "" : `, session ${credits.session.toFixed(6)}`;
      process.stdout.write(`[credits: turn ${credits.turn.toFixed(6)}${total}]\n`);
    }
  } finally {
    try {
      await dispose();
    } finally {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      recorder?.end("disposed");
      onFinished();
    }
  }
  if (run.kind === "rejected") {
    process.stderr.write(`prompt not accepted (${run.code}): ${run.reason}\n`);
    process.exitCode = 1;
    return;
  }
  if (run.kind === "handled") {
    if (flags.json === true) { process.stdout.write(`${JSON.stringify({ disposition: run.disposition })}\n`); }
    return;
  }
  const { outcome } = run;
  if (flags.json === true) {
    process.stdout.write(`${JSON.stringify({ outcome })}\n`);
  }
  if (run.kind === "interrupted" && run.by === "signal") {
    process.exitCode = signalState.name === "SIGTERM" ? 143 : 130;
    return;
  }
  process.exitCode = outcome.kind === "completed" ? 0 : 1;
}

/** `oar run`: one turn in a fresh (or resumed) session, its progress shown live. */
export function registerRunCommand(program: Command, version: string): void {
  program
    .command("run <runtime> <prompt>")
    .description("Run one turn in a fresh (or --resume'd) session and show its progress")
    .option("--model <model>", "runtime-native model identifier")
    .option("--effort <level>", "runtime-native reasoning-effort level (one of the model's effort levels in `oar models`)")
    .option("--service-tier <tier>", "runtime-native service tier (see `oar models`), or default to disable")
    .option("--resume <sessionId>", "resume the runtime-native session a previous run printed")
    .option("--json", "print the session records as JSON lines instead of progress")
    .option("--mcp-config <path>", "read session MCP servers from a JSON file")
    .addOption(new Option("--system-prompt <text>", "replace the system prompt").conflicts("systemPromptFile"))
    .option("--system-prompt-file <path>", "read the replacement system prompt from a UTF-8 file")
    .addOption(new Option("--append-system-prompt <text>", "append to the system prompt").conflicts("appendSystemPromptFile"))
    .option("--append-system-prompt-file <path>", "read the appended system prompt from a UTF-8 file")
    .option("--record <file>", "write the run as an oar-voyage/3 JSONL log")
    .option("--image <file...>", "send image files with the prompt (png, jpeg, gif, webp), as the runtime's own image input")
    .action(async (
      id: string,
      prompt: string,
      flags: RunCommandFlags,
    ) => {
      const runtime = runtimeNamed(runtimes, id, (message) => program.error(message));
      let inputs: ReturnType<typeof readRunInputs> = {};
      try {
        inputs = readRunInputs(flags);
      } catch (error) {
        program.error(error instanceof Error ? error.message : String(error));
      }
      if (runtime.installation === undefined) {
        process.stderr.write(`${id} has no installation capability\n`);
        process.exitCode = 1;
        return;
      }
      const installation = await runtime.installation();
      if (installation.kind !== "available") {
        const detail = installation.kind === "unsupported" ? `unsupported (${installation.reason})` : installation.kind;
        process.stderr.write(`${id} is not available: ${detail}\n`);
        process.exitCode = 1;
        return;
      }
      // A refused open (an effort the runtime would not run, a resume id it
      // does not know) is the runtime's answer, not a crash.
      const session = await runtime.session(installation, {
        ...inputs,
        cwd: process.cwd(),
        ...(flags.model === undefined ? {} : { model: flags.model }),
        ...(flags.effort === undefined ? {} : { effort: flags.effort }),
        ...(flags.serviceTier === undefined ? {} : { serviceTier: flags.serviceTier }),
        ...(flags.resume === undefined ? {} : { resume: flags.resume }),
      }).catch((error: unknown) => {
        process.stderr.write(`${id} session did not open: ${error instanceof Error ? error.message : String(error)}\n`);
        return null;
      });
      if (session === null) {
        process.exitCode = 1;
        return;
      }
      await runOpenedSession(session, id, prompt, flags, version);
    });
}
