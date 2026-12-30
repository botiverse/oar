/*
 * Community runtimes: contributed and maintained outside the OAR core team
 * (each one's maintainer is named on its docs/runtimes page). They are not
 * in `defaultRuntimes`; a host adds the ones it wants to its own:
 * `createRuntimeRegistry([...defaultRuntimes.list(), createMorphRuntime()])`.
 */
export { createMorphRuntime, type MorphRuntime } from "./morph/index.js";
export { createCybionRuntime, type CybionOptions, type CybionRuntime } from "./cybion/index.js";
export { createDimRuntime, type DimRuntime } from "./dim/index.js";
export { createBubRuntime, type BubRuntime } from "./bub/index.js";
export { createMiniMaxCodeRuntime, type MiniMaxCodeRuntime } from "./minimax-code/index.js";
export { createFxRuntime, type FxRuntime } from "./fx/index.js";
export { createVibeRuntime, type VibeRuntime } from "./vibe/index.js";
export { createOiRuntime, type OiRuntime } from "./oi/index.js";
export { createOmpRuntime, type OmpRuntime } from "./omp/index.js";
export { createKiroRuntime, type KiroRuntime } from "./kiro/index.js";
export { kiroCreditsOf } from "./kiro/credits.js";
export type { KiroUsage } from "./kiro/credits.js";
