import { expect, test } from "vitest";
import type { ConfigField, FormValues, ModelListing, RuntimeConfigForm } from "../packages/oar/src/forms/types.js";
import {
  acceptMachineReport,
  effectiveForm,
  storedValueOutcome,
  toMachineReport,
  type MachineConfigFormReport,
  type MachineFormState,
  type RuntimeFormSupport,
} from "../packages/oar/src/forms/machine.js";
import { validateConfig } from "../packages/oar/src/forms/validate.js";

const copy = { key: "field", en: "Field" };

function form(fields: readonly ConfigField[], runtime = "probe"): RuntimeConfigForm {
  return { protocol: 1, runtime, fields };
}

const hostFields: readonly ConfigField[] = [
  { id: "model", kind: "model", modes: ["inherit", "preset", "custom"], required: false, label: copy },
  {
    id: "provider", kind: "select", required: false, label: copy,
    options: [{ value: "default", label: copy }, { value: "custom", label: copy }],
  },
  { id: "apiKey", kind: "secret", required: true, label: copy, visibleWhen: { field: "provider", in: ["custom"] } },
];
const host = form(hostFields);

const live: ModelListing = { status: "live", models: [{ id: "m1", effortLevels: ["low", "high"] }] };

function reportFor(runtimes: Record<string, RuntimeFormSupport>, overrides: Partial<MachineConfigFormReport> = {}): MachineConfigFormReport {
  return { connectionEpochId: "c1", round: 1, protocols: [1], runtimes, oarVersion: "0.0.0-test", ...overrides };
}

function reported(runtimes: Record<string, RuntimeFormSupport>, overrides: Partial<MachineConfigFormReport> = {}): MachineFormState {
  return { state: "reported", report: reportFor(runtimes, overrides) };
}

/** A machine that knows only the default provider and no custom model mode. */
const partialMachine = reported({
  probe: {
    status: "present",
    fields: [
      { id: "model", kind: "model", modes: ["inherit", "preset"] },
      { id: "provider", kind: "select", values: ["default"] },
      { id: "apiKey", kind: "secret" },
    ],
  },
});

test("toMachineReport: present forms report accepted domains, null is absent, an undetected runtime is no key", () => {
  const grok = form([
    { id: "model", kind: "model", modes: ["inherit", "preset"], required: false, label: copy },
    { id: "reasoningEffort", kind: "effort", modelField: "model", required: false, label: copy },
    { id: "tier", kind: "select", required: false, label: copy, options: [{ value: "a", label: copy }] },
  ], "grok");
  const report = toMachineReport({ grok, codex: null }, { connectionEpochId: "c1", round: 3, oarVersion: "1.2.3" });
  expect(report).toEqual({
    connectionEpochId: "c1",
    round: 3,
    protocols: [1],
    oarVersion: "1.2.3",
    runtimes: {
      grok: {
        status: "present",
        fields: [
          { id: "model", kind: "model", modes: ["inherit", "preset"] },
          { id: "reasoningEffort", kind: "effort" },
          { id: "tier", kind: "select", values: ["a"] },
        ],
      },
      codex: { status: "absent" },
    },
  });
});

test("legacy serves the host-owned frozen baseline form exactly, not the current host form", () => {
  const baseline = form(hostFields.slice(0, 2), "probe");
  const widened = form([...hostFields, { id: "later", kind: "text", required: false, label: copy }]);
  const result = effectiveForm(widened, { state: "legacy", baseline });
  expect(result).toEqual({ ok: true, form: baseline });
  if (result.ok) {
    expect(result.form.fields.map((field) => field.id)).toEqual(["model", "provider"]);
  }
});

test("a report missing an optional field hides it; a required field or empty domain is config_form_unsupported", () => {
  const fields: readonly ConfigField[] = [
    { id: "model", kind: "model", modes: ["inherit", "preset", "custom"], required: true, label: copy },
    { id: "extra", kind: "text", required: false, label: copy },
  ];
  const hostForm = form(fields);
  const optionalDropped = effectiveForm(hostForm, reported({
    probe: { status: "present", fields: [{ id: "model", kind: "model", modes: ["inherit", "preset", "custom"] }] },
  }));
  expect(optionalDropped.ok).toBe(true);
  if (optionalDropped.ok) {
    expect(optionalDropped.form.fields.map((field) => field.id)).toEqual(["model"]);
  }
  expect(effectiveForm(hostForm, reported({
    probe: { status: "present", fields: [{ id: "extra", kind: "text" }] },
  }))).toEqual({ ok: false, code: "config_form_unsupported", field: "model" });
  expect(effectiveForm(hostForm, reported({
    probe: { status: "present", fields: [{ id: "model", kind: "model", modes: [] }] },
  }))).toEqual({ ok: false, code: "config_form_unsupported", field: "model" });
});

test("same id with a different kind is config_form_unsupported", () => {
  const hostForm = form([{ id: "model", kind: "model", modes: ["preset"], required: true, label: copy }]);
  expect(effectiveForm(hostForm, reported({
    probe: { status: "present", fields: [{ id: "model", kind: "select", values: ["preset"] }] },
  }))).toEqual({ ok: false, code: "config_form_unsupported", field: "model" });
});

test("a select value or model mode only the host knows is not offered", () => {
  const reduced = effectiveForm(host, partialMachine);
  expect(reduced.ok).toBe(true);
  if (!reduced.ok) {
    throw new Error("expected a reduced form");
  }
  const model = reduced.form.fields.find((field) => field.id === "model");
  expect(model?.kind === "model" ? model.modes : undefined).toEqual(["inherit", "preset"]);
  const provider = reduced.form.fields.find((field) => field.id === "provider");
  expect(provider?.kind === "select" ? provider.options.map((option) => option.value) : undefined).toEqual(["default"]);
});

test("a select value or model mode only the host knows is rejected on submit", () => {
  const reduced = effectiveForm(host, partialMachine);
  if (!reduced.ok) {
    throw new Error("expected a reduced form");
  }
  const codes = (values: FormValues) => validateConfig(reduced.form, values, { mode: "create", models: live }).map((issue) => `${issue.field}:${issue.code}`);
  expect(codes({ model: { kind: "custom", name: "m1" } })).toContain("model:mode_not_allowed");
  expect(codes({ provider: "custom", apiKey: { kind: "set", value: "s" } })).toContain("provider:option_not_offered");
});

test("a stale connection epoch or non-increasing round is discarded; a reconnect accepts the new epoch", () => {
  const first = reportFor({ probe: { status: "present", fields: [] } }, { round: 1 });
  const next = reportFor({ probe: { status: "present", fields: [] } }, { round: 2 });
  expect(acceptMachineReport(null, first, "c1")).toBe(first);
  expect(acceptMachineReport(first, next, "c1")).toBe(next);
  expect(acceptMachineReport(next, next, "c1")).toBeNull();
  expect(acceptMachineReport(next, first, "c1")).toBeNull();
  expect(acceptMachineReport(next, first, "c2")).toBeNull();
  expect(acceptMachineReport(next, reportFor({ probe: { status: "absent" } }, { connectionEpochId: "c2", round: 1 }), "c2"))
    .toEqual(reportFor({ probe: { status: "absent" } }, { connectionEpochId: "c2", round: 1 }));
  expect(acceptMachineReport(null, first, "c2")).toBeNull();
});

test("pending and incompatible reject submit with their stable codes", () => {
  expect(effectiveForm(host, { state: "pending" })).toEqual({ ok: false, code: "machine_capabilities_pending" });
  expect(effectiveForm(host, { state: "incompatible", machineProtocols: [2] })).toEqual({ ok: false, code: "config_form_incompatible" });
  const present = { status: "present" as const, fields: hostFields.map((field) => {
    if (field.kind === "model") { return { id: field.id, kind: "model" as const, modes: field.modes }; }
    if (field.kind === "select") { return { id: field.id, kind: "select" as const, values: field.options.map((option) => option.value) }; }
    return { id: field.id, kind: field.kind };
  }) };
  expect(effectiveForm(host, reported({ probe: present }, { protocols: [2] }))).toEqual({ ok: false, code: "config_form_incompatible" });
});

test("a stored value unsupported on this machine is needs_fix, never dropped or rewritten", () => {
  const state = reported({
    probe: {
      status: "present",
      fields: [
        { id: "model", kind: "model", modes: ["inherit", "preset"] },
        { id: "provider", kind: "select", values: ["default"] },
        { id: "apiKey", kind: "secret" },
      ],
    },
  });
  const stored: FormValues = { model: { kind: "preset", id: "m1" }, provider: "custom", apiKey: { kind: "set", value: "s" } };
  const before = JSON.stringify(stored);
  expect(storedValueOutcome(host, stored, state)).toEqual({
    outcome: "needs_fix", field: "provider", code: "stored_value_unsupported_on_machine",
  });
  expect(JSON.stringify(stored)).toBe(before);
});

test("a mode or select value a later host form adds is not offered by an old machine's report, and a stored one is needs_fix", () => {
  const state = reported({
    probe: {
      status: "present",
      fields: [
        { id: "model", kind: "model", modes: ["inherit", "preset"] },
        { id: "provider", kind: "select", values: ["default"] },
        { id: "apiKey", kind: "secret" },
      ],
    },
  });
  expect(storedValueOutcome(host, { model: { kind: "custom", name: "m1" } }, state)).toEqual({
    outcome: "needs_fix", field: "model", code: "stored_value_unsupported_on_machine",
  });
  expect(storedValueOutcome(host, { provider: "custom", apiKey: { kind: "set", value: "s" } }, state)).toEqual({
    outcome: "needs_fix", field: "provider", code: "stored_value_unsupported_on_machine",
  });
});

test("a branch-hidden stored value does not participate; an active unsupported one is never silently omitted", () => {
  const state = reported({
    probe: {
      status: "present",
      fields: [
        { id: "model", kind: "model", modes: ["inherit", "preset"] },
        { id: "provider", kind: "select", values: ["default", "custom"] },
        { id: "apiKey", kind: "secret" },
      ],
    },
  });
  // apiKey is required only in the custom branch; branch-hidden values do not launch or participate.
  expect(storedValueOutcome(host, { model: { kind: "preset", id: "m1" }, provider: "default", apiKey: { kind: "set", value: "old" } }, state))
    .toEqual({ outcome: "launchable" });
  // The active value is reported, not dropped.
  const onlyDefault = reported({
    probe: {
      status: "present",
      fields: [
        { id: "model", kind: "model", modes: ["inherit", "preset"] },
        { id: "provider", kind: "select", values: ["default"] },
        { id: "apiKey", kind: "secret" },
      ],
    },
  });
  expect(storedValueOutcome(host, { provider: "custom", apiKey: { kind: "set", value: "s" } }, onlyDefault))
    .toEqual({ outcome: "needs_fix", field: "provider", code: "stored_value_unsupported_on_machine" });
});

test("a branch-hidden stored value whose field the report drops is ignored; an active dropped one is needs_fix", () => {
  const withKey = form([
    ...hostFields,
    { id: "extraKey", kind: "secret", required: false, label: copy, visibleWhen: { field: "provider", in: ["custom"] } },
  ]);
  const keyDropped = reported({
    probe: {
      status: "present",
      fields: [
        { id: "model", kind: "model", modes: ["inherit", "preset"] },
        { id: "provider", kind: "select", values: ["default", "custom"] },
        { id: "apiKey", kind: "secret" },
      ],
    },
  });
  expect(storedValueOutcome(withKey, { provider: "default", extraKey: { kind: "set", value: "old" } }, keyDropped))
    .toEqual({ outcome: "launchable" });
  expect(storedValueOutcome(withKey, { provider: "custom", apiKey: { kind: "set", value: "s" }, extraKey: { kind: "set", value: "old" } }, keyDropped))
    .toEqual({ outcome: "needs_fix", field: "extraKey", code: "stored_value_unsupported_on_machine" });
});

test("a needs_fix agent is fixed by clearing or replacing the unsupported optional value", () => {
  const state = reported({
    probe: {
      status: "present",
      fields: [
        { id: "model", kind: "model", modes: ["inherit", "preset"] },
        { id: "provider", kind: "select", values: ["default"] },
        { id: "apiKey", kind: "secret" },
      ],
    },
  });
  const broken: FormValues = { model: { kind: "preset", id: "m1" }, provider: "custom" };
  expect(storedValueOutcome(host, broken, state).outcome).toBe("needs_fix");
  expect(storedValueOutcome(host, { ...broken, provider: null }, state)).toEqual({ outcome: "launchable" });
  expect(storedValueOutcome(host, { ...broken, provider: "default" }, state)).toEqual({ outcome: "launchable" });
});

test("a runtime missing from a complete report is not_detected; an absent entry has no form", () => {
  expect(effectiveForm(host, reported({}))).toEqual({ ok: false, code: "runtime_not_detected" });
  expect(effectiveForm(host, reported({ probe: { status: "absent" } }))).toEqual({
    ok: false, code: "config_form_unsupported",
  });
  expect(storedValueOutcome(host, {}, reported({}))).toEqual({ outcome: "unavailable", code: "runtime_not_detected" });
  expect(storedValueOutcome(host, {}, reported({ probe: { status: "absent" } }))).toEqual({
    outcome: "unavailable", code: "config_form_unsupported",
  });
});

test("a stored model mode accepted by launchModes is launchable even when the form no longer offers it", () => {
  const narrowedHost = form([
    { id: "model", kind: "model", modes: ["preset"], launchModes: ["preset", "custom"], required: false, label: copy },
  ]);
  const state = reported({
    probe: { status: "present", fields: [{ id: "model", kind: "model", modes: ["preset", "custom"] }] },
  });
  expect(storedValueOutcome(narrowedHost, { model: { kind: "custom", name: "m1" } }, state))
    .toEqual({ outcome: "launchable" });
});

test("a stored field id the host form does not list is needs_fix, never silently ignored", () => {
  expect(storedValueOutcome(host, { legacy: "kept" }, partialMachine)).toEqual({
    outcome: "needs_fix", field: "legacy", code: "stored_value_unsupported_on_machine",
  });
});

test("a legacy baseline field removed from the current host form stays known and launchable", () => {
  const baseline = form([...hostFields, { id: "retired", kind: "text", required: false, label: copy }]);
  const state: MachineFormState = { state: "legacy", baseline };
  expect(storedValueOutcome(host, { retired: "kept" }, state)).toEqual({ outcome: "launchable" });
});
