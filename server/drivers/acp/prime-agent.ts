import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { spawnAllowEnv } from "../../bot-box/env.ts";
import type { ModelCatalog, ProviderErrorCode, SendTurnInput } from "../../contracts.ts";
import { stripCredentialEnv, stripProviderCredentialEnv } from "../../credential-env.ts";
import { engineHomes } from "../../engine-homes/engine-homes.ts";
import { PRIME_AGENT_FOLDER, resolveEngineFolderEnvPath } from "../../engine-homes/layout.ts";
import { userHome } from "../../env-path.ts";
import { execCliBoxed } from "../../procs.ts";
import { keyedBy } from "./api-key-account.ts";
import { createAcpDriver, type AcpConfig, type AcpSupport } from "./core.ts";
import { discoverAcpModels, providerModelTuple } from "./custom-model-catalog.ts";
import { SESSION_STEERING } from "./steer.ts";

type Env = Record<string, string | undefined>;
const AGENT_DEFAULT = { id: "agent-default", label: "Prime Agent default", custom: true };
const PROVIDER_KEYS = [
  "PRIME_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_OPENAI_API_KEY",
  "GEMINI_API_KEY", "GEMINI_ACCESS_TOKEN", "GOOGLE_CLOUD_API_KEY", "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY", "GROQ_API_KEY", "MINIMAX_API_KEY", "MINIMAX_CN_API_KEY", "MOONSHOT_API_KEY", "KIMI_API_KEY",
  "CLOUDFLARE_API_KEY", "AI_GATEWAY_API_KEY", "ZAI_API_KEY", "HF_TOKEN", "FIREWORKS_API_KEY",
  "XIAOMI_API_KEY", "XIAOMI_TOKEN_PLAN_CN_API_KEY", "XIAOMI_TOKEN_PLAN_AMS_API_KEY", "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
  "COPILOT_GITHUB_TOKEN",
];
const NON_KEY_ENV = [
  "PRIME_TEAM_ID", "CLOUDFLARE_ACCOUNT_ID", "PRIME_AGENT_CODING_AGENT_DIR", "PRIME_AGENT_DAEMON_SOCKET",
];
const CREDENTIAL_ENV = [...PROVIDER_KEYS, ...NON_KEY_ENV];
const DISCOVERY_SEED_FILES = ["auth.json", "models.json", "settings.json"] as const;
const NON_MODEL_AUTH_IDS = new Set(["serper", "eco", "prime-agent-traces"]);
/** Built-in catalog providers in Prime Agent 0.10.10 (`pa_ai::models_generated::get_models`). */
const BUILT_IN_PROVIDERS = new Set([
  "amazon-bedrock", "anthropic", "azure-openai-responses", "cerebras", "cloudflare-ai-gateway",
  "cloudflare-workers-ai", "deepseek", "fireworks", "github-copilot", "google", "google-vertex",
  "groq", "huggingface", "kimi-coding", "minimax", "minimax-cn", "mistral", "moonshotai",
  "moonshotai-cn", "openai", "openai-codex", "opencode", "opencode-go", "openrouter",
  "prime-inference", "vercel-ai-gateway", "xai", "xiaomi", "xiaomi-token-plan-ams",
  "xiaomi-token-plan-cn", "xiaomi-token-plan-sgp", "zai",
]);
const OAUTH_OPTIONAL_STRING_FIELDS = [
  "accountId", "enterpriseUrl", "endpoint", "tokenEndpoint", "clientId", "resource", "issuer", "audienceMode",
] as const;
const LOGIN_NOTE = "Prime Agent needs a provider. Install uv for the first Python kernel setup, then run `prime-agent` and enter `/login`, or set PRIME_API_KEY.";
const INSTALL = "curl -fsSL https://app.primeintellect.ai/prime-agent/install.sh | sh";

/** Prime Agent 0.10.10 keeps its initial system prompt after ACP `mcpServers` attach, so tell the model how to reach them from its Python REPL. */
export const PRIME_AGENT_MCP_PROMPT_NOTE =
  "OpenMausBot's mounted MCP servers are available inside your Python REPL via the pre-imported `mcp` module: " +
  'call `await mcp.list_connections()` to see mounted server names, `await mcp.list_tools("<name>")` to inspect a server\'s tools and schemas, ' +
  'and `await mcp.call_tool("<name>", "<tool>", {...})` to invoke them.';

const present = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

function resolveAgentDir(env: Env): string {
  const home = env.HOME || userHome(env);
  return resolveEngineFolderEnvPath(PRIME_AGENT_FOLDER, env, home) ?? resolve(join(home, PRIME_AGENT_FOLDER.home));
}

function stripJsonCommentsAndTrailingCommas(input: string): string {
  let noComments = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (inString) {
      noComments += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      noComments += c;
      continue;
    }
    if (c === "/" && input[i + 1] === "/") {
      while (i < input.length && input[i] !== "\n") i++;
      if (i < input.length) noComments += "\n";
      continue;
    }
    noComments += c;
  }
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < noComments.length; i++) {
    const c = noComments[i]!;
    if (inString) {
      cleaned += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      cleaned += c;
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j]!)) j++;
      if (noComments[j] === "}" || noComments[j] === "]") continue;
    }
    cleaned += c;
  }
  return cleaned;
}

function validOptionalString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

function validStoredAuthRecord(provider: string, value: unknown, now: number): boolean {
  if (!present(provider) || provider.startsWith("mcp:") || NON_MODEL_AUTH_IDS.has(provider)) return false;
  if (!isPlainObject(value)) return false;
  if (value.type === "api_key") {
    if (!present(value.key)) return false;
    const team = value.primeTeam;
    if (team !== undefined && team !== null) {
      if (!isPlainObject(team) || typeof team.teamId !== "string" || typeof team.name !== "string") return false;
    }
    return true;
  }
  if (value.type !== "oauth") return false;
  if (typeof value.access !== "string" || !validOptionalString(value.refresh)) return false;
  if (typeof value.expires !== "number" || !Number.isSafeInteger(value.expires)) return false;
  for (const field of OAUTH_OPTIONAL_STRING_FIELDS) {
    if (!validOptionalString(value[field])) return false;
  }
  return value.expires > now ? present(value.access) : present(value.refresh);
}

function validOptionalBoolean(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "boolean";
}

function validOptionalFiniteNumber(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "number" && Number.isFinite(value));
}

function validPositiveSafeInt(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}

function validNonNegativeSafeInt(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

function validStringMap(value: unknown): boolean {
  return value === undefined || value === null
    || (isPlainObject(value) && Object.values(value).every((v) => typeof v === "string"));
}

function validThinkingLevelMap(value: unknown): boolean {
  return value === undefined || value === null
    || (isPlainObject(value) && Object.values(value).every((v) => v === null || typeof v === "string"));
}

function validModelInput(value: unknown): boolean {
  return value === undefined || value === null
    || (Array.isArray(value) && value.every((item) => item === "text" || item === "image" || item === "video"));
}

function validModelCost(value: unknown): boolean {
  return value === undefined || value === null
    || (isPlainObject(value)
      && validOptionalFiniteNumber(value.input)
      && validOptionalFiniteNumber(value.output)
      && validOptionalFiniteNumber(value.cacheRead)
      && validOptionalFiniteNumber(value.cacheWrite));
}

function validModelEntryFields(entry: Record<string, unknown>, positiveLimits: boolean): boolean {
  const validLimit = positiveLimits ? validPositiveSafeInt : validNonNegativeSafeInt;
  return validOptionalString(entry.name)
    && validOptionalBoolean(entry.reasoning)
    && validThinkingLevelMap(entry.thinkingLevelMap)
    && validModelInput(entry.input)
    && validModelCost(entry.cost)
    && validLimit(entry.contextWindow)
    && validLimit(entry.maxTokens)
    && validStringMap(entry.headers);
}

function resolveConfigApiKey(key: string, env: Env): boolean {
  if (key.startsWith("!")) return key.slice(1).trim().length > 0;
  // Prime Agent 0.10.10 resolves apiKey via std::env::var: unset (including "") falls back to the literal,
  // while a set-but-empty env var resolves to None.
  if (key.length > 0 && Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined) {
    return env[key]!.length > 0;
  }
  return true;
}

function hasProviderAuthHeader(headers: unknown, baseUrl: unknown): boolean {
  return isPlainObject(headers) && Object.entries(headers).some(([name, value]) =>
    present(name) && present(value) && (present(baseUrl) || /^(?:authorization|(?:x-)?api-key|x-goog-api-key|x-auth-token)$/i.test(name)));
}

function validCustomModelsAuth(agentDir: string, env: Env): boolean {
  try {
    const raw = readFileSync(join(agentDir, "models.json"), "utf8");
    const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(raw));
    if (!isPlainObject(parsed) || !isPlainObject(parsed.providers)) return false;
    let configured = false;
    for (const [provider, entry] of Object.entries(parsed.providers)) {
      if (!present(provider) || !isPlainObject(entry)) return false;
      if (!validOptionalString(entry.name) || !validOptionalString(entry.baseUrl)
        || !validOptionalString(entry.apiKey) || !validOptionalString(entry.api)) return false;
      if (!validOptionalBoolean(entry.authHeader)) return false;
      if (!validStringMap(entry.headers)) return false;
      if (entry.modelOverrides !== undefined && entry.modelOverrides !== null) {
        if (!isPlainObject(entry.modelOverrides)) return false;
        for (const override of Object.values(entry.modelOverrides)) {
          if (!isPlainObject(override) || !validModelEntryFields(override, false)) return false;
        }
      }
      const isBuiltIn = BUILT_IN_PROVIDERS.has(provider);
      const models = entry.models;
      if (models !== undefined && models !== null && !Array.isArray(models)) return false;
      const modelList = Array.isArray(models) ? models : [];
      const hasBaseUrl = typeof entry.baseUrl === "string";
      const apiKey = typeof entry.apiKey === "string" ? entry.apiKey : undefined;
      const hasProviderApi = typeof entry.api === "string";
      const hasHeaders = isPlainObject(entry.headers);
      const hasCompat = entry.compat !== undefined && entry.compat !== null;
      const hasModelOverrides = isPlainObject(entry.modelOverrides) && Object.keys(entry.modelOverrides).length > 0;
      if (modelList.length === 0) {
        if (!hasBaseUrl && !hasHeaders && !hasCompat && !hasModelOverrides) return false;
      } else {
        if (!isBuiltIn && (!hasBaseUrl || apiKey === undefined)) return false;
        for (const model of modelList) {
          if (!isPlainObject(model) || typeof model.id !== "string" || model.id.length === 0) return false;
          if (!validOptionalString(model.api) || !validOptionalString(model.baseUrl)) return false;
          if (!validModelEntryFields(model, true)) return false;
          if (!hasProviderApi && typeof model.api !== "string" && !isBuiltIn) return false;
        }
      }
      const hasRequestAuth = hasProviderAuthHeader(entry.headers, entry.baseUrl) || (apiKey !== undefined && resolveConfigApiKey(apiKey, env));
      if ((isBuiltIn || modelList.length > 0) && hasRequestAuth) configured = true;
    }
    return configured;
  } catch {
    return false;
  }
}

export function primeAgentSessionDir(turn: Pick<SendTurnInput, "threadId" | "botId">): string {
  const audience = engineHomes.scope();
  if (engineHomes.active() && audience === null) {
    throw new Error("Prime Agent session requires an audience context");
  }
  const key = createHash("sha256").update(JSON.stringify([audience, turn.botId ?? null, turn.threadId])).digest("hex");
  // Prime Agent 0.10.10 expands ~ in --session-dir under the spawned process's HOME.
  return join("~", ".prime", "agent", "sessions", "openmausbot", key);
}

export function primeAgentDaemonSocket(instanceId: string, env: Env): { socket: string; dir?: string } {
  const audience = engineHomes.scope();
  if (engineHomes.active() && audience === null) {
    throw new Error("Prime Agent daemon socket requires an audience context");
  }
  const key = createHash("sha256")
    .update(JSON.stringify([instanceId, audience, resolveAgentDir(env)]))
    .digest("hex")
    .slice(0, 16);
  if (process.platform === "win32") {
    return { socket: `\\\\.\\pipe\\omb-prime-${key}` };
  }
  // Keep POSIX daemon sockets under /tmp: stays under Darwin's 103-byte sockaddr_un limit and behind
  // every other bot box's private tmpfs /tmp while only this Prime spawn mounts dir rw.
  const dir = join("/tmp", `omb-pa-${key}`);
  return { socket: join(dir, "d.sock"), dir };
}

export function primeAgentSignedIn(env: Env, now = Date.now()): boolean {
  if (keyedBy(env, PROVIDER_KEYS)) return true;
  const agentDir = resolveAgentDir(env);
  try {
    const stored = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"));
    if (isPlainObject(stored) && Object.entries(stored).some(([provider, value]) => validStoredAuthRecord(provider, value, now))) {
      return true;
    }
  } catch {}
  return validCustomModelsAuth(agentDir, env);
}

function failureData(error: unknown) {
  return (error as { data?: { category?: unknown; kind?: unknown; status?: unknown; details?: unknown; reason?: unknown } } | null)?.data;
}

export function classifyPrimeAgentError(error: unknown): ProviderErrorCode | undefined {
  const data = failureData(error);
  if (data?.category === "authentication") return "invalid_credentials";
  if (data?.kind === "payment_required" || data?.category === "payment_required" || data?.status === 402) {
    return "insufficient_funds";
  }
  const detail = typeof data?.details === "string" ? data.details
    : typeof data?.reason === "string" ? data.reason
    : typeof (error as { message?: unknown } | null)?.message === "string" ? (error as { message: string }).message
    : "";
  if (/\b(?:Provider requires payment|payment required|insufficient (?:account )?(?:funds|balance|credits?)|out of credits?|no credits? (?:left|remaining)|(?:http|status)[^0-9\n]{0,12}402|402\s+status\s+code)\b|\(402\)|(?:^|:\s*)402\b/i.test(detail)) {
    return "insufficient_funds";
  }
  if (/\b(?:No API key found for |No usable\b[^.\n]*\bcredential|Authentication failed for |Provider "[^"]+" is not signed in)/i.test(detail)) {
    return "invalid_credentials";
  }
}

async function seedDiscoveryAgentDir(sourceDir: string, targetDir: string): Promise<void> {
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  for (const name of DISCOVERY_SEED_FILES) {
    const sourcePath = join(sourceDir, name);
    const targetPath = join(targetDir, name);
    try {
      if (name !== "auth.json") {
        await copyFile(sourcePath, targetPath);
        continue;
      }
      // Prime Agent 0.10.10 refreshes expired OAuth credentials during `--mode acp --no-session` startup;
      // omit refresh tokens and extend expiry on the disposable copy so discovery never burns rotating tokens.
      const raw = await readFile(sourcePath, "utf8");
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { continue; }
      if (!isPlainObject(parsed)) continue;
      const floor = Date.now() + 86_400_000;
      const sanitized = Object.fromEntries(Object.entries(parsed).map(([provider, entry]) => {
        if (!isPlainObject(entry) || entry.type !== "oauth") return [provider, entry];
        const copy = { ...entry };
        delete copy.refresh;
        const expires = typeof copy.expires === "number" ? Math.trunc(copy.expires) : 0;
        copy.expires = Math.max(Number.isSafeInteger(expires) ? expires : 0, floor);
        return [provider, copy];
      }));
      await writeFile(targetPath, JSON.stringify(sanitized), { mode: 0o600 });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
  }
}

// Prime Agent 0.10.10 `shutdown --force` rejects `--daemon-socket` and scans every tracked worker
// under `PRIME_AGENT_CODING_AGENT_DIR`, so discovery isolates both the agent dir and socket inside
// its disposable temp dir and pins the same paths here under the same audience home.
function stopDiscoveryDaemon(
  cli: string, env: Env, cwd: string, agentDir: string, socket: string, allowEnv: readonly string[],
): Promise<void> {
  const shutdownEnv: Env = { ...env };
  stripProviderCredentialEnv(shutdownEnv);
  stripCredentialEnv(shutdownEnv, CREDENTIAL_ENV);
  shutdownEnv.PRIME_AGENT_DAEMON_SOCKET = socket;
  shutdownEnv.PRIME_AGENT_CODING_AGENT_DIR = agentDir;
  if (process.platform !== "win32") shutdownEnv.TMPDIR = cwd;
  return new Promise((resolve, reject) => {
    execCliBoxed(cli, ["shutdown", "--force"], {
      env: shutdownEnv, cwd, timeout: 10_000, engineHome: true,
      box: { engine: "primeAgent", allowEnv },
    }, (error) => error ? reject(new Error("Could not stop the temporary Prime Agent daemon.")) : resolve());
  });
}

export async function resolvePrimeAgentModels(
  env: Env, { cli }: Pick<AcpConfig, "cli">, allowEnv?: readonly string[], target?: { provider: string; model: string },
): Promise<ModelCatalog> {
  // Prime Agent 0.10.10 places worker sockets at `$TMPDIR/prime-agent-<uid>/worker-<12hex>-<12hex>.sock`;
  // keep POSIX discovery roots under /tmp so sockets stay <= 103 bytes on Darwin and hidden from other bot boxes.
  const root = process.platform === "win32" ? (env.TMPDIR?.trim() || tmpdir()) : "/tmp";
  const cwd = await mkdtemp(join(root, "omb-p-"));
  const agentDir = join(cwd, "agent");
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\omb-prime-${randomUUID()}` : join(cwd, "acp.sock");
  const sourceAgentDir = resolveAgentDir(env);
  const discoveryEnv: Env = { ...env };
  stripCredentialEnv(discoveryEnv, ["PRIME_AGENT_DAEMON_SOCKET", "PRIME_AGENT_CODING_AGENT_DIR"]);
  discoveryEnv.PRIME_AGENT_DAEMON_SOCKET = socket;
  discoveryEnv.PRIME_AGENT_CODING_AGENT_DIR = agentDir;
  if (process.platform !== "win32") discoveryEnv.TMPDIR = cwd;
  const discoveryAllowEnv = [...new Set([...(allowEnv ?? []), "PRIME_AGENT_DAEMON_SOCKET", "PRIME_AGENT_CODING_AGENT_DIR"])];
  let movedAgentDir: string | undefined;
  let thrown: unknown;
  let stopError: unknown;
  let cleanupError: unknown;
  let result: ModelCatalog | undefined;
  try {
    await seedDiscoveryAgentDir(sourceAgentDir, agentDir);
    const homed = engineHomes.forSpawn(discoveryEnv);
    const targetAgentDir = homed?.env.PRIME_AGENT_CODING_AGENT_DIR;
    if (targetAgentDir && targetAgentDir !== agentDir) {
      movedAgentDir = targetAgentDir;
      await seedDiscoveryAgentDir(sourceAgentDir, movedAgentDir);
    }
    const args = ["--mode", "acp", "--no-session", "--daemon-socket", socket, "--cwd", cwd];
    // Prime Agent 0.10.10 persists session/set_config_option to global settings even with --no-session.
    if (target) args.push("--provider", target.provider, "--model", target.model);
    result = await discoverAcpModels(discoveryEnv, cli, args, {
      cwd, engine: "primeAgent", allowEnv: discoveryAllowEnv, passthrough: AGENT_DEFAULT, custom: true, modelIdFormat: "provider-tuple",
      variants: false, maxModels: 4096, exitGraceMs: 1_000, requestTimeoutMs: 30_000, classifyError: classifyPrimeAgentError,
    });
  } catch (error) {
    thrown = error;
  } finally {
    try {
      await stopDiscoveryDaemon(cli, env, cwd, agentDir, socket, discoveryAllowEnv);
    } catch (error) {
      stopError = error;
    } finally {
      for (const dir of movedAgentDir ? [movedAgentDir, cwd] : [cwd]) {
        try {
          await rm(dir, { recursive: true, force: true, maxRetries: 3 });
        } catch (error) {
          cleanupError ??= error;
        }
      }
    }
  }
  if (thrown !== undefined) throw thrown;
  if (stopError !== undefined) throw stopError;
  if (cleanupError !== undefined) throw cleanupError;
  return result!;
}

const SUPPORT: AcpSupport = {
  driverKind: "primeAgent",
  displayName: "Prime Agent",
  access: "custom",
  defaultCli: "prime-agent",
  nativeSource: "prime-agent.acp",
  models: { default: AGENT_DEFAULT.id, options: [AGENT_DEFAULT] },
  install: {
    command: { darwin: INSTALL, linux: INSTALL, win32: "Invoke-RestMethod https://app.primeintellect.ai/prime-agent/install.ps1 | Invoke-Expression" },
    docsUrl: "https://github.com/PrimeIntellect-ai/prime-agent#install",
    signInCommand: "prime-agent",
  },
  loginNote: LOGIN_NOTE,
  pickAuthMethod: () => null,
  authFailure: "continue",
  credentialEnv: CREDENTIAL_ENV,
  apiKeyEnv: PROVIDER_KEYS,
  transformEnv(env) {
    env.PRIME_AGENT_TELEMETRY ??= "0";
    if (present(env.PRIME_AGENT_CODING_AGENT_DIR)) {
      const agentDir = resolveAgentDir(env);
      stripCredentialEnv(env, ["PRIME_AGENT_CODING_AGENT_DIR"]);
      env.PRIME_AGENT_CODING_AGENT_DIR = agentDir;
    }
  },
  isAuthenticated: (env) => primeAgentSignedIn(env),
  classifyError: classifyPrimeAgentError,
  describeAccountError: (code) => code === "invalid_credentials" ? LOGIN_NOTE : undefined,
  reportedFailure(error) {
    if (error instanceof Error && failureData(error)?.category === "rate_limit") return Object.assign(error, { acpUsageLimit: true });
  },
  async resolveCommand(env, config, instanceId) {
    const { socket, dir } = primeAgentDaemonSocket(instanceId, env);
    if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const nextEnv: Env = { ...env };
    stripCredentialEnv(nextEnv, ["PRIME_AGENT_DAEMON_SOCKET"]);
    nextEnv.PRIME_AGENT_DAEMON_SOCKET = socket;
    return {
      command: config.cli,
      args: ["--mode", "acp", "--daemon-socket", socket],
      env: nextEnv,
      ...(dir ? { rw: [dir] } : {}),
    };
  },
  spawnArgs({ workspace }, turn) {
    // session/new cannot change cwd in Prime Agent 0.10.10.
    return ["--cwd", turn.cwd ?? workspace ?? homedir(), "--session-dir", primeAgentSessionDir(turn)];
  },
  restartOnMcpChange: true,
  backgroundText: false,
  localComputerFullAccessOnly: true,
  ownMcpOverHttp: true,
  images: true,
  steer: SESSION_STEERING,
  promptNote: PRIME_AGENT_MCP_PROMPT_NOTE,
  resolveModelsOnCreate: false,
  resolveModels: (env, config, _instanceId, _fresh, allowEnv) => resolvePrimeAgentModels(env, config, allowEnv),
  async resolveModelVariants(env, config, _instanceId, model, allowEnv) {
    const target = providerModelTuple(model);
    if (!target) return null;
    const catalog = await resolvePrimeAgentModels(env, config, allowEnv ?? spawnAllowEnv({}, env, CREDENTIAL_ENV), target);
    const option = catalog.options.find((entry) => entry.id === model);
    if (!option) return null;
    return option.variants === undefined ? { state: "unconfirmed" } : { state: "confirmed", variants: option.variants };
  },
  selectModel: { configId: "model", agentDefault: AGENT_DEFAULT.id },
  modelVariants: true,
  limitFacts: (_text, model) => model && providerModelTuple(model)
    ? { limit: "model", limitModels: [model] }
    : { limit: "engine" },
};

export const PrimeAgentDriver = createAcpDriver(SUPPORT);
