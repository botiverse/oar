import path from "node:path";
import { environmentHome } from "../../shared/environment-home.js";
import { executableInstallation } from "../../shared/installation.js";

const MINIMAX_CODE_VERSION = /^(\d+\.\d+\.\d+(?:-[\dA-Za-z.+-]+)?)$/u;

/** `mcode --version` prints the bare version (`0.8.5`), without the program name in front. */
export function readMinimaxCodeVersion(stdout: string): string | undefined {
  return MINIMAX_CODE_VERSION.exec(stdout.trim().split(/\r?\n/u)[0] ?? "")?.[1];
}

/**
 * `mcode` on PATH (or the one `OAR_MINIMAX_CODE_BIN` pins), else the official
 * installer's `~/.minimax-code/bin/mcode`. The help check runs `mcode acp --help`:
 * the `acp` command is every session's transport, so a build without it is not
 * usable. Region is a data-dir profile, not a binary variant: login (`cn`
 * default, or `--region global`) lands in `~/.minimax-code` (default profile)
 * and `~/.minimax-code-<profile>` (selected `--profile` / `MINIMAX_PROFILE`),
 * with `MCODE_PROVIDER_API_KEY` the BYOK key.
 */
export const minimaxCodeInstallation = executableInstallation(
  "OAR_MINIMAX_CODE_BIN",
  "mcode",
  (env) => [path.join(environmentHome(env), ".minimax-code", "bin", "mcode")],
  ["acp", "--help"],
  {
    readVersion: readMinimaxCodeVersion,
    identity: { vendor: "MiniMax Code", help: /Run MiniMax Code as an Agent Client Protocol server over stdio/u, version: MINIMAX_CODE_VERSION },
  },
);
