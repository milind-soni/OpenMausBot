// Factory Droid: `droid exec -o acp` on the Factory login (~/.factory/auth.v2.*) or FACTORY_API_KEY.
// droid ignores argv for session settings; `droid exec --help` ("Stream JSON-RPC Mode"): "CLI flags do
// not configure JSON-RPC sessions: -m/--model, --auto, -r/--reasoning-effort, and
// --disable-builtin-skills are still validated, but session settings come from JSON-RPC requests."
// So model and autonomy are set over the wire in configureSession (verified on droid 0.196.0).
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ModelCatalog } from "../../contracts.ts";
import { execCliProbe } from "../../cli-probe-cache.ts";
import { userHome } from "../../env-path.ts";
import { decodeInjectId, hostApiKey, localHost, mergeLocalInject } from "../local-inject.ts";
import { parseDroidElicitationForm } from "../droid-elicitation.ts";
import { createAcpDriver, type AcpConfig, type AcpSupport } from "./core.ts";
import { discoverAcpModels } from "./custom-model-catalog.ts";
import { parseDroidHelpModels } from "./droid-catalog.ts";
import type { AcpPromptSteer } from "./steer.ts";

// FACTORY_HOME_OVERRIDE replaces the HOME the CLI resolves, not the data root: paths are
// <home>/.factory/… (0.196.0). With the `secure_auth_storage` flag droid writes auth.v2.loginkeychain
// (macOS) or auth.v2.keyring, falling back to auth.v2.file (names from the 0.196.0 binary).
const AUTH_FILES = ["auth.v2.file", "auth.v2.loginkeychain", "auth.v2.keyring"];

function authFilePaths(env: Record<string, string | undefined>) {
  const home = env.FACTORY_HOME_OVERRIDE || userHome(env);
  return AUTH_FILES.map((name) => join(home, ".factory", name));
}

// `custom:` providers, modelFavorites and sessionDefaultSettings.model live in ~/.factory/settings.json.
interface FactoryCustomModel {
  id?: string;
  model?: string;
  displayName?: string;
  baseUrl?: string;
  apiKey?: string;
  provider?: string;
}

interface FactorySettings {
  customModels?: FactoryCustomModel[];
  modelFavorites?: string[];
  sessionDefaultSettings?: { model?: string };
}

const INJECT_ID_PREFIX = "custom:openmausbot-";

export function droidInjectId(host: string, model: string): string {
  const safe = `${host}-${model}`.replace(/[^a-zA-Z0-9._+-]+/g, "-").replace(/-+/g, "-");
  return `${INJECT_ID_PREFIX}${safe}`;
}

/** A custom model carries its apiKey, so the settings file it lands in is the server user's alone. The mode
 *  applies only when the write creates the file, so an existing one is chmodded too. */
function writeFactorySettings(path: string, settings: FactorySettings & Record<string, unknown>): void {
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {}
}

/** Upsert a BYOK custom model so session/set_model can reach the local host. */
export function ensureDroidInjectModel(
  modelId: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const inject = decodeInjectId(modelId);
  if (!inject) return modelId;
  const host = localHost(inject.host);
  if (!host) return modelId;

  const id = droidInjectId(inject.host, inject.model);
  const dir = join(env.FACTORY_HOME_OVERRIDE || userHome(env), ".factory");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "settings.json");
  let settings: FactorySettings & Record<string, unknown> = {};
  try {
    settings = JSON.parse(readFileSync(path, "utf8")) as FactorySettings & Record<string, unknown>;
  } catch (error) {
    if (existsSync(path)) throw error;
  }
  const custom = Array.isArray(settings.customModels) ? [...settings.customModels] : [];
  const match = custom.find(
    (row) =>
      row.id === id || (row.model === inject.model && row.baseUrl === host.baseUrl),
  );
  if (match) {
    if (!match.id) {
      match.id = id;
      settings.customModels = custom;
      writeFactorySettings(path, settings);
    }
    return match.id;
  }
  custom.push({
    id,
    model: inject.model,
    displayName: `${inject.model} (${host.label})`,
    baseUrl: host.baseUrl,
    apiKey: hostApiKey(host, env),
    provider: "generic-chat-completion-api",
  });
  settings.customModels = custom;
  writeFactorySettings(path, settings);
  return id;
}

/** ACP `session/new` throws "Authentication required" without a Factory login or FACTORY_API_KEY, even
 *  for a BYOK custom model; droid 0.198 only checks that the env var is set. */
export function applyDroidLocalAuthEnv(
  env: Record<string, string | undefined>,
  modelId: string | undefined,
): void {
  if (!decodeInjectId(modelId)) return;
  if (env.FACTORY_API_KEY?.trim()) return;
  // A placeholder FACTORY_API_KEY can take precedence over a login file.
  if (authFilePaths(env).some(existsSync)) return;
  env.FACTORY_API_KEY = "openmausbot-local";
}

function settingsPath(env: Record<string, string | undefined>) {
  return join(env.FACTORY_HOME_OVERRIDE || userHome(env), ".factory", "settings.json");
}

function readSettings(env: Record<string, string | undefined>): FactorySettings {
  return JSON.parse(readFileSync(settingsPath(env), "utf8")) as FactorySettings;
}

/** The installed CLI's own catalog; the curated list when its help names no models (older CLI). A CLI that cannot
 *  answer fails the lookup, so the last usable list stays. */
function builtInModels(env: Record<string, string | undefined>, config: AcpConfig): Promise<ModelCatalog> {
  return new Promise((resolve, reject) => {
    execCliProbe(config.cli, ["exec", "--help"], { timeout: 15_000, env }, (error, stdout) => {
      if (error) reject(error);
      else resolve(parseDroidHelpModels(String(stdout)) ?? MODELS);
    });
  });
}

const spawnArgs = () => ["exec", "-o", "acp"];
const isAuthenticated = (env: Record<string, string | undefined>) =>
  authFilePaths(env).some(existsSync) || Boolean(env.FACTORY_API_KEY);

function removeDroidCredentials(env: Record<string, string | undefined>) {
  for (const path of authFilePaths(env)) {
    try {
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

const DROID_STEER: AcpPromptSteer = {
  kind: "prompt",
  supported: (init) =>
    (init as { agentCapabilities?: { _meta?: { factory?: { promptWhileRunning?: unknown } } } } | null)
      ?.agentCapabilities?._meta?.factory?.promptWhileRunning === true,
};

async function resolveModels(
  env: Record<string, string | undefined>, config: AcpConfig,
  _instanceId: string, _fresh?: boolean, allowEnv?: readonly string[],
) {
  let builtIn = await builtInModels(env, config);
  // Session discovery can list newer models than help. Keep help's effort levels and order.
  if (isAuthenticated(env)) {
    const session = await discoverAcpModels(env, config.cli, spawnArgs(), {
      engine: "droidAgent", allowEnv, variants: false, timeoutMs: 10_000,
    }).catch(() => undefined);
    const options = [...builtIn.options];
    for (const model of session?.options ?? []) {
      if (model.id.startsWith("custom:") || decodeInjectId(model.id)) continue;
      if (!options.some((o) => o.id === model.id)) options.push(model);
    }
    builtIn = { ...builtIn, options };
  }
  let catalog = builtIn;
  try {
    const settings = readSettings(env);
    const custom = (settings.customModels ?? []).flatMap((m) => {
      if (m.id?.startsWith(INJECT_ID_PREFIX)) return [];
      const id = m.id || (m.model ? `custom:${m.model}` : "");
      if (!id) return [];
      return [{ id, label: m.displayName || m.model || id, custom: true as const }];
    });
    const merged = [...custom, ...builtIn.options.filter((o) => !custom.some((c) => c.id === o.id))];

    const rank = new Map((settings.modelFavorites ?? []).map((id, i) => [id, i]));
    const options = merged.sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));

    const configured = settings.sessionDefaultSettings?.model;
    const fallback = options[0]?.id ?? builtIn.default;
    catalog = {
      default: configured && options.some((o) => o.id === configured) ? configured : fallback,
      options,
    };
  } catch (error) {
    // No settings file means the built-in list; an unreadable or malformed one is a failed read, so the saved list stays.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return mergeLocalInject(catalog, env);
}

// droid rejects a setting with a bare message ("Model not recognized") naming neither engine nor setting.
async function applySetting(
  request: (method: string, params: unknown, timeoutMs?: number) => Promise<any>,
  method: string,
  params: Record<string, unknown>,
  what: string,
) {
  try {
    await request(method, params);
  } catch (e) {
    throw new Error(
      `Droid rejected ${what} via ${method}: ${(e as Error).message}. ` +
        `Check that \`droid\` is current (0.196.0+ supports it) and that this account can use that value.`,
    );
  }
}

// droid's session modes: normal | spec | auto-low | auto-medium | auto-high. Always set explicitly:
// ~/.factory/settings.json can pin a mode.
const MODE_DEFAULT = "normal"; // auto-approves reads only; everything else asks
const MODE_FULL_AUTO = "auto-high";

// A curated slice of the built-in catalog, for a CLI whose `droid exec --help` lists none.
const MODELS: ModelCatalog = {
  default: "claude-opus-5",
  options: [
    { id: "auto", label: "Auto (Factory picks)" },
    { id: "claude-opus-5", label: "Claude Opus 5" },
    { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
    { id: "claude-haiku-4-5-20251001", label: "Claude Haiku 4.5" },
    { id: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
    { id: "gpt-5.6-terra", label: "GPT-5.6 Terra" },
    { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro" },
    { id: "glm-5.2", label: "GLM 5.2" },
    { id: "kimi-k3", label: "Kimi K3" },
    { id: "grok-4.6", label: "Grok 4.6" },
  ],
};

const support: AcpSupport = {
  driverKind: "droidAgent",
  displayName: "Droid",
  models: MODELS,
  defaultCli: "droid",
  nativeSource: "droid.acp",
  images: true,
  elicitation: { parseForm: parseDroidElicitationForm },
  steer: DROID_STEER,
  ownMcpOverHttp: "advertised",
  resumeMethod: "resume",
  resumeIfAdvertised: true,
  sessionScopedApproval: true,
  shareProcess: true,
  selectModel: { configId: "model", allowLegacy: true, setModelWhenUnlisted: true },
  loginNote: "Droid CLI is not signed in — choose Sign in to Droid in engine setup, run `droid` once and log in, or set FACTORY_API_KEY",

  install: {
    command: {
      darwin: "curl -fsSL https://app.factory.ai/cli | sh",
      linux: "curl -fsSL https://app.factory.ai/cli | sh",
      win32: "irm https://app.factory.ai/cli/windows | iex",
    },
    docsUrl: "https://docs.factory.ai/droid-cli/quickstart",
    signInCommand: "droid",
  },

  spawnArgs,
  credentialEnv: ["FACTORY_API_KEY"],

  // Turns keep the ambient Factory login or FACTORY_API_KEY. device-pairing is the in-app sign-in:
  // droid 1.12.1+ answers authenticate with an elicitation URL and polls until the person confirms.
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated,
  browserSignIn: {
    product: "Droid",
    args: ["exec", "-o", "acp"],
    urlElicitation: true,
    methodId: (methods) => (methods.some((method) => method.id === "device-pairing") ? "device-pairing" : null),
    signedIn: (env) => isAuthenticated(env),
    signedInByApiKey: (env) => Boolean(env.FACTORY_API_KEY?.trim()),
    failure(stage) {
      switch (stage) {
        case "start": return "Droid did not start a sign-in in time. Update the CLI, then try again.";
        case "initialize": return "Droid did not answer its sign-in handshake in time. Update the CLI, then try again.";
        case "authenticate": return "The Droid sign-in did not finish. It may have been cancelled; start it again to retry.";
        case "processEnded": return "The Droid sign-in ended before finishing. Update the CLI, then try again.";
        case "expired": return "The Droid sign-in window expired. Start it again to retry.";
      }
    },
    removeCredentials: (env) => { removeDroidCredentials(env); },
  },
  resolveModels,
  // A settings.json saved after the list was saved refreshes it at the next start; otherwise the saved list is used.
  modelConfigMtimeMs: (env) => {
    try {
      return statSync(settingsPath(env)).mtimeMs;
    } catch {
      return undefined;
    }
  },
  // Each model's effort levels from the help; core sends the picked one as the session's `reasoning_effort`.
  modelVariants: true,
  resolveTurnModel: (model, env) => (model ? ensureDroidInjectModel(model, env) : model),
  applyTurnEnv: (env, { requestedModel }) => {
    applyDroidLocalAuthEnv(env, requestedModel);
  },

  async configureSession({ request, sessionId, config, turn, configOptions }) {
    const modeId = config.fullAuto ? MODE_FULL_AUTO : MODE_DEFAULT;
    await applySetting(request, "session/set_mode", { sessionId, modeId }, `autonomy mode "${modeId}"`);
    if (turn.model) return;
    const modelId = MODELS.default;
    if (configOptions.some((option) => option.id === "model")) {
      await applySetting(request, "session/set_config_option", { sessionId, configId: "model", value: modelId }, `model "${modelId}"`);
    } else {
      await applySetting(request, "session/set_model", { sessionId, modelId }, `model "${modelId}"`);
    }
  },

  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
};

export const DroidAgentDriver = createAcpDriver(support);
