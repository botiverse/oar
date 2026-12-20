import { observeGrokProcesses } from "./observe-process.js";

if (process.env.OAR_TEST !== "grok-aimock") { throw new Error("This observation entry requires grok-aimock"); }
observeGrokProcesses(() => ({ suite: "behavior" }));
const { runSeaTrial } = await import("../../sea-trial/main.js");
// Keep this observer on the complete grok-aimock suite selected above.
process.exitCode = await runSeaTrial([]);
