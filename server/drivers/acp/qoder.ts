// Qoder over ACP (`qodercli --acp`, npm `@qoder-ai/qodercli`), billed to the Qoder account it is signed in to.
// Checked against @qoder-ai/qodercli 1.1.107 on 2026-12-07:
//
//   - initialize answers protocolVersion 1, loadSession true, promptCapabilities.image true and one auth method,
//     `qodercli-login`, which only reuses a login made in a terminal. Signed out, session/new fails with -32000
//     "Authentication required: Authentication is required.".
//   - Two sign-ins satisfy it: `qodercli login`, which keeps the account in `<config dir>/.auth/user`, or a personal
//     access token in QODER_PERSONAL_ACCESS_TOKEN, which session/new uses on its own.
//   - The config dir is `$QODER_CONFIG_DIR`, else `.qoder` under `$QODER_CLI_HOME`, else under the home folder.
//   - session/new exposes the config options `mode` (default = Ask, acceptEdits, auto, dontAsk, yolo = Full access),
//     `model` and, for models with levels, `reasoning_effort` (category thought_level). Settings can open a
//     session on another mode, so every turn sets it.
//   - Qoder loads MCP servers from its own settings as well, which a bot's tool selection cannot filter.
import { existsSync } from "node:fs";
import { join } from "node:path";

import type { ModelCatalog, ProviderErrorCode } from "../../contracts.ts";
import { userHome } from "../../env-path.ts";
import { createAcpDriver, type AccountErrorCode, type AcpConfig, type AcpSupport } from "./core.ts";
import { discoverAcpModels, type AcpDiscoveryOptions } from "./custom-model-catalog.ts";

/** Leaves the session on the model the person picked in Qoder itself. */
const AGENT_DEFAULT = { id: "agent-default", label: "Qoder default" };
const MODELS: ModelCatalog = { default: AGENT_DEFAULT.id, options: [AGENT_DEFAULT] };
const SPAWN_ARGS = ["--acp"];
const SIGN_IN = "qodercli login";
const TOKEN_ENV = "QODER_PERSONAL_ACCESS_TOKEN";
const LOGIN_NOTE = `Qoder is not signed in. Run ${SIGN_IN}, or set ${TOKEN_ENV} to a Qoder personal access token, then check again.`;
const MODE_OPTION = "mode";
const MODE_ASK = "default";
const MODE_FULL = "yolo";

export function qoderConfigDir(env: Record<string, string | undefined>): string {
  return env.QODER_CONFIG_DIR?.trim() || join(env.QODER_CLI_HOME?.trim() || userHome(env), ".qoder");
}

export function qoderSignedIn(env: Record<string, string | undefined>): boolean {
  return Boolean(env[TOKEN_ENV]?.trim()) || existsSync(join(qoderConfigDir(env), ".auth", "user"));
}

const DISCOVERY: AcpDiscoveryOptions = { passthrough: AGENT_DEFAULT, exitGraceMs: 1_000 };

export function resolveQoderModels(env: Record<string, string | undefined>, config: Pick<AcpConfig, "cli">, allowEnv?: readonly string[]): Promise<ModelCatalog> {
  return discoverAcpModels(env, config.cli, SPAWN_ARGS, { ...DISCOVERY, allowEnv });
}

/** ACP's -32000 is `auth_required`; only the sign-in refusal's own words make it one. */
export function classifyQoderError(error: unknown): ProviderErrorCode | undefined {
  const value = error !== null && typeof error === "object" ? error as { code?: unknown; message?: unknown } : undefined;
  const text = typeof value?.message === "string" ? value.message.toLowerCase() : "";
  return value?.code === -32000 && /\bauthentication (?:is )?required\b/.test(text) ? "invalid_credentials" : undefined;
}

export function describeQoderAccountError(code: AccountErrorCode): string {
  return code === "invalid_credentials" ? LOGIN_NOTE
    : "Qoder refused this request for the signed-in account. Check its plan and credits on qoder.com, then try again.";
}

const SUPPORT: AcpSupport = {
  driverKind: "qoderAgent",
  displayName: "Qoder",
  models: MODELS,
  defaultCli: "qodercli",
  nativeSource: "qoder.acp",
  images: true,
  loginNote: LOGIN_NOTE,
  install: {
    command: {
      darwin: "npm install -g @qoder-ai/qodercli",
      linux: "npm install -g @qoder-ai/qodercli",
      win32: "npm install -g @qoder-ai/qodercli",
    },
    needsNode: true,
    docsUrl: "https://www.npmjs.com/package/@qoder-ai/qodercli",
    signInCommand: SIGN_IN,
  },
  spawnArgs: () => SPAWN_ARGS,
  credentialEnv: [TOKEN_ENV],
  resolveModels: (env, config, _instanceId, _fresh, allowEnv) => resolveQoderModels(env, config, allowEnv),
  // Every fleet has this instance: the catalog comes from the startup cache and refreshes when the engine is picked.
  resolveModelsOnCreate: false,
  selectModel: { configId: "model", agentDefault: AGENT_DEFAULT.id },
  modelVariants: true,
  // `qodercli-login` only reuses a terminal login, and session/new already does that by itself (see header).
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: (env) => qoderSignedIn(env),
  classifyError: classifyQoderError,
  describeAccountError: describeQoderAccountError,
  async configureSession({ request, sessionId, config }) {
    const value = config.fullAuto ? MODE_FULL : MODE_ASK;
    let confirmed: unknown;
    try {
      const answer = await request("session/set_config_option", { sessionId, configId: MODE_OPTION, value });
      confirmed = answer?.configOptions?.find((option: { id?: unknown }) => option.id === MODE_OPTION)?.currentValue;
    } catch (error) {
      // A sign-in refusal keeps its ACP code, so the turn still gets the sign-in note.
      if (classifyQoderError(error)) throw error;
      throw new Error(`Qoder rejected permission mode "${value}": ${(error as Error).message}`);
    }
    // Qoder's settings can open the session on another mode, so a turn must not start unless the reply confirms it.
    if (confirmed !== value) throw new Error(`Qoder did not switch to permission mode "${value}".`);
  },
  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
};

export const QoderAgentDriver = createAcpDriver(SUPPORT);
