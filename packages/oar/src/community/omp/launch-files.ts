import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { SessionOptions } from "../../contracts/session.js";
import { withPrivateTempDir } from "../../shared/private-temp.js";
import { nativePromptFiles } from "../../shared/prompt-files.js";
import { ompMcpServers } from "./mcp.js";

/* What omp takes from files for one launch: the system prompt, denied tools and MCP servers. */

interface LaunchFiles {
  readonly args: readonly string[];
  remove(): void;
}

export interface OmpLaunchFiles extends LaunchFiles {
  /** Once omp runs. */
  start(): void;
  /** Throws unless omp took them; call it with `get_state` answered. */
  confirm(): Promise<void>;
}

/**
 * `disallowedTools` as omp's own `tools.approval.<tool>: deny`, in a settings
 * file for this process. omp refuses the call in every approval mode, also
 * from a subagent or `eval`. The file is laid over the user's and the
 * project's settings one tool at a time, so their other policies stay.
 */
async function deniedTools(names: readonly string[]): Promise<LaunchFiles | null> {
  if (names.length === 0) { return null; }
  const approval = Object.fromEntries(names.map((name) => [name, "deny"]));
  const files = await withPrivateTempDir("oar-omp-settings-", async (directory) => {
    const file = path.join(directory.path, "config.yml");
    // JSON is YAML, and quotes every name.
    await writeFile(file, JSON.stringify({ tools: { approval } }), { mode: 0o600, flag: "wx" });
    return { args: ["--config", file], remove: (): void => { directory.remove(); } };
  });
  return files;
}

/** Write the files `options` need; `remove` deletes them all. */
export async function ompLaunchFiles(options: SessionOptions): Promise<OmpLaunchFiles> {
  const made: LaunchFiles[] = [];
  const keep = <T extends LaunchFiles>(files: T | null): T | null => {
    if (files !== null) { made.push(files); }
    return files;
  };
  const remove = (): void => { for (const files of made) { files.remove(); } };
  try {
    // `--system-prompt` reads a file it is given as it stands, and again whenever omp rebuilds its prompt.
    keep(await nativePromptFiles("oar-omp-prompts-", options, { system: "--system-prompt", append: "--append-system-prompt" }));
    keep(await deniedTools(options.disallowedTools ?? []));
    const servers = keep(await ompMcpServers(options));
    return {
      args: made.flatMap((files) => files.args),
      start: () => { servers?.start(); },
      confirm: async () => { await servers?.confirm(); },
      remove,
    };
  } catch (error) {
    remove();
    throw error;
  }
}
