import { expect, test, vi } from "vitest";
import {
  defineRuntime,
  utcInstantFromDate,
  type AccountUsageSnapshot,
  type AuthStatus,
  type InstallationSnapshot,
  type Orientation,
  type Runtime,
  type AvailableInstallation,
  type UtcInstant,
} from "../packages/oar/src/index.js";
import { orientationFailed, readOrientation, renderOrientation } from "../packages/cli/src/orient.js";

function instant(value: string): UtcInstant {
  const parsed = utcInstantFromDate(new Date(value));
  if (parsed === null) {
    throw new Error("fixture instant was rejected");
  }
  return parsed;
}
const at = instant("2026-11-22T07:00:00.000Z");

function probe<T>(value: T): { readonly kind: "ok"; readonly value: T; readonly observedAt: typeof at } {
  return { kind: "ok", value, observedAt: at };
}

const installed: InstallationSnapshot = { kind: "available", via: "executable", command: "/bin/fake", version: "1.2.3" };
const loggedIn: AuthStatus = { kind: "logged_in", account: { email: "a@example.test", plan: "max" }, source: "fake" };
const usage: AccountUsageSnapshot = {
  kind: "available", email: "a@example.test", plan: "max", rateLimited: true,
  windows: [{ label: "Weekly", usedRatio: 0.5 }],
};

test("renderOrientation prints one block per runtime from the probes it has", () => {
  const report: Orientation = {
    observedAt: at,
    depth: "models",
    runtimes: [{
      id: "fake",
      brand: { name: "fake", icon: null },
      installation: probe(installed),
      sessionCapabilities: { taskEventTypes: [], steer: true, images: false, contextUsage: { tokens: false, contextWindow: false }, mcpTransports: [] },
      auth: probe(loggedIn),
      providers: probe([{ providerId: "stored", configured: true }, { providerId: "unset", configured: false }]),
      accountUsage: probe(usage),
      models: probe([{ id: "m1", effortLevels: ["low"] }]),
      customization: probe({ skills: 2, commands: 1 }),
    }],
  };
  expect(renderOrientation(report)).toEqual([
    "fake\t1.2.3\t/bin/fake",
    "  capabilities: steer yes, images no",
    "  auth: logged in (a@example.test, max)",
    "  providers: 1 configured",
    "  usage: a@example.test, max, 1 window(s), rate limited now",
    "  models: 1 listed",
    "  customization: skills 2, commands 1",
  ]);
});

test("renderOrientation reports an unmeasured capability as unknown, not unsupported", () => {
  const report: Orientation = {
    observedAt: at,
    depth: "local",
    runtimes: [{
      id: "partial",
      brand: { name: "partial", icon: null },
      installation: probe(installed),
      sessionCapabilities: { taskEventTypes: [], contextUsage: { tokens: false, contextWindow: false }, mcpTransports: [] },
      auth: probe(loggedIn),
    }],
  };
  expect(renderOrientation(report)[1]).toBe("  capabilities: steer unknown, images unknown");
});

test("orientationFailed is true when any probe failed or timed out", () => {
  const clean: Orientation = {
    observedAt: at,
    depth: "local",
    runtimes: [{
      id: "ok",
      brand: { name: "ok", icon: null },
      installation: probe(installed),
      auth: probe(loggedIn),
    }],
  };
  expect(orientationFailed(clean)).toBe(false);
  const broken: Orientation = {
    observedAt: at,
    depth: "local",
    runtimes: [{
      id: "broken",
      brand: { name: "broken", icon: null },
      installation: probe(installed),
      auth: { kind: "failed", reason: "The runtime query failed", observedAt: at },
    }],
  };
  expect(orientationFailed(broken)).toBe(true);
});

test("renderOrientation says why a runtime is not installed and why probes were skipped", () => {
  const report: Orientation = {
    observedAt: at,
    depth: "local",
    runtimes: [{
      id: "absent",
      brand: { name: "absent", icon: null },
      installation: probe({ kind: "not_found" }),
      auth: { kind: "skipped", because: "not_installed" },
      providers: { kind: "skipped", because: "not_installed" },
    }, {
      id: "broken",
      brand: { name: "broken", icon: null },
      installation: { kind: "timed_out", observedAt: at },
      auth: { kind: "timed_out", observedAt: at },
    }, {
      id: "unsupported",
      brand: { name: "unsupported", icon: null },
      installation: probe({ kind: "unsupported", code: "dependency_missing", reason: "install the peer" }),
      auth: { kind: "unsupported" },
    }],
  };
  expect(renderOrientation(report)).toEqual([
    "absent\tnot installed",
    "  auth: skipped (not_installed)",
    "  providers: skipped (not_installed)",
    "broken\ttimed_out",
    "  auth: timed out",
    "unsupported\tunsupported: install the peer",
    "  auth: unsupported",
  ]);
});

test("readOrientation forwards depth, include and the overall timeout to orient", async () => {
  const seen: { depth? : unknown; include?: unknown; timeoutMs?: unknown } = {};
  const runtime: Runtime = defineRuntime({
    id: "probe",
    brand: { name: "probe", icon: null },
    session: async () => { throw new Error("orient must not open a session"); },
    installation: async () => {
      await Promise.resolve();
      return { kind: "available", via: "bundled" };
    },
    authStatus: Object.assign(async (installation: AvailableInstallation) => {
      seen.depth = installation;
      await Promise.resolve();
      return { kind: "logged_in" as const, source: "fixture" };
    }, { localOnly: true as const }),
    listModels: async (_installation, options) => {
      seen.timeoutMs = options?.timeoutMs;
      await Promise.resolve();
      return { kind: "ok", models: [] };
    },
  });
  const report = await readOrientation([runtime], { depth: "models", include: ["customization"], timeoutMs: 500 });
  expect(report.depth).toBe("models");
  const timeoutMs: unknown = seen.timeoutMs;
  expect(typeof timeoutMs).toBe("number");
  expect(Number(timeoutMs)).toBeGreaterThan(0);
  expect(Number(timeoutMs)).toBeLessThanOrEqual(500);
  expect(seen.depth).toEqual({ kind: "available", via: "bundled" });
});

test("readOrientation keeps the default local depth and asks no account reader", async () => {
  const accountUsage = vi.fn();
  const listModels = vi.fn();
  const runtime: Runtime = defineRuntime({
    id: "probe",
    brand: { name: "probe", icon: null },
    session: async () => { throw new Error("orient must not open a session"); },
    installation: async () => {
      await Promise.resolve();
      return { kind: "available", via: "bundled" };
    },
    authStatus: Object.assign(async () => {
      await Promise.resolve();
      return { kind: "logged_out" as const, source: "fixture" };
    }, { localOnly: true as const }),
    accountUsage,
    listModels,
  });
  const report = await readOrientation([runtime]);
  expect(report.depth).toBe("local");
  expect(accountUsage).not.toHaveBeenCalled();
  expect(listModels).not.toHaveBeenCalled();
  expect(report.runtimes[0]?.accountUsage).toBeUndefined();
  expect(report.runtimes[0]?.models).toBeUndefined();
});
