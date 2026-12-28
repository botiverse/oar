import { expect, test } from "vitest";
import { observeTranscript } from "../../apps/pi-durable/transcript.js";
import { createSessionKernel, initialSessionView, reduceSessionView, type SessionView } from "../../packages/oar/src/browser.js";

function fixture() {
  const kernel = createSessionKernel("s");
  const views: SessionView[] = [];
  const paints = new Set<() => void>();
  const stop = observeTranscript({ id: "s", rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor) }, view => { views.push(view); }, paint => {
    paints.add(paint);
    return () => { paints.delete(paint); };
  });
  const text = () => kernel.frame({ type: "delta", native: {}, events: [{ kind: "text_delta", text: "x" }] });
  const current = () => kernel.records().reduce((view, record) => reduceSessionView(view, record, "s"), initialSessionView("s"));
  return { kernel, views, paints, stop, text, current };
}

test("text and reasoning share one browser paint with all records folded in order", () => {
  const { kernel, views, paints, text, current } = fixture();
  text();
  kernel.frame({ type: "reasoning", native: {}, events: [{ kind: "reasoning", content: { kind: "text", text: "thinking" } }] });
  text();
  expect(views).toHaveLength(0);
  expect(paints.size).toBe(1);
  for (const paint of paints) { paint(); }
  expect(views).toStrictEqual([current()]);
  expect(paints.size).toBe(0);
});

test("a mixed turn end and a control request flush all earlier text immediately", () => {
  const { kernel, views, paints, text, current } = fixture();
  text();
  kernel.request("toRuntime", { kind: "prompt", input: "p" });
  const before = current();
  text();
  kernel.frame({ type: "end", native: {}, events: [{ kind: "text_delta", text: "!" }, { kind: "turn_ended", outcome: { kind: "completed" } }] });
  expect(views).toStrictEqual([before, current()]);
  expect(paints.size).toBe(0);
});

test("paused browser paints bound queued frames and disconnect cancels the remaining paint", () => {
  const { text, views, paints, stop, current } = fixture();
  for (let i = 0; i < 32; i += 1) { text(); }
  expect(views).toStrictEqual([current()]);
  text();
  expect(paints.size).toBe(1);
  stop();
  text();
  expect(paints.size).toBe(0);
  expect(views).toHaveLength(1);
});

test("a synchronous replay error cancels any paint scheduled during subscription", () => {
  const kernel = createSessionKernel("s");
  const frame = kernel.frame({ type: "text", native: {}, events: [{ kind: "text_delta", text: "x" }] });
  const paints = new Set<() => void>();
  expect(() => observeTranscript({
    id: "s", rawEvents(observer) { observer(frame); throw new Error("broken subscription"); },
  }, () => {}, paint => {
    paints.add(paint);
    return () => { paints.delete(paint); };
  })).toThrow("broken subscription");
  expect(paints.size).toBe(0);
});
