import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { Command } from "commander";
import type { DictationSource } from "@botiverse/oar";
import { runtimeNamed } from "./runtime-named.js";
import { runtimes } from "./runtimes.js";

interface Flags {
  readonly source?: string;
  readonly location?: string;
}

function location(value: string | undefined): value is DictationSource["location"] {
  return value === "host-local" || value === "cloud" || value === "unknown";
}

export function registerDictationCommand(program: Command): void {
  program.command("dictation <runtime> [wav]")
    .description("List native speech sources or transcribe a 16 kHz mono PCM16 WAV into a draft without sending a turn")
    .option("--source <id>", "recognizer to use for this recording")
    .option("--location <location>", "expected processing location (host-local, cloud, unknown)")
    .action(async (id: string, wav: string | undefined, flags: Flags) => {
      const runtime = runtimeNamed(runtimes, id, message => program.error(message));
      const service = runtime.dictation;
      if (service === undefined) { program.error("This runtime has no standalone dictation"); }
      if (wav === undefined && (flags.source !== undefined || flags.location !== undefined)) {
        program.error("Provide a WAV file with --source and --location");
      }
      const installation = await runtime.installation?.();
      if (installation?.kind !== "available") { program.error("This runtime is unavailable"); }
      const cwd = process.cwd();
      const catalog = await service.sources(installation, { cwd });
      if (wav === undefined || catalog.kind !== "ok") {
        console.log(JSON.stringify(catalog));
        if (catalog.kind !== "ok") { process.exitCode = 1; }
        return;
      }
      if (flags.source === undefined || flags.source === "" || !location(flags.location)) { program.error("Transcription requires both --source and --location"); }
      const source = { id: flags.source, location: flags.location };
      const file = await open(wav, process.platform === "win32" ? "r" : constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > catalog.maxAudioBytes) { program.error("Expected a regular WAV file within the reported size limit"); }
        const audio = Buffer.alloc(stat.size);
        const { bytesRead } = await file.read(audio);
        if (bytesRead !== stat.size) { program.error("Incomplete WAV file"); }
        const result = await service.transcribe(installation, { cwd, source, wav: audio });
        console.log(JSON.stringify(result));
        if (result.kind !== "ok") { process.exitCode = 1; }
      } finally { await file.close(); }
    });
}
