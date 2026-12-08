// Qwen Code reads custom routes from modelProviders in settings.json.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

import type { ModelCatalog } from "../../contracts.ts";
import { qualifiedModelLabel } from "../../contracts.ts";
import { harnessHome } from "../../env-path.ts";
import { parseQwenLogLine } from "./quiet-status.ts";
import { decodeInjectId, hostApiKey, localHost, mergeLocalInject } from "../local-inject.ts";
import { acpBackgroundWork } from "./background.ts";
import { createAcpDriver, type AcpConfig, type AcpSupport } from "./core.ts";
import { discoverAcpModels } from "./custom-model-catalog.ts";
import { execCli } from "../../procs.ts";
import type { AcpPromptSteer } from "./steer.ts";

const EMPTY: ModelCatalog = { default: "", options: [] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

type QwenRoute = { id: string; model: string; label: string; provider: string; protocol: string; baseUrl?: string; envKey?: string };
const PROTOCOLS = new Set(["openai", "anthropic", "gemini", "vertex-ai"]);

function readQwenRoutes(env: Record<string, string | undefined>): QwenRoute[] {
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(join(harnessHome("qwen", env), "settings.json"), "utf8")) as unknown;
  } catch {
    return [];
  }
  if (!isRecord(settings) || !isRecord(settings.modelProviders)) return [];

  const routes: QwenRoute[] = [];
  const seen = new Set<string>();
  const mappings = isRecord(settings.providerProtocol) ? settings.providerProtocol : {};
  for (const [provider, rows] of Object.entries(settings.modelProviders)) {
    const protocol = Object.hasOwn(mappings, provider) ? mappings[provider] : provider;
    if (typeof protocol !== "string" || !PROTOCOLS.has(protocol) || !Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!isRecord(row) || typeof row.id !== "string") continue;
      const model = row.id;
      if (!model.trim()) continue;
      if (row.baseUrl !== undefined && typeof row.baseUrl !== "string") continue;
      const baseUrl = typeof row.baseUrl === "string" && row.baseUrl ? row.baseUrl : undefined;
      if (baseUrl) {
        try { new URL(baseUrl); }
        catch { throw new Error("A Qwen model has an invalid endpoint. Fix its baseUrl in Qwen settings and refresh models."); }
      }
      const identity = JSON.stringify([protocol, model, baseUrl ?? null]);
      if (seen.has(identity)) continue;
      seen.add(identity);
      if (row.imageOnly === true || row.voiceOnly === true || row.fastOnly === true) continue;
      routes.push({ id: `${model}(${protocol})`, model, provider, protocol, baseUrl,
        label: typeof row.name === "string" && row.name ? row.name : model,
        envKey: typeof row.envKey === "string" ? row.envKey : undefined });
    }
  }
  // Qwen's ACP route identity, from QwenLM/qwen-code acpModelUtils.ts
  // (Copyright 2025 Qwen Team, Apache-2.0). Never publish endpoints or env keys.
  const counts = new Map<string, number>();
  for (const route of routes) counts.set(route.id, (counts.get(route.id) ?? 0) + 1);
  for (const route of routes) {
    if (counts.get(route.id) === 1) continue;
    const endpoint = route.baseUrl ?? (route.protocol === "openai" ? "https://api.openai.com/v1" : "");
    let publicEndpoint: string | null = null;
    if (endpoint) {
      try {
        const url = new URL(endpoint);
        url.username = ""; url.password = ""; url.search = ""; url.hash = "";
        publicEndpoint = url.href;
      } catch { throw new Error("A Qwen model has an invalid endpoint. Fix its baseUrl in Qwen settings and refresh models."); }
    }
    const identity = [route.id, route.label, route.envKey ?? null, route.baseUrl === undefined, publicEndpoint];
    route.id = `qwen-route:v1:${createHash("sha256").update(JSON.stringify(identity)).digest("base64url").slice(0, 16)}`;
  }
  if (new Set(routes.map((route) => route.id)).size !== routes.length) {
    throw new Error("Qwen has indistinguishable model routes. Give them distinct names, envKey values, or public endpoints in Qwen settings.");
  }
  return routes;
}

/** Public metadata only. Use Qwen's provider-qualified ACP selectors, not raw model IDs. */
export function readQwenModelCatalog(env: Record<string, string | undefined> = process.env): ModelCatalog {
  const options = readQwenRoutes(env).map(({ id, model, label, provider }) => ({
    id,
    label: qualifiedModelLabel(model, label, {
      redundantWhen: (id, name) => name.toLocaleLowerCase().endsWith(id.toLocaleLowerCase()),
    }),
    custom: true as const, provider,
  }));
  return { default: options[0]?.id ?? "", options };
}

function envKeyFor(hostId: string): string {
  return `OPENMAUSBOT_QWEN_${hostId.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
}

/** Upsert an OpenAI-compatible provider row so `qwen -m` can reach the host. */
export function ensureQwenInjectModel(
  modelId: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const inject = decodeInjectId(modelId);
  if (!inject) return modelId;
  const host = localHost(inject.host);
  if (!host) return modelId;

  const dir = harnessHome("qwen", env);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "settings.json");
  let settings: Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      settings = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    } catch {}
  }
  const keyName = envKeyFor(inject.host);
  const key = hostApiKey(host, env);
  const envMap =
    settings.env && typeof settings.env === "object" && !Array.isArray(settings.env)
      ? { ...(settings.env as Record<string, unknown>) }
      : {};
  envMap[keyName] = key;
  settings.env = envMap;

  const providers =
    settings.modelProviders && typeof settings.modelProviders === "object" && !Array.isArray(settings.modelProviders)
      ? { ...(settings.modelProviders as Record<string, unknown>) }
      : {};
  const openai = Array.isArray(providers.openai) ? [...providers.openai] : [];
  const match = openai.find(
    (row) =>
      row &&
      typeof row === "object" &&
      (row as { id?: unknown }).id === inject.model &&
      (row as { baseUrl?: unknown }).baseUrl === host.baseUrl,
  );
  if (!match) {
    openai.push({
      id: inject.model,
      name: `${inject.model} (${host.label})`,
      baseUrl: host.baseUrl,
      envKey: keyName,
    });
    providers.openai = openai;
    settings.modelProviders = providers;
  }
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {}
  return inject.model;
}

/** `qwen --list-models` (1.0.0-preview.2) prints `MODEL` then one `<label> (<id>)` line per model the signed-in
 * account can use; `--output-format json` does not change it. */
export function parseQwenModelList(stdout: string): ModelCatalog["options"] {
  const [header, ...lines] = stdout.trim().split(/\r?\n/);
  if (header?.trim() !== "MODEL") return [];
  return lines.flatMap((line) => {
    const match = /^(.+?) \(([^()\s]+)\)$/.exec(line.trim());
    return match ? [{ id: match[2], label: match[1] }] : [];
  });
}

function listQwenModels(env: Record<string, string | undefined>, cli: string): Promise<ModelCatalog["options"] | null> {
  return new Promise((resolve) => {
    execCli(cli, ["--list-models"], { timeout: 30_000, env: env as NodeJS.ProcessEnv }, (err, stdout) => {
      resolve(err ? null : parseQwenModelList(String(stdout ?? "")));
    });
  });
}

/** ACP session/new offers only the session's own model (`qfmodel` under qoder-oauth, `auto` with no settings), so
 * the account's list comes from `--list-models`, and the session from a CLI without it. Routes come from settings. */
async function readQwenNativeModels(env: Record<string, string | undefined>, cli: string): Promise<ModelCatalog["options"]> {
  const listed = await listQwenModels(env, cli || "qwen");
  if (listed) return listed;
  try {
    const catalog = await discoverAcpModels(env, cli || "qwen", ["--acp"], { variants: false });
    return catalog.options.filter((option) => !isQwenRouteId(option.id));
  } catch {
    return [];
  }
}

function isQwenRouteId(model: string): boolean {
  const protocol = /\(([^()]+)\)$/.exec(model)?.[1];
  return model.startsWith("qwen-route:") || (protocol !== undefined && PROTOCOLS.has(protocol));
}

async function resolveModels(env: Record<string, string | undefined>, config: Pick<AcpConfig, "cli">): Promise<ModelCatalog> {
  const routed = await mergeLocalInject(readQwenModelCatalog(env), env);
  const native = await readQwenNativeModels(env, config.cli);
  const catalog = { default: routed.default || native[0]?.id || "", options: [...routed.options, ...native] };
  const routes = readQwenRoutes(env);
  const replacements = new Map<string, string>();
  for (const option of catalog.options) {
    const injected = decodeInjectId(option.id);
    if (!injected) continue;
    const endpoint = localHost(injected.host)?.baseUrl;
    for (const route of routes) {
      if (route.protocol === "openai" && route.model === injected.model && route.baseUrl === endpoint) {
        replacements.set(route.id, option.id);
      }
    }
  }
  const options = catalog.options.filter((option) => !replacements.has(option.id));
  const preferred = replacements.get(catalog.default) ?? catalog.default;
  return { default: options.some((option) => option.id === preferred) ? preferred : options[0]?.id ?? "", options };
}

export function resolveQwenTurnModel(model: string | undefined, env: Record<string, string | undefined>, catalog?: ModelCatalog): string | undefined {
  if (!model) return model;
  const injected = decodeInjectId(model);
  if (injected) ensureQwenInjectModel(model, env);
  const routes = readQwenRoutes(env);
  if (injected) {
    const route = routes.find((row) => row.protocol === "openai" && row.model === injected.model
      && row.baseUrl === localHost(injected.host)?.baseUrl);
    if (!route) throw new Error("Qwen could not configure this local model. Refresh models and select it again.");
    return route.id;
  }
  if (routes.some((route) => route.id === model)) return model;
  if (catalog?.options.some((option) => option.id === model && !option.custom)) return model;
  const matches = routes.filter((route) => route.model === model);
  if (matches.length > 1) throw new Error("This Qwen model has multiple providers. Refresh models and select the intended provider again.");
  if (!matches.length && !isQwenRouteId(model)) return model;
  if (!matches.length) throw new Error("This Qwen model is no longer configured. Refresh models and select it again.");
  return matches[0].id;
}

/** Where Qwen Code 0.24 writes a session's debug log: `<runtime dir>/debug/<session id>.txt`,
 * the runtime dir being QWEN_RUNTIME_DIR, else QWEN_HOME, else ~/.qwen. */
export function qwenDebugLogPath(env: Record<string, string | undefined>, sessionId: string): string | null {
  const off = ["", "0", "false", "off", "no"].includes((env.QWEN_DEBUG_LOG_FILE ?? "").trim().toLowerCase());
  if (off || !/^[\w-]{1,128}$/.test(sessionId)) return null;
  const base = env.QWEN_RUNTIME_DIR || env.QWEN_HOME || harnessHome("qwen", env);
  return join(base, "debug", `${sessionId}.txt`);
}

/** Qwen Code's approval ladder (qwen --help, 0.24): `--approval-mode default` asks, `auto-edit` approves
 * edits, `auto` runs Qwen's LLM classifier, `--yolo` approves everything. Ask sends `default` explicitly:
 * Qwen Code 0.24+ with no flag and no `tools.approvalMode` setting starts in `auto`, where actions its
 * classifier allows never raise a request. */
export function qwenApprovalArgs(fullAuto: boolean, approvalMode: string | undefined): string[] {
  if (fullAuto) return ["--yolo"];
  if (approvalMode === "auto") return ["--approval-mode", "auto"];
  if (approvalMode === "edits") return ["--approval-mode", "auto-edit"];
  return ["--approval-mode", "default"];
}

/** Qwen Code 1.0.0-preview.2 takes a second `session/prompt` into the running turn but advertises nothing, so its
 * `agentInfo.version` is the only signal; older builds are untested. */
export function qwenSteers(initializeResult: unknown): boolean {
  const version = (initializeResult as { agentInfo?: { version?: unknown } } | null)?.agentInfo?.version;
  const match = typeof version === "string" ? /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(version.trim()) : null;
  if (!match) return false;
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (major !== 1 || minor !== 0 || patch !== 0) return major >= 1;
  const pre = match[4];
  if (pre === undefined) return true;
  const preview = /^preview\.(\d+)$/.exec(pre);
  return preview !== null && Number(preview[1]) >= 2;
}

/** Qwen Code 1.0.0-preview.2 never answers the steer prompt; the first prompt ends with the steer taken in. */
const QWEN_STEER: AcpPromptSteer = { kind: "prompt", answers: false, supported: qwenSteers };

const support: AcpSupport = {
  driverKind: "qwenAgent",
  displayName: "Qwen",
  models: EMPTY,
  resolveModels,
  resolveTurnModel: resolveQwenTurnModel,
  defaultCli: "qwen",
  nativeSource: "qwen.acp",
  loginNote: "Qwen Code CLI is not installed",
  install: {
    command: {
      darwin: "curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash",
      linux: "curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash",
      win32: "irm https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1 | iex",
    },
    docsUrl: "https://qwenlm.github.io/qwen-code-docs/en/users/overview/",
  },
  // A raw -m changes the model only within the saved provider; ACP switches and confirms the whole route.
  spawnArgs: (config, turn) => ["--acp", ...qwenApprovalArgs(config.fullAuto, turn.approvalMode)],
  // Qwen's live session/load returns its cached MCP clients, ignoring fresh credentials.
  restartOnMcpChange: true,
  selectModel: { configId: "model" },
  // 1.0.0-preview.2 ignores `-m` and refuses session/set_config_option for any account model but the session's own.
  sessionModelEnv: "QWEN_MODEL",
  sessionModelOnly: true,
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
  // Qwen says nothing over ACP while it retries or compresses, but its debug log does.
  transformEnv: (env) => {
    if (env.QWEN_DEBUG_LOG_FILE === undefined) env.QWEN_DEBUG_LOG_FILE = "1";
    // Qwen Code 1.0: with agent sessions on, an Agent call may run in the background and wake a turn after ours ends;
    // off, the subagent finishes inside the turn and its result reaches the chat.
    env.QWEN_ENABLE_AGENT_SESSIONS ??= "0";
  },
  backgroundWork: (instanceId) => acpBackgroundWork(["qwenAgent", instanceId], 30_000),
  statusLog: { path: qwenDebugLogPath, parse: parseQwenLogLine },
  steer: QWEN_STEER,
};

export const QwenAgentDriver = createAcpDriver(support);
