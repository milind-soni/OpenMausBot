// Factory Droid: `droid exec -o acp` on the Factory login (~/.factory/auth.v2.*) or FACTORY_API_KEY.
// droid ignores argv for session settings; `droid exec --help` ("Stream JSON-RPC Mode"): "CLI flags do
// not configure JSON-RPC sessions: -m/--model, --auto, -r/--reasoning-effort, and
// --disable-builtin-skills are still validated, but session settings come from JSON-RPC requests."
// So the model is selected over the wire and autonomy is set in configureSession (verified on droid 0.196.0).
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ModelCatalog, ProviderErrorCode } from "../../contracts.ts";
import { execCliProbe } from "../../cli-probe-cache.ts";
import { userHome } from "../../env-path.ts";
import { decodeInjectId, hostApiKey, localHost, mergeLocalInject } from "../local-inject.ts";
import { parseDroidElicitationForm as parseFactoryDroidElicitationForm } from "../droid-elicitation.ts";
import { createAcpDriver, type AcpConfig, type AcpSupport } from "./core.ts";
import { AcpDiscoveryUnsupportedError, discoverAcpModels } from "./custom-model-catalog.ts";
import { droidOptionVariants, normalizeDroidVariants, parseDroidHelpModels } from "./droid-catalog.ts";
import { parseDroidElicitationForm as parseCompanionDroidElicitationForm } from "./droid-elicitation.ts";
import { acpVendorMessage } from "./rpc-error.ts";
import type { AcpPromptSteer } from "./steer.ts";

// FACTORY_HOME_OVERRIDE replaces the HOME the CLI resolves, not the data root: paths are
// <home>/.factory/… (0.196.0). With the `secure_auth_storage` flag droid writes auth.v2.loginkeychain
// (macOS) or auth.v2.keyring, falling back to auth.v2.file (names from the 0.196.0 binary).
const AUTH_FILES = ["auth.v2.file", "auth.v2.loginkeychain", "auth.v2.keyring"];

function authFilePaths(env: Record<string, string | undefined>) {
  const home = env.FACTORY_HOME_OVERRIDE || userHome(env);
  return AUTH_FILES.map((name) => join(home, ".factory", name));
}

function fileStatStamp(path: string): string | null {
  const file = statSync(path, { bigint: true, throwIfNoEntry: false });
  return file ? `${file.ino}:${file.mtimeNs}:${file.ctimeNs}:${file.size}` : null;
}

function authFileStamp(env: Record<string, string | undefined>): Readonly<Record<string, string>> | null {
  const stamps: Record<string, string> = {};
  for (const [index, path] of authFilePaths(env).entries()) {
    const stamp = fileStatStamp(path);
    if (stamp) stamps[AUTH_FILES[index]] = stamp;
  }
  return Object.keys(stamps).length ? stamps : null;
}

function authFingerprint(env: Record<string, string | undefined>): string {
  if (signedInByApiKey(env)) return "";
  const stamps = authFileStamp(env);
  return stamps ? JSON.stringify(stamps) : "";
}

function droidSpawnFingerprint(env: Record<string, string | undefined>): string {
  return JSON.stringify([authFingerprint(env), fileStatStamp(settingsPath(env))]);
}

function classifyDroidError(error: unknown): ProviderErrorCode | undefined {
  const value = error as { code?: unknown; message?: unknown } | null;
  const text = (acpVendorMessage(error) ?? (typeof value?.message === "string" ? value.message : "")).toLowerCase();
  return value?.code === -32000 && /\bauthentication required\b|\bnot authenticated\b/.test(text)
    ? "invalid_credentials"
    : undefined;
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
  modelProviderChoices?: Record<string, unknown>;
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
const signedInByApiKey = (env: Record<string, string | undefined>) => Boolean(env.FACTORY_API_KEY?.trim());
const isAuthenticated = (env: Record<string, string | undefined>) =>
  authFilePaths(env).some(existsSync) || signedInByApiKey(env);

function injected(id: string): boolean {
  return id.startsWith(INJECT_ID_PREFIX) || Boolean(decodeInjectId(id));
}

function mappedProviderChoice(
  candidate: string | undefined,
  choices: unknown,
  available: (id?: string) => id is string,
): string | undefined {
  if (!candidate || !choices || typeof choices !== "object" || Array.isArray(choices) || !Object.hasOwn(choices, candidate)) {
    return undefined;
  }
  const mapped = (choices as Record<string, unknown>)[candidate];
  return typeof mapped === "string" && mapped.trim() && available(mapped) ? mapped : undefined;
}

function mergeDroidModels(builtIn: ModelCatalog, session?: ModelCatalog, settings?: FactorySettings): ModelCatalog {
  const models = new Map(builtIn.options.filter((model) => !injected(model.id)).map((model) => [model.id, model]));
  for (const model of session?.options ?? []) {
    if (injected(model.id)) continue;
    const known = models.get(model.id);
    models.set(model.id, known ? { ...known, ...model, label: known.label } : model);
  }
  if (!settings) {
    const options = [...models.values()];
    return { default: models.has(builtIn.default) ? builtIn.default : options[0]?.id ?? MODELS.default, options };
  }

  const custom = new Map<string, ModelCatalog["options"][number]>();
  for (const row of settings.customModels ?? []) {
    const id = row.id || (row.model ? `custom:${row.model}` : "");
    if (!id || injected(id) || custom.has(id)) continue;
    const advertised = models.get(id);
    custom.set(id, { ...advertised, id, label: row.displayName || row.model || advertised?.label || id, custom: true });
    models.delete(id);
  }
  const rank = new Map((settings.modelFavorites ?? []).map((id, i) => [id, i]));
  const options = [...custom.values(), ...models.values()].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
  const available = (id?: string): id is string => !!id && (models.has(id) || custom.has(id));
  const configured = typeof settings.sessionDefaultSettings?.model === "string"
    ? settings.sessionDefaultSettings.model.trim() || undefined
    : undefined;
  const cliDefault = available(builtIn.default) ? builtIn.default
    : available(session?.default) ? session.default : options[0]?.id ?? MODELS.default;
  const hasFavorite = options.some((option) => rank.has(option.id));
  const fallback = custom.size > 0 || hasFavorite ? options[0]?.id ?? cliDefault : cliDefault;
  const candidates = configured ? [configured] : [fallback, session?.default, builtIn.default];
  const mapped = candidates.map((id) => mappedProviderChoice(id, settings.modelProviderChoices, available)).find(Boolean);
  return { default: mapped ?? (available(configured) ? configured : fallback), options };
}

function removeDroidCredentials(env: Record<string, string | undefined>) {
  const home = env.FACTORY_HOME_OVERRIDE || userHome(env);
  for (const path of [...authFilePaths(env), join(home, ".factory", "auth.v2.pending")]) {
    rmSync(path, { force: true });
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
  const builtIn = await builtInModels(env, config);
  const session = isAuthenticated(env) ? await discoverAcpModels(env, config.cli, spawnArgs(), {
    engine: "droidAgent", allowEnv, variants: false, optionVariants: droidOptionVariants,
    normalizeVariants: normalizeDroidVariants, maxModels: 512, timeoutMs: 10_000,
  }).catch((error) => {
    if (error instanceof AcpDiscoveryUnsupportedError) return undefined;
    throw error;
  }) : undefined;
  let settings: FactorySettings | undefined;
  try {
    settings = readSettings(env);
  } catch (error) {
    // No settings file means the built-in list; an unreadable or malformed one is a failed read, so the saved list stays.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return mergeLocalInject(mergeDroidModels(builtIn, session, settings), env);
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
  askTool: "AskUser",
  elicitation: { parseForm: (params) => parseFactoryDroidElicitationForm(params) ?? parseCompanionDroidElicitationForm(params) },
  steer: DROID_STEER,
  ownMcpOverHttp: "advertised",
  resumeMethod: "resume",
  resumeFallback: "load",
  strictResumeErrors: true,
  sessionScopedApproval: true,
  shareProcess: true,
  spawnFingerprint: droidSpawnFingerprint,
  selectModel: { configId: "model", allowLegacy: "configure" },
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
  classifyError: classifyDroidError,
  isAuthenticated,
  browserSignIn: {
    product: "Droid",
    args: spawnArgs(),
    urlElicitation: true,
    methodId: (methods) => methods.some((method) => method.id === "device-pairing") ? "device-pairing" : null,
    signedIn: isAuthenticated,
    credentialStamp: authFileStamp,
    signedInByApiKey,
    serverHint: "If the browser is on another computer, sign in there or set FACTORY_API_KEY.",
    failure(stage, detail) {
      switch (stage) {
        case "start": return detail === "ENOENT"
          ? "Droid isn't installed. Install it and try again."
          : "Droid could not start device pairing. Update Droid and try again.";
        case "initialize": return "Droid did not answer the sign-in request. Update Droid and try again.";
        case "authenticate": return "Droid device pairing failed. Start sign-in again to retry.";
        case "processEnded": return "Droid closed before sign-in finished. Start sign-in again to retry.";
        case "expired": return "Droid device pairing expired. Start sign-in again to retry.";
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
  modelVariants: true,
  resolveTurnModel: (model, env, catalog) => ensureDroidInjectModel(model ?? catalog.default, env),
  applyTurnEnv: (env, { requestedModel }) => {
    applyDroidLocalAuthEnv(env, requestedModel);
  },

  async configureSession({ request, sessionId, config, turn, configOptions, sessionModes, currentModeId, expectMode, applied, currentModelId }) {
    const modeId = config.fullAuto ? MODE_FULL_AUTO : MODE_DEFAULT;
    expectMode?.(modeId);
    if (!applied?.holds("sessionMode", modeId, currentModeId ?? sessionModes?.currentModeId)) {
      await applySetting(request, "session/set_mode", { sessionId, modeId }, `autonomy mode "${modeId}"`);
      applied?.accepted("sessionMode", modeId);
    }
    if (!configOptions.some((option) => option?.id === "model")) {
      const modelId = turn.model ?? MODELS.default;
      if (currentModelId !== modelId) {
        await applySetting(request, "session/set_model", { sessionId, modelId }, `model "${modelId}"`);
      }
    }
  },

  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
};

export const DroidAgentDriver = createAcpDriver(support);
