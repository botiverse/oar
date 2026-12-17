import { closeTrace, openTrace, record } from "../../sea-trial/harness/trace.js";

const [runDir, writer] = process.argv.slice(2);
if (runDir === undefined || writer === undefined) { throw new Error("trace writer requires a directory and writer id"); }
process.env.OAR_TRIAL_RUN_DIR = runDir;
for (let index = 0; index < 20; index += 1) {
  openTrace("shared", { publish: true });
  record({ kind: "writer_record", writer, index });
  closeTrace();
}
