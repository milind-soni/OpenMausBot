// Known built-in engine driver kinds, shared between server and UI so `disabledEngines` in config.json and
// OMB_DISABLED_ENGINES use one canonical set without importing server drivers into client bundles.

export const ENGINE_DRIVER_DISPLAY_NAMES = {
  grok: "Grok (API)",
  grokBuild: "Grok Build",
  grokAgent: "Grok (SuperGrok)",
  geminiAgent: "Gemini",
  kimiAgent: "Kimi",
  droidAgent: "Droid",
  opencodeGo: "OpenCode",
  qwenAgent: "Qwen",
  hermesAgent: "Hermes",
  clineAgent: "Cline",
  copilotAgent: "GitHub Copilot",
  commandCodeAgent: "Command Code",
  minimaxCodeAgent: "MiniMax Code",
  qoderAgent: "Qoder",
  kiroAgent: "Kiro",
  devinAgent: "Devin",
  ompAgent: "OMP",
  primeAgent: "Prime Agent",
  mistralVibeAgent: "Mistral (Vibe)",
  customAcp: "Custom (ACP)",
  piAgent: "pi",
  "openai-compat": "Other (OpenAI-compatible)",
  claudeAgent: "Claude",
  codex: "Codex",
  antigravityAgent: "Google Gemini (Antigravity)",
  minimax: "MiniMax (API)",
  mistral: "Mistral (API)",
  cerebras: "Cerebras (API)",
  groq: "Groq (API)",
  greenference: "Greenference (API)",
  modelgo: "ModelGo (API)",
  meta: "Meta Muse (API)",
  museCode: "Muse Code",
  deepseekAgent: "DeepSeek Harness",
} as const satisfies Record<string, string>;

export type EngineDriverKind = keyof typeof ENGINE_DRIVER_DISPLAY_NAMES;

export const ENGINE_DRIVER_KINDS = Object.keys(ENGINE_DRIVER_DISPLAY_NAMES) as [EngineDriverKind, ...EngineDriverKind[]];

const KNOWN_SET: ReadonlySet<string> = new Set(ENGINE_DRIVER_KINDS);

export function isKnownEngineDriver(value: unknown): value is EngineDriverKind {
  return typeof value === "string" && KNOWN_SET.has(value);
}

export function engineDriverDisplayName(driverKind: string): string {
  return isKnownEngineDriver(driverKind) ? ENGINE_DRIVER_DISPLAY_NAMES[driverKind] : driverKind;
}

const shown = (value: unknown): string => {
  try { return JSON.stringify(value)?.slice(0, 80) ?? String(value); } catch { return String(value); }
};

/** Driver kinds disabled by `OMB_DISABLED_ENGINES=claudeAgent,geminiAgent` (comma-separated, trimmed). */
export function disabledEnginesFromEnv(
  env: Record<string, string | undefined> = {},
  warn: (line: string) => void = () => {},
): EngineDriverKind[] {
  const raw = env.OMB_DISABLED_ENGINES;
  if (typeof raw !== "string" || !raw.trim()) return [];
  const out = new Set<EngineDriverKind>();
  for (const part of raw.split(",")) {
    const kind = part.trim();
    if (!kind) continue;
    if (isKnownEngineDriver(kind)) out.add(kind);
    else warn(`config: OMB_DISABLED_ENGINES ignores unknown engine ${shown(kind)}`);
  }
  return [...out].sort();
}

/** Leniently parses stored `config.json` `disabledEngines`, so a typo never discards the rest of the file. */
export function disabledEnginesFromConfig(
  raw: unknown,
  warn: (line: string) => void = () => {},
): EngineDriverKind[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    warn(`config: disabledEngines ${shown(raw)} is not a list of engine driver names; ignoring it`);
    return [];
  }
  const out = new Set<EngineDriverKind>();
  for (const item of raw) {
    const kind = typeof item === "string" ? item.trim() : "";
    if (isKnownEngineDriver(kind)) out.add(kind);
    else warn(`config: disabledEngines ignores unknown engine ${shown(item)}`);
  }
  return [...out].sort();
}

export interface DisabledEnginesStatus {
  disabledEngines: EngineDriverKind[];
  disabledEnginesEnv: EngineDriverKind[];
}

export function disabledEnginesStatus(
  raw: unknown,
  env: Record<string, string | undefined> = {},
  warn: (line: string) => void = () => {},
): DisabledEnginesStatus {
  const fromEnv = disabledEnginesFromEnv(env, warn);
  const fromConfig = disabledEnginesFromConfig(raw, warn);
  const merged = [...new Set([...fromConfig, ...fromEnv])].sort();
  return { disabledEngines: merged, disabledEnginesEnv: fromEnv };
}

/** Maps a setup-import source to the AI engine driver whose local files it reads; undefined for non-engine apps. */
const SETUP_SOURCE_DRIVER: Readonly<Record<string, EngineDriverKind>> = {
  claudeCode: "claudeAgent",
  claudeDesktop: "claudeAgent",
  codex: "codex",
  gemini: "geminiAgent",
  hermes: "hermesAgent",
};

export function disabledSetupSourceDriver(source: string): EngineDriverKind | undefined {
  return Object.hasOwn(SETUP_SOURCE_DRIVER, source) ? SETUP_SOURCE_DRIVER[source] : undefined;
}

/** Maps an API-key catalog entry id to the engine driver kind(s) that use it; hidden when every listed driver is off.
 * A key that voice, pictures or other media also use (OpenAI, OpenRouter, xAI, DeepSeek, ModelGo) is never listed: its
 * row stays reachable while those features are on. */
const KEY_ENGINE_DRIVERS: Readonly<Record<string, readonly EngineDriverKind[]>> = {
  anthropic: ["claudeAgent"],
  mistral: ["mistral", "mistralVibeAgent"],
  minimax: ["minimax"],
  cerebras: ["cerebras"],
  groq: ["groq"],
  greenference: ["greenference"],
  meta: ["meta"],
  opencodeGo: ["opencodeGo"],
  opencodeProviders: ["opencodeGo"],
  openaiCompat: ["openai-compat"],
  ollama: ["openai-compat"],
  lmStudio: ["openai-compat"],
};

export function isKeyHiddenByDisabledEngines(keyId: string, disabledEngines: readonly string[] | undefined): boolean {
  if (!disabledEngines?.length || !Object.hasOwn(KEY_ENGINE_DRIVERS, keyId)) return false;
  const disabled = new Set(disabledEngines);
  return KEY_ENGINE_DRIVERS[keyId]!.every((driver) => disabled.has(driver));
}
