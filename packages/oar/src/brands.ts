/** Built-in runtime brands omit bundled third-party icons and expose `icon: null`. */
import type { RuntimeBrand } from "./contracts/brand.js";

export type { RuntimeBrand } from "./contracts/brand.js";

/** Select for the actual host background; the host owns theme detection. */
export function runtimeBrandIcon(brand: RuntimeBrand, theme: "light" | "dark"): string | null {
  return brand.icons?.[theme] ?? brand.icon;
}

const brands = {
  qoder: { name: "Qoder", icon: null },
  qwen: { name: "Qwen Code", icon: null },
  dsh: { name: "DeepSeek Harness", icon: null },
  claude: { name: "Claude Code", icon: null },
  codebuddy: { name: "CodeBuddy Code", icon: null },
  codex: { name: "Codex", icon: null },
  kimi: { name: "Kimi Code", icon: null },
  pi: { name: "Pi", icon: null },
  grok: { name: "Grok Build", icon: null },
  cursor: { name: "Cursor", icon: null },
  opencode: { name: "OpenCode", icon: null },
  antigravity: { name: "Antigravity", icon: null },
  devin: { name: "Devin", icon: null },
  bottega: { name: "Bottega", icon: null },
  factory: { name: "Factory Droid", icon: null },
  muse: { name: "Muse Code", icon: null },
} as const satisfies Readonly<Record<string, RuntimeBrand>>;

export const runtimeBrands = { ...brands, "pi-durable": { ...brands.pi, name: "Pi Durable" } } as const;
