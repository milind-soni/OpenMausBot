// MiniMax Code over ACP (`mcode acp`, npm `@minimax-ai/code`), billed to the MiniMax account it is signed in to.
// Checked against @minimax-ai/code 0.8.2 on 2026-12-04:
//
//   - initialize answers protocolVersion 1, loadSession true, promptCapabilities.image true and no authMethods.
//     Signed out, session/new fails with -32000 "Authentication required: Run `mcode login` and try again.".
//   - Two sign-ins satisfy it: `mcode login` (MiniMax account, `--region global` outside mainland China), which
//     keeps its state under `<data dir>/auth/<env>/<region>/<client>/`, or `mcode provider set-minimax-key`, which
//     copies a MiniMax API key into `<data dir>/config.yaml` as `minimax_api.apiKey` and sets
//     `minimaxModelSource: minimax_api_key`. A key only in the environment does not count.
//   - The data dir is `$MINIMAX_DATA_DIR`, else `~/.minimax`.
//   - session/new exposes three config options: `permissionMode` (default = Ask, auto, bypassPermissions = Full
//     access; it opens on `auto`), `model` (values like `m:minimax:MiniMax-M4:v:thinking`, labels "M4 · thinking")
//     and `thinkingEffort` (category thought_level: default, low … max).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { ModelCatalog, ProviderErrorCode } from "../../contracts.ts";
import { userHome } from "../../env-path.ts";
import type { DeviceSignIn } from "../device-auth.ts";
import { createAcpDriver, type AccountErrorCode, type AcpConfig, type AcpSupport } from "./core.ts";
import { discoverAcpModels, type AcpDiscoveryOptions } from "./custom-model-catalog.ts";

/** Leaves the session on the model the person picked in MiniMax Code itself. */
const AGENT_DEFAULT = { id: "agent-default", label: "MiniMax Code default" };
const MODELS: ModelCatalog = { default: AGENT_DEFAULT.id, options: [AGENT_DEFAULT] };
const SPAWN_ARGS = ["acp"];
const SIGN_IN = "mcode login";
const LOGIN_NOTE = "MiniMax Code is not signed in to your MiniMax account. Choose Sign in to MiniMax in Settings → AI → Providers, on MiniMax Code.";
// Set every turn: the CLI opens on `auto`, which must never skip the app's approvals.
const MODE_OPTION = "permissionMode";
const MODE_ASK = "default";
const MODE_FULL = "bypassPermissions";
/** What `mcode login` leaves in its account folder; a fresh install has only lock files there. */
const LOGIN_FILES = new Set(["auth.json", "auth-state.json", "credentials.enc"]);

export function minimaxCodeDataDir(env: Record<string, string | undefined>): string {
  return env.MINIMAX_DATA_DIR?.trim() || join(userHome(env), ".minimax");
}

/** A saved API key: `minimax_api:` with a non-empty `apiKey:` line, chosen as the model source. */
function savedApiKey(dataDir: string): boolean {
  let text: string;
  try {
    text = readFileSync(join(dataDir, "config.yaml"), "utf8");
  } catch {
    return false;
  }
  return /^minimaxModelSource:[ \t]*["']?minimax_api_key\b/mu.test(text)
    && /^minimax_api:[ \t]*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+apiKey:[ \t]*["']?[^\s"'#]/mu.test(text);
}

function hasLogin(folder: string, depth: number): boolean {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some((entry) => entry.isFile() ? LOGIN_FILES.has(entry.name)
    : entry.isDirectory() && depth > 0 && hasLogin(join(folder, entry.name), depth - 1));
}

export function minimaxCodeSignedIn(env: Record<string, string | undefined>): boolean {
  const dataDir = minimaxCodeDataDir(env);
  return savedApiKey(dataDir) || hasLogin(join(dataDir, "auth"), 4);
}

/** Never the CLI's own words, which may carry tokens. */
function minimaxCodeLoginFailure(output: string): string {
  if (/expired|timed out/i.test(output)) return "The MiniMax sign-in code expired. Start sign-in again for a new code.";
  if (/denied|cancel/i.test(output)) return "MiniMax sign-in was declined in the browser. Start sign-in again to try once more.";
  return "MiniMax Code sign-in did not finish. Check the connection, then try again.";
}

/** `mcode login --no-browser`, MiniMax's device-code login (@minimax-ai/code 0.8.8): it prints "Open: <page>" and
 * "Code: <code>" to stderr, then waits for the person to approve in their browser. The app shows that page and code,
 * so the CLI never opens a browser on the machine running it. The region is the CLI's own choice: 0.8.8 infers it
 * from the machine's time zone (mainland China's: cn; any other: global), so a server on UTC signs in to global. */
export const MINIMAX_CODE_DEVICE_SIGN_IN: DeviceSignIn = {
  provider: "minimax",
  product: "MiniMax Code",
  account: "MiniMax",
  homeEnv: "MINIMAX_DATA_DIR",
  homeDir: ".minimax",
  loginArgs: ["login", "--no-browser"],
  install: "Install it from Settings when this server has npm, or with npm install -g @minimax-ai/code, then try again.",
  failure: minimaxCodeLoginFailure,
  signedIn: minimaxCodeSignedIn,
};

const DISCOVERY: AcpDiscoveryOptions = { passthrough: AGENT_DEFAULT, exitGraceMs: 1_000 };

export function resolveMinimaxCodeModels(env: Record<string, string | undefined>, config: Pick<AcpConfig, "cli">): Promise<ModelCatalog> {
  return discoverAcpModels(env, config.cli, SPAWN_ARGS, DISCOVERY);
}

/** ACP's -32000 is `auth_required`; only the sign-in refusal's own words make it one. */
export function classifyMinimaxCodeError(error: unknown): ProviderErrorCode | undefined {
  const value = error !== null && typeof error === "object" ? error as { code?: unknown; message?: unknown } : undefined;
  const text = typeof value?.message === "string" ? value.message.toLowerCase() : "";
  return value?.code === -32000 && /\bauthentication required\b|\bmcode login\b/.test(text) ? "invalid_credentials" : undefined;
}

export function describeMinimaxCodeAccountError(code: AccountErrorCode): string {
  return code === "invalid_credentials" ? LOGIN_NOTE
    : "MiniMax Code refused this request for the signed-in account. Check its plan and balance on minimax.io, then try again.";
}

const SUPPORT: AcpSupport = {
  driverKind: "minimaxCodeAgent",
  displayName: "MiniMax Code",
  models: MODELS,
  defaultCli: "mcode",
  nativeSource: "minimax-code.acp",
  images: true,
  loginNote: LOGIN_NOTE,
  install: {
    command: {
      darwin: "npm install -g @minimax-ai/code",
      linux: "npm install -g @minimax-ai/code",
      win32: "npm install -g @minimax-ai/code",
    },
    needsNode: true,
    docsUrl: "https://github.com/MiniMax-AI/minimax-code",
    signInCommand: SIGN_IN,
  },
  deviceSignIn: MINIMAX_CODE_DEVICE_SIGN_IN,
  spawnArgs: () => SPAWN_ARGS,
  resolveModels: (env, config) => resolveMinimaxCodeModels(env, config),
  // Every fleet has this instance: the catalog comes from the startup cache and refreshes when the engine is picked.
  resolveModelsOnCreate: false,
  selectModel: { configId: "model", agentDefault: AGENT_DEFAULT.id },
  modelVariants: true,
  // initialize offers no auth methods: Settings signs in with `mcode login` (MINIMAX_CODE_DEVICE_SIGN_IN) instead.
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: (env) => minimaxCodeSignedIn(env),
  classifyError: classifyMinimaxCodeError,
  describeAccountError: describeMinimaxCodeAccountError,
  async configureSession({ request, sessionId, config }) {
    const value = config.fullAuto ? MODE_FULL : MODE_ASK;
    let confirmed: unknown;
    try {
      const answer = await request("session/set_config_option", { sessionId, configId: MODE_OPTION, value });
      confirmed = answer?.configOptions?.find((option: { id?: unknown }) => option.id === MODE_OPTION)?.currentValue;
    } catch (error) {
      throw new Error(`MiniMax Code rejected permission mode "${value}": ${(error as Error).message}`);
    }
    // The session opens on `auto`, so a turn must not start unless the reply confirms the mode asked for.
    if (confirmed !== value) throw new Error(`MiniMax Code did not switch to permission mode "${value}".`);
  },
  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
};

export const MinimaxCodeAgentDriver = createAcpDriver(SUPPORT);
