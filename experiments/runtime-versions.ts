/**
 * Read-only daily version inventory. No installs, credential reads or model calls.
 * Run: pnpm tsx experiments/runtime-versions.ts > versions.json
 *
 * Compare with the last probe report, then run live-contract.ts for changed
 * versions; for a changed Cursor SDK, also cursor-login/probe.ts and
 * cursor-user-configuration/probe.ts (no account needed). For a changed Claude
 * binary, also run
 * claude-login-browser/probe.ts on Linux (local OAuth stand-in, no account):
 * recheck BROWSER suppression and no fallback after a failed opener, and
 * record the result in that day's runtime-version-checks report.
 * For a changed Grok binary, also grok-prompt-options.ts
 * (local provider, no login): recheck native prompt precedence and resume
 * rules so an upstream fix can retire the conditional refusal.
 * Keep the accepted ACP pins in .github/runtime-versions.json aligned
 * with verified upgrades; rerun shared and vendor suites on all three platforms.
 * runtime-latest.yml freezes and tests daily candidates without promoting pins.
 * Its shared suites do not replace the additional probes listed here.
 * Check changed releases for a new flagship model or a required capability
 * exposed by OAR. After same-version platform qualification, record a verified
 * minimum in packages/oar/assets/suggested-versions.json and regenerate its
 * TypeScript module. Keep third-party provider preset changes in the report.
 * Tool selection: rerun sea-trial/vendor/disallowed-tools*.vendor.test.ts
 * on changed supporting runtimes; Cursor also needs cursor-disallowed-tools.ts
 * (real login and tokens). Revisit refused native channels in the tool-denial audit.
 * A changed Antigravity CLI needs antigravity-aimock behavior and vendor
 * suites through its native ACP interface, including steering outcomes and
 * saved-directory recovery. The official CLI updater is the version source;
 * the older third-party ACP registry describes a different executable.
 * A changed Qwen binary also needs qwen-native/probe.ts and the qwen-aimock
 * vendor/behavior suites (local provider, isolated HOME, no account). Also run
 * qwen-native/lock-lifetime.ts: a successful warmup does not prove shared-HOME
 * concurrency is safe; retain initialization timing and the held-lock result.
 * Compare Qwen provider presets' envKey values and native auth-key variables
 * with runtimes/qwen/auth-status.ts KEY_NAMES; add new sources and regressions
 * so configured credentials cannot become a false logged_out result.
 * Watch Qwen issues #15796 (extension-store lock) and #15875 (thinking/text
 * snapshot ids), including PR #16586. After a stable release includes the
 * snapshot fix, replay thinking -> text -> tool_use and text -> tool_use;
 * check repeated indices cannot mix snapshots or lose/duplicate events.
 * Keep the positional/type compatibility rule for older Qwen versions.
 * A changed Kimi binary also needs sea-trial/vendor/kimi-login.vendor.test.ts
 * with OAR_TEST=kimi-login (local OAuth stand-in, no account). Recheck all three platforms before updating the CI login pin
 * and the minimum version accepted by loginExecutable in kimi/login.ts and
 * kimi/logout.ts; keep the native login fixture's version aligned.
 * Check a changed Qoder binary with runtime-version-checks/qoder-candidate.ts.
 * From 1.1.82, report no offline replay and require a separately authorized
 * real-account check. Do not run --fake-responses on those versions: the flag
 * remains, but its inference consumer was removed. Keep CI replay at 1.1.81.
 * A changed Factory droid also needs the factory-aimock behavior and vendor
 * suites and experiments/factory-droid/probe.mjs (custom model, isolated HOME,
 * no account); keep the CI pin separate from this observation.
 * A version match is not a compatibility result. Pi, Pi Durable and Cursor are
 * the SDKs loaded by OAR, never an executable of the same name on the host's
 * PATH. Pi Durable's host-owned Harness is not opened by this inventory; check
 * its companion Chord SDK when upgrading and run the pi-durable-aimock backend.
 * Prioritize a Pi release newer than OAR's dependency the same day: upgrade OAR's own undici
 * together to Pi's exact pin, verify one resolved copy, then run both Pi modes
 * and Pi Durable. Do not bump undici independently.
 * Also compare deepseek-harness master with the last report: OAR patch files,
 * its workspace OAR pin/patchedDependencies and both experimental subagent-oar
 * packages. Record changed patches and their reason for maintainer review.
 * DSH CLI releases are a separate watch: compare npm latest with the selected
 * OAR_DSH_BIN or PATH installation. On each changed version, run dsh-aimock
 * behavior and all dsh*.vendor.test.ts cases with that exact executable,
 * isolated HOME/DSH_HOME and the loopback provider. Record failures and the
 * exact tested version; a version above the floor is not compatibility proof.
 * Keep the CI pin separate from this latest-version observation.
 * OpenCode has separate v1/v2 release sources. Compare only the selected
 * executable's own line; an unselected line is not an outdated installation.
 * A changed OpenCode binary also needs opencode-release-lines.ts; v1 additionally
 * needs opencode-prompt-options.ts to recheck native configuration and agents.
 * For current v2, use the catalog check in the historical release-lines probe.
 * Verify accepted prompt options with opencode-v2-prompts/oar.ts (loopback).
 * For v2 startup failures, opencode-startup.ts compares native cold concurrent
 * bootstrap with sequential/warm controls without OAR or model requests.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import path from "node:path";
import { BOTTEGA_PACKAGE } from "../packages/oar/src/runtimes/bottega/installation.js";
import { devinReleaseSource, readDevinDistribution } from "../packages/oar/src/runtimes/devin/update.js";
import { MUSE_STABLE_CHANNEL_URL, museChannelSemver } from "../packages/oar/src/runtimes/muse/update.js";
import { versionAtLeast } from "../packages/oar/src/shared/update.js";
import { allRuntimes } from "../sea-trial/harness/runtimes.js";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const PI_DURABLE_PACKAGE = "@earendil-works/pi-durable";
const CURSOR_PACKAGE = "@cursor/sdk";
const devinPublicManifest = devinReleaseSource("curl-bash");
assert.ok(devinPublicManifest !== undefined, "Missing public Devin release source");
const sources: readonly { id: string; url: string; major?: number }[] = [
  // The Linux manifest used by the official https://antigravity.google/cli/install.sh.
  { id: "antigravity", url: "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json" },
  { id: "bottega", url: `https://registry.npmjs.org/${BOTTEGA_PACKAGE}/latest` },
  { id: "claude", url: "https://registry.npmjs.org/@anthropic-ai/claude-code/latest" },
  { id: "codex", url: "https://registry.npmjs.org/@openai/codex/latest" },
  { id: "cursor", url: `https://registry.npmjs.org/${CURSOR_PACKAGE}/latest` },
  // Public standalone channel. Enterprise, desktop and portal have separate release channels.
  { id: "devin", url: devinPublicManifest },
  { id: "dsh", url: "https://registry.npmjs.org/@deepseek-ai/dsh/latest" },
  // The npm package mirrors the release the official https://app.factory.ai/cli script installs.
  { id: "factory", url: "https://registry.npmjs.org/droid/latest" },
  // The stable pointer used by the official https://x.ai/cli/install.sh.
  { id: "grok", url: "https://x.ai/cli/stable" },
  { id: "kimi", url: "https://registry.npmjs.org/@moonshot-ai/kimi-code/latest" },
  { id: "muse", url: MUSE_STABLE_CHANNEL_URL },
  { id: "opencode", major: 1, url: "https://registry.npmjs.org/opencode-ai/latest" },
  { id: "opencode", major: 2, url: "https://registry.npmjs.org/@opencode/cli/latest" },
  { id: "codebuddy", url: "https://registry.npmjs.org/@tencent-ai/codebuddy-code/latest" },
  { id: "qoder", url: "https://registry.npmjs.org/@qoder-ai/qodercli/latest" },
  { id: "qwen", url: "https://registry.npmjs.org/@qwen-code/qwen-code/latest" },
  { id: "pi", url: `https://registry.npmjs.org/${PI_PACKAGE}/latest` },
  { id: "pi-durable", url: `https://registry.npmjs.org/${PI_DURABLE_PACKAGE}/latest` },
  // The PyPI project the official installer's `uv tool install mistral-vibe` resolves.
  { id: "vibe", url: "https://pypi.org/pypi/mistral-vibe/json" },
];
const trackedIds = new Set(sources.map(({ id }) => id));
for (const runtime of allRuntimes.list()) {
  assert.ok(trackedIds.has(runtime.id), `Missing daily release source for ${runtime.id}`);
}

function versionOf(value: string): string {
  // OpenCode 2 prints "opencode v2.x.y", unlike the bare v1 version.
  const version = /\bv?(?<version>\d+\.\d+\.\d+(?:-[\w.]+)?)\b/u.exec(value)?.groups?.version;
  assert.ok(version !== undefined, "version response has no recognized version");
  return version;
}

const SDKS: Readonly<Record<string, { packageName: string; from: URL }>> = {
  // Pi is loaded by the adapter; Cursor is supplied by this repo's host.
  // Resolve each from its actual importer, since their dependency versions
  // can differ from another installation of the same package in the workspace.
  pi: {
    packageName: PI_PACKAGE,
    from: new URL("../packages/oar/src/runtimes/pi/installation.ts", import.meta.url),
  },
  cursor: {
    packageName: CURSOR_PACKAGE,
    from: new URL("../sea-trial/harness/runtimes.ts", import.meta.url),
  },
  "pi-durable": {
    packageName: PI_DURABLE_PACKAGE,
    from: new URL("../sea-trial/harness/pi-durable.ts", import.meta.url),
  },
};

async function packageVersion({ packageName, from }: { packageName: string; from: URL }): Promise<string> {
  const manifest = findPackageJSON(packageName, from);
  assert.ok(manifest !== undefined, `cannot locate the installed ${packageName} manifest`);
  const data: unknown = JSON.parse(await readFile(manifest, "utf8"));
  assert.ok(typeof data === "object" && data !== null && "version" in data && typeof data.version === "string");
  return versionOf(data.version);
}

const results = await Promise.all(sources.map(async ({ id, url, major }) => {
  const line = major === undefined ? undefined : `v${String(major)}`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    assert.ok(response.ok, `version source returned HTTP ${String(response.status)}`);
    let latest = "";
    if (id === "grok") {
      latest = versionOf(await response.text());
    } else if (id === "vibe") {
      // PyPI's JSON keeps the project version under `info.version`.
      const data: unknown = await response.json();
      const info = typeof data === "object" && data !== null && "info" in data ? data.info : undefined;
      assert.ok(typeof info === "object" && info !== null && "version" in info && typeof info.version === "string");
      latest = versionOf(info.version);
    } else {
      const data: unknown = await response.json();
      assert.ok(typeof data === "object" && data !== null && "version" in data && typeof data.version === "string");
      latest = versionOf(id === "muse" ? museChannelSemver(data.version) : data.version);
    }
    const installation = id === "pi-durable" ? undefined : await allRuntimes.require(id).installation?.();
    let installed: string | null = null;
    const sdk = SDKS[id];
    if (sdk !== undefined) {
      installed = await packageVersion(sdk);
    } else if (id === "bottega" && installation?.kind === "available" && installation.via === "bundled") {
      installed = await packageVersion({
        packageName: BOTTEGA_PACKAGE,
        from: new URL("../packages/oar/src/runtimes/bottega/installation.ts", import.meta.url),
      });
    } else if (installation?.kind === "available" && installation.via === "executable" && installation.version !== undefined) {
      installed = versionOf(installation.version);
    }
    let status = "unavailable";
    if (installed !== null) {
      if (id === "devin" && installation?.kind === "available" && installation.via === "executable" &&
        devinReleaseSource(readDevinDistribution(installation.command)) !== url) {
        status = "uncompared_distribution";
      } else if (major !== undefined && installed.split(".")[0] !== String(major)) {
        status = "other_release_line";
      } else {
        status = installed === latest ? "current" : "different";
      }
    }
    return {
      runtime: id, line, source: url, latest, installed,
      installation: id === "pi-durable" ? "host_supplied" : installation?.kind ?? "unsupported",
      status,
      candidateProbe: id === "qoder" && versionAtLeast(latest, "1.1.82") ? "no_offline_replay_requires_real_account" : undefined,
    };
  } catch (error) {
    process.exitCode = 1;
    return { runtime: id, line, source: url, status: "error", error: error instanceof Error ? error.message : String(error) };
  }
}));

const report = {
  checkedAt: new Date().toISOString(),
  platform: `${process.platform}-${process.arch}`,
  node: process.version,
  script: path.relative(process.cwd(), import.meta.filename),
  results,
};
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
