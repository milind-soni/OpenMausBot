import { existsSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { writeFileAtomicIfChanged } from "../../atomic.ts";
import { DATA_DIR } from "../../config.ts";
import { SERVER_ROOT } from "../../proxy-paths.ts";
import { parseVersionTriple, versionAtLeast } from "./version-probe.ts";
import { heldSystemText } from "./session-system.ts";

// OpenCode 2.3.2 is the verified release whose configured V2 plugin can append a SystemPart in the
// session.context hook; its ACP session/new and session/prompt carry no client system prompt.
const MIN_SYSTEM_PROMPT_VERSION = [2, 3, 2] as const;
const SAFE_OWNER = /^[\w-][\w.-]*$/u;

function pluginCandidate(): string {
  const beside = join(dirname(fileURLToPath(import.meta.url)), "opencode-system-prompt");
  return existsSync(join(beside, "index.js")) ? beside : join(SERVER_ROOT, "drivers", "acp", "opencode-system-prompt");
}

export function openCodeSystemPromptPluginDir(): string | null {
  const directory = pluginCandidate();
  return existsSync(join(directory, "index.js")) ? directory : null;
}

/** Per bot: the box mounts only this bot's directory read-only. */
export function openCodeSystemPromptDir(owner?: string): string {
  const folder = owner && SAFE_OWNER.test(owner) && owner !== ".." ? owner : "unscoped";
  return join(DATA_DIR, "opencode-system", folder);
}

export function ensureOpenCodeSystemPromptDir(directory = openCodeSystemPromptDir()): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

export function openCodeSystemPromptSupported(version: string | null | undefined): boolean {
  const parsed = parseVersionTriple(version ?? "");
  return parsed !== null && versionAtLeast(parsed, MIN_SYSTEM_PROMPT_VERSION);
}

export function openCodeTakesSystemPrompt(initialized: unknown): boolean {
  const version = (initialized as { agentInfo?: { version?: unknown } } | null | undefined)?.agentInfo?.version;
  return typeof version === "string" && openCodeSystemPromptSupported(version) && openCodeSystemPromptPluginDir() !== null;
}

export function openCodeSessionSystemFile(directory: string, sessionId: string): string {
  return join(directory, `${encodeURIComponent(sessionId)}.txt`);
}

export function writeOpenCodeSessionSystem(sessionId: string, text: string, owner?: string): void {
  const directory = ensureOpenCodeSystemPromptDir(openCodeSystemPromptDir(owner));
  writeFileAtomicIfChanged(openCodeSessionSystemFile(directory, sessionId), text, { mode: 0o600 });
}

function isSystemPlugin(entry: unknown, directory: string): boolean {
  if (typeof entry === "string") return entry === directory;
  return Boolean(entry && typeof entry === "object" && !Array.isArray(entry) && (entry as { package?: unknown }).package === directory);
}

export function enableOpenCodeSystemPlugin(env: Record<string, string | undefined>, owner?: string): void {
  const pluginDir = openCodeSystemPromptPluginDir();
  if (!pluginDir) return;
  let config: Record<string, unknown> = {};
  if (env.OPENCODE_CONFIG_CONTENT?.trim()) {
    try {
      const parsed = JSON.parse(env.OPENCODE_CONFIG_CONTENT) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      config = parsed as Record<string, unknown>;
    } catch {
      return;
    }
  }
  const existing = config.plugins;
  if (existing !== undefined && !Array.isArray(existing)) return;
  const plugins = (Array.isArray(existing) ? existing : []).filter((entry) => !isSystemPlugin(entry, pluginDir));
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    ...config,
    plugins: [...plugins, { package: pluginDir, options: { directory: openCodeSystemPromptDir(owner) } }],
  });
}

export function openCodeSystemPromptDirFromEnv(env: Record<string, string | undefined>): string | null {
  const pluginDir = openCodeSystemPromptPluginDir();
  if (!pluginDir || !env.OPENCODE_CONFIG_CONTENT?.trim()) return null;
  try {
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT) as { plugins?: unknown };
    if (!Array.isArray(config.plugins)) return null;
    const root = join(DATA_DIR, "opencode-system");
    for (const entry of config.plugins) {
      if (isSystemPlugin(entry, pluginDir)) {
        const directory = (entry as { options?: { directory?: unknown } }).options?.directory;
        if (typeof directory !== "string" || !directory) return null;
        const inside = relative(root, directory);
        return inside && !inside.startsWith("..") && !isAbsolute(inside) ? directory : null;
      }
    }
  } catch {}
  return null;
}

export function attachOpenCodeSystemPlugin(
  env: Record<string, string | undefined>,
  version: string | null | undefined,
  turn?: Parameters<typeof heldSystemText>[0] & { botId?: string },
): string | null {
  if (!openCodeSystemPromptSupported(version) || !turn || !heldSystemText(turn)) return null;
  enableOpenCodeSystemPlugin(env, turn.botId);
  const directory = openCodeSystemPromptDirFromEnv(env);
  return directory ? ensureOpenCodeSystemPromptDir(directory) : null;
}

export function openCodeSystemSessionHooks() {
  const routes = new Map<string, boolean>();
  return {
    sessionSystemPrompt: (initialized: unknown, instanceId: string) => {
      const active = openCodeTakesSystemPrompt(initialized);
      routes.set(instanceId, active);
      return active;
    },
    configureSession: async ({ sessionId, instanceId, turn }: {
      sessionId: string;
      instanceId: string;
      turn: Parameters<typeof heldSystemText>[0] & { botId?: string };
    }) => {
      if (routes.get(instanceId) === false) return;
      const text = heldSystemText(turn);
      if (text) writeOpenCodeSessionSystem(sessionId, text, turn.botId);
    },
  };
}
