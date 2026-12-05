// The engine instances a fresh install starts with, and the ones an existing product fleet gains.
// instanceConfigs (config.ts) copies every entry before it changes one.
import type { InstanceConfig, InstanceConfigMap } from "./contracts.ts";

export const OPENAI_API_INSTANCE = "openai";
export const OPENROUTER_API_INSTANCE = "openrouter";
export const XAI_API_INSTANCE = "xaiApi";
export const CLAUDE_API_INSTANCE = "claudeApi";
export const API_KEY_FLEET: InstanceConfigMap = {
  [OPENAI_API_INSTANCE]: {
    driver: "openai-compat", displayName: "OpenAI", access: "api", icon: { kind: "preset", preset: "openai" },
    config: { url: "https://api.openai.com/v1", apiKeyEnv: "OMB_OPENAI_API_KEY", catalog: "openai" },
  },
  [CLAUDE_API_INSTANCE]: {
    driver: "claudeAgent", displayName: "Claude (API key)", access: "api", icon: { kind: "preset", preset: "anthropic" },
    config: { requireApiKey: true },
  },
  [XAI_API_INSTANCE]: { driver: "grok", displayName: "xAI", access: "api", icon: { kind: "preset", preset: "xai" } },
  [OPENROUTER_API_INSTANCE]: {
    driver: "openai-compat", displayName: "OpenRouter", access: "api", icon: { kind: "preset", preset: "openrouter" },
    config: { url: "https://openrouter.ai/api/v1", apiKeyEnv: "OMB_OPENROUTER_API_KEY" },
  },
};

// Google retired Gemini CLI for the free/Pro/Ultra tiers on 2026-06-18; enterprise licences restore it with
// `{"instances": {"gemini": {"driver": "geminiAgent"}}}`.
export const DEFAULT_FLEET: InstanceConfigMap = {
  grokBuild: { driver: "grokBuild" },
  kimi: { driver: "kimiAgent" },
  droid: { driver: "droidAgent" },
  githubCopilot: { driver: "copilotAgent" },
  commandCode: { driver: "commandCodeAgent" },
  kiro: { driver: "kiroAgent" },
  devin: { driver: "devinAgent" },
  claude: { driver: "claudeAgent" },
  codex: { driver: "codex" },
  chatgpt: { driver: "codex", displayName: "ChatGPT plan", config: { authMode: "chatgpt-plan" } },
  antigravity: { driver: "antigravityAgent" },
  opencodeGo: { driver: "opencodeGo" },
  openaiCompat: { driver: "openai-compat" },
  mistral: { driver: "mistral" },
  minimax: { driver: "minimax" },
  mistralVibe: { driver: "mistralVibeAgent" },
  cerebras: { driver: "cerebras" },
  groq: { driver: "groq" },
  greenference: { driver: "greenference" },
  modelgo: { driver: "modelgo" },
  meta: { driver: "meta" },
  deepseek: { driver: "deepseekAgent" },
  museCode: { driver: "museCode" },
  ...API_KEY_FLEET,
  qwen: { driver: "qwenAgent" },
  hermes: { driver: "hermesAgent" },
  cline: { driver: "clineAgent" },
  pi: { driver: "piAgent" },
  omp: { driver: "ompAgent" },
};

const CUSTOM_ONLY = {
  qwen: { driver: "qwenAgent" },
  hermes: { driver: "hermesAgent" },
  cline: { driver: "clineAgent" },
  pi: { driver: "piAgent" },
  omp: { driver: "ompAgent" },
  mistralVibe: { driver: "mistralVibeAgent" },
} as const;

/** Added to a saved fleet that holds a product engine (claude, grok or codex), when it lacks them. */
export const PRODUCT_FLEET_ADDITIONS = {
  grokBuild: { driver: "grokBuild" },
  chatgpt: { driver: "codex", displayName: "ChatGPT plan", config: { authMode: "chatgpt-plan" } },
  githubCopilot: { driver: "copilotAgent" },
  commandCode: { driver: "commandCodeAgent" },
  kiro: { driver: "kiroAgent" },
  devin: { driver: "devinAgent" },
  openaiCompat: { driver: "openai-compat" },
  mistral: { driver: "mistral" },
  minimax: { driver: "minimax" },
  cerebras: { driver: "cerebras" },
  groq: { driver: "groq" },
  greenference: { driver: "greenference" },
  modelgo: { driver: "modelgo" },
  meta: { driver: "meta" },
  deepseek: { driver: "deepseekAgent" },
  museCode: { driver: "museCode" },
  ...API_KEY_FLEET,
  ...CUSTOM_ONLY,
} as const;

const fieldsOf = (config: unknown): Record<string, unknown> =>
  typeof config === "object" && config !== null && !Array.isArray(config) ? config as Record<string, unknown> : {};

/** A saved `chatgpt` entry that a settings save wrote without the plan sign-in mode, so it has been running on the first
 * Codex account's own login. One with its own Codex home, Company billing or a direct API is the person's own setup. */
export function chatgptPlanLostSignIn(saved: InstanceConfig | undefined): boolean {
  const fields = fieldsOf(saved?.config);
  return saved?.driver === DEFAULT_FLEET.chatgpt.driver && fields.authMode === undefined && !fields.managed && !fields.endpoint && !saved.environment?.CODEX_HOME;
}

/** A saved ChatGPT plan keeps the person's name, environment and config, but regains the built-in plan sign-in mode and Codex CLI path it predates. */
export function withChatGptPlanDefaults(saved: InstanceConfig | undefined, codex: InstanceConfig | undefined): InstanceConfig | undefined {
  const defaults = DEFAULT_FLEET.chatgpt;
  if (saved?.driver !== defaults.driver) return saved;
  const fields = fieldsOf(saved.config);
  const config: Record<string, unknown> = chatgptPlanLostSignIn(saved) || fields.authMode ? { ...fieldsOf(defaults.config), ...fields } : { ...fields };
  const cli = (codex?.config as { cli?: unknown } | undefined)?.cli;
  return { ...defaults, ...saved, config: config.cli || typeof cli !== "string" || !cli ? config : { ...config, cli } };
}

/** The built-in ChatGPT plan row with its defaults, and the opt-in "ChatGPT sign-in" rows on Codex's ChatGPT login:
 * every one of them is left out while the setting is off, and comes back as saved when it is turned on. */
export function withChatGptRows(map: InstanceConfigMap, signInChat: boolean): void {
  const chatgpt = withChatGptPlanDefaults(map.chatgpt, map.codex);
  if (chatgpt) map.chatgpt = chatgpt;
  if (!signInChat) {
    for (const [id, entry] of Object.entries(map)) if (entry.driver === "chatgptChat") delete map[id];
    return;
  }
  if (!Object.hasOwn(map, "chatgptChat")) map.chatgptChat = { driver: "chatgptChat" };
  const cli = (map.codex?.config as { cli?: unknown } | undefined)?.cli;
  if (typeof cli !== "string" || !cli) return;
  for (const [id, entry] of Object.entries(map)) {
    const config = (entry.config ?? {}) as Record<string, unknown>;
    if (entry.driver === "chatgptChat" && config.codexCli === undefined) map[id] = { ...entry, config: { ...config, codexCli: cli } };
  }
}

/** Security: a "chatgptChat" instance reads one server-wide ChatGPT sign-in, so on a server where more than one person
 * runs turns (a Team Cloud, a shared workspace, a server with members) it would spend one person's plan on another's
 * turn. It stays off there until its credentials belong to the turn's person. */
export function withoutServerWideSignIns(map: InstanceConfigMap, server: { team: boolean; shared: boolean }): InstanceConfigMap {
  if (!server.team && !server.shared) return map;
  return Object.fromEntries(Object.entries(map).filter(([, entry]) => entry.driver !== "chatgptChat"));
}
