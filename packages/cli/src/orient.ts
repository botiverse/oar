import { Option, type Command } from "commander";
import {
  createRuntimeRegistry,
  orient,
  type AccountUsageSnapshot,
  type AuthStatus,
  type Customization,
  type InstallationSnapshot,
  type Orientation,
  type OrientationDepth,
  type Probe,
  type ProviderAuthStatus,
  type Runtime,
  type RuntimeOrientation,
} from "@botiverse/oar";
import { timeoutOption } from "./timeout-option.js";

/** One bounded read of every selected runtime, through the same budget the library's `orient()` uses. */
export async function readOrientation(
  runtimes: readonly Runtime[],
  options: {
    readonly depth?: OrientationDepth;
    readonly include?: readonly "customization"[];
    readonly timeoutMs?: number;
  } = {},
): Promise<Orientation> {
  const report = await orient(createRuntimeRegistry(runtimes), {
    ...(options.depth === undefined ? {} : { depth: options.depth }),
    ...(options.include === undefined ? {} : { include: options.include }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  return report;
}

/** The shapes of a probe that did not answer. */
type UnavailableProbe =
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "timed_out" }
  | { readonly kind: "skipped"; readonly because: string }
  | { readonly kind: "unsupported" };

function unknownProbe(label: string, probe: UnavailableProbe): string {
  if (probe.kind === "failed") {
    return `  ${label}: failed (${probe.reason})`;
  }
  if (probe.kind === "timed_out") {
    return `  ${label}: timed out`;
  }
  if (probe.kind === "skipped") {
    return `  ${label}: skipped (${probe.because})`;
  }
  return `  ${label}: unsupported`;
}

function describeFailedInstallation(probe: UnavailableProbe): string {
  if (probe.kind === "failed") {
    return `failed (${probe.reason})`;
  }
  if (probe.kind === "timed_out") {
    return "timed_out";
  }
  if (probe.kind === "skipped") {
    return `skipped (${probe.because})`;
  }
  return "unsupported";
}

function installationLine(runtime: RuntimeOrientation): string {
  const probe = runtime.installation;
  if (probe.kind !== "ok") {
    return `${runtime.id}\t${describeFailedInstallation(probe)}`;
  }
  const snapshot: InstallationSnapshot = probe.value;
  if (snapshot.kind === "available") {
    return snapshot.via === "bundled"
      ? `${runtime.id}\tbundled with oar`
      : `${runtime.id}\t${snapshot.version ?? "unknown version"}\t${snapshot.command}`;
  }
  if (snapshot.kind === "not_found") {
    return `${runtime.id}\tnot installed`;
  }
  return `${runtime.id}\tunsupported: ${snapshot.reason}`;
}

function describeAuth(auth: AuthStatus): string {
  if (auth.kind === "logged_in") {
    const who = [auth.account?.email, auth.account?.plan]
      .filter((part): part is string => part !== undefined && part !== "")
      .join(", ");
    return who === "" ? "logged in" : `logged in (${who})`;
  }
  if (auth.kind === "logged_out") {
    return "logged out";
  }
  return auth.code === "version_unsupported" ? "unknown (version unsupported)" : "unknown";
}

function describeUsage(usage: AccountUsageSnapshot): string {
  if (usage.kind === "available") {
    const who = [usage.email ?? usage.displayName, usage.plan]
      .filter((part): part is string => part !== undefined && part !== "")
      .join(", ");
    const windows = usage.windows.length === 0 ? "no windows" : `${String(usage.windows.length)} window(s)`;
    return `${who === "" ? "signed in" : who}, ${windows}${usage.rateLimited ? ", rate limited now" : ""}`;
  }
  if (usage.kind === "unavailable") {
    return `temporarily unavailable (${usage.reason})`;
  }
  if (usage.kind === "reauth_required") {
    return `sign in again${usage.reason === undefined ? "" : ` (${usage.reason})`}`;
  }
  return `unsupported${usage.reason === undefined ? "" : ` (${usage.reason})`}`;
}

function describeProviders(providers: readonly ProviderAuthStatus[]): string {
  return `${String(providers.filter((provider) => provider.configured).length)} configured`;
}

function capabilityLabel(value: boolean | undefined): string {
  if (value === true) {
    return "yes";
  }
  return value === false ? "no" : "unknown";
}

const PROBE_FIELDS = ["installation", "auth", "providers", "accountUsage", "models", "customization"] as const;

/** True when any probe failed or timed out, so the command can exit 1 like the other per-runtime reads. */
export function orientationFailed(report: Orientation): boolean {
  return report.runtimes.some((runtime) => PROBE_FIELDS.some((field) => {
    const probe = runtime[field];
    return probe !== undefined && (probe.kind === "failed" || probe.kind === "timed_out");
  }));
}

function describeCustomization(value: Customization): string {
  const parts = [
    value.skills === undefined ? undefined : `skills ${String(value.skills)}`,
    value.commands === undefined ? undefined : `commands ${String(value.commands)}`,
    value.mcpServers === undefined ? undefined : `mcpServers ${String(value.mcpServers)}`,
    value.tools === undefined ? undefined : `tools ${String(value.tools)}`,
  ].filter((part): part is string => part !== undefined);
  return parts.length === 0 ? "none reported" : parts.join(", ");
}

function probeValue<T>(label: string, probe: Probe<T> | undefined, describe: (value: T) => string): string | undefined {
  if (probe === undefined) {
    return undefined;
  }
  if (probe.kind === "ok") {
    return `  ${label}: ${describe(probe.value)}`;
  }
  return unknownProbe(label, probe);
}

/** Human-readable lines for one `oar orient` snapshot, one runtime per block. */
export function renderOrientation(report: Orientation): string[] {
  const lines: string[] = [];
  for (const runtime of report.runtimes) {
    lines.push(installationLine(runtime));
    if (runtime.sessionCapabilities !== undefined) {
      const steer = capabilityLabel(runtime.sessionCapabilities.steer);
      const images = capabilityLabel(runtime.sessionCapabilities.images);
      lines.push(`  capabilities: steer ${steer}, images ${images}`);
    }
    const rows = [
      probeValue("auth", runtime.auth, describeAuth),
      probeValue("providers", runtime.providers, describeProviders),
      probeValue("usage", runtime.accountUsage, describeUsage),
      probeValue("models", runtime.models, (models) => `${String(models.length)} listed`),
      probeValue("customization", runtime.customization, describeCustomization),
    ].filter((row): row is string => row !== undefined);
    lines.push(...rows);
  }
  return lines;
}

export function registerOrientCommand(
  program: Command,
  selected: (id: string | undefined) => readonly Runtime[],
): void {
  program
    .command("orient [runtime]")
    .description("One bounded read of installation, account, usage, models and (opt-in) inventories for each runtime")
    .addOption(
      new Option("--depth <depth>", "how deep to read: local (default, no account I/O and no network), account or models")
        .choices(["local", "account", "models"])
        .default("local"),
    )
    .addOption(
      new Option("--include <part>", "opt in to an extra read: customization (native inventory counts; starts native inventories that can reach the network even at local depth)")
        .choices(["customization"]),
    )
    .option("--timeout <ms>", "overall wall-clock bound in milliseconds")
    .option("--json", "print the Orientation snapshot as JSON")
    .action(
      async (
        id: string | undefined,
        flags: { depth: OrientationDepth; include?: "customization"; timeout?: string; json?: boolean },
      ) => {
        const timeoutMs = timeoutOption(flags.timeout);
        if (timeoutMs === null) {
          return;
        }
        const report = await readOrientation(selected(id), {
          depth: flags.depth,
          ...(flags.include === undefined ? {} : { include: [flags.include] }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        });
        if (orientationFailed(report)) {
          process.exitCode = 1;
        }
        if (flags.json === true) {
          process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
          return;
        }
        process.stdout.write(`${renderOrientation(report).join("\n")}\n`);
      },
    );
}
