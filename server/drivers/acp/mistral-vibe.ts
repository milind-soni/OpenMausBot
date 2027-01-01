// Mistral Vibe over ACP (`vibe-acp`, github.com/mistralai/mistral-vibe). Verified against
// vibe-acp 3.1.1 on 2026-11-13; re-checked against 3.1.2 on 2026-11-30:
//
//   - initialize answers protocolVersion 1, loadSession true, promptCapabilities.image true,
//     sessionCapabilities {list, fork, close} and exactly one auth method:
//     `browser-auth`, "Sign in through Mistral AI Studio".
//   - Unauthenticated, session/new fails with error -32000 "Missing API key for mistral
//     provider." and `authenticate` with methodId `browser-auth` stays pending until the
//     person finishes the sign-in; the process opens the OS browser (it honours $BROWSER)
//     at console.mistral.ai/codestral/cli/authenticate?... The saved login lives in the
//     account's own Vibe home ($VIBE_HOME, default ~/.vibe).
//   - A browser sign-in leaves a populated `$VIBE_HOME/whoami_cache.json`; `MISTRAL_API_KEY`
//     (Settings → Connections → Model providers, plan key) works with no sign-in.
//   - session/new exposes three config options: `mode` (MausBot's approval modes map there),
//     `model`, and `thinking`. 3.1.2 offers off | low | high | xhigh | max, starting on the chosen
//     model's own current level, so it rides the session as a model variant (`modelVariants`);
//     discovery leaves variants off rather than switching through every model to read them.
//   - `vibe-acp --version` prints "vibe-acp 3.1.2".
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { botBox } from "../../bot-box/box.ts";
import { productName } from "../../brand.ts";
import type { ModelCatalog } from "../../contracts.ts";
import { createAcpDriver, type AcpConfig, type AcpSupport } from "./core.ts";
import { discoverAcpModels, probeAcpAccount } from "./custom-model-catalog.ts";
import { acpModelOption } from "./config-options.ts";
import { MISTRAL_VIBE_STANDALONE } from "./mistral-vibe-release.ts";

/** The stock chat-capable models mistral.ai lists for Vibe (only some ship per version; a signed-in
 * session's own list replaces these on Refresh). The `mistral-large-4-0` id is the CLI's current
 * default, and Mistral's API refuses the `mistral-medium-3.5` / `mistral-medium` ids to Vibe keys
 * up to tier t3 (vibe-acp 3.2.2 retired the built-in). */
export const MISTRAL_VIBE_MODELS: ModelCatalog = {
  default: "mistral-large-4-0",
  options: [
    { id: "mistral-large-4-0", label: "Mistral Large 4" },
    { id: "mistral-large", label: "Mistral Large" },
    { id: "codestral", label: "Codestral" },
    { id: "zai-glm-5-3", label: "Z.ai GLM 5.3" },
    { id: "zai-glm-5-3-flash", label: "Z.ai GLM 5.3 Flash" },
  ],
};

export function vibeHome(env: Record<string, string | undefined>): string {
  return env.VIBE_HOME || join(env.HOME || homedir(), ".vibe");
}

const nonEmpty = (value: unknown): boolean => typeof value === "string" && value.trim() !== "";

/** A populated `whoami_cache.json` is the sign-in marker (fresh installs do not have it); the
 * provider key rides in the child env either way. */
const MISTRAL_VIBE_KEYCHAIN_SERVICE = "ai.mistral.vibe";

/** The fresh-signed-in marker on macOS: the browser sign-in stores the token in the login keychain right away,
 * while `whoami_cache.json` only reappears after the CLI's next session validates it — so right after a sign-in
 * the keychain entry is the only reliable one. The service is overridable for tests. */
export function macKeychainSignIn(env: Record<string, string | undefined>): boolean {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync("security", ["find-generic-password", "-s", env.VIBE_KEYCHAIN_SERVICE || MISTRAL_VIBE_KEYCHAIN_SERVICE],
      { stdio: "ignore", timeout: 2_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

type VibeEnv = Record<string, string | undefined>;

// Vibe 3.2.4 persists the mechanism, not the session's validity. Only Vibe can check the latter.
function usesOidc(env: VibeEnv): boolean {
  if (env.VIBE_AUTH_MECHANISM?.trim().toLowerCase() === "api_key") return false;
  try {
    return JSON.parse(readFileSync(join(vibeHome(env), "auth_mechanism.json"), "utf8"))?.mechanism === "oidc";
  } catch { return false; }
}

async function oidcStatus(env: VibeEnv, cli: string, allowEnv?: readonly string[]): Promise<boolean> {
  // A relative home or one the box would strip could point the probe at a different account.
  if (!isAbsolute(vibeHome(env)) || (env.VIBE_HOME && botBox.enabled() && !allowEnv?.includes("VIBE_HOME"))) return false;
  return probeAcpAccount(env, cli, "mistralVibeAgent", allowEnv, async (request) => {
    const status = await request("_auth/status", {}) as { authenticated?: unknown } | null;
    return status?.authenticated === true;
  }).catch(() => false);
}

function fileStatStamp(path: string): string | null {
  const file = statSync(path, { bigint: true, throwIfNoEntry: false });
  return file ? `${file.ino}:${file.mtimeNs}:${file.ctimeNs}:${file.size}` : null;
}

export function vibeCredentialStamp(env: Record<string, string | undefined>): Readonly<Record<string, string>> | null {
  if (usesOidc(env)) return null;
  const home = vibeHome(env);
  const stamps: Record<string, string> = {};
  const cachePath = join(home, "whoami_cache.json");
  const cacheStamp = fileStatStamp(cachePath);
  if (cacheStamp) {
    try {
      const content = readFileSync(cachePath, { encoding: "utf8" });
      if (content.includes("customer_id") || content.includes("api_base")) stamps["whoami_cache.json"] = cacheStamp;
    } catch {}
  }
  const envPath = join(home, ".env");
  const envStamp = fileStatStamp(envPath);
  if (envStamp) {
    try {
      if (/^(?:export )?MISTRAL_API_KEY=\S/mu.test(readFileSync(envPath, { encoding: "utf8" }))) stamps[".env"] = envStamp;
    } catch {}
  }
  return Object.keys(stamps).length ? stamps : null;
}

export function vibeSignedIn(env: Record<string, string | undefined>, keychainProbe = macKeychainSignIn): boolean {
  if (nonEmpty(env.MISTRAL_API_KEY)) return true;
  if (usesOidc(env)) return false;
  const path = join(vibeHome(env), "whoami_cache.json");
  if (existsSync(path)) {
    try {
      const content = readFileSync(path, { encoding: "utf8" });
      if (content.includes("customer_id") || content.includes("api_base")) return true;
    } catch {}
  }
  return keychainProbe(env);
}

/** session/new's `model` option: ids are the picker's wire values verbatim. */
function offeredModels(sessionConfig: unknown): { values: string[]; current?: string } {
  const option = acpModelOption(sessionConfig);
  return {
    values: (option?.options ?? []).map((model) => model.id),
    ...(option?.currentValue ? { current: option.currentValue } : {}),
  };
}

/** Sign-out removes what the engine's own browser sign-in wrote: the whoami cache everywhere, the
 * MISTRAL_API_KEY line of Vibe's fallback `$VIBE_HOME/.env` (its store when the OS keyring is
 * unavailable), and the macOS keychain entries it keeps the token in (current and legacy service names —
 * see vibe's utils/keyring.py). A keyring entry the CLI stored through its own backends on Linux or
 * Windows has no portable command-line delete, so the marker files here are what this app can honestly
 * clear there. A pasted plan key in Connections is not touched. */
/** One level of indirection over `security delete-generic-password` so tests keep a developer's real
 * login items out of the way while the filesystem cleanup stays real. */
export const keychain = {
  delete: (service: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      execFile("security", ["delete-generic-password", "-s", service], { timeout: 5_000, windowsHide: true }, (error) => {
        // "The specified item could not be found" is exit 44: already gone, which is the goal met.
        if (!error || (error as { code?: string | number }).code === 44) return resolve();
        reject(Object.assign(new Error(`The macOS keychain refused to remove the ${service} entry: ${error.message}`), { cause: error }));
      });
    }),
};

export async function removeMistralVibeSignIn(env: Record<string, string | undefined>): Promise<void> {
  const home = vibeHome(env);
  try { rmSync(join(home, "whoami_cache.json"), { force: true }); } catch {}
  const envFile = join(home, ".env");
  if (existsSync(envFile)) {
    // Vibe 3.1.2's fallback store writes the key bare or export-prefixed (vibe/setup/auth/api_key_persistence.py).
    const kept = readFileSync(envFile, { encoding: "utf8" }).split("\n").filter((line) => !/^(?:export )?MISTRAL_API_KEY=/u.test(line));
    writeFileSync(envFile, kept.join("\n"), { mode: 0o600 });
  }
  if (process.platform !== "darwin") return;
  const service = env.VIBE_KEYCHAIN_SERVICE || MISTRAL_VIBE_KEYCHAIN_SERVICE;
  await Promise.all([service, "vibe"].map((name) => keychain.delete(name)));
}


/** Discovers models in a temporary session, so a refresh leaves no record in the person's Vibe history. */
export async function resolveMistralVibeModels(
  env: Record<string, string | undefined>,
  config: Pick<AcpConfig, "cli">,
): Promise<ModelCatalog> {
  return discoverAcpModels(env, config.cli || "vibe-acp", [], {
    default: MISTRAL_VIBE_MODELS.default,
    variants: false,
    maxModels: 128,
    exitGraceMs: 2_000,
  });
}

export const mistralVibeSupport: AcpSupport = {
  driverKind: "mistralVibeAgent",
  displayName: "Mistral (Vibe)",
  models: MISTRAL_VIBE_MODELS,
  defaultCli: "vibe-acp",
  // On Windows the CLI prints its file name: PATHEXT resolves a bare `vibe-acp` to `vibe-acp.EXE`,
  // and the standalone build keeps the extension and case it was launched as.
  cliVersion: /^vibe-acp(?:\.exe)? /iu,
  nativeSource: "mistral-vibe.acp",
  images: true,
  loginNote:
    "Start a first chat: the browser sign-in to Mistral AI Studio opens (it completes behind it). Or paste a Mistral API key under Settings → AI → Providers.",
  install: {
    command: {
      darwin: "curl -LsSf https://mistral.ai/vibe/install.sh | bash",
      linux: "curl -LsSf https://mistral.ai/vibe/install.sh | bash",
      // uv first: Vibe ships no Windows installer, its README installs it through uv.
      win32: "powershell -ExecutionPolicy ByPass -c 'irm https://astral.sh/uv/install.ps1 | iex; uv tool install mistral-vibe'",
    },
    docsUrl: "https://github.com/mistralai/mistral-vibe/releases",
    // On every platform, Settings can install the pinned build from mistral-vibe's releases: no Node.js, no uv.
    standalone: MISTRAL_VIBE_STANDALONE,
  },
  spawnArgs: () => [],
  credentialEnv: ["MISTRAL_API_KEY"],
  // The app signs in through the engine's own authenticate step: the child opens the browser itself and
  // holds the request until the person finishes there (see header).
  browserSignIn: {
    product: "Mistral",
    methodId: (methods) => (methods.some((method) => method.id === "browser-auth") ? "browser-auth" : null),
    signedIn: (env) => vibeSignedIn(env),
    credentialStamp: vibeCredentialStamp,
    get serverHint() {
      return `${productName()} cannot reach a browser on this server. Sign in from a machine that runs ${productName()}, or paste a Mistral API key under Settings → AI → Providers.`;
    },
    failure(stage, detail) {
      switch (stage) {
        case "start": return detail === "ENOENT"
          ? `Mistral Vibe isn't installed where ${productName()} runs. Install it on this card, then try again.`
          : "Mistral Vibe did not start a sign-in in time. Update the CLI on this card, then try again.";
        case "initialize": return "Mistral Vibe did not answer its sign-in handshake in time. Update the CLI on this card, then try again.";
        case "authenticate": return "The Mistral sign-in did not finish. It may have been cancelled in the browser; start it again to retry.";
        case "processEnded": return "The Mistral sign-in ended before finishing. Update the CLI on this card, then try again.";
        case "expired": return "The Mistral sign-in window expired. Start it again to retry.";
      }
    },
    async removeCredentials(env) {
      // Deleting the legacy cache does not sign out an OIDC profile.
      if (usesOidc(env)) throw new Error("Sign out in Mistral Vibe, then check again here.");
      await removeMistralVibeSignIn(env);
    },
    signedInByApiKey: (env) => nonEmpty(env.MISTRAL_API_KEY),
  },
  // Model is a session config option (see header); ids pass through unchanged.
  selectModel: { configId: "model" },
  // vibe-acp 3.1.2's `thinking` select is its reasoning effort for the chosen model.
  modelVariants: true,
  shareProcess: true,
  closeBeforeLiveLoad: true,
  resolveModels: resolveMistralVibeModels,
  resolveModelsOnCreate: false,
  withdrawnModels: ["mistral-medium-3.5", "mistral-medium"],
  fallbackModel(sessionConfig, catalogDefault) {
    const { values, current } = offeredModels(sessionConfig);
    if (catalogDefault && values.includes(catalogDefault)) return catalogDefault;
    return current ?? null;
  },

  // initialize advertises exactly one method: a browser sign-in the process opens itself, which the authenticate
  // request blocks on until the person finishes (see header). Already signed in, a turn skips it: no browser per turn.
  pickAuthMethod(methods, env, context) {
    // An unattended one-shot must never start an interactive OIDC login.
    if (context === "background" && usesOidc(env)) return null;
    return !vibeSignedIn(env) && methods.some((method) => method.id === "browser-auth") ? "browser-auth" : null;
  },
  authFailure: "continue",
  skipAuthenticateWhenAuthenticated: true,
  isAuthenticated: (env, config, _instanceId, allowEnv) => nonEmpty(env.MISTRAL_API_KEY) || (usesOidc(env)
    ? oidcStatus(env, config.cli, allowEnv)
    : vibeSignedIn(env)),

  // vibe-acp 3.1.2 opens every session in config.toml's `default_agent`: "accept-edits" unless set, which writes files
  // without a permission request; "auto-approve" also runs shell commands without one. Every level OMB offers for
  // Vibe maps to "ask" by exact id, not the generic ACP aliases: a custom Vibe agent named "default" can have any
  // policy. OMB answers the requests itself.
  async configureSession({ request, sessionId, sessionModes, config, turn }) {
    const modeId = "ask";
    // vibe-acp 3.1.2 answers session/set_mode for a mode it does not offer (`disabled_agents`) with success and keeps its own.
    // Full approves everything anyway, so there Vibe keeps its own agent and the turn goes on as it did before.
    if (sessionModes && !sessionModes.availableModes.some((mode) => mode.id === modeId)) {
      if (config.fullAuto || turn.approvalMode === "full") return;
      throw new Error(`Mistral Vibe does not offer its "ask" mode; enable the "ask" agent in Vibe's config.toml`);
    }
    try {
      await request("session/set_mode", { sessionId, modeId });
    } catch (error) {
      // Only a Vibe without session/set_mode keeps its own mode; any other rejection fails the turn before the prompt.
      if ((error as { code?: unknown }).code === -32601) return;
      throw new Error(`Mistral Vibe rejected mode "${modeId}" via session/set_mode: ${(error as Error).message}`);
    }
  },

  // House convention for ACP harnesses: the persona rides in the prompt text.
  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
};

export const MistralVibeAgentDriver = createAcpDriver(mistralVibeSupport);
