// Agent Zero Lite (A0 Lite) over ACP (`a0lite acp`), installed with `pip install a0lite` or its install.sh. Checked
// against a0lite 0.16.0 on 2026-12-19, and again against 0.19.0 on 2026-12-21, 0.21.0 on 2026-12-27, 0.22.0 on 2026-12-31 and 0.23.0 on 2027-01-02 (no change to any point below):
//
//   - initialize answers protocolVersion 1, `loadSession: false`, `sessionCapabilities.resume` and no auth methods:
//     the provider and its key are A0 Lite's own settings (`/provider`, `/model`, or `<PROVIDER>_API_KEY` in its
//     environment or in the `.env` of its config roots under `~/.a0lite`, `$A0LITE_HOME` when set).
//   - Every session runs in a worker process of its own; a session is resumed (session/resume) without its history.
//   - session/new answers one config option, `model`, whose only choice is the model in use (`provider/model id`);
//     session/set_config_option takes any `<provider>/<model id>` of a provider A0 Lite knows, for that session only.
//     With no model set, session/prompt fails with -32603 "No model is set. Run /model to choose one.".
//   - It takes text prompts only, ignores the session's `mcpServers` and never sends session/request_permission: its one
//     tool, the terminal, runs without asking.
//   - A prompt whose text starts with `/` runs an A0 Lite command (`/model`, `/update`, …) instead of being answered.
//   - It has no `--version`: `a0lite info` prints `A0 Lite: <version>, on Python <version>` first.
import type { ExecFileException } from "node:child_process";
import { stripVTControlCharacters } from "node:util";

import type { ModelCatalog, ProviderErrorCode, ProviderSnapshot, SendTurnInput } from "../../contracts.ts";
import { execCliProbe } from "../../cli-probe-cache.ts";
import { WORKSPACE_CREDENTIAL_ENV } from "../../credential-env.ts";
import { inconclusiveMark } from "../../harness/probe-hold.ts";
import type { EngineCliReason } from "../../../shared/engine-cli-reason.ts";
import { createAcpDriver, type AccountErrorCode, type AcpConfig, type AcpSupport } from "./core.ts";
import { discoverAcpModels, type AcpDiscoveryOptions } from "./custom-model-catalog.ts";

const DISPLAY_NAME = "A0 Lite";
/** Leaves the session on the model the person chose in A0 Lite itself. */
const AGENT_DEFAULT = { id: "agent-default", label: "A0 Lite default (configured)" };
const MODELS: ModelCatalog = { default: AGENT_DEFAULT.id, options: [{ ...AGENT_DEFAULT, custom: true }] };
const SPAWN_ARGS = ["acp"];
const LOGIN_NOTE = "A0 Lite has no model to run. Run `a0lite` in a terminal, choose a provider with /provider and a model with /model, then check again.";
const DISCOVERY: AcpDiscoveryOptions = { passthrough: AGENT_DEFAULT, custom: true };

/** The keys A0 Lite's bundled providers read by default (`$<NAME>_API_KEY`), less those OpenMausBot keeps for itself. */
const A0LITE_PROVIDER_KEYS = [
  "A0_API_KEY", "OPENROUTER_API_KEY", "VENICE_API_KEY", "OPENAI_API_KEY", "GROQ_API_KEY", "DEEPSEEK_API_KEY",
  "MISTRAL_API_KEY", "XAI_API_KEY", "TOGETHER_API_KEY", "FIREWORKS_API_KEY", "CEREBRAS_API_KEY", "NVIDIA_API_KEY",
  "HUGGINGFACE_API_KEY", "MOONSHOT_API_KEY", "ALIBABA_API_KEY", "ZAI_API_KEY", "MINIMAX_API_KEY", "DEEPINFRA_API_KEY",
  "SAMBANOVA_API_KEY", "VERCEL_API_KEY", "OPENCODE_API_KEY", "OPENCODE_GO_API_KEY", "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY", "BEDROCK_API_KEY",
] as const;
const WORKSPACE_CREDENTIALS = new Set<string>(WORKSPACE_CREDENTIAL_ENV);
export const A0LITE_CREDENTIAL_ENV: readonly string[] = A0LITE_PROVIDER_KEYS.filter((key) => !WORKSPACE_CREDENTIALS.has(key));

export function resolveA0LiteModels(
  env: Record<string, string | undefined>,
  config: Pick<AcpConfig, "cli">,
  allowEnv?: readonly string[],
): Promise<ModelCatalog> {
  return discoverAcpModels(env, config.cli, SPAWN_ARGS, { ...DISCOVERY, allowEnv, engine: "a0liteAgent" });
}

/** `a0lite info`'s first line, `A0 Lite: 0.16.0, on Python 3.13.1`, without the colours a terminal would get. */
export function a0liteVersionFromInfo(stdout: string | undefined): string | null {
  return /^A0 Lite: (\d+\.\d+\.\d+[\w.+-]*)/mu.exec(stripVTControlCharacters(stdout ?? ""))?.[1] ?? null;
}

/** A0 Lite has no `--version`, so its snapshot reads `a0lite info`; nothing else of that output reaches Settings. */
export function probeA0Lite(cli: string, env: Record<string, string | undefined>): Promise<ProviderSnapshot> {
  const label = `\`${cli}\``;
  return new Promise((resolve) => {
    execCliProbe(cli, ["info"], { timeout: 8000, env }, (error, stdout) => {
      if (error) {
        const failure = error as ExecFileException;
        const [reason, reasonCode]: [string, EngineCliReason] = failure.code === "ENOENT"
          ? [`${label} isn't installed, or isn't on this app's PATH. Install A0 Lite for the user running OpenMausBot or use Set CLI, then check again.`, { code: "cli-not-installed-recheck", params: { cli } }]
          : failure.code === "EACCES" || failure.code === "EPERM"
            ? [`${label} isn't executable. Check its file permissions, then check again.`, { code: "cli-not-executable-recheck", params: { cli } }]
            : failure.killed && failure.code == null
              ? [`${label} version check timed out after 8 seconds. Check it in a terminal on the server, then try again.`, { code: "cli-version-timeout", params: { cli, seconds: 8 } }]
              : [`${label} version check failed. Run \`${cli} info\` on the server to diagnose the installation, then check again.`, { code: "cli-version-check-failed", params: { cli, command: "info" } }];
        resolve({ state: "unavailable", reason, reasonCode, ...inconclusiveMark(error) });
        return;
      }
      const version = a0liteVersionFromInfo(stdout);
      if (!version) {
        resolve({
          state: "unavailable",
          reason: `${label} is not ${DISPLAY_NAME}'s CLI: \`${cli} info\` did not name an A0 Lite version.`,
          reasonCode: { code: "cli-not-engine", params: { cli, command: "info", engineName: DISPLAY_NAME } },
          notEngineCli: true,
        });
        return;
      }
      // A model is A0 Lite's own setting, read per folder; a turn without one ends with the login note (classifyA0LiteError).
      resolve({ state: "available", version, authenticated: true });
    });
  });
}

/** A0 Lite answers every failure with -32603, so only its own words make one a missing model. */
export function classifyA0LiteError(error: unknown): ProviderErrorCode | undefined {
  const value = error !== null && typeof error === "object" ? error as { message?: unknown } : undefined;
  const text = typeof value?.message === "string" ? value.message : "";
  return /\bNo model is set\b/u.test(text) ? "invalid_credentials" : undefined;
}

export function describeA0LiteAccountError(code: AccountErrorCode): string | undefined {
  return code === "invalid_credentials" ? LOGIN_NOTE : undefined;
}

/** A prompt that starts with `/` would run an A0 Lite command (`/update -y` installs a release) instead of being answered,
 * so such a message is sent behind a line that makes it text. */
export function a0litePromptText(turn: Pick<SendTurnInput, "system" | "text">): string {
  const text = turn.system ? `${turn.system}\n\n${turn.text}` : turn.text;
  return text.trimStart().startsWith("/") ? `Message:\n${text}` : text;
}

const SUPPORT: AcpSupport = {
  driverKind: "a0liteAgent",
  displayName: DISPLAY_NAME,
  access: "custom",
  models: MODELS,
  defaultCli: "a0lite",
  nativeSource: "a0lite.acp",
  images: false,
  loginNote: LOGIN_NOTE,
  install: {
    // A0 Lite runs on Linux and macOS (on Windows, inside WSL), so Windows gets the docs.
    command: {
      darwin: "curl -LsSf https://a0lite.agent-zero.ai/install.sh | sh",
      linux: "curl -LsSf https://a0lite.agent-zero.ai/install.sh | sh",
    },
    docsUrl: "https://github.com/agent0ai/a0lite",
    signInCommand: "a0lite",
  },
  spawnArgs: () => SPAWN_ARGS,
  credentialEnv: A0LITE_CREDENTIAL_ENV,
  resolveModels: (env, config, _instanceId, _fresh, allowEnv) => resolveA0LiteModels(env, config, allowEnv),
  // Every fleet has this instance: the catalog comes from the startup cache and refreshes when the engine is picked.
  resolveModelsOnCreate: false,
  selectModel: { configId: "model", agentDefault: AGENT_DEFAULT.id },
  resumeMethod: "resume",
  // It never asks before its terminal runs, so a turn below Full access is refused rather than run unreviewed.
  fullAccessOnly: true,
  localComputerFullAccessOnly: true,
  // It ignores session/new's mcpServers: none of MausBot's tools, This computer included, is offered to it.
  mcp: false,
  // Memory upkeep's one-shot relies on refusing every permission request, and A0 Lite sends none.
  backgroundText: false,
  snapshot: (env, config) => probeA0Lite(config.cli, env),
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
  classifyError: classifyA0LiteError,
  describeAccountError: describeA0LiteAccountError,
  buildPromptText: a0litePromptText,
};

export const A0LiteAgentDriver = createAcpDriver(SUPPORT);
