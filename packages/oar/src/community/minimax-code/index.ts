import type { miniMaxCodeLogin } from "./login.js";
import type { RuntimeBrand } from "../../contracts/brand.js";
import type { Runtime } from "../../contracts/runtime.js";
import { defineRedactedRuntime } from "../../shared/runtime.js";
import { onFirstCall } from "../../shared/lazy.js";
import { minimaxCodeInstall, minimaxCodeInstallPlan } from "./install.js";
import { minimaxCodeInstallation } from "./installation.js";
import { minimaxCodeApprovalRefusal, minimaxCodeRefusedSessionOptions } from "./options.js";

/**
 * MiniMax Code's mark, `assets/brands/minimax-code.svg` (see
 * `assets/brands/NOTICE.md`), inline so a host shows it without a file read. Its
 * own blue reads on light and dark backgrounds, so one asset serves both themes.
 */
const minimaxCodeBrand: RuntimeBrand = {
  name: "MiniMax Code",
  icon: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="6 6 52 52">
  <!-- MiniMax Code's symbol from agent.minimax.io (content-symbol.webp), traced to one path; its gradient redrawn as three fills. -->
  <defs>
    <clipPath id="minimax-code-mark">
      <path d="M31.8 7.76C31.17 7.77 30.67 7.8 30 7.87C29.33 7.94 28.45 8.06 27.8 8.17C27.15 8.29 26.72 8.39 26.1 8.56C25.48 8.72 24.75 8.93 24.1 9.17C23.45 9.4 22.82 9.67 22.2 9.95C21.58 10.23 21.02 10.51 20.4 10.87C19.78 11.22 19.08 11.67 18.5 12.07C17.92 12.48 17.37 13.22 16.9 13.3C16.43 13.38 16.12 12.77 15.7 12.58C15.28 12.39 14.82 12.25 14.4 12.17C13.98 12.09 13.63 12.07 13.2 12.1C12.77 12.13 12.27 12.21 11.8 12.35C11.33 12.5 10.83 12.73 10.4 12.97C9.97 13.21 9.51 13.54 9.22 13.8C8.94 14.06 8.8 14.25 8.68 14.5C8.56 14.75 8.54 15.1 8.52 15.3C8.5 15.5 8.53 15.57 8.57 15.7C8.61 15.83 8.66 15.96 8.77 16.1C8.87 16.24 9.04 16.41 9.2 16.52C9.36 16.63 9.52 16.7 9.7 16.73C9.88 16.77 9.9 16.85 10.3 16.74C10.7 16.63 11.67 16.21 12.1 16.07C12.53 15.92 12.65 15.91 12.9 15.87C13.15 15.84 13.4 15.83 13.6 15.87C13.8 15.9 14.26 15.71 14.09 16.1C13.92 16.49 12.91 17.68 12.56 18.2C12.2 18.72 12.22 18.7 11.96 19.2C11.7 19.7 11.25 20.58 10.98 21.2C10.71 21.82 10.53 22.38 10.36 22.9C10.19 23.42 10.09 23.82 9.97 24.3C9.86 24.78 9.76 25.25 9.67 25.8C9.59 26.35 9.5 26.88 9.47 27.6C9.43 28.32 9.44 29.48 9.46 30.1C9.47 30.72 9.5 30.85 9.56 31.3C9.61 31.75 9.69 32.28 9.79 32.8C9.89 33.32 10 33.83 10.17 34.4C10.33 34.97 10.53 35.6 10.77 36.2C11 36.8 11.28 37.43 11.57 38C11.85 38.57 12.11 39.03 12.47 39.6C12.84 40.17 13.54 41.07 13.75 41.4C13.95 41.73 13.91 41.35 13.7 41.55C13.49 41.75 12.79 42.31 12.5 42.6C12.21 42.89 12.14 43 11.96 43.3C11.77 43.6 11.52 44.05 11.38 44.4C11.24 44.75 11.16 45.05 11.09 45.4C11.02 45.75 10.97 46.13 10.97 46.5C10.96 46.87 10.99 47.23 11.06 47.6C11.13 47.97 11.23 48.35 11.37 48.7C11.5 49.05 11.62 49.33 11.87 49.7C12.11 50.07 12.48 50.55 12.85 50.9C13.22 51.25 13.64 51.57 14.1 51.82C14.56 52.07 15.05 52.29 15.6 52.42C16.15 52.55 16.88 52.62 17.4 52.62C17.92 52.62 18.33 52.52 18.7 52.44C19.07 52.36 19.23 52.32 19.6 52.15C19.97 51.98 20.12 51.97 20.9 51.43C21.68 50.88 23.65 49.31 24.3 48.87C24.95 48.42 24.62 48.76 24.8 48.76C24.98 48.76 25.23 48.81 25.4 48.88C25.57 48.95 25.69 49.08 25.8 49.18C25.91 49.28 25.96 49.15 26.03 49.5C26.11 49.85 26.19 50.88 26.27 51.3C26.34 51.72 26.37 51.73 26.47 52C26.57 52.27 26.67 52.57 26.87 52.9C27.07 53.23 27.37 53.67 27.66 54C27.95 54.33 28.28 54.61 28.6 54.85C28.92 55.09 29.27 55.29 29.6 55.45C29.93 55.61 30.22 55.74 30.6 55.84C30.98 55.94 31.48 56.02 31.9 56.06C32.32 56.09 32.68 56.09 33.1 56.04C33.52 55.99 33.99 55.89 34.4 55.75C34.81 55.61 35.23 55.41 35.59 55.2C35.95 54.99 36.28 54.73 36.55 54.5C36.82 54.27 37.01 54.07 37.23 53.8C37.44 53.53 37.64 53.3 37.84 52.9C38.04 52.5 38.28 51.97 38.42 51.4C38.56 50.83 38.58 49.88 38.68 49.5C38.78 49.12 38.88 49.21 39 49.1C39.12 48.99 39.25 48.91 39.4 48.85C39.55 48.8 39.72 48.75 39.9 48.76C40.08 48.77 39.83 48.47 40.47 48.9C41.1 49.33 42.98 50.82 43.7 51.34C44.42 51.86 44.43 51.83 44.8 52.01C45.17 52.19 45.48 52.31 45.9 52.41C46.32 52.51 46.77 52.62 47.3 52.62C47.83 52.62 48.55 52.55 49.1 52.42C49.65 52.29 50.18 52.05 50.6 51.83C51.02 51.62 51.33 51.36 51.6 51.14C51.87 50.92 52.01 50.79 52.25 50.5C52.49 50.21 52.81 49.78 53.02 49.4C53.23 49.02 53.39 48.6 53.51 48.2C53.63 47.8 53.7 47.33 53.73 47C53.77 46.67 53.77 46.53 53.73 46.2C53.7 45.87 53.62 45.35 53.53 45C53.44 44.65 53.36 44.43 53.2 44.1C53.04 43.77 52.76 43.3 52.55 43C52.33 42.7 52.17 42.53 51.9 42.28C51.63 42.03 51.11 41.65 50.95 41.5C50.8 41.35 50.77 41.67 50.96 41.4C51.14 41.13 51.72 40.4 52.05 39.9C52.38 39.4 52.65 38.97 52.94 38.4C53.24 37.83 53.58 37.1 53.83 36.5C54.08 35.9 54.25 35.42 54.43 34.8C54.62 34.18 54.8 33.48 54.93 32.8C55.07 32.12 55.18 31.62 55.23 30.7C55.28 29.78 55.26 28.13 55.23 27.3C55.2 26.47 55.12 26.22 55.04 25.7C54.95 25.18 54.84 24.68 54.73 24.2C54.61 23.72 54.5 23.3 54.33 22.8C54.17 22.3 53.95 21.72 53.73 21.2C53.52 20.68 53.28 20.18 53.03 19.7C52.78 19.22 52.66 18.93 52.23 18.3C51.8 17.67 50.67 16.31 50.46 15.9C50.26 15.49 50.83 15.85 51 15.87C51.17 15.88 51.08 15.83 51.5 15.97C51.92 16.11 53.05 16.58 53.5 16.71C53.95 16.84 54 16.77 54.2 16.74C54.4 16.71 54.54 16.64 54.7 16.53C54.86 16.43 55.04 16.24 55.14 16.1C55.25 15.96 55.29 15.85 55.33 15.7C55.37 15.55 55.4 15.4 55.38 15.2C55.36 15 55.32 14.73 55.2 14.5C55.08 14.27 54.95 14.05 54.68 13.8C54.41 13.55 53.95 13.22 53.57 13C53.19 12.78 52.76 12.6 52.4 12.48C52.04 12.36 51.78 12.3 51.4 12.27C51.02 12.23 50.53 12.21 50.1 12.26C49.67 12.31 49.22 12.42 48.8 12.55C48.38 12.69 48.13 13.23 47.6 13.08C47.07 12.93 46.27 12.09 45.6 11.66C44.93 11.22 44.22 10.81 43.6 10.48C42.98 10.15 42.45 9.92 41.9 9.68C41.35 9.44 40.9 9.27 40.3 9.07C39.7 8.87 38.97 8.64 38.3 8.47C37.63 8.31 37.05 8.18 36.3 8.07C35.55 7.95 34.55 7.85 33.8 7.8C33.05 7.75 32.43 7.75 31.8 7.76Z"/>
    </clipPath>
    <linearGradient id="minimax-code-base" x1="0.8" y1="0.2" x2="0.15" y2="0.85">
      <stop offset="0" stop-color="#00A8FF"/>
      <stop offset="0.55" stop-color="#00B8FF"/>
      <stop offset="1" stop-color="#00E2FF"/>
    </linearGradient>
    <radialGradient id="minimax-code-deep" cx="29" cy="17" r="25" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#006CFF"/>
      <stop offset="0.35" stop-color="#0074FF" stop-opacity="0.85"/>
      <stop offset="1" stop-color="#006EFF" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="minimax-code-glow" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(36 48) rotate(24) scale(31 11)">
      <stop offset="0" stop-color="#BCFCFF"/>
      <stop offset="0.5" stop-color="#9AF2FF" stop-opacity="0.8"/>
      <stop offset="1" stop-color="#9AF2FF" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <g clip-path="url(#minimax-code-mark)">
    <rect x="6" y="6" width="52" height="52" fill="url(#minimax-code-base)"/>
    <rect x="6" y="6" width="52" height="52" fill="url(#minimax-code-deep)"/>
    <rect x="6" y="6" width="52" height="52" fill="url(#minimax-code-glow)"/>
  </g>
</svg>
`)}`,
};

/** A MiniMax Code runtime: its probe, installer and refusals are always there. */
export type MiniMaxCodeRuntime = Runtime & Required<Pick<Runtime, "installation" | "install" | "installPlan" | "listModels" | "accountUsage" | "refusedSessionOptions">> & { readonly login: typeof miniMaxCodeLogin };

/**
 * MiniMax Code, driven through its ACP server (`mcode acp`, docs/runtimes/minimax-code.md).
 * A community runtime: not in the built-in `runtimes` registry; a host adds
 * it with `createRuntimeRegistry([...defaultRuntimes.list(), createMiniMaxCodeRuntime()])`.
 */
export function createMiniMaxCodeRuntime(): MiniMaxCodeRuntime {
  return defineRedactedRuntime({
    id: "minimax-code",
    sessionCapabilities: installation => ({
      taskEventTypes: [], steer: false, stopTask: false,
      refusedSessionOptions: minimaxCodeApprovalRefusal(installation),
    }),
    resumedSessionOptions: { appendSystemPrompt: { provided: "immediate", omitted: "default" } },
    manualCompaction: { kind: "unsupported", reason: "MiniMax Code has no OAR-verified compaction command." },
    brand: minimaxCodeBrand,
    installation: minimaxCodeInstallation,
    installPlan: minimaxCodeInstallPlan,
    install: minimaxCodeInstall,
    login: onFirstCall(async () => { const { miniMaxCodeLogin } = await import("./login.js"); return miniMaxCodeLogin; }),
    accountUsage: onFirstCall(async () => { const { miniMaxCodeAccountUsage } = await import("./account-usage.js"); return miniMaxCodeAccountUsage; }),
    listModels: onFirstCall(async () => {
      const { miniMaxCodeListModels } = await import("./list-models.js");
      return miniMaxCodeListModels;
    }),
    session: onFirstCall(async () => {
      const { minimaxCodeSession } = await import("./session.js");
      return minimaxCodeSession;
    }),
    refusedSessionOptions: minimaxCodeRefusedSessionOptions,
  }, { execution: "process" });
}
