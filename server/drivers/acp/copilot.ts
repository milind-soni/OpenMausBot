// GitHub Copilot CLI over ACP (`copilot --acp --stdio`), billed to the signed-in Copilot plan.
// Copilot CLI 1.0.103 advertises its models as the `model` config option, each with `_meta.copilotUsage`
// (the premium-request multiplier), and per-model effort as `reasoning_effort`; session/set_config_option
// validates and confirms both. CLI 1.0.105 leaves that option's currentValue unset once the session is on
// Auto (the stored id stays `auto`; the picker may show Copilot Fusion and an autoTier instead). Its own
// `allow_all` option stays at its `off` default: the ACP broker answers every permission request.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { ModelCatalog, ProviderErrorCode } from "../../contracts.ts";
import type { DeviceSignIn } from "../device-auth.ts";
import { createAcpDriver, type AccountErrorCode, type AcpConfig, type AcpSupport } from "./core.ts";
import { AcpDiscoveryRpcError, discoverAcpModels, DISCOVERY_CLIENT_NAME, type AcpDiscoveryOptions } from "./custom-model-catalog.ts";
import { offeredModels } from "./config-options.ts";
import { writeFileAtomic, writeFileAtomicIfChanged } from "../../atomic.ts";

const AUTO = "auto";
const MODELS: ModelCatalog = { default: AUTO, options: [{ id: AUTO, label: "Auto" }] };
const SPAWN_ARGS = ["--acp", "--stdio"];
const SIGN_IN = "copilot login";
const LOGIN_NOTE = `GitHub Copilot is not signed in. Run ${SIGN_IN} in a terminal, then check again.`;
const SERVER_LOGIN_NOTE = "GitHub Copilot is not signed in. Choose Sign in to GitHub in Settings → AI → Providers, on GitHub Copilot.";
const DRIVER_KIND = "copilotAgent";
/** Precedence order Copilot CLI reads its token from (`copilot login --help`, 1.0.103); each beats the stored login. */
const TOKEN_ENV = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"] as const;
const SIGNED_IN_FOR_MS = 5 * 60_000;
const SIGNED_OUT_FOR_MS = 60_000;
/** A probe that failed without the agent's word on the login (timeout, crash, wrong binary) proves nothing. */
const UNPROVEN_FOR_MS = 15_000;
/** A `copilot` on PATH that never speaks ACP (VS Code's shim) would otherwise block the sign-in check for the
 * probe's request timeouts. */
const SIGN_IN_WAIT_MS = 3_000;
/** After a login nothing older can stand in for the answer. */
const CONFIRM_WAIT_MS = 25_000;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** "Claude Haiku 4.5 · 0.33x": the multiplier is what a prompt costs in premium requests. */
export function copilotModelLabel(model: { id: string; label: string }, sessionNew: unknown): string {
  const configOptions = record(sessionNew)?.configOptions;
  const option = Array.isArray(configOptions)
    ? configOptions.map(record).find((entry) => entry?.type === "select" && (entry.id === "model" || entry.category === "model"))
    : undefined;
  const values = Array.isArray(option?.options) ? option.options.map(record) : [];
  const usage = record(values.find((value) => value?.value === model.id)?._meta)?.copilotUsage;
  return typeof usage === "string" && /^\d+(?:\.\d+)?x$/.test(usage) ? `${model.label} · ${usage}` : model.label;
}

/** The folder that holds the CLI's account and session state. */
export function copilotHome(env: Record<string, string | undefined>): string {
  return env.COPILOT_HOME || join((process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir(), ".copilot");
}

/** A workspace.yaml scalar: plain as Copilot CLI 1.0.105 writes it, or quoted. */
function yamlScalar(value: string): string {
  const quoted = /^(["'])(.*)\1$/.exec(value);
  if (!quoted) return value;
  return quoted[1] === "'" ? quoted[2].replaceAll("''", "'") : quoted[2].replace(/\\(["\\])/g, "$1");
}

/** The CLI may record the cwd resolved (a symlinked temp dir, a long name for an 8.3 one) or, on Windows, in
 * another case; both sides are compared in every form they resolve to. */
async function sameFolder(recorded: string, cwd: string): Promise<boolean> {
  const forms = async (path: string) => {
    const all = [resolve(path)];
    try { all.push(await realpath(path)); } catch {}
    return all.map((form) => (process.platform === "win32" ? form.toLowerCase() : form));
  };
  const ours = new Set(await forms(cwd));
  return (await forms(recorded)).some((form) => ours.has(form));
}

/** Copilot CLI 1.0.103 keeps every ACP session, even an empty one closed with session/close, under
 * `<COPILOT_HOME>/session-state/<id>`, where it would sit in the person's `copilot --resume` list. Only a
 * folder whose workspace.yaml names this discovery's own temporary cwd and client is removed. */
export async function forgetCopilotDiscoverySession({ sessionId, cwd, env }: { sessionId: string; cwd: string; env: Record<string, string | undefined> }): Promise<void> {
  if (!/^[\w-]{1,128}$/.test(sessionId)) return;
  const folder = join(copilotHome(env), "session-state", sessionId);
  let workspace: string;
  try { workspace = await readFile(join(folder, "workspace.yaml"), "utf8"); } catch { return; }
  const field = (name: string) => {
    const value = new RegExp(`^${name}:[ \\t]*(.*?)[ \\t]*$`, "m").exec(workspace)?.[1];
    return value === undefined ? undefined : yamlScalar(value);
  };
  const recorded = field("cwd");
  if (!recorded || field("client_name") !== DISCOVERY_CLIENT_NAME || !(await sameFolder(recorded, cwd))) return;
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Copilot CLI gets to exit on its own, releasing its session folder, before forgetSession removes that folder.
const DISCOVERY: AcpDiscoveryOptions = {
  engine: DRIVER_KIND, default: AUTO, label: copilotModelLabel, exitGraceMs: 2_000, forgetSession: forgetCopilotDiscoverySession,
};

/** The home holds the CLI's stored login, GH_HOST picks the GitHub it signs in to, and a token in the
 * environment outranks both; only its digest is kept. */
const signInKey = (env: Record<string, string | undefined>, cli: string) => {
  const tokens = createHash("sha256").update(TOKEN_ENV.map((name) => env[name]?.trim() ?? "").join("\0")).digest("hex");
  return [cli, copilotHome(env), env.GH_HOST ?? "", tokens].join("\0");
};
const signIns = new Map<string, { signedIn: Promise<boolean>; until: number }>();
const lastSignIns = new Map<string, boolean>();

/** A login changes the answer for every key of its home, whatever host or token each was asked with. */
function forgetSignIns(home: string): void {
  for (const answers of [signIns, lastSignIns]) for (const key of answers.keys()) if (key.split("\0")[1] === home) answers.delete(key);
}

interface SignInAnswer { signedIn: boolean; forMs: number }

/** Shares one probe between concurrent callers, then keeps its answer for as long as it holds. */
function rememberSignIn(key: string, answer: Promise<SignInAnswer>): Promise<boolean> {
  const signedIn = answer.then((value) => value.signedIn);
  signIns.set(key, { signedIn, until: Number.POSITIVE_INFINITY });
  void answer.then(({ signedIn: value, forMs }) => {
    lastSignIns.set(key, value);
    if (signIns.get(key)?.signedIn === signedIn) signIns.set(key, { signedIn, until: Date.now() + forMs });
  });
  return signedIn;
}

/** Only the refusal a turn would also report as a missing login proves one. Any other failure leaves the
 * engine offered, so the turn reports the real error, but is asked again soon. */
const signedInAfter = (discovery: Promise<unknown>): Promise<SignInAnswer> => discovery.then(
  () => ({ signedIn: true, forMs: SIGNED_IN_FOR_MS }),
  (error) => error instanceof AcpDiscoveryRpcError
    && classifyCopilotError({ code: error.code, message: error.rpcMessage }) === "invalid_credentials"
    ? { signedIn: false, forMs: SIGNED_OUT_FOR_MS }
    : { signedIn: true, forMs: UNPROVEN_FOR_MS });

/** A refresh also answers the sign-in question, so the snapshot after it starts nothing. */
export function resolveCopilotModels(env: Record<string, string | undefined>, config: Pick<AcpConfig, "cli">): Promise<ModelCatalog> {
  const catalog = discoverAcpModels(env, config.cli, SPAWN_ARGS, DISCOVERY);
  void rememberSignIn(signInKey(env, config.cli), signedInAfter(catalog));
  return catalog;
}

/** The login sits in the OS credential store or in a token, either of which may have expired, and only the
 * CLI checks them, so an empty session/new (no prompt, no premium request) answers. */
export function copilotSignedIn(
  env: Record<string, string | undefined>, config: Pick<AcpConfig, "cli">, waitMs = SIGN_IN_WAIT_MS,
): Promise<boolean> {
  const key = signInKey(env, config.cli);
  const cached = signIns.get(key);
  const probe = cached && cached.until > Date.now() ? cached.signedIn
    : rememberSignIn(key, signedInAfter(discoverAcpModels(env, config.cli, SPAWN_ARGS, { ...DISCOVERY, variants: false })));
  return new Promise((done) => {
    const timer = setTimeout(() => done(lastSignIns.get(key) ?? true), waitMs);
    void probe.then((signedIn) => { clearTimeout(timer); done(signedIn); });
  });
}

/** Sets `key` in one of the CLI's JSON files, keeping what else it holds and the comment lines the CLI heads it with. A file
 * that does not read as settings is left as it is. */
function setInCopilotFile(home: string, name: string, key: string, value: (held: unknown) => unknown): void {
  const path = join(home, name);
  let text = "";
  try { text = readFileSync(path, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const comments = /^(?:[ \t]*(?:\/\/[^\n]*)?\r?\n)*/.exec(text)![0];
  const body = text.slice(comments.length);
  const held = body.trim() ? record(JSON.parse(body)) : {};
  if (!held) throw new Error(`${name} holds no settings`);
  const next = value(held[key]);
  if (held[key] === next) return;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileAtomic(path, `${comments}${JSON.stringify({ ...held, [key]: next }, null, 2)}\n`, { mode: 0o600 });
}

/** A server has no system keychain, and without one Copilot CLI (1.0.103 to 1.0.129) drops a finished login unless
 * settings.json allows its own file, `config.json`, readable by this account only. The first start adds `firstLaunchAt`
 * to config.json by renaming a new file over it, and 1.0.103 and 1.0.106 exit when they cannot: a bot box binds that file
 * (sign-in-masks.ts), so the field is there before any box is. */
function prepareCopilotLogin(env: Record<string, string | undefined>): void {
  const home = copilotHome(env);
  try {
    setInCopilotFile(home, "settings.json", "storeTokenPlaintext", () => true);
    setInCopilotFile(home, "config.json", "firstLaunchAt", (held) => held ?? new Date().toISOString());
  } catch {
    throw new Error("GitHub Copilot's settings on this server could not be read or changed, so sign-in did not start. Fix or remove settings.json and config.json in the .copilot folder, then try again.");
  }
}

function copilotLoginFailure(output: string): string {
  if (/expired|timed out/i.test(output)) return "The GitHub sign-in code expired. Start sign-in again for a new code.";
  if (/denied|cancel/i.test(output)) return "GitHub sign-in was declined in the browser. Start sign-in again to try once more.";
  if (/token was not saved/i.test(output)) return "GitHub accepted the sign-in, but this server could not save it. Check that the .copilot folder is writable, then try again.";
  return "GitHub Copilot sign-in did not finish. Check the connection, then try again.";
}

/** `copilot login`, GitHub's device-code login. */
export const COPILOT_DEVICE_SIGN_IN: DeviceSignIn = {
  provider: "copilot",
  product: "GitHub Copilot",
  account: "GitHub",
  homeEnv: "COPILOT_HOME",
  homeDir: ".copilot",
  loginArgs: ["login"],
  install: "Install it from Settings when this server has npm, or with npm install -g @github/copilot, then try again.",
  failure: copilotLoginFailure,
  prepare: prepareCopilotLogin,
  signedIn: (env, cli) => {
    forgetSignIns(copilotHome(env));
    return copilotSignedIn(env, { cli }, CONFIRM_WAIT_MS);
  },
};

/** Settings signs in for a person on a Linux server. A computer with the app, or one of another system, has a keychain
 * and a terminal for `copilot login`. */
const signsInFromSettings = () => process.platform === "linux" && process.env.OMB_DESKTOP_PARENT !== "1";

const QUALIFIER = "(?:github |copilot |oauth |access )";
/** Whole login phrases: a bare "token" or "auth" would also match "max tokens exceeded" or "author". A missing
 * credential needs the GitHub/Copilot qualifier, as an MCP server's own key can be missing too. */
const LOGIN_REFUSAL = new RegExp([
  String.raw`auth(?:entication|orization)? (?:is )?required`,
  "unauthenticated",
  "unauthorized",
  "authentication failed",
  String.raw`not (?:logged|signed) ?in`,
  String.raw`(?:log|sign) ?in (?:is )?required`,
  String.raw`(?:run|use) .?copilot login`,
  String.raw`(?:invalid|expired|revoked) ${QUALIFIER}?(?:token|credentials?)`,
  String.raw`(?:no|missing) ${QUALIFIER}(?:token|credentials?)`,
  String.raw`(?:token|credentials?) (?:has |have )?expired`,
  String.raw`(?:token|credentials?) (?:is |are )?(?:invalid|revoked)`,
  "bad credentials",
].map((phrase) => String.raw`\b${phrase}\b`).join("|"));
/** A refusal about an MCP server's credentials is that server's, not the Copilot login's. */
const MCP_SERVER = /\bmcp\b/;

/** -32000 is ACP's `auth_required`, but some agents reuse it for other failures; the text must agree. */
export function classifyCopilotError(error: unknown): ProviderErrorCode | undefined {
  const value = record(error);
  const text = `${typeof value?.message === "string" ? value.message : ""}`.toLowerCase();
  return value?.code === -32000 && LOGIN_REFUSAL.test(text) && !MCP_SERVER.test(text) ? "invalid_credentials" : undefined;
}

export function describeCopilotAccountError(code: AccountErrorCode): string {
  return code === "invalid_credentials" ? (signsInFromSettings() ? SERVER_LOGIN_NOTE : LOGIN_NOTE)
    : "GitHub Copilot refused this request for the signed-in account. Check its Copilot plan and premium request allowance, then try again.";
}

/** Names compare case-insensitively because Windows environments do. */
function deleteEnv(env: Record<string, string | undefined>, name: string): void {
  for (const key of Object.keys(env)) if (key.toUpperCase() === name) delete env[key];
}

const SUPPORT: AcpSupport = {
  driverKind: DRIVER_KIND,
  displayName: "GitHub Copilot",
  models: MODELS,
  defaultCli: "copilot",
  nativeSource: "copilot.acp",
  images: true,
  loginNote: LOGIN_NOTE,
  install: {
    command: { darwin: "npm install -g @github/copilot", linux: "npm install -g @github/copilot", win32: "npm install -g @github/copilot" },
    needsNode: true,
    docsUrl: "https://docs.github.com/en/copilot/reference/acp-server",
    signInCommand: SIGN_IN,
  },
  spawnArgs: () => SPAWN_ARGS,
  transformEnv(env, _config, _instanceId, instanceEnvironment) {
    // COPILOT_ALLOW_ALL would approve every tool without asking the broker.
    deleteEnv(env, "COPILOT_ALLOW_ALL");
    // A general GitHub token on the server would outrank the Copilot login; only one set on this engine counts.
    const own = new Set(Object.keys(instanceEnvironment).map((key) => key.toUpperCase()));
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN"]) if (!own.has(name)) deleteEnv(env, name);
  },
  resolveModels: (env, config) => resolveCopilotModels(env, config),
  // Every fleet has this instance, and any `copilot` on PATH (VS Code's shim included) would otherwise be started
  // at launch: the catalog comes from the startup cache and refreshes when the engine is picked.
  resolveModelsOnCreate: false,
  selectModel: { configId: "model", unsetIds: [AUTO] },
  modelVariants: true,
  fallbackModel: (sessionConfig, catalogDefault) => {
    const offered = offeredModels(sessionConfig, "model");
    if (offered.includes(catalogDefault)) return catalogDefault;
    return offered.includes(AUTO) ? AUTO : null;
  },
  restartOnMcpChange: true,
  mcpServersFromLaunch: true,
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: (env, config) => copilotSignedIn(env, config),
  classifyError: classifyCopilotError,
  describeAccountError: describeCopilotAccountError,
  accountErrorText: code => code === "invalid_credentials" ? undefined : { key: "chat.notice.copilotAccountRefused" },
  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
};

// Copilot refuses every function in the reserved `browser` and `computer` namespaces with an HTTP 400 on each turn,
// and names an MCP server's namespace after its config key: only those two keys get a prefix, so other servers keep theirs.
const COPILOT_RESERVED_SERVER_NAMES: ReadonlySet<string> = new Set(["browser", "computer"]);

/** The config key Copilot gets for each server, in order: a reserved name becomes `maus_<name>` (numbered if taken). */
export function copilotServerNames(names: readonly string[]): string[] {
  const taken = new Set(names);
  return names.map((name) => {
    if (!COPILOT_RESERVED_SERVER_NAMES.has(name.toLowerCase())) return name;
    let key = `maus_${name}`;
    for (let n = 2; taken.has(key); n++) key = `maus_${name}_${n}`;
    taken.add(key);
    return key;
  });
}

export const CopilotAgentDriver = {
  ...createAcpDriver(SUPPORT),
  /** Creates an instance with thread-isolated launcher config files, removed when the instance is disposed. */
  async create(input: Parameters<ReturnType<typeof createAcpDriver>["create"]>[0]) {
    // Copilot CLI 1.0.105 rejects stdio servers from ACP clients; --additional-mcp-config accepts them from its launcher.
    const directory = await mkdtemp(join(tmpdir(), "omb-copilot-mcp-"));
    const cleanup = () => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    try {
      const instance = await createAcpDriver({
        ...SUPPORT,
        ...(signsInFromSettings() ? { deviceSignIn: COPILOT_DEVICE_SIGN_IN, loginNote: SERVER_LOGIN_NOTE } : {}),
        applyTurnEnv(env, { threadId, mcpServers }) {
          const path = join(directory, `${createHash("sha256").update(threadId).digest("hex")}.json`);
          const names = copilotServerNames(mcpServers.map((server) => server.name));
          const servers = Object.fromEntries(mcpServers.map((server, index) => [names[index], "command" in server
            ? { type: "local", command: server.command, args: server.args,
              env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])), tools: ["*"] }
            : { type: server.type, url: server.url,
              headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])), tools: ["*"] }]));
          writeFileAtomicIfChanged(path, JSON.stringify({ mcpServers: servers }), { mode: 0o600, durable: false });
          env.OMB_COPILOT_MCP_CONFIG = path;
        },
        resolveCommand(env, config) {
          const path = env.OMB_COPILOT_MCP_CONFIG;
          if (!path) throw new Error("GitHub Copilot's tool configuration was not prepared.");
          return Promise.resolve({ command: config.cli, args: ["--additional-mcp-config", `@${path}`] });
        },
      }).create(input);
      const dispose = instance.dispose;
      instance.dispose = async () => {
        try { await dispose(); } finally { await cleanup(); }
      };
      return instance;
    } catch (error) {
      await cleanup();
      throw error;
    }
  },
};
