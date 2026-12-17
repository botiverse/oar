import { expect, test } from "vitest";
import { readWavBytes } from "../packages/cli/src/wav-file.js";

test("short WAV reads continue at the unread offset", async () => {
  const source = Buffer.from("complete WAV bytes");
  let position = 0;
  const audio = await readWavBytes({
    read: async (buffer, offset = 0, length = buffer.length) => {
      const count = Math.min(3, length);
      buffer.set(source.subarray(position, position + count), offset);
      position += count;
      return { bytesRead: count };
    },
  }, source.length);

  expect(audio).toEqual(source);
});

test("EOF before the expected size reports an incomplete file", async () => {
  const audio = await readWavBytes({ read: async () => ({ bytesRead: 0 }) }, 10);
  expect(audio).toBeNull();
});
