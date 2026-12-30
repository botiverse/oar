import path from "node:path";
import type { AuthStatusReader } from "../../contracts/login.js";
import { sessionEnvironment } from "../../shared/environment.js";
import { environmentHome } from "../../shared/environment-home.js";
import { runExecutable } from "../../shared/executable/index.js";
import { executableInstallation } from "../../shared/installation.js";
import { asRecord, parseJson } from "../../shared/json.js";

const version = /^kiro-cli\s+(\d+\.\d+\.\d+(?:[-.][\w.-]+)?)$/u;
export const installation = executableInstallation(
  "OAR_KIRO_BIN", "kiro-cli", env => [path.join(environmentHome(env), ".local", "bin", "kiro-cli")],
  ["acp", "--help"], {
    readVersion: stdout => version.exec(stdout.trim())?.[1],
    identity: { vendor: "Kiro CLI", help: /kiro-cli acp[\s\S]*--agent-engine[\s\S]*--workspace-trust/u, version },
  },
);

export const authStatus: AuthStatusReader = async (target, options = {}) => {
  const source = "kiro-cli whoami";
  if (target.via !== "executable") { return { kind: "unknown", source }; }
  const result = await runExecutable(target.command, ["whoami", "--format", "json"], {
    env: sessionEnvironment(options.env), timeoutMs: options.timeoutMs ?? 15_000,
  });
  // Kiro may append a human-readable update notice after the JSON line.
  const account = asRecord(parseJson(result.stdout.split("\n")[0] ?? ""));
  if (result.ok && typeof account?.accountType === "string" && account.accountType !== "") {
    return { kind: "logged_in", source };
  }
  if (!result.ok && /not logged in/iu.test(result.stderr)) { return { kind: "logged_out", source }; }
  return { kind: "unknown", source };
};
