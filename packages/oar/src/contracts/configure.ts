import type { ControlResult } from "./control.js";

/**
 * Between-turn model and effort selection. Given fields apply together;
 * omitted fields keep their current value. `effort: null` explicitly clears
 * effort when the selected model takes none.
 */
export interface SessionConfiguration {
  readonly model?: string;
  readonly effort?: string | null;
}

/** Native live configuration control. Present only where a runtime exposes verified between-turn setters. */
export interface ConfigureControl {
  configure?(configuration: SessionConfiguration): Promise<ControlResult>;
}
