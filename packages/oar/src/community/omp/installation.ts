import path from "node:path";
import { environmentValue } from "../../shared/environment.js";
import { environmentHome } from "../../shared/environment-home.js";
import { executableInstallation } from "../../shared/installation.js";

/**
 * The oldest omp this adapter has been run against (experiments/omp-rpc).
 * Older releases may speak the same protocol, but nothing here was checked on
 * them, so the probe refuses them rather than guess.
 */
export const OMP_MINIMUM_VERSION = "19.8.4";

const OMP_VERSION_TEXT = /^omp\/(\d+\.\d+\.\d+(?:-[\dA-Za-z.+-]+)?)$/u;

/** `omp --version` prints the program name and the version (`omp/19.8.4`). */
export function readOmpVersion(stdout: string): string | undefined {
  return OMP_VERSION_TEXT.exec(stdout.trim().split(/\r?\n/u)[0] ?? "")?.[1];
}

/**
 * Where omp's own installers put the executable, for hosts whose PATH omits
 * it: `install.sh` uses `PI_INSTALL_DIR` when set, else `~/.local/bin`
 * (https://omp.sh/install, read at 19.8.4); `bun install -g` puts it in
 * Bun's global bin (`BUN_INSTALL/bin`, else `~/.bun/bin`). The Windows
 * installer was not checked, so Windows gets the PATH lookup only.
 */
export function ompInstalledExecutableCandidates(
  platform: NodeJS.Platform,
  home: string,
  env: Readonly<NodeJS.ProcessEnv>,
): readonly string[] {
  if (platform === "win32") { return []; }
  const configured = environmentValue(env, "PI_INSTALL_DIR", platform);
  const bun = environmentValue(env, "BUN_INSTALL", platform);
  const directories = [
    ...(configured === undefined || configured.length === 0 ? [] : [configured]),
    path.posix.join(home, ".local", "bin"),
    bun === undefined || bun.length === 0 ? path.posix.join(home, ".bun", "bin") : path.posix.join(bun, "bin"),
  ];
  return [...new Set(directories.map((directory) => path.posix.join(directory, "omp")))];
}

/**
 * `omp` on PATH (or the one `OAR_OMP_BIN` pins), else an installer's copy.
 * The help check runs `omp --help`, which must list the `rpc` mode every
 * session runs; the version must read `omp/<semver>` at
 * OMP_MINIMUM_VERSION or later.
 */
export const ompInstallation = executableInstallation(
  "OAR_OMP_BIN",
  "omp",
  (env) => ompInstalledExecutableCandidates(process.platform, environmentHome(env), env),
  ["--help"],
  {
    readVersion: readOmpVersion,
    identity: { vendor: "omp", help: /--mode=<value>\s+Output mode: text \(default\), json, rpc/u, version: OMP_VERSION_TEXT },
    versionPolicy: {
      label: "omp",
      lines: [{ min: OMP_MINIMUM_VERSION }],
      required: OMP_MINIMUM_VERSION,
      formatReason: (_command, installed) =>
        `OAR's omp adapter was verified on omp ${OMP_MINIMUM_VERSION} and later; the selected omp reports ${installed ?? "no readable version"}`,
    },
  },
);
