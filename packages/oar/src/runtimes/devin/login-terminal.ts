import { constants, existsSync } from "node:fs";
import { access, writeFile } from "node:fs/promises";
import { release } from "node:os";
import path from "node:path";
import { openScriptTerminal, type ScriptTerminal } from "../../shared/executable/script-terminal.js";
import { sessionEnvironment } from "../../shared/environment.js";
import { withPrivateTempDir } from "../../shared/private-temp.js";

// Even manual mode attempts to launch a browser. On macOS open is an
// absolute path. Block both that launcher and access to LaunchServices.
const NO_BROWSER = [
  "(version 1)(allow default)(deny lsopen)",
  '(deny mach-lookup (global-name-prefix "com.apple.coreservices.launchservices") (global-name-prefix "com.apple.lsd"))',
  '(deny process-exec (literal "/usr/bin/open") (literal "/usr/bin/osascript"))',
].join("");

interface LoginLaunch {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  dispose?: () => Promise<void>;
}

export async function devinLoginLaunch(command: string, env: NodeJS.ProcessEnv, suppress: boolean): Promise<LoginLaunch | null> {
  const args = ["auth", "login", "--force-manual-token-flow"];
  if (!suppress) { return { command, args, env }; }
  if (process.platform === "darwin") {
    const sandbox = "/usr/bin/sandbox-exec";
    return existsSync(sandbox) ? { command: sandbox, args: ["-p", NO_BROWSER, command, ...args], env } : null;
  }
  if (process.platform !== "linux" || /microsoft/iu.test(release())) { return null; }
  const launch = await withPrivateTempDir("oar-devin-browser-", async directory => {
    if (directory.path.includes(path.delimiter)) { throw new Error("Cannot represent browser helper directory on PATH"); }
    const helper = path.join(directory.path, "xdg-open");
    await Promise.all(["xdg-open", "gio", "gnome-open", "kde-open", "wslview"].map(async name => {
      const file = path.join(directory.path, name);
      await writeFile(file, "#!/bin/sh\nexit 0\n", { mode: 0o700, flag: "wx" });
      await access(file, constants.X_OK);
    }));
    return {
      command, args,
      env: sessionEnvironment({ BROWSER: helper, PATH: directory.path + path.delimiter + (env.PATH ?? "/usr/bin:/bin") }, env),
      dispose: async (): Promise<void> => { await directory.removeAsync({ maxRetries: 10, retryDelay: 100 }); },
    };
  });
  return launch;
}

export function devinTerminal(launch: LoginLaunch): ScriptTerminal | null {
  return openScriptTerminal({
    command: launch.command, args: launch.args, env: launch.env, cwd: process.cwd(),
    platform: process.platform, cols: 240, rows: 32, disableEcho: true,
  });
}
