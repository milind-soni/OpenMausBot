// Grok Build: the official `@cursor/sdk` agent, run in an engine process of its own (bridge.ts) that speaks ACP, so
// OpenMausBot's ACP runtime drives it like its other engines. The sign-in is the SDK's own login, kept per instance.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { ModelCatalog, ProviderDriver, ProviderInstance, ProviderSnapshot, SendTurnInput } from "../../contracts.ts";
import { parseToolScope, type ToolScope } from "../../../shared/tool-scope.ts";
import { renameWithRetry } from "../../atomic.ts";
import { DATA_DIR } from "../../config.ts";
import { duckdbDirectory } from "../../data/engine.ts";
import { resolveProxy } from "../../proxy-paths.ts";
import { currentEngineCatalog } from "../../model-manifest/manifest.ts";
import { DeviceAuthController, type DeviceSignIn } from "../device-auth.ts";
import { createAcpDriver, type AcpConfig, type AcpSupport } from "../acp/core.ts";
import { acpVariantOption } from "../acp/config-options.ts";
import { AcpReportedFailure } from "../acp/failure-words.ts";
import { catalogFromModels, GrokBuildAccountError, readGrokBuildModels, refusesPlan } from "./account.ts";
import { isCorruptCheckpointError } from "./agent-store.ts";
import { rmSyncWithRetry } from "./fs-retry.ts";
import { paidPlanMessage, PlanVerdicts } from "./plan.ts";
import { createGrokBuildSubagentObserver } from "./subagents.ts";
import { credentialPath, ensurePrivateDirectory, grokBuildDirectory, GrokBuildCredentials, pendingCredentialPath, readCredentialFile } from "./credentials.ts";

export const GROK_BUILD_DRIVER = "grokBuild";
const DISPLAY_NAME = "Grok Build";
const BRIDGE = resolveProxy("drivers/grok-build/bridge");
const LOGIN_NOTE = "Grok Build is not signed in. Choose Sign in to Grok Build in engine setup, or set CURSOR_API_KEY for it.";
const SETTINGS_BASE = ["team", "mdm"] as const;

/** Every live instance's sign-in, by instance id: the ACP hooks name the instance, never its environment. */
const credentialsByInstance = new Map<string, GrokBuildCredentials>();

const plans = new PlanVerdicts();

/** A turn or request the account's plan refused: what a `session/*` error from the engine process, or an account read, says. */
export function planRefusal(error: unknown): boolean {
  if (error instanceof GrokBuildAccountError) return error.planRequired;
  const data = (error as { data?: { code?: unknown } } | null)?.data;
  return refusesPlan(data?.code, error instanceof Error ? error.message : undefined);
}

function credentials(instanceId: string): GrokBuildCredentials | undefined {
  return credentialsByInstance.get(instanceId);
}

/** Tests run the bridge on a fake SDK module; nothing outside the test runner can name one. */
function testSdkModule(): string | undefined {
  return process.env.VITEST ? process.env.OMB_GROK_BUILD_TEST_SDK : undefined;
}

/** Where the SDK is: the native module folder outside the app archive when there is one, else this server's own modules. */
function sdkArgs(): string[] {
  const fake = testSdkModule();
  if (fake) return ["--sdk-module", fake];
  const directory = duckdbDirectory();
  return directory ? ["--sdk-dir", directory] : [];
}

/** The SDK's installed version, read without loading it; null when this install has no SDK. */
export function grokBuildSdkVersion(): string | null {
  if (testSdkModule()) return "test";
  try {
    const directory = duckdbDirectory();
    const from = createRequire(directory ? join(directory, "node_modules", "openmausbot-grok-build-anchor.js") : import.meta.url);
    const entry = from.resolve("@cursor/sdk");
    for (let folder = dirname(entry); folder !== dirname(folder); folder = dirname(folder)) {
      const manifest = join(folder, "package.json");
      if (!existsSync(manifest)) continue;
      const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown; version?: unknown };
      if (parsed.name === "@cursor/sdk") return typeof parsed.version === "string" ? parsed.version : null;
    }
    return null;
  } catch {
    return null;
  }
}

/** How a turn's approval level runs: Full access without the SDK's sandbox or reviewer; any other level with its reviewer,
 * and its filesystem sandbox where the SDK has one (none on Windows). The SDK raises no approval requests. */
export function grokBuildPolicy(fullAuto: boolean, platform: NodeJS.Platform = process.platform): { sandbox: boolean; autoReview: boolean } {
  return fullAuto ? { sandbox: false, autoReview: false } : { sandbox: platform !== "win32", autoReview: true };
}

/** The Cursor settings layers a turn loads: the account's team and admin policy always; the person's own MCP servers,
 * rules and plugins only when the bot takes the person's own MCP setup; the project's only at Full access. A tool
 * selection loads none of the person's or the project's, so only the selected servers are there. */
export function grokBuildSettings(turn: Pick<SendTurnInput, "mcpFromUserConfig" | "toolScope">, fullAuto: boolean): string[] {
  const own = turn.toolScope === undefined;
  return [...SETTINGS_BASE, ...(own && turn.mcpFromUserConfig ? ["user", "plugins"] : []), ...(own && fullAuto ? ["project"] : [])];
}

export function grokBuildSpawnArgs(config: AcpConfig, turn: SendTurnInput, catalog: ModelCatalog): string[] {
  const policy = grokBuildPolicy(config.fullAuto);
  return [
    "--sandbox", policy.sandbox ? "on" : "off",
    "--auto-review", policy.autoReview ? "on" : "off",
    "--settings", grokBuildSettings(turn, config.fullAuto).join(","),
    "--model", turn.model || catalog.default,
  ];
}

/** The SDK's own tool options for a selection. `disallowedTools` removes the built-in tools the selection names;
 * `tools` lists what stays once a selection narrows built-ins at all, with the `mcp` group for the servers this turn
 * mounts, which the harness gates itself. The SDK rejects a name it does not know (Cursor SDK 1.7.0), so a wrong name
 * stops the turn instead of passing. */
export function grokBuildToolOptions(scope: unknown, hasMcp: boolean): { tools?: string[]; disallowedTools?: string[] } {
  const parsed = parseToolScope(scope);
  if (!parsed.ok) throw new Error(parsed.error);
  const selected: ToolScope | undefined = parsed.scope;
  if (selected === undefined) return {};
  const native = (selector: string) => selector.startsWith("native:") ? selector.slice("native:".length) : undefined;
  const named = (selectors: readonly string[]) => selectors.map(native).filter((name): name is string => name !== undefined && name !== "*");
  const deniesEvery = selected.deny?.includes("native:*") === true;
  const narrows = deniesEvery || (selected.allow !== undefined && !selected.allow.includes("native:*"));
  const disallowedTools = named(selected.deny ?? []);
  return {
    ...(narrows ? { tools: [...(deniesEvery ? [] : named(selected.allow ?? [])), ...(hasMcp ? ["mcp"] : [])] } : {}),
    ...(disallowedTools.length ? { disallowedTools } : {}),
  };
}

function loginFailure(output: string): string {
  if (/creating an SDK API key failed/i.test(output)) {
    return "Grok Build signed you in but could not create a key for OpenMausBot. Your team's settings may not allow API keys: ask a team admin, or set CURSOR_API_KEY for this engine.";
  }
  if (/timed out|Login failed/i.test(output)) return "Grok Build sign-in did not finish in time. Start sign-in again.";
  if (/Cannot find (module|package)/i.test(output)) return "Grok Build's engine files are missing from this install. Reinstall OpenMausBot, then try again.";
  return "Grok Build sign-in did not finish. Check this server's connection, then try again.";
}

/** The SDK's login, run as `bridge.js login`: it prints the one link that finishes it and writes the minted key to the
 * instance's pending file, which becomes the sign-in only once the login command has finished. */
function deviceSignIn(): DeviceSignIn {
  return {
    provider: "grokBuild",
    product: DISPLAY_NAME,
    account: DISPLAY_NAME,
    homeEnv: "OMB_GROK_BUILD_DIR",
    homeDir: ".grok-build",
    loginArgs: [BRIDGE, "login", ...sdkArgs()],
    env: { ELECTRON_RUN_AS_NODE: "1" },
    install: "Reinstall OpenMausBot, then try again.",
    failure: loginFailure,
    signedIn: (env) => {
      const directory = env.OMB_GROK_BUILD_DIR;
      if (!directory) return false;
      const pending = pendingCredentialPath(directory);
      const read = readCredentialFile(pending);
      if (!read || read === "unknown") return false;
      renameWithRetry(pending, credentialPath(directory));
      return true;
    },
    signInState: (env) => env.OMB_GROK_BUILD_DIR ? new GrokBuildCredentials(env.OMB_GROK_BUILD_DIR, () => ({})).signInState() : "unknown",
    removeCredentials: (env) => {
      if (env.OMB_GROK_BUILD_DIR) new GrokBuildCredentials(env.OMB_GROK_BUILD_DIR, () => ({})).clear();
    },
  };
}

export const GROK_BUILD_SUPPORT: AcpSupport = {
  driverKind: GROK_BUILD_DRIVER,
  displayName: DISPLAY_NAME,
  get models() { return currentEngineCatalog("grokBuild"); },
  // A name for Settings only: the engine process is always this app's own runtime (resolveCommand).
  defaultCli: "grok-build",
  nativeSource: "grokBuild.acp",
  images: true,
  loginNote: LOGIN_NOTE,
  install: { docsUrl: "https://cursor.com/docs/api/sdk/typescript" },
  ownMcpOverHttp: "advertised",
  shareProcess: true,
  turnObserver: createGrokBuildSubagentObserver(),
  coldStartCost: "expensive",
  steer: {
    kind: "prompt",
    capability: "grokBuild.steer",
    folded: (reply) => (reply as { _meta?: { grokBuild?: { steered?: unknown } } } | null)?._meta?.grokBuild?.steered === true,
  },
  resolveCommand: async (env) => ({ command: process.execPath, args: [BRIDGE, ...sdkArgs()], env: { ...env, ELECTRON_RUN_AS_NODE: "1" } }),
  spawnArgs: (config, turn) => grokBuildSpawnArgs(config, turn, GROK_BUILD_SUPPORT.models),
  spawnContractArgs: (config, turn) => grokBuildSpawnArgs(config, { ...turn, model: undefined, variant: undefined }, GROK_BUILD_SUPPORT.models),
  modelVariants: true,
  selectModel: { configId: "model", allowLegacy: true },
  restoreModelCatalog: (saved) => {
    const manifest = currentEngineCatalog("grokBuild");
    const options = saved.options.map((option) => {
      const contextWindow = manifest.options.find((model) => model.id === option.id)?.contextWindow;
      return contextWindow && !option.contextWindow ? { ...option, contextWindow } : option;
    });
    return { ...saved, options };
  },
  normalizeSessionSelection: (turn, offered, catalog) => {
    if (turn.variant !== undefined || !turn.effort || !turn.model || !offered.includes(turn.model)) return turn;
    const model = catalog.options.find((entry) => entry.id === turn.model);
    return !model?.variantsUnconfirmed && model?.variants?.some((variant) => variant.id === turn.effort)
      ? { ...turn, variant: turn.effort } : turn;
  },
  transformEnv: (env) => {
    for (const name of ["GROK_BUILD_API_KEY", "CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"]) delete env[name];
  },
  resolveModels: async (_env, _config, instanceId) => {
    const current = credentials(instanceId)?.current();
    if (!current) throw new Error(LOGIN_NOTE);
    try {
      const models = await readGrokBuildModels(current.apiKey);
      plans.note(instanceId, current.apiKey, "paid");
      return catalogFromModels(models, currentEngineCatalog("grokBuild"));
    } catch (error) {
      if (error instanceof GrokBuildAccountError && (error.planRequired || error.signedOut)) plans.note(instanceId, current.apiKey, error.planRequired ? "required" : "rejected");
      throw error;
    }
  },
  classifyError: (error) => {
    if (planRefusal(error)) {
      // The next status read asks the account again, so every view of this engine says so too.
      plans.forget();
      return "inactive_subscription";
    }
    const kind = (error as { data?: { grokBuild?: unknown } } | null)?.data?.grokBuild;
    if (kind === "auth" || (error instanceof GrokBuildAccountError && error.signedOut)) return "invalid_credentials";
    if (kind === "rate_limit") return "quota_or_region_restriction";
    if (kind === "network") return "upstream_outage";
    return undefined;
  },
  describeAccountError: (code) => code === "invalid_credentials"
    ? "Grok Build refused this sign-in. Sign in to Grok Build again in engine setup."
    : code === "inactive_subscription" ? paidPlanMessage("login") : undefined,
  accountErrorText: (code) => code === "inactive_subscription" ? { key: "chat.notice.grokBuildPaidPlan" } : undefined,
  reportedFailure: (error) => {
    const kind = (error as { data?: { grokBuild?: unknown } } | null)?.data?.grokBuild;
    if (kind !== "corrupt_checkpoint" && !isCorruptCheckpointError(error)) return undefined;
    return Object.assign(
      new AcpReportedFailure({
        message: "Grok Build's saved session checkpoint could not be read, so this conversation could not continue in that session. Send your message again to continue in a new session.",
      }, false),
      { acpSessionBroken: true, acpSessionFailure: true },
    );
  },
  pickAuthMethod: (methods) => methods.some((method) => method.id === "openmausbot-key") ? "openmausbot-key" : null,
  authMeta: (_env, instanceId) => {
    const apiKey = instanceId ? credentials(instanceId)?.current()?.apiKey : undefined;
    return apiKey ? { apiKey } : undefined;
  },
  authFailure: "fail",
  requireAuthenticationBeforeSpawn: true,
  // Security: the SDK raises no approval requests, so nothing could ask the person before it controls their own computer.
  localComputerFullAccessOnly: true,
  isAuthenticated: (_env, _config, instanceId) => Boolean(credentials(instanceId)?.current()),
  snapshot: async (_env, _config, instanceId): Promise<ProviderSnapshot> => {
    const version = grokBuildSdkVersion();
    if (!version) return { state: "unavailable", reason: "Grok Build's engine files are missing from this install. Reinstall OpenMausBot." };
    const current = credentials(instanceId)?.current();
    if (!current) return { state: "available", version, billing: "subscription", authenticated: false };
    const { verdict, email } = await plans.check(instanceId, current.apiKey);
    const known = current.email ?? email;
    const account = { method: current.method, ...(known ? { email: known } : {}) };
    if (verdict === "required") {
      return {
        state: "available", version, billing: "subscription", authenticated: false, account,
        paidPlanRequired: current.method, authenticationUnavailableReason: paidPlanMessage(current.method),
      };
    }
    return { state: "available", version, billing: "subscription", authenticated: verdict !== "rejected", account };
  },
  async configureSession({ request, sessionId, turn, configOptions, applied }) {
    if (turn.variant !== undefined || !applied) return;
    const value = turn.effort;
    if (!value) return;
    const option = acpVariantOption({ configOptions });
    if (!option?.options.some(({ id }) => id === value) || applied.holds(option.configId, value, option.currentValue)) return;
    const reply = await request("session/set_config_option", { sessionId, configId: option.configId, value });
    if (acpVariantOption(reply)?.currentValue !== value) throw new Error("Grok Build did not apply the requested variant");
    applied.accepted(option.configId, value);
  },
  toolScopeSessionParams: (turn, _init, hasMcp) => {
    const options = grokBuildToolOptions(turn.toolScope, hasMcp);
    return Object.keys(options).length ? { _meta: { grokBuild: options } } : {};
  },
};

const acpDriver = createAcpDriver(GROK_BUILD_SUPPORT);

export const GrokBuildDriver: ProviderDriver<AcpConfig> = {
  ...acpDriver,
  metadata: { ...acpDriver.metadata, displayName: DISPLAY_NAME },
  async create(input): Promise<ProviderInstance> {
    const directory = grokBuildDirectory(input.instanceId, DATA_DIR);
    const store = new GrokBuildCredentials(directory, () => ({ ...process.env, ...input.environment }));
    credentialsByInstance.set(input.instanceId, store);
    const base = await acpDriver.create({ ...input, config: { ...input.config, cli: process.execPath } });
    const signIn = new DeviceAuthController(deviceSignIn(), {
      cli: process.execPath,
      environment: () => {
        ensurePrivateDirectory(directory);
        const env: Record<string, string | undefined> = { ...process.env, ...input.environment, OMB_GROK_BUILD_DIR: directory };
        for (const name of ["GROK_BUILD_API_KEY", "CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"]) delete env[name];
        return env;
      },
      onAuthenticated: async () => { await base.refreshModels?.(); },
    });
    const dropPending = () => rmSyncWithRetry(pendingCredentialPath(directory));
    return {
      ...base,
      get models() { return base.models; },
      get modelsUnconfirmed() { return base.modelsUnconfirmed; },
      get modelsUnreadable() { return base.modelsUnreadable; },
      get startupModelRefresh() { return base.startupModelRefresh; },
      startAuthentication: async () => {
        dropPending();
        return signIn.start();
      },
      // Signed in to an account whose plan cannot run MausBot: the sign-in ends saying so, not "connected".
      getAuthentication: async (flowId) => {
        const status = await signIn.get(flowId);
        if (status.phase !== "succeeded") return status;
        const current = store.current();
        if (!current || (await plans.check(input.instanceId, current.apiKey)).verdict !== "required") return status;
        return { ...status, phase: "failed", reason: "plan_required", message: paidPlanMessage(current.method) };
      },
      cancelAuthentication: async () => {
        try { await signIn.cancel(); } finally { dropPending(); }
      },
      signOut: async () => {
        await signIn.signOut();
        plans.forget(input.instanceId);
        await base.adapter.stopAll();
        await base.refreshModels?.().catch(() => {});
      },
      dispose: async () => {
        await signIn.dispose().catch(() => {});
        if (credentialsByInstance.get(input.instanceId) === store) credentialsByInstance.delete(input.instanceId);
        await base.dispose();
      },
    };
  },
};
