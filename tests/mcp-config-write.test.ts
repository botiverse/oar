import { expect, test } from "vitest";
import { writeAll } from "../packages/oar/src/shared/mcp-config-handoff.js";

test("a zero-length FIFO write yields before retrying the same bytes", async () => {
  const content = Buffer.from("complete config");
  let calls = 0;
  const written: Buffer[] = [];
  await writeAll({
    write: async (buffer: Buffer) => {
      calls += 1;
      if (calls === 1) { return { bytesWritten: 0, buffer }; }
      written.push(Buffer.from(buffer));
      return { bytesWritten: buffer.length, buffer };
    },
  }, content, () => false);

  expect(calls).toBe(2);
  expect(Buffer.concat(written)).toEqual(content);
});
