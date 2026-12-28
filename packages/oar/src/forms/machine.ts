/**
 * Machine capability reporting (docs/spec/config-form.md, "Machine
 * capability reporting"): what one machine's OAR supports for every runtime it
 * detected as a plain report, the pure reduction of a host form to what both
 * sides know (`effectiveForm`), the freshness rule for stored reports
 * (`acceptMachineReport`) and the launch outcome of stored values
 * (`storedValueOutcome`). Pure data and functions, no runtime SDK and no I/O.
 */
import type { ConfigField, FormValues, ModelValue, RuntimeConfigForm } from "./types.js";
import { activeFields, asModelValue, isEmpty } from "./fields.js";

/** The config-form protocol this OAR understands and writes into a report. */
export const FORM_PROTOCOLS: readonly number[] = [1];

/** What the daemon needs to stamp a report with; the host binds the report to its connection and round. */
export interface ReportMeta {
  readonly connectionEpochId: string;
  /** Per daemon instance, strictly increasing. */
  readonly round: number;
  /** Diagnostics only: never compared, never used to decide anything. */
  readonly oarVersion: string;
}

/** Every field a machine's form accepts, with its accepted value domain where one is static. */
export type FieldSupport =
  | { readonly id: string; readonly kind: "model"; readonly modes: readonly ModelValue["kind"][] }
  | { readonly id: string; readonly kind: "select"; readonly values: readonly string[] }
  | { readonly id: string; readonly kind: "effort" | "secret" | "text" | "boolean" };

/** One detected runtime's form support on a machine: `absent` means detected with no OAR form. */
export type RuntimeFormSupport =
  | { readonly status: "absent" }
  | { readonly status: "present"; readonly fields: readonly FieldSupport[] };

/**
 * One complete detection round on one machine. A runtime the round did not
 * detect is not a key here; it is `not_detected`, never `pending` or `absent`.
 */
export interface MachineConfigFormReport {
  /** Binds the report to the machine's connection; a report from another epoch is never current. */
  readonly connectionEpochId: string;
  readonly round: number;
  /** Form protocols this machine's OAR understands. */
  readonly protocols: readonly number[];
  readonly runtimes: Readonly<Record<string, RuntimeFormSupport>>;
  /** Diagnostics only. Never compared, never used to decide anything. */
  readonly oarVersion: string;
}

function fieldSupport(field: ConfigField): FieldSupport {
  if (field.kind === "model") {
    return { id: field.id, kind: "model", modes: [...field.modes] };
  }
  if (field.kind === "select") {
    return { id: field.id, kind: "select", values: field.options.map((option) => option.value) };
  }
  return { id: field.id, kind: field.kind };
}

/**
 * The report this daemon puts on the wire for one detection round. `forms`
 * covers every runtime the round detected: a form for a runtime with one, and
 * `null` for a runtime detected without one (`absent`). A runtime missing from
 * the object was not detected in this round.
 */
export function toMachineReport(
  forms: Readonly<Record<string, RuntimeConfigForm | null>>,
  meta: ReportMeta,
): MachineConfigFormReport {
  const runtimes: Record<string, RuntimeFormSupport> = {};
  for (const [id, form] of Object.entries(forms)) {
    runtimes[id] = form === null
      ? { status: "absent" }
      : { status: "present", fields: form.fields.map(fieldSupport) };
  }
  return {
    connectionEpochId: meta.connectionEpochId,
    round: meta.round,
    protocols: [...FORM_PROTOCOLS],
    runtimes,
    oarVersion: meta.oarVersion,
  };
}

/**
 * Freshness: accept an incoming report only when it belongs to the machine's
 * current connection and its round is higher than the stored one (when that
 * stored one is from the same connection). Anything else is discarded (`null`)
 * and the host keeps what it had; on reconnect the host drops the stored
 * report, so the machine is `pending` until the new connection's first report.
 */
export function acceptMachineReport(
  stored: MachineConfigFormReport | null,
  incoming: MachineConfigFormReport,
  connectionEpochId: string,
): MachineConfigFormReport | null {
  if (incoming.connectionEpochId !== connectionEpochId) {
    return null;
  }
  const current = stored !== null && stored.connectionEpochId === connectionEpochId ? stored : null;
  if (current !== null && incoming.round <= current.round) {
    return null;
  }
  return incoming;
}

/**
 * The machine state the host keeps (docs/spec/config-form.md, "Machine
 * states"):
 * - `legacy`: an old daemon without the capability flag; the host serves its
 *   own frozen baseline form, passed here so the same entry point serves it.
 * - `pending`: the machine reports capabilities, but no current-connection
 *   report has arrived yet.
 * - `incompatible`: the report and the host form share no form protocol.
 * - `reported`: a current report; the host serves the host form reduced by it.
 */
export type MachineFormState =
  | { readonly state: "legacy"; readonly baseline: RuntimeConfigForm }
  | { readonly state: "pending" }
  | { readonly state: "incompatible"; readonly machineProtocols: readonly number[] }
  | { readonly state: "reported"; readonly report: MachineConfigFormReport };

export type EffectiveFormCode =
  | "machine_capabilities_pending"
  | "config_form_incompatible"
  | "config_form_unsupported"
  | "runtime_not_detected";

export type EffectiveForm =
  | { readonly ok: true; readonly form: RuntimeConfigForm }
  | { readonly ok: false; readonly code: EffectiveFormCode; readonly field?: string };

function intersect<T>(left: readonly T[], right: readonly T[]): T[] {
  const allowed = new Set(right);
  return left.filter((value) => allowed.has(value));
}

type ReducedField = ConfigField | { readonly missing: true } | { readonly unsupported: true };

/** One host field reduced by the machine's field support: both sides must know the id, kind and domain. */
function reduceField(field: ConfigField, support: FieldSupport | undefined): ReducedField {
  if (support === undefined || support.kind !== field.kind) {
    return field.required ? { unsupported: true } : { missing: true };
  }
  if (field.kind === "model" && support.kind === "model") {
    const modes = intersect(field.modes, support.modes);
    if (modes.length === 0) {
      return field.required ? { unsupported: true } : { missing: true };
    }
    const launch = intersect(field.launchModes ?? field.modes, support.modes);
    return { ...field, modes, launchModes: launch.length === 0 ? modes : launch };
  }
  if (field.kind === "select" && support.kind === "select") {
    const options = field.options.filter((option) => support.values.includes(option.value));
    if (options.length === 0) {
      return field.required ? { unsupported: true } : { missing: true };
    }
    return { ...field, options };
  }
  return field;
}

/**
 * The form the host serves on one machine in a given state. Pure reduction
 * (docs/spec/config-form.md, "Machine states"): in `reported` a host field
 * survives only when the report has the same id and kind; its domain is the
 * intersection (model `modes`, select `values`). An optional field that does
 * not survive (or has an empty domain) is hidden; a required one, or one with
 * an empty domain, makes the runtime not creatable here with
 * `config_form_unsupported` naming the field. A runtime absent from a complete
 * report is `runtime_not_detected`; a runtime whose report entry is `absent`
 * has no form on this machine.
 */
export function effectiveForm(hostForm: RuntimeConfigForm, state: MachineFormState): EffectiveForm {
  if (state.state === "legacy") {
    return { ok: true, form: state.baseline };
  }
  if (state.state === "pending") {
    return { ok: false, code: "machine_capabilities_pending" };
  }
  if (state.state === "incompatible") {
    return { ok: false, code: "config_form_incompatible" };
  }
  const { report } = state;
  if (!report.protocols.includes(hostForm.protocol)) {
    return { ok: false, code: "config_form_incompatible" };
  }
  const support = report.runtimes[hostForm.runtime];
  if (support === undefined) {
    return { ok: false, code: "runtime_not_detected" };
  }
  if (support.status === "absent") {
    return { ok: false, code: "config_form_unsupported" };
  }
  const fields: ConfigField[] = [];
  for (const field of hostForm.fields) {
    const reduced = reduceField(field, support.fields.find((candidate) => candidate.id === field.id));
    if ("unsupported" in reduced) {
      return { ok: false, code: "config_form_unsupported", field: field.id };
    }
    if ("missing" in reduced) {
      continue;
    }
    fields.push(reduced);
  }
  return { ok: true, form: { ...hostForm, fields } };
}

/** What the host reports for a stored configuration on one machine (docs/spec/config-form.md, "Stored values and launch"). */
export type StoredValueOutcome =
  | { readonly outcome: "launchable" }
  | { readonly outcome: "needs_fix"; readonly field: string; readonly code: "stored_value_unsupported_on_machine" }
  | { readonly outcome: "unconfirmed"; readonly code: "machine_capabilities_pending" | "config_form_incompatible" }
  | { readonly outcome: "unavailable"; readonly code: "runtime_not_detected" | "config_form_unsupported" };

/**
 * Whether the stored active values are all inside the effective form on this
 * machine. A branch-hidden stored value does not participate. An unsupported
 * stored active value is `needs_fix` naming the field — never dropped — so the
 * launch refuses it with `stored_value_unsupported_on_machine`; keeping it
 * byte-identical while the outcome names it lets the user edit or move the
 * agent. Unknown stored field ids are `needs_fix` too. `pending` and
 * `incompatible` leave the decision to the daemon (`unconfirmed`); a runtime
 * missing from the report or detected without a form is `unavailable`.
 */
export function storedValueOutcome(
  hostForm: RuntimeConfigForm,
  values: FormValues,
  state: MachineFormState,
): StoredValueOutcome {
  if (state.state === "pending") {
    return { outcome: "unconfirmed", code: "machine_capabilities_pending" };
  }
  if (state.state === "incompatible") {
    return { outcome: "unconfirmed", code: "config_form_incompatible" };
  }
  const effective = effectiveForm(hostForm, state);
  if (!effective.ok) {
    if (effective.code === "config_form_unsupported" && effective.field !== undefined) {
      return { outcome: "needs_fix", field: effective.field, code: "stored_value_unsupported_on_machine" };
    }
    if (effective.code === "config_form_unsupported") {
      return { outcome: "unavailable", code: "config_form_unsupported" };
    }
    if (effective.code === "runtime_not_detected") {
      return { outcome: "unavailable", code: "runtime_not_detected" };
    }
    return {
      outcome: "unconfirmed",
      code: effective.code === "machine_capabilities_pending" ? "machine_capabilities_pending" : "config_form_incompatible",
    };
  }
  const byId = new Map(effective.form.fields.map((field) => [field.id, field]));
  const hostIds = new Set(hostForm.fields.map((field) => field.id));
  const activeIds = new Set([
    ...activeFields(hostForm, values).map((field) => field.id),
    ...activeFields(effective.form, values).map((field) => field.id),
  ]);
  for (const [id, value] of Object.entries(values)) {
    if (isEmpty(value)) {
      continue;
    }
    const effectiveField = byId.get(id);
    if (!hostIds.has(id) && effectiveField === undefined) {
      return { outcome: "needs_fix", field: id, code: "stored_value_unsupported_on_machine" };
    }
    if (!activeIds.has(id)) {
      continue;
    }
    if (effectiveField === undefined) {
      return { outcome: "needs_fix", field: id, code: "stored_value_unsupported_on_machine" };
    }
    if (effectiveField.kind === "model") {
      const model = asModelValue(value);
      if (model === null || !(effectiveField.launchModes ?? effectiveField.modes).includes(model.kind)) {
        return { outcome: "needs_fix", field: id, code: "stored_value_unsupported_on_machine" };
      }
    }
    if (effectiveField.kind === "select" && !effectiveField.options.some((option) => option.value === value)) {
      return { outcome: "needs_fix", field: id, code: "stored_value_unsupported_on_machine" };
    }
  }
  return { outcome: "launchable" };
}
