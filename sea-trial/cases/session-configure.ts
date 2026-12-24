import assert from "node:assert/strict";
import type { ControlOutcome, Session, SessionConfiguration } from "../../packages/oar/src/contracts/session.js";
import { awaitIdle } from "../../packages/oar/src/observe/turns.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { accepted } from "../harness/session-controls.js";
import { configureOrSkip, type TrialCase } from "../harness/runner.js";

function isConfigureNativeFrame(record: ReturnType<Session["records"]>[number]): boolean {
  if (record.kind !== "frame") { return false; }
  if (record.body.type.includes("config") || record.body.type.includes("settings")) { return true; }
  const native = record.body.native;
  if (typeof native !== "object" || native === null || Array.isArray(native)) { return false; }
  const command = asRecord(native)?.command;
  return command === "set_model" || command === "set_thinking_level" || command === "get_state" || command === "thread/settings/update";
}

/**
 * The shared live-configuration contract. Runtime-specific tests prove the
 * native wire details. This case keeps the public Session behavior aligned
 * across every backend that advertises the optional control.
 */
export const sessionConfigureCases: readonly TrialCase[] = [
  {
    id: "session.configure-contract",
    requires: ["installation", "session"],
    async run(subject) {
      const session = await subject.startSession();
      const configure = configureOrSkip(session);

      // Some transports do not emit their initial model until the first native
      // turn. Establish that ordinary read-back boundary before exercising the
      // between-turn control.
      await accepted(session, "configure contract warmup");
      await awaitIdle(session);

      const configureFramesBeforeValidation = session.records().filter(record => isConfigureNativeFrame(record)).length;
      for (const invalid of [{}, { model: "" }, { effort: "\0" }] satisfies readonly SessionConfiguration[]) {
        const result = await configure(invalid);
        assert.equal(result.response.body.kind, "rejected", `invalid configure was accepted: ${JSON.stringify(invalid)}`);
        assert.equal(result.response.body.code, "unsupported", `invalid configure was refused for the wrong reason: ${JSON.stringify(result.response.body)}`);
      }
      assert.equal(session.records().filter(record => isConfigureNativeFrame(record)).length, configureFramesBeforeValidation, "validation sent a native configure frame");

      const model = session.model().value;
      if (typeof model !== "string" || model.length === 0) {
        throw new Error("a session exposing configure must report its current model");
      }
      const effort = session.effort().value;
      const configuration: SessionConfiguration = { model, ...(effort === null ? {} : { effort }) };
      const changed = await configureWithObserver(session, configure, configuration);
      assert.equal(changed.response.body.kind, "accepted", `native read-back refused a no-op configure: ${JSON.stringify(changed.response.body)}`);
      assert.equal(session.model().value, model, "configure echoed a model that the runtime did not confirm");
      if (effort !== null) { assert.equal(session.effort().value, effort, "configure echoed an effort that the runtime did not confirm"); }

      const configureRequest = session.records().find(record => record.kind === "request" && record.id === changed.request.id);
      if (configureRequest === undefined || configureRequest.kind !== "request" || configureRequest.body.kind !== "configure") {
        throw new Error("configure request was not recorded");
      }
      assert.deepEqual(configureRequest.body.configuration, configuration, "the recorded configuration changed in transit");
      const configureResponse = session.records().find(record => record.kind === "response" && record.requestId === configureRequest.id);
      assert.ok(configureResponse !== undefined && configureRequest.seq < configureResponse.seq, "configure response was not ordered after its request");

      const clear = await configure({ effort: null });
      if (clear.kind === "accepted") {
        // Pi uses the native `off` level as its explicit no-effort value.
        assert.ok(session.effort().value === null || session.effort().value === "off", "accepted effort:null did not clear the reported level");
      } else {
        assert.ok(clear.code === "unsupported" || clear.code === "runtime_refused", `effort:null failed with an unrelated code: ${clear.code}`);
      }

      const active = await accepted(session, "please answer slow-ly");
      assert.equal(session.status().value.kind, "running", "the busy configure check did not start an active turn");
      const activeBusy = await configure({ model });
      assert.equal(activeBusy.response.body.kind, "rejected", "configure changed settings during an active turn");
      assert.equal(activeBusy.response.body.code, "busy", "active-turn configure was refused for the wrong reason");

      const queued = await session.queue("and then this");
      assert.equal(queued.response.body.kind, "accepted", "the queue boundary could not admit its follow-up input");
      const queuedBusy = await configure({ model });
      assert.equal(queuedBusy.response.body.kind, "rejected", "configure changed settings while input was queued");
      assert.equal(queuedBusy.response.body.code, "busy", "queued-input configure was refused for the wrong reason");
      await awaitIdle(session);
      assert.ok(active.request.seq < queued.request.seq, "the queued input was not recorded after the active turn");
      await session.dispose();
    },
  },
];

// A request observer runs synchronously, so it can probe the admission
// boundary even on a backend that confirms a no-op without a round trip.
async function configureWithObserver(
  session: Session, configure: NonNullable<Session["configure"]>, configuration: SessionConfiguration,
): Promise<ControlOutcome> {
  const attempts: Promise<ControlOutcome>[] = [];
  const unsubscribe = session.rawEvents(record => {
    if (record.kind === "request" && record.body.kind === "configure") {
      unsubscribe();
      attempts.push(configure(configuration));
    }
  });
  try {
    const selection = { ...configuration };
    const pending = configure(selection);
    delete selection.model;
    const changed = await pending;
    assert.equal(attempts.length, 1, "configure did not publish its request to the observer");
    const competing = await attempts[0];
    assert.ok(competing !== undefined && competing.kind === "rejected" && competing.code === "busy", "a second configure overtook the first");
    assert.ok(changed.request.seq < competing.request.seq && competing.request.seq < changed.response.seq, "the observer missed the in-flight configure");
    return changed;
  } finally {
    unsubscribe();
  }
}
