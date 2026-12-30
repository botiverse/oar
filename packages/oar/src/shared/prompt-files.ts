import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { SessionOptions } from "../contracts/session.js";
import { sweepPrivateTempDirs, withPrivateTempDir } from "./private-temp.js";

/** The flags that take a prompt file, where a runtime names them otherwise (omp's `--system-prompt` takes text or a file). */
export interface PromptFileFlags { readonly system: string; readonly append: string }

const FILE_FLAGS: PromptFileFlags = { system: "--system-prompt-file", append: "--append-system-prompt-file" };

/** Native file flags avoid exposing prompts in argv and its platform length limits. */
export async function nativePromptFiles(
  prefix: string,
  options: Pick<SessionOptions, "systemPrompt" | "appendSystemPrompt">,
  flags: PromptFileFlags = FILE_FLAGS,
): Promise<{ readonly args: readonly string[]; remove(): void } | null> {
  if (options.systemPrompt === undefined && options.appendSystemPrompt === undefined) {
    await sweepPrivateTempDirs(prefix);
    return null;
  }
  return withPrivateTempDir(prefix, async (directory) => {
    const args: string[] = [];
    for (const [flag, name, text] of [
      [flags.system, "system.txt", options.systemPrompt],
      [flags.append, "append.txt", options.appendSystemPrompt],
    ] as const) {
      if (text === undefined) { continue; }
      const file = path.join(directory.path, name);
      await writeFile(file, text, { mode: 0o600, flag: "wx" });
      args.push(flag, file);
    }
    return { args, remove: () => { directory.remove(); } };
  });
}
