import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vitest";
import { bottegaControl } from "../../packages/oar/src/runtimes/bottega/control.js";
import { fakeLineProcess } from "../fixtures/fake-line-process.js";

const secret = "MY_SUPER_SECRET_BOTTEGA_KEY";
const redact = (text: string): string => text.replaceAll(secret, "[REDACTED]");

async function rejectionMessage(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

test("bottegaControl redacts credentials and token shapes from stderr on exit", async () => {
  const child = fakeLineProcess();
  const control = bottegaControl(child, () => {}, redact);
  child.emitStderr(`fatal: auth failed for ${secret} and sk-ant-api03-1234567890abcdef1234567890\n`);
  child.end(1);
  const message = await rejectionMessage(control.ready);
  expect(message).toContain("[REDACTED]");
  expect(message).not.toContain(secret);
  expect(message).not.toContain("sk-ant-api03-1234567890abcdef1234567890");
});

test("bottegaControl redacts credentials from stderr on request timeout", async () => {
  const child = fakeLineProcess();
  const control = bottegaControl(child, () => {}, redact);
  child.emit(`${JSON.stringify({ type: "ready", protocol: 1 })}\n`);
  await control.ready;
  child.emitStderr(`hanging with ${secret}\n`);
  const message = await rejectionMessage(control.request("ping", {}, 30));
  expect(message).toContain("[REDACTED]");
  expect(message).not.toContain(secret);
});

test("bottegaControl clears pending timer and does not kill child when child.write throws synchronously", async () => {
  const child = fakeLineProcess();
  const control = bottegaControl(child, () => {});
  child.emit(`${JSON.stringify({ type: "ready", protocol: 1 })}\n`);
  await control.ready;

  child.write = () => { throw new Error("EPIPE"); };
  await expect(control.request("prompt", { text: "hi" }, 40)).rejects.toThrow("EPIPE");
  await delay(80);
  expect(child.killed()).toBe(false);
});
