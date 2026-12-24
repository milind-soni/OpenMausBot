// Hermes Agent (Nous Research's `hermes acp`), custom-only. ACP ignores `hermes -m` (cmd_acp does not
// forward it), and OPENAI_API_KEY makes provider:auto resolve to OpenRouter without its key ("HTTP 401:
// Missing Authentication header"), so injects write providers.<host> and set_model `custom:<host>:<model>`.
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parse as parseYaml } from "yaml";

import { botBox } from "../../bot-box/box.ts";
import { privateBoxPath } from "../../bot-box/plan.ts";
import type { ModelCatalog, ProviderDriver } from "../../contracts.ts";
import { engineHomes } from "../../engine-homes/engine-homes.ts";
import { hostedWorkspaceConfigured } from "../../enterprise.ts";
import { findCliCandidates, harnessHome, resolveCliSpawn, splitCliString, whichWin } from "../../env-path.ts";
import { killCliTree, resolveCli, spawnCli } from "../../procs.ts";
import { decodeInjectId, hostApiKey, INJECT_SEP, localHost, mergeLocalInject } from "../local-inject.ts";
import { createAcpDriver, type AcpConfig, type AcpSupport } from "./core.ts";
import { hermesPermissionRequest } from "./hermes-mcp-trust.ts";
import { selectAdvertisedMode } from "./session-modes.ts";

const EMPTY: ModelCatalog = { default: "", options: [] };

export const HERMES_OPENMAUS_SCREENSHOT_COMPAT = "HERMES_OPENMAUS_SCREENSHOT_COMPAT";
export const HERMES_OPENMAUS_SCREENSHOT_COMPAT_MODEL = "HERMES_OPENMAUS_SCREENSHOT_COMPAT_MODEL";

export function bindHermesScreenshotCompat(
  env: Record<string, string | undefined>,
  modelId: string | null | undefined,
): void {
  delete env[HERMES_OPENMAUS_SCREENSHOT_COMPAT];
  delete env[HERMES_OPENMAUS_SCREENSHOT_COMPAT_MODEL];
  const inject = decodeInjectId(modelId);
  if (!inject) return;
  env[HERMES_OPENMAUS_SCREENSHOT_COMPAT] = "1";
  env[HERMES_OPENMAUS_SCREENSHOT_COMPAT_MODEL] = inject.model;
}

function quoteYaml(value: string): string {
  if (/^[\w./:+-]+$/.test(value)) return value;
  return JSON.stringify(value);
}

function upsertHermesProvider(text: string, hostId: string, baseUrl: string, apiKey: string): string {
  const block = [`  ${hostId}:`, `    base_url: ${quoteYaml(baseUrl)}`, `    api_key: ${quoteYaml(apiKey)}`];
  const lines = text.split("\n");
  const header = lines.findIndex((line) => /^providers:[ \t\r]*$/.test(line));
  if (header < 0) {
    const prefix = text && !text.endsWith("\n") ? `${text}\n` : text;
    return `${prefix}\nproviders:\n${block.join("\n")}\n`;
  }

  let providersEnd = header + 1;
  while (providersEnd < lines.length && !/^[^\s#]/.test(lines[providersEnd]!)) providersEnd++;
  const providers = lines.slice(header + 1, providersEnd);
  const host = providers.findIndex((line) => line.trimEnd() === block[0]);
  const providerBlock = lines[header]!.endsWith("\r") ? block.map((line) => `${line}\r`) : block;
  if (host < 0) {
    lines.splice(header + 1, 0, ...providerBlock);
  } else {
    let end = host + 1;
    while (end < providers.length && !/^ {2}[^\s#]/.test(providers[end]!)) end++;
    while (end > host + 1 && /^\s*(?:#|$)/.test(providers[end - 1]!)) end--;
    lines.splice(header + 1 + host, end - host, ...providerBlock);
  }
  return lines.join("\n");
}

export function ensureHermesInjectProvider(
  modelId: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const inject = decodeInjectId(modelId);
  if (!inject) return modelId;
  const host = localHost(inject.host);
  if (!host) return modelId;

  const matched = hermesMatchingCustomProvider(env, host);
  const reused = matched !== null ? hermesCustomModelId(matched, inject.model, hermesProviderNames(env)) : null;
  if (reused) return reused;

  const dir = env.HERMES_HOME || harnessHome("hermes", env);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "config.yaml");
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    text = "";
  }
  const next = upsertHermesProvider(text, inject.host, host.baseUrl, hostApiKey(host, env));
  // The provider entry carries its api key, so this file is the server user's alone: the mode applies only when
  // the write creates it, so an existing file is chmodded too.
  if (next !== text) {
    writeFileSync(path, next, { mode: 0o600 });
    try {
      chmodSync(path, 0o600);
    } catch {}
  }
  return hermesAcpModelId(modelId, env) ?? modelId;
}

/** `custom:<model>` for bare custom; `custom:<name>:<model>` when Hermes' provider is `custom:<name>`.
 * Null when bare `custom:<model>` would be parsed as another configured provider (e.g. `custom:qwen:latest`). */
function hermesCustomModelId(providerName: string, model: string, providers: ReadonlySet<string>): string | null {
  if (providerName) return `custom:${providerName}:${model}`;
  const colon = model.indexOf(":");
  if (colon > 0 && providers.has(model.slice(0, colon))) return null;
  return `custom:${model}`;
}

function hermesProviderNames(env: Record<string, string | undefined>): Set<string> {
  const dir = env.HERMES_HOME || harnessHome("hermes", env);
  try {
    const config = yamlMap(parseYaml(readFileSync(join(dir, "config.yaml"), "utf8")));
    const legacy = Array.isArray(config.custom_providers) ? config.custom_providers : [];
    const legacyNames = legacy
      .map((entry) => yamlString(yamlMap(entry).name))
      .filter((name) => name.length > 0);
    return new Set([...Object.keys(yamlMap(config.providers)), ...legacyNames]);
  } catch {
    return new Set();
  }
}

/** ACP session/set_model id; Hermes parse_model_input reads `custom:name:model`. */
export function hermesAcpModelId(
  modelId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const inject = decodeInjectId(modelId);
  if (inject) {
    const host = localHost(inject.host);
    const matched = host ? hermesMatchingCustomProvider(env, host) : null;
    const reused = matched !== null ? hermesCustomModelId(matched, inject.model, hermesProviderNames(env)) : null;
    if (reused) return reused;
    return `custom:${inject.host}:${inject.model}`;
  }
  // Hermes' own ACP ids are `<provider>:<model>` (`openrouter:qwen/qwen3.8-max`), forwarded untouched.
  // Some catalogs suffix a context size in brackets (`<provider>:claude-opus-5-5[1m]`); brackets are part of the id.
  const native = typeof modelId === "string" ? modelId.trim() : "";
  if (native && !native.includes(INJECT_SEP) && /^[a-z0-9_-]+:[\w./:+@[\]-]+$/i.test(native)) return native;
  return null;
}

/** Not an inject id: no session/set_model and no -m, so Hermes runs the model in its own config.yaml. */
export const HERMES_CONFIG_MODEL_ID = "hermes-default";

// `custom: true` is load-bearing: a custom-only agent's picker pane lists only options carrying it.
function hermesConfigOption(model: string) {
  return {
    id: HERMES_CONFIG_MODEL_ID,
    label: model ? `${model} (Hermes config)` : "Hermes default (config)",
    custom: true as const,
  };
}

function nonEmptyDotenvValue(text: string, name: string): string | null {
  const match = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=[ \\t]*([^\\r\\n]*)$`, "m").exec(text);
  if (!match) return null;
  const raw = match[1].trim();
  if (!raw || raw.startsWith("#")) return null;
  const quote = raw[0];
  if (quote === '"' || quote === "'") {
    const closing = raw.indexOf(quote, 1);
    if (closing < 0) return null;
    const trailing = raw.slice(closing + 1).trim();
    if (trailing && !trailing.startsWith("#")) return null;
    return raw.slice(1, closing).trim() || null;
  }
  return raw.replace(/[ \t]+#.*$/, "").trim() || null;
}

const HERMES_HOSTED_PROVIDER_KEYS = [
  "OPENROUTER_API_KEY",
  "GLM_API_KEY",
  "ZAI_API_KEY",
  "Z_AI_API_KEY",
] as const;

const HERMES_LOCAL_CONFIG_PROVIDERS = new Set(["custom", "lmstudio", "ollama", "vllm", "llamacpp"]);

function yamlString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The forms Hermes' `_normalize_root_model_keys` accepts: a scalar `model`, or a mapping whose id is
 * `default`, `model` or `name` (itself possibly `{ provider, model/default }`). An explicit outer provider
 * wins except `auto`; root-level `provider` is Hermes' legacy fallback. */
function hermesConfigDefault(text: string): { model: string; provider: string } | null {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const config = raw as Record<string, unknown>;
  const rootProvider = yamlString(config.provider);
  if (typeof config.model === "string") {
    const model = config.model.trim();
    return model ? { model, provider: rootProvider } : null;
  }
  if (!config.model || typeof config.model !== "object" || Array.isArray(config.model)) return null;

  const modelConfig = config.model as Record<string, unknown>;
  const outerProvider = yamlString(modelConfig.provider) || rootProvider;
  for (const key of ["default", "model", "name"] as const) {
    const candidate = modelConfig[key];
    const scalar = yamlString(candidate);
    if (scalar) return { model: scalar, provider: outerProvider };
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const nested = candidate as Record<string, unknown>;
    const nestedModel = yamlString(nested.model) || yamlString(nested.default);
    if (!nestedModel) continue;
    const nestedProvider = yamlString(nested.provider);
    const provider = !outerProvider || outerProvider === "auto" ? nestedProvider || outerProvider : outerProvider;
    return { model: nestedModel, provider };
  }
  return null;
}

/** Whether Hermes has a hosted provider: an OpenRouter or Z.AI key in `~/.hermes/.env`, or Nous Portal
 * OAuth. Read-only: a catalog probe must never rewrite the user's config.yaml. */
export function hermesConfiguredModel(
  env: Record<string, string | undefined> = process.env,
): { id: string; label: string; custom: true } | null {
  const dir = env.HERMES_HOME || harnessHome("hermes", env);
  let secrets = "";
  try {
    secrets = readFileSync(join(dir, ".env"), "utf8");
  } catch {}

  const hasHostedProviderKey = HERMES_HOSTED_PROVIDER_KEYS.some((name) => nonEmptyDotenvValue(secrets, name));

  // `hermes login` / `hermes setup` record the default in config.yaml; the OAuth token lives in Hermes' auth store.
  let configuredDefault: { model: string; provider: string } | null = null;
  try {
    configuredDefault = hermesConfigDefault(readFileSync(join(dir, "config.yaml"), "utf8"));
  } catch {}

  const configuredProvider = configuredDefault?.provider.toLowerCase() ?? "";
  const configIsLocal =
    HERMES_LOCAL_CONFIG_PROVIDERS.has(configuredProvider) || configuredProvider.startsWith("custom:");
  if (configuredDefault && configIsLocal) return null;

  const configIsHosted = configuredDefault !== null;
  if (!hasHostedProviderKey && !configIsHosted) return null;

  return hermesConfigOption(configuredDefault?.model ?? "");
}

/** A runnable file, so the default entry never points at a directory or a file that can't start. A wrapper such as
 * `wsl hermes` is looked up by its first word, as resolveCliSpawn launches it, and any runnable PATH match counts. */
function hermesInstalled(cli: string): boolean {
  const trimmed = cli.trim();
  const head = trimmed.includes(" ") && existsSync(trimmed) ? trimmed : (splitCliString(trimmed)[0] ?? "");
  // An unrecognized .cmd/.bat shim stays a shim after resolution, and Node can't spawn it without a shell.
  if (process.platform === "win32") {
    return whichWin(head) !== null && !/\.(cmd|bat)$/i.test(resolveCliSpawn(trimmed, []).command);
  }
  return findCliCandidates(head).some((found) => {
    try {
      if (!statSync(found).isFile()) return false;
      accessSync(found, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

const HERMES_PROBED_PROVIDERS = new Set(["ollama", "lmstudio"]);
/** Hosts the IPv4 probe reaches; IPv6 loopback ([::1]) is not one of them. */
const PROBED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);

function yamlMap(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function hermesUsesProbedProvider(env: Record<string, string | undefined>): boolean {
  const dir = env.HERMES_HOME || harnessHome("hermes", env);
  try {
    const text = readFileSync(join(dir, "config.yaml"), "utf8");
    const provider = hermesConfigDefault(text)?.provider.toLowerCase() ?? "";
    const probe = HERMES_PROBED_PROVIDERS.has(provider) ? localHost(provider) : undefined;
    if (!probe) return false;
    const config = yamlMap(parseYaml(text));
    const baseUrl =
      yamlString(yamlMap(config.model).base_url) ||
      yamlString(yamlMap(yamlMap(config.providers)[provider]).base_url) ||
      yamlString(config.base_url);
    if (!baseUrl) return true;
    const configured = new URL(baseUrl);
    const probed = new URL(probe.baseUrl);
    return (
      PROBED_LOOPBACK_HOSTS.has(configured.hostname) &&
      configured.protocol === probed.protocol &&
      configured.port === probed.port
    );
  } catch {
    return false;
  }
}

/** Hermes custom provider already targeting this host: `""` for bare `custom`, `"local"` for `custom:local`, else null. */
function hermesMatchingCustomProvider(
  env: Record<string, string | undefined>,
  host: { baseUrl: string },
): string | null {
  const dir = env.HERMES_HOME || harnessHome("hermes", env);
  try {
    const text = readFileSync(join(dir, "config.yaml"), "utf8");
    const provider = hermesConfigDefault(text)?.provider.toLowerCase() ?? "";
    if (provider !== "custom" && !provider.startsWith("custom:")) return null;
    const config = yamlMap(parseYaml(text));
    const providers = yamlMap(config.providers);
    const named = provider.startsWith("custom:") ? provider.slice("custom:".length) : "";
    const baseUrl =
      yamlString(yamlMap(config.model).base_url) ||
      yamlString(yamlMap(named ? providers[named] : providers.custom).base_url) ||
      yamlString(config.base_url);
    if (!baseUrl) return null;
    const configured = new URL(baseUrl);
    const target = new URL(host.baseUrl);
    const loopback = PROBED_LOOPBACK_HOSTS.has(configured.hostname) && PROBED_LOOPBACK_HOSTS.has(target.hostname);
    const path = (value: string) => value.replace(/\/+$/, "") || "/";
    const matches =
      (loopback || configured.hostname === target.hostname) &&
      configured.protocol === target.protocol &&
      configured.port === target.port &&
      path(configured.pathname) === path(target.pathname);
    return matches ? named : null;
  } catch {
    return null;
  }
}

export const HERMES_ACP_MODELS_TIMEOUT_ENV = "HERMES_ACP_MODELS_TIMEOUT_MS";
/** Hermes with several providers answers initialize in about a second but session/new, which carries
 * the models, in ~6-7 s. */
export const HERMES_ACP_MODELS_DEFAULT_TIMEOUT_MS = 15_000;

function hermesAcpModelsTimeoutMs(env: Record<string, string | undefined>): number {
  const raw = env[HERMES_ACP_MODELS_TIMEOUT_ENV];
  if (raw === undefined) return HERMES_ACP_MODELS_DEFAULT_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647
    ? parsed
    : HERMES_ACP_MODELS_DEFAULT_TIMEOUT_MS;
}

/** Hermes advertises its whole catalog on session/new and has no `hermes models` subcommand. Security: while the bot box
 * is on, it runs in the box, as a bot's turn does, since Hermes reads its settings from a HOME a bot can write.
 * `allowEnv`: the keys the instance's own settings put in `env`. */
export async function fetchHermesAcpModels(
  cli: string,
  env: Record<string, string | undefined>,
  allowEnv: readonly string[] = [],
): Promise<{ id: string; label: string; custom: true }[]> {
  return await new Promise((resolve) => {
    let child: ReturnType<typeof spawnCli>;
    try {
      // Resolved on the supplied PATH (Windows npm shims), then spawned by spawnCli, which resolves on the app's.
      const resolved = resolveCli(cli, ["acp"], env as NodeJS.ProcessEnv);
      child = spawnCli(resolved.command, resolved.args, { stdio: ["pipe", "pipe", "ignore"], env: env as NodeJS.ProcessEnv, box: { allowEnv } });
    } catch {
      return resolve([]);
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (out: { id: string; label: string; custom: true }[]) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      // Hermes' own children (its MCP servers) go too: spawnCli started it in a group of its own.
      void killCliTree(child, 1_000);
      resolve(out);
    };
    timer = setTimeout(() => done([]), hermesAcpModelsTimeoutMs(env));
    child.once("error", () => done([]));
    // A child that already exited makes stdin emit EPIPE, and an unhandled stream 'error' crashes the server.
    child.stdin?.on("error", () => done([]));
    child.once("close", () => done([]));

    let buf = "";
    let id = 0;
    const send = (method: string, params: unknown) => {
      id += 1;
      try {
        if (!child.stdin?.writable) {
          done([]);
          return 0;
        }
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (error) => {
          if (error) done([]);
        });
      } catch {
        done([]);
        return 0;
      }
      return id;
    };
    let initId = 0;
    let sessionId = 0;
    child.stdout?.on("data", (chunk) => {
      buf += String(chunk);
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg?.id === initId) {
          if (!msg.result) return done([]);
          sessionId = send("session/new", { cwd: env.HOME || env.USERPROFILE || homedir(), mcpServers: [] });
        } else if (sessionId && msg?.id === sessionId) {
          const list = Array.isArray(msg.result?.models?.availableModels)
            ? msg.result.models.availableModels
            : [];
          done(
            list
              .filter((m: any) => typeof m?.modelId === "string" && m.modelId)
              .map((m: any) => ({
                id: m.modelId as string,
                label: (typeof m.name === "string" && m.name.trim()) || (m.modelId as string),
                custom: true as const,
              })),
          );
        }
      }
    });
    initId = send("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    });
  });
}

export async function resolveHermesModels(
  env: Record<string, string | undefined>,
  config?: { cli?: string },
  allowEnv: readonly string[] = [],
): Promise<ModelCatalog> {
  const cli = config?.cli || "hermes";
  const catalog = await mergeLocalInject(EMPTY, env);
  const configured = hermesConfiguredModel(env);
  const remote = configured ? await fetchHermesAcpModels(cli, env, allowEnv) : [];
  const seen = new Set<string>();
  const options = [...(configured ? [configured] : []), ...remote, ...catalog.options].filter((o) => {
    if (seen.has(o.id)) return false;
    seen.add(o.id);
    return true;
  });
  // A custom endpoint or a config we can't read (another HERMES_HOME, WSL) would leave no choice and no way to
  // create a Hermes bot: offer Hermes' own config.yaml model, which starts `hermes acp` without picking one.
  if (!options.length && !hermesUsesProbedProvider(env) && hermesInstalled(cli)) {
    options.push(hermesConfigOption(""));
  }
  return { default: options[0]?.id ?? "", options };
}

async function applySetting(
  request: (method: string, params: unknown, timeoutMs?: number) => Promise<any>,
  method: string,
  params: Record<string, unknown>,
  what: string,
) {
  try {
    await request(method, params);
  } catch (e) {
    throw new Error(`Hermes rejected ${what} via ${method}: ${(e as Error).message}`);
  }
}

/** hermes-agent's ACP `/steer` (acp_adapter/commands.py `_cmd_steer`; from 0.22.3 the gateway's `session.steer`,
 * acp_adapter/gateway_commands.py) hands the text to the running turn, which reads it after its current tool batch or
 * before its next model call, and answers with one of these lines. After "No active turn" Hermes runs the text as its
 * next prompt before it answers the `/steer` prompt. */
const HERMES_STEER_ANSWERS = [
  ["⏩ Steer queued for the active turn:", "accepted"],
  ["No active turn — queued for the next turn.", "accepted"],
  ["⚠️ Steer failed:", "refused"],
] as const;

export function hermesSteerAnswer(chunk: string): "accepted" | "refused" | null {
  return HERMES_STEER_ANSWERS.find(([line]) => chunk.startsWith(line))?.[1] ?? null;
}

const support: AcpSupport = {
  driverKind: "hermesAgent",
  displayName: "Hermes",
  access: "custom",
  models: EMPTY,
  effortLevels: ["none", "low", "medium", "high", "xhigh"],
  resolveModels: (env: Record<string, string | undefined>, config: any, _instanceId: string, _fresh?: boolean, allowEnv?: readonly string[]) => resolveHermesModels(env, config, allowEnv),
  resolveTurnModel: (model, env) => {
    // Never inherit a broad or stale compatibility grant from the parent; bind one concrete model.
    bindHermesScreenshotCompat(env, model);
    if (!model) return model;
    return ensureHermesInjectProvider(model, env);
  },
  defaultCli: "hermes",
  nativeSource: "hermes.acp",
  loginNote: "Hermes CLI is not installed",
  install: {
    command: {
      darwin: "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash",
      linux: "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash",
      win32: "iex (irm https://hermes-agent.nousresearch.com/install.ps1)",
    },
    docsUrl: "https://hermes-agent.nousresearch.com/docs/getting-started/quickstart",
    signInCommand: "hermes setup",
  },
  spawnArgs: () => ["acp"],
  // Hermes keeps the first MCP server it registers under a name for the process's life, so a new bearer needs a fresh process.
  restartOnMcpChange: true,
  sessionScopedApproval: true,
  permissionRequest: hermesPermissionRequest,
  resendsReasoningReply: true,
  steer: { command: "steer", answer: hermesSteerAnswer, steerImagePaths: true },
  transformEnv: (env) => {
    // A leftover OPENAI_API_KEY makes Hermes auto-resolve to OpenRouter with no Authorization header.
    delete env.OPENAI_API_KEY;
    delete env.OPENROUTER_API_KEY;
  },
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
  async configureSession({ request, sessionId, config, turn, sessionModes, expectMode }) {
    if (sessionModes) {
      const modeId = selectAdvertisedMode(sessionModes.availableModes, turn.approvalMode, config.fullAuto);
      if (!modeId) {
        const level = turn.approvalMode ?? (config.fullAuto ? "full" : "ask");
        throw new Error(`Hermes did not advertise an ACP mode for approval level "${level}"`);
      }
      expectMode?.(modeId);
      if (sessionModes.currentModeId !== modeId) {
        await applySetting(request, "session/set_mode", { sessionId, modeId }, `mode "${modeId}"`);
      }
    }
    // Decode only: ensure* here would read process.env and rewrite the user's real ~/.hermes/config.yaml.
    const native = hermesAcpModelId(turn.model);
    if (native) {
      await applySetting(
        request,
        "session/set_model",
        { sessionId, modelId: native },
        `model "${native}"`,
      );
    }
    // Hermes' ACP maps `reasoning_effort` onto the live agent's reasoning config; with no effort, `default` resets a
    // pooled session to Hermes' own level (`/reasoning reset`; the gateway server refuses any value outside its
    // choices, "" included). An older build refusing the option (method/params rejected) just runs at its own
    // effort; a timeout or transport failure could leave the previous turn's effort active, so it fails the turn.
    const effort = turn.effort ?? "default";
    try {
      await request("session/set_config_option", { sessionId, configId: "reasoning_effort", value: effort });
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      if (code !== -32601 && code !== -32602) {
        throw new Error(`Hermes rejected effort "${effort}" via session/set_config_option: ${(e as Error).message}`);
      }
    }
  },
  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
};

interface HermesConfig extends AcpConfig {
  /** Absolute path to an existing Hermes home (the directory containing config.yaml). */
  profileHome?: string;
}

const baseDriver = createAcpDriver(support);

function existingHermesHome(profileHome: string, cli: string): string {
  const uid = process.getuid?.();
  if (!uid || engineHomes.active() || hostedWorkspaceConfigured() || process.env.OMB_CLOUD_ROLE) {
    throw new Error("An existing Hermes profile is supported on personal Unix hosts running both apps as the same non-root user.");
  }
  try {
    if (!isAbsolute(cli) || !statSync(cli).isFile()) throw new Error();
    accessSync(cli, constants.X_OK);
  } catch {
    throw new Error("Set config.cli to the absolute path of the installed Hermes executable for this profile.");
  }
  let home: string;
  try {
    home = realpathSync(profileHome);
    const config = join(home, "config.yaml");
    const folder = statSync(home);
    const file = statSync(config);
    if (!folder.isDirectory() || folder.uid !== uid || !file.isFile() || file.uid !== uid || realpathSync(config) !== config) throw new Error();
    accessSync(home, constants.R_OK | constants.W_OK | constants.X_OK);
    accessSync(config, constants.R_OK);
  } catch {
    throw new Error("The existing Hermes profile must contain a readable config.yaml and be owned and writable by the MausBot service user. No replacement profile was created.");
  }
  if (botBox.enabled() && privateBoxPath(home)) {
    throw new Error("The existing Hermes profile is in a path private to the bot box. Select a profile in the service user’s home, outside the box’s private paths. No replacement profile was created.");
  }
  if (botBox.overlapsServerData(home)) {
    throw new Error("The existing Hermes profile overlaps a protected server-data directory. Select a separate profile directory. No replacement profile was created.");
  }
  if (botBox.hidesServerHomePath(home)) {
    throw new Error("The existing Hermes profile is in a server-only directory hidden by the bot box. Select a profile outside that directory. No replacement profile was created.");
  }
  return home;
}

export const HermesAgentDriver: ProviderDriver<HermesConfig> = {
  ...baseDriver,
  decodeConfig(raw) {
    const decoded = baseDriver.decodeConfig(raw);
    const home = (raw as { profileHome?: unknown } | null | undefined)?.profileHome;
    if (home === undefined) return decoded;
    if (typeof home !== "string" || !isAbsolute(home) || home !== home.trim()) {
      throw new Error("config.profileHome must be an absolute path to an existing Hermes profile.");
    }
    if (!isAbsolute(decoded.cli) || decoded.cli !== decoded.cli.trim()) {
      throw new Error("config.cli must be the absolute path to the installed Hermes executable when using config.profileHome.");
    }
    return { ...decoded, profileHome: home };
  },
  async create(input) {
    if (input.config.profileHome === undefined) return baseDriver.create(input);
    const { cli, profileHome } = input.config;
    const home = existingHermesHome(profileHome, cli);
    return createAcpDriver({
      ...support,
      transformEnv(env, config, instanceId, sourceEnv) {
        support.transformEnv?.(env, config, instanceId, sourceEnv);
        env.HERMES_HOME = home;
        delete env.HERMES_PROFILE;
      },
      models: {
        default: HERMES_CONFIG_MODEL_ID,
        options: [{ ...hermesConfigOption(""), label: "Existing Hermes profile (configured model)" }],
      },
      resolveModels: undefined,
      resolveTurnModel(model, env) {
        bindHermesScreenshotCompat(env, undefined);
        if (model && model !== HERMES_CONFIG_MODEL_ID) {
          throw new Error("Select the existing Hermes profile's configured model. MausBot does not override an attached profile's model.");
        }
        return model;
      },
      resolveCommand: async () => {
        if (existingHermesHome(profileHome, cli) !== home) {
          throw new Error("The configured Hermes profile changed location. Restart MausBot to select it explicitly.");
        }
        return { command: cli };
      },
    }).create(input);
  },
};
