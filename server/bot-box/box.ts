// The bot box runtime: one per server. Decides once at boot whether turns are boxed (detect.ts), opens the two gates the
// boxes reach through unix sockets (egress-gate.ts, harness-gate.ts), and wraps each bot spawn (server/procs.ts spawnCli
// with owner "bot") in bubblewrap by the plan (plan.ts). Nothing here changes a spawn when the box is off: the command,
// its arguments and its environment go through untouched, so every host that is not a Cloud home behaves as before.
// Security: with OMB_BOT_BOX=required a box that could not start refuses each spawn it would have wrapped (wrap throws
// BoxRequiredError), so a bot never runs unconfined on a server that asked for the box.
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

import { writeFileAtomic } from "../atomic.ts";
import { engineInstallRoots } from "../engine-roots.ts";
import { homeProgramDirs, resetPathCache } from "../env-path.ts";
import { SERVER_ROOT, resolveProxy } from "../proxy-paths.ts";
import { bridgedCommand, usesNodeBridge, type BridgeTools } from "./bridge.ts";
import { GITHUB_GRANT, boxGithubGit } from "../github/git-access.ts";
import { brokerRewrite } from "./broker-env.ts";
import { openCredentialBroker, type BrokerGrant, type CredentialBroker } from "./broker.ts";
import { boxWanted, detectBox, podmanContainer, serverImage, type BoxDetection, type BoxKind } from "./detect.ts";
import { BOX_WARN_ONLY_CHECKS, mustPassFailures, type BotSandboxReason, type BotSandboxStatus } from "../../shared/bot-sandbox.ts";
import { openBoxEgressGate, type BoxEgressGate } from "./egress-gate.ts";
import { carriedEnvName } from "../mcp-server-env.ts";
import { networkRoute } from "../network-route.ts";
import { boxEnvironment } from "./env.ts";
import { openHarnessGate, type HarnessGate } from "./harness-gate.ts";
import { distrustHomePrograms } from "./program-trust.ts";
import { procHidepid } from "./hidepid.ts";
import { DENIED_SYSCALLS, seccompBytes, seccompSupported } from "./seccomp.ts";
import { RELAY_SOCKET_NAME, TEAM_FOLDER_KEPT, boxUploadsConversation, boxUploadsDir, teamFolderOf, under, bwrapArgs, inBoxSocket, planBox, taskWorkspaceIds, type BoxAudience, type BoxBridge, type BoxPlan, type BoxRequest, type BoxSetup } from "./plan.ts";
import { openBoxRelay, type BoxRelay } from "./relay.ts";
import { serverOnlyHomePaths, signInMasks } from "./sign-in-masks.ts";
import { CACHE_ROOT_SWITCH, ensureToolCacheRoot, toolCacheEnvironment, toolCacheRoot, toolCachesOn } from "./tool-caches.ts";

const SECRET_NAME = /(?:KEY|TOKEN|SECRET)$/;

/** The loopback port inside a box that reaches the egress gate. The harness gate sits at the server's own port. */
export const BOX_EGRESS_PORT = 3128;
/** What the box sets on an isolated network: the egress proxy, and the local hosts that skip it. */
export const BOX_PROXY_ENV = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"] as const, BOX_NO_PROXY_ENV = ["NO_PROXY", "no_proxy"] as const;
/** The loopback port inside a box that reaches the credential broker. */
export const BOX_BROKER_PORT = 18080;
/** The descriptor the box reads its seccomp filter from: the first after stdio. */
export const BOX_SECCOMP_FD = 3;
export const BOX_BRIDGE_SCRIPT = resolveProxy("bot-box/box-bridge");
export const BOX_PROBE_SCRIPT = resolveProxy("bot-box/box-probe");

export interface WrappedSpawn {
  command: string;
  args: string[];
  env: Record<string, string>;
  plan: BoxPlan;
  /** The broker token this process got, or null; `release` revokes it (the caller does so when the process exits). */
  token: string | null;
  release(): void;
  /** Keys left raw in the environment because their CLI takes no base URL. */
  unbrokered: string[];
  /** Descriptors to hand the child after stdio (the seccomp filter), in order from 3; the caller closes them after the spawn. */
  extraFds: number[];
}

/** On a Team Cloud, the audience side of a conversation's boxes (server/host/team-box-scope.ts): null for a conversation
 * it does not place. `sharedProcess`: the box is for a process the bot's conversations share (BoxRequest.botThreads). */
export type BoxAudienceScope = (input: { threadId: string; botId: string | null; sharedProcess: boolean }) => BoxAudience | null;

/** What the box runtime offers the broker's callers: mint a conversation-bound grant (an MCP server's headers). */
export interface BoxBroker {
  port: number;
  mintForThread: CredentialBroker["mintForThread"];
  touchThread: CredentialBroker["touchThread"];
  updateThreadGrants: CredentialBroker["updateThreadGrants"];
  revoke: CredentialBroker["revoke"];
  revokeThread: CredentialBroker["revokeThread"];
  lookup: CredentialBroker["lookup"];
}

export interface RunnerOptions {
  bwrap: string;
  bridge: BridgeTools;
  setup: BoxSetup;
  /** Names refused in the box's environment whatever the allow-list says: the workspace credentials. */
  denyEnv: ReadonlySet<string>;
  egressPort?: number;
  /** The seccomp filter file to hand each box on BOX_SECCOMP_FD; none loads no filter. */
  seccompFile?: string | null;
  /** The broker to mint per-process tokens with; none leaves keys in the environment. */
  broker?: { port: number; mintForProcess(input: { botId?: string | null; threadId?: string | null; grants: Record<string, BrokerGrant> }): { token: string }; revoke(token: string): void } | null;
  /** Point the tools' download caches at the cache folder in the box's HOME (tool-caches.ts); off leaves the environment as is. */
  toolCaches?: boolean;
  /** Makes and marks a HOME's cache folder (tool-caches.ts ensureToolCacheRoot); a test passes its own. */
  cacheRoot?: (root: string) => boolean | null;
  /** Configured provider instance environments so sign-in masks also cover custom engine homes (e.g. FX_HOME) on foreign spawns. */
  instanceEnvs?: () => readonly Record<string, string | undefined>[];
}

/** Wraps spawns for one setup (the server's, or a self-check fixture's). */
export class BoxRunner {
  private readonly options: RunnerOptions;
  /** Paths a conversation's turns may write besides the bot's own folder (a member's or a room's memory layer on a Team Cloud). */
  private readonly lent = new Map<string, readonly string[]>();
  private audiences: BoxAudienceScope | null = null;

  /** Each HOME's cache folder: the server's (true) or the person's own (false), asked once per folder. */
  private readonly cacheRoots = new Map<string, boolean>();
  constructor(options: RunnerOptions) { this.options = options; }

  /** Whether the tools' caches of a box whose HOME is `home` go into its cache folder: only one the server made. Made on
   * the first spawn for that HOME, never at start. */
  private cacheRootOurs(home: string): boolean {
    const root = toolCacheRoot(home);
    const known = this.cacheRoots.get(root);
    if (known !== undefined) return known;
    const ours = (this.options.cacheRoot ?? ensureToolCacheRoot)(root);
    if (ours === null) return false;
    this.cacheRoots.set(root, ours);
    if (!ours) console.log(`bot box: ${root} was not made by the server, so the tools' caches of that HOME stay where each tool puts them (${CACHE_ROOT_SWITCH})`);
    return ours;
  }

  /** A Team Cloud's audience rule for every box from now on; null takes it away. */
  scopeAudiences(scope: BoxAudienceScope | null): void { this.audiences = scope; }

  /** The conversation and bot a spawn is for: its conversation folder's, else the conversation it runs in (a Team
   * Cloud's engine homes say) with the bot whose own folder it works in or names. */
  private conversation(request: BoxRequest): { botId: string | null; threadId: string | null; folder: boolean } {
    const ids = request.cwd ? taskWorkspaceIds(request.cwd, this.options.setup.dataDir) : null;
    if (ids) return { ...ids, folder: true };
    if (!request.cwd && request.conversationBot) return { botId: request.conversationBot, threadId: request.threadId ?? null, folder: false };
    const inWorkspaces = request.cwd ? relative(join(this.options.setup.dataDir, "workspaces"), resolve(request.cwd)).split(sep)[0] : undefined;
    const botId = request.botId ?? (inWorkspaces && /^[A-Za-z0-9_-]{1,128}$/.test(inWorkspaces) ? inWorkspaces : null) ?? request.conversationBot ?? null;
    return { botId, threadId: request.threadId ?? null, folder: false };
  }

  /** What the audience rule gives this box, or null off a team (and for a spawn of no conversation). */
  audienceFor(request: BoxRequest): BoxAudience | null {
    const { botId, threadId, folder } = this.conversation(request);
    return this.audiences && threadId ? this.audiences({ threadId, botId, sharedProcess: Boolean(request.botThreads) && folder }) : null;
  }

  get setup(): BoxSetup { return this.options.setup; }

  /** Lends `rw` paths to every box of this conversation until `lend` is called again with none. */
  lend(botId: string, threadId: string, rw: readonly string[]): void {
    if (rw.length) this.lent.set(`${botId}/${threadId}`, [...rw]); else this.lent.delete(`${botId}/${threadId}`);
  }

  lentTo(botId: string, threadId: string): readonly string[] {
    return this.lent.get(`${botId}/${threadId}`) ?? [];
  }

  wrap(given: BoxRequest): WrappedSpawn {
    const uploads = boxUploadsConversation(given, resolve(this.options.setup.dataDir));
    const { botId, threadId } = this.conversation(given);
    const lent = botId && threadId ? this.lentTo(botId, threadId) : [];
    const audience = this.audienceFor(given);
    // Made before the box starts, so an upload a later turn adds shows up in a box that is still running.
    if (uploads) try { mkdirSync(boxUploadsDir(this.options.setup.dataDir, uploads.botId, uploads.threadId), { recursive: true, mode: 0o700 }); } catch (error) {
      // The bind stays optional, but an upload named later would then be unreadable in this box: say so.
      console.error(`bot box: could not make the uploads folder, so uploads stay unreadable in this box: ${error instanceof Error ? error.message : String(error)}`);
    }
    // A room's turn in the bot's own folder: the team's notes and skills are bound read-only only where they exist, so
    // they are made first, or the turn could make them.
    const team = audience?.teamReadOnly && given.cwd ? teamFolderOf(botId, resolve(given.cwd), this.options.setup.dataDir) : null;
    if (team && under(resolve(given.cwd!), team) && existsSync(team)) {
      for (const name of TEAM_FOLDER_KEPT) if (name !== "MEMORY.md") try { mkdirSync(join(team, name), { recursive: true, mode: 0o700 }); } catch {}
    }
    const request: BoxRequest = { ...given, ...(lent.length ? { rw: [...(given.rw ?? []), ...lent] } : {}), ...(audience ? { audience } : {}) };
    const extraFds: number[] = [];
    const seccomp = this.options.seccompFile && !this.options.setup.mutate?.has("no-seccomp") ? this.options.seccompFile : null;
    const signIns = request.home ? undefined : signInMasks({
      home: this.options.setup.home, dataDir: this.options.setup.dataDir, env: request.env, engine: request.engine,
      instanceEnvs: this.options.instanceEnvs?.(),
    });
    const plan = planBox({ ...this.options.setup, seccompFd: seccomp ? BOX_SECCOMP_FD : undefined }, request, signIns);
    const mutate = this.options.setup.mutate;
    const env = mutate?.has("env-all")
      ? Object.fromEntries(Object.entries(request.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
      : boxEnvironment(request.env, this.options.denyEnv, new Set(request.allowEnv ?? []));
    // The server's own PATH leaves out the programs in HOME (program-trust.ts); inside the box they are the bot's own.
    const homePrograms = homeProgramDirs(resolve(request.home ?? this.options.setup.home)).filter((dir) => !(env.PATH ?? "").split(":").includes(dir));
    if (homePrograms.length) env.PATH = [...(env.PATH ? [env.PATH] : []), ...homePrograms].join(":");
    // After the allow-list, so a value the person gave for this spawn is the one kept.
    const boxHome = request.home ?? this.options.setup.home;
    if (this.options.toolCaches && this.cacheRootOurs(boxHome)) Object.assign(env, toolCacheEnvironment(boxHome, env, request.env));
    if (plan.net === "isolated") {
      const proxy = `http://127.0.0.1:${this.options.egressPort ?? BOX_EGRESS_PORT}`;
      for (const name of BOX_PROXY_ENV) env[name] = proxy;
      // Node's fetch ignores the proxy environment until this switch is on (Node 24). These engines run their SDK's
      // requests through fetch, and the box has no route out except the gate.
      if (request.engine === "commandCodeAgent" || request.engine === "grokBuild") env.NODE_USE_ENV_PROXY = "1";
      // Node's env proxy matches an IPv6 host only bracketed; curl and the engines take the plain forms.
      for (const name of BOX_NO_PROXY_ENV) env[name] = "127.0.0.1,localhost,::1,[::1]";
    }
    const bridges = plan.net === "isolated" ? this.options.setup.bridges : [];
    const relay = plan.net === "isolated" && request.relay ? inBoxSocket(RELAY_SOCKET_NAME) : undefined;
    // The Node bridge runs as `process.execPath`, which is Electron in the packaged app: it acts as Node only with this.
    if (process.versions.electron && usesNodeBridge(this.options.bridge, bridges, relay)) env.ELECTRON_RUN_AS_NODE = "1";
    const inner = bridgedCommand(this.options.bridge, bridges, request.command, request.args, relay);
    const brokered = this.broker(env, plan, request);
    try {
      const vouched = (request.allowEnv ?? []).filter((name) => SECRET_NAME.test(name) && brokered.env[name] !== undefined && brokered.env[name] === request.env[name]);
      const carried = Object.keys(brokered.env).flatMap((name) => carriedEnvName(name) ?? []).filter((name) => SECRET_NAME.test(name));
      const unbrokered = [...new Set([...brokered.unbrokered, ...vouched, ...carried])];
      if (seccomp) extraFds.push(openSync(seccomp, "r"));
      return { command: this.options.bwrap, args: [...bwrapArgs(plan), "--", inner.command, ...inner.args], env: brokered.env, plan, token: brokered.token, release: brokered.release, unbrokered, extraFds };
    } catch (error) {
      for (const fd of extraFds) { try { closeSync(fd); } catch {} }
      brokered.release();
      throw error;
    }
  }

  /** Keys become a per-process token when the broker is on and the box has its own network (the bridge to the broker).
   * With a GitHub sign-in for the spawn's conversation, the same token also carries the github grant, and git is pointed
   * at it (server/github/git-access.ts). */
  private broker(env: Record<string, string>, plan: BoxPlan, request: BoxRequest): { env: Record<string, string>; token: string | null; release(): void; unbrokered: string[] } {
    const broker = this.options.broker;
    if (!broker || plan.net !== "isolated") return { env, token: null, release: () => {}, unbrokered: [] };
    const ids = request.cwd ? taskWorkspaceIds(request.cwd, this.options.setup.dataDir) : null;
    // The token is minted first (its value goes in the environment), then granted exactly what the rewrite took out.
    // A process the bot's conversations share belongs to none of them.
    const threadId = request.botThreads ? null : ids?.threadId ?? null;
    const minted = broker.mintForProcess({ botId: plan.botId, threadId, grants: {} });
    const rewrite = brokerRewrite(env, minted.token, broker.port, request.engine);
    broker.revoke(minted.token);
    const github = boxGithubGit(request.botThreads ? null : this.conversation(request).threadId, [request.cwd, request.conversationFolder].filter((folder): folder is string => Boolean(folder)));
    if (!Object.keys(rewrite.grants).length && !github) return { env, token: null, release: () => {}, unbrokered: rewrite.unbrokered };
    const granted = broker.mintForProcess({ botId: plan.botId, threadId, grants: { ...rewrite.grants, ...(github ? { [GITHUB_GRANT]: github.grant } : {}) } });
    const again = brokerRewrite(env, granted.token, broker.port, request.engine);
    const out = github ? { ...again.env, ...github.env({ port: broker.port, token: granted.token }) } : again.env;
    return { env: out, token: granted.token, release: () => broker.revoke(granted.token), unbrokered: again.unbrokered };
  }
}

export interface BoxChecks { passed: number; total: number; failed: string[]; at: number; /** The self-check gave no answer (it could not run, or its probe did not reply). */ error?: string }

const REFUSAL_WHY: Record<BotSandboxReason, string> = {
  "switched-off": "it is switched off",
  "start-failed": "it could not open its gates when the server started (the server's log says why)",
  "self-check-failed": "its self-check failed a check that must pass, so bots may not be separated from the server",
  "not-linux": "this server is not running on Linux",
  "no-bwrap": "bubblewrap is not installed in this server's image",
  "userns-refused": "this host does not let the server's container make the sandbox's namespaces (prepare it by running the install command again)",
  "not-cloud": "it is not on here",
  podman: "under Podman it is only tried when OMB_BOT_BOX says so",
};

/** A bot spawn refused because the box is required (OMB_BOT_BOX=required) and could not start. `code` lets callers tell
 * it from a failed spawn. */
export class BoxRequiredError extends Error {
  override name = "BoxRequiredError";
  readonly code = "EBOXREQUIRED";
  readonly reason: BotSandboxReason | null;
  constructor(reason: BotSandboxReason | null) {
    super(reason === "self-check-failed"
      ? `This server requires the bots' sandbox, and ${REFUSAL_WHY[reason]}. The bot's command was not run. An admin sees which check in Settings, under Updates.`
      : `This server requires the bots' sandbox, and it could not start: ${REFUSAL_WHY[reason ?? "not-cloud"]}. The bot's command was not run. An admin sees why in Settings, under Updates.`);
    this.reason = reason;
  }
}

export interface BoxReport {
  box: BoxKind;
  reason: BoxDetection["reason"];
  /** The last self-check (box-probe.ts inside a real box): `passed/total`, null before it ran. */
  checks: BoxChecks | null;
  bridge: "socat" | "node" | null;
  /** Spawns boxed since boot, and what the gates refused. */
  boxed: number;
  refused: { egress: number; harness: number };
  /** The credential broker: on with the box; live tokens, calls forwarded and refused, and key names left raw. */
  broker: { on: boolean; tokens: number; forwarded: number; refused: number; unbrokered: string[] };
  /** The extra layers (T0c): the seccomp filter in every box, the host's /proc with hidepid, Fly's API socket root-only. */
  hardening: { seccomp: "on" | "off" | "unsupported"; denied: number; hidepid: boolean; flyApiPrivate: boolean };
}

/** The filter file, written once at start (0600) and handed to each box on a read-only descriptor. */
export function writeSeccompFile(dir: string): string | null {
  if (!seccompSupported()) return null;
  const file = join(dir, "seccomp.bpf");
  // Security: writeFileSync's mode applies only when it creates the file, so a seccomp.bpf left with looser
  // permissions would keep them and a local writer could swap in a filter that allows everything. A fresh
  // inode with the mode, renamed over it, makes the 0600 above true whatever was there before.
  writeFileAtomic(file, seccompBytes(), { mode: 0o600 });
  return file;
}

/** Whether Fly's local API socket folder is root's alone (no bits for group or others). */
export function flyApiPrivate(stat: (path: string) => { mode: number } = statSync): boolean {
  try { return (stat("/.fly").mode & 0o077) === 0; } catch { return true; }
}

export interface StartOptions {
  dataDir: string;
  home: string;
  /** The server's loopback port: the harness gate forwards /api/internal/ there. */
  port: number;
  env?: Record<string, string | undefined>;
  denyEnv: ReadonlySet<string>;
  codeRoots?: readonly string[];
  engineRoots?: readonly string[];
  log?: (line: string) => void;
  /** Self-hosted servers: the owner's `browserEngine.egress.allow`, which the egress gate honours in place of the
   * Cloud policy, and the server's own listening ports the list never opens. A Cloud home passes neither. */
  egressAllow?: () => readonly string[] | undefined;
  ownPorts?: Pick<ReadonlySet<number>, "has">;
  /** A server someone runs themselves, not the desktop app: the log says what a missing box means there. */
  selfHosted?: boolean;
  /** Configured provider instance environments so sign-in masks cover custom engine homes on foreign spawns. */
  instanceEnvs?: () => readonly Record<string, string | undefined>[];
  /** Overrides for tests. */
  detect?: (env: Record<string, string | undefined>) => BoxDetection;
}

export function defaultCodeRoots(): string[] {
  const roots = [dirname(SERVER_ROOT)];
  const node = dirname(dirname(process.execPath));
  if (!roots.some((root) => node.startsWith(root))) roots.push(node);
  return roots;
}

/** The boxes this server started that still run: its own child processes that are bubblewrap, read from `procRoot`. Each
 * leads its own process group (procs.ts spawns detached), so stopping the group stops what runs in the box. */
export function runningBoxes(parentPid: number, procRoot = "/proc"): number[] {
  const found: number[] = [];
  let names: string[];
  try { names = readdirSync(procRoot); } catch { return found; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      // "pid (comm) state ppid ...": the command name may hold spaces and parentheses, so read after its last ")".
      const stat = readFileSync(`${procRoot}/${name}/stat`, "utf8");
      const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      if (comm === "bwrap" && ppid === parentPid) found.push(Number(name));
    } catch {}
  }
  return found;
}

function stopRunningBoxes(log: (line: string) => void): void {
  if (process.platform !== "linux") return;
  const boxes = runningBoxes(process.pid);
  for (const pid of boxes) {
    try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
  }
  if (boxes.length) log(`bot box: stopped ${boxes.length} bot process${boxes.length === 1 ? "" : "es"} already running in the sandbox`);
}

export class BotBox {
  private detection: BoxDetection = { box: "off", reason: "not-cloud", tools: null };
  private runner: BoxRunner | null = null;
  private egress: BoxEgressGate | null = null;
  private harness: HarnessGate | null = null;
  private credentials: CredentialBroker | null = null;
  private seccompFile: string | null = null;
  private checks: BoxChecks | null = null;
  private boxed = 0;
  private unbrokered = new Set<string>();
  private started: StartOptions | null = null;
  private audiences: BoxAudienceScope | null = null;
  /** OMB_BOT_BOX=required, and the server image (OMB_SERVER_IMAGE=1): what start() was told. */
  private required = false;
  private shown = false;
  /** With `required`: the self-check failed these must-pass checks (or gave no answer), so every spawn is refused until
   * the server starts again and its self-check passes. */
  private checkRefusal: string[] | null = null;
  /** The server image found the box but could not open its gates: every spawn is refused, as with `required`. */
  private startFailed = false;

  /** Detects, and when the box is on opens the gates. Safe to call once; returns what it decided. */
  async start(options: StartOptions): Promise<BoxDetection> {
    this.started = options;
    this.checkRefusal = null;
    this.startFailed = false;
    const env = options.env ?? process.env;
    this.required = boxWanted(env) === "required";
    this.shown = this.required || serverImage(env);
    this.detection = (options.detect ?? ((e) => detectBox({ env: e })))(env);
    const log = options.log ?? ((line: string) => console.log(line));
    if (this.detection.box !== "bwrap" || !this.detection.tools) {
      this.logOff(log);
      return this.detection;
    }
    try {
      await this.open(options, env, log);
    } catch (error) {
      // Security: a box that was found but could not open its gates never leaves the server half-boxed, and never lets
      // bots run unconfined where the box was meant to hold. With `required` or in the server image every spawn is
      // refused and the server keeps serving rather than crash-looping. Everywhere else (a Cloud home above all) the
      // error goes on and stops the server's start, as it always did.
      await this.stop();
      log(`bot box: could not start: ${error instanceof Error ? error.message : String(error)}`);
      if (!this.required && !serverImage(env)) throw error;
      this.startFailed = true;
      this.detection = { box: "off", reason: "start-failed", tools: null };
      this.logOff(log);
    }
    return this.detection;
  }

  private logOff(log: (line: string) => void): void {
    const reason = this.detection.reason;
    if (this.required || this.startFailed) log(`bot box: ${this.required ? "REQUIRED" : "found"} but it could not start (${reason}): every bot's command is refused until it can, because ${REFUSAL_WHY[reason ?? "not-cloud"]}.`);
    else if (this.shown && reason === "podman") log("bot box: off (podman): bots run beside the server, able to read its settings and keys. Under Podman the sandbox is tried only with OMB_BOT_BOX=1 in server.env.");
    else if (this.shown && reason !== "switched-off") log(`bot box: off (${reason}): bots run beside the server, able to read its settings and keys. On a server installed with deploy/install.sh, run the install command again to turn the sandbox on.`);
    else if (this.started?.selfHosted && reason !== "switched-off") log(`bot box: off (${reason}): bots run beside the server, able to read its settings and keys. On Linux with bubblewrap, OMB_BOT_BOX=required turns the sandbox on.`);
    else log(`bot box: off (${reason})`);
  }

  private async open(options: StartOptions, env: Record<string, string | undefined>, log: (line: string) => void): Promise<void> {
    const tools = this.detection.tools!;
    const dir = join(options.dataDir, "box");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const egressSocket = join(dir, "egress.sock"), harnessSocket = join(dir, "harness.sock"), brokerSocket = join(dir, "broker.sock");
    for (const socket of [egressSocket, harnessSocket, brokerSocket]) rmSync(socket, { force: true });
    this.egress = await openBoxEgressGate({ socketPath: egressSocket, upstream: networkRoute, allow: options.egressAllow, ownPorts: options.ownPorts });
    this.harness = await openHarnessGate({ socketPath: harnessSocket, port: options.port });
    this.credentials = await openCredentialBroker({ socketPath: brokerSocket });
    this.seccompFile = writeSeccompFile(dir);
    const bridges: BoxBridge[] = [
      { name: "egress", port: BOX_EGRESS_PORT, socket: egressSocket },
      { name: "harness", port: options.port, socket: harnessSocket },
      { name: "broker", port: BOX_BROKER_PORT, socket: brokerSocket },
    ];
    this.runner = new BoxRunner({
      bwrap: tools.bwrap,
      bridge: { socat: tools.socat, bridgeScript: BOX_BRIDGE_SCRIPT, node: process.execPath },
      setup: { dataDir: options.dataDir, home: options.home, codeRoots: options.codeRoots ?? defaultCodeRoots(), engineRoots: options.engineRoots ?? engineInstallRoots(options.dataDir), bridges },
      denyEnv: options.denyEnv, seccompFile: this.seccompFile,
      broker: { port: BOX_BROKER_PORT, mintForProcess: this.credentials.mintForProcess, revoke: this.credentials.revoke },
      toolCaches: toolCachesOn(env),
      instanceEnvs: options.instanceEnvs,
    });
    this.runner.scopeAudiences(this.audiences);
    distrustHomePrograms(options.home, [options.dataDir], ["workspaces", "task-workspaces", "engine-homes", "team-files"].map((name) => join(options.dataDir, name)));
    resetPathCache();
    log(`bot box: on (bubblewrap, ${tools.socat ? "socat" : "node"} bridges, credential broker, seccomp ${this.seccompFile ? "on" : "unsupported here"})`);
    if (toolCachesOn(env)) log(`bot box: tool caches go to the cache folder in each box's HOME (${CACHE_ROOT_SWITCH})`);
  }

  /** The broker for callers that mint conversation-bound grants, or null when the box (and so the broker) is off. */
  broker(): BoxBroker | null {
    const credentials = this.credentials;
    return credentials ? { port: BOX_BROKER_PORT, mintForThread: credentials.mintForThread, touchThread: credentials.touchThread, updateThreadGrants: credentials.updateThreadGrants, revoke: credentials.revoke, revokeThread: credentials.revokeThread, lookup: credentials.lookup } : null;
  }

  /** The broker's socket, for a self-check that bridges it. */
  brokerSocket(): string | null { return this.credentials?.socketPath ?? null; }

  /** The filter file each box gets, for a self-check. */
  seccomp(): string | null { return this.seccompFile; }

  /** The box for one spawn, or null when turns are not boxed here. Throws BoxRequiredError where the box is required
   * and did not start: the spawn must not run at all. */
  wrap(request: BoxRequest): WrappedSpawn | null {
    if (this.checkRefusal) throw new BoxRequiredError("self-check-failed");
    if (!this.runner) {
      if (this.refusing()) throw new BoxRequiredError(this.detection.reason);
      return null;
    }
    const wrapped = this.runner.wrap(request);
    this.boxed += 1;
    for (const name of wrapped.unbrokered) this.unbrokered.add(name);
    return wrapped;
  }

  enabled(): boolean { return this.runner !== null; }

  overlapsServerData(realPath: string): boolean {
    const configured = this.runner?.setup.dataDir;
    if (configured === undefined) return false;
    try {
      const dataDir = realpathSync(configured);
      return under(realPath, dataDir) || under(dataDir, realPath);
    } catch {
      return true;
    }
  }

  hidesServerHomePath(realPath: string): boolean {
    const setup = this.runner?.setup;
    return setup !== undefined && serverOnlyHomePaths(setup.home, setup.dataDir).some((path) => under(realPath, path));
  }

  /** A self-hosted server (OMB_BOT_BOX=required or the server image) whose box is on or refusing: there a boxed bot shares
   * the server's HOME, so the server's own engine reads leave what a bot may have planted there out. A Cloud home is not
   * one: its engines' own config stays as it was. */
  hardensServerReads(): boolean { return this.shown && (this.runner !== null || this.refusing()); }

  /** The box is required (OMB_BOT_BOX=required) and not running, or its self-check failed a must-pass check: every spawn
   * it would wrap is refused. */
  refusing(): boolean { return this.startFailed || (this.required && this.started !== null && (this.runner === null || this.checkRefusal !== null)); }

  /** What a self-hosted server's admin sees in Settings; null where nobody asked for the box this way (the desktop app,
   * a Cloud, a server run from source), so those show nothing new. */
  sandboxStatus(): BotSandboxStatus | null {
    if (!this.started || !this.shown) return null;
    const podman = podmanContainer(this.started.env ?? process.env) ? { podman: true } : {};
    const checks = this.runner && this.checks
      ? { passed: this.checks.passed, total: this.checks.total, failed: [...this.checks.failed], warned: this.checks.failed.filter((id) => BOX_WARN_ONLY_CHECKS.includes(id)) }
      : null;
    if (this.checkRefusal) return { state: "refusing", reason: "self-check-failed", required: true, checks, ...podman };
    return { state: this.runner ? "on" : this.required || this.startFailed ? "refusing" : "off", reason: this.runner ? null : this.detection.reason, required: this.required, checks, ...podman };
  }

  /** A relay for one boxed spawn (BoxRequest.relay), or null when bot spawns are not boxed here. */
  async openRelay(): Promise<BoxRelay | null> {
    if (!this.runner) return null;
    return openBoxRelay(join(this.runner.setup.dataDir, "box", `relay-${randomBytes(6).toString("hex")}.sock`));
  }

  /** The box a bot's Chrome runs in: the system read-only, private /tmp and /run, the host's network (the browser's own
   * gate filters it), `ro` paths, and nothing of HOME or the data folder; the launcher binds the one profile it starts
   * Chrome on. bubblewrap's options before `--`; null when turns are not boxed here. */
  browserBox(seccompFd: number, ro: readonly string[]): { bwrap: string; options: string[]; seccomp: string | null } | null {
    if (!this.runner || !this.detection.tools) return null;
    const setup = { ...this.runner.setup, engineRoots: [] };
    const seccomp = this.seccompFile && !setup.mutate?.has("no-seccomp") ? this.seccompFile : null;
    const plan = planBox({ ...setup, seccompFd: seccomp ? seccompFd : undefined }, { command: "chrome", args: [], env: {}, net: "shared", ro });
    const home = resolve(setup.home), dataDir = resolve(setup.dataDir);
    const mounts = plan.mounts.filter((mount) => !(mount.kind === "bind" && mount.target === home) && !(mount.kind === "tmpfs" && mount.target === dataDir));
    return { bwrap: this.detection.tools.bwrap, options: bwrapArgs({ ...plan, mounts }), seccomp };
  }

  /** On a Team Cloud: the audience rule for every box (server/host/team-box-scope.ts). Kept for a box started later. */
  scopeAudiences(scope: BoxAudienceScope | null): void { this.audiences = scope; this.runner?.scopeAudiences(scope); }

  /** What a process the bot's conversations share is boxed with, as a key: the conversations its box puts back on a
   * Team Cloud, so a conversation made after it started gets a process whose box has its folder. Null elsewhere. */
  sharedThreadsKey(request: Pick<BoxRequest, "cwd" | "threadId" | "conversationBot">): string | null {
    const audience = this.runner?.audienceFor({ command: "", args: [], env: {}, ...request, botThreads: true });
    return audience?.threads ? JSON.stringify([audience.threads.rw, audience.threads.ro, audience.teamFiles?.write ?? null]) : null;
  }

  /** What the audience rule gives one box now, as a key: what a process kept between turns is started again on. */
  audienceKey(request: Pick<BoxRequest, "cwd" | "threadId" | "conversationBot">): string | null {
    const audience = this.runner?.audienceFor({ command: "", args: [], env: {}, ...request });
    return audience ? JSON.stringify([audience.teamReadOnly, audience.teamFiles?.write ?? null]) : null;
  }

  /** More read-write folders for one conversation's boxes (a memory layer); nothing without a runner. */
  lend(botId: string, threadId: string, rw: readonly string[]): void { this.runner?.lend(botId, threadId, rw); }

  tools(): { bwrap: string; socat: string | null } | null { return this.detection.tools; }

  /** The self-check's result. With `required`, a failed must-pass check, or a self-check that gave no answer, refuses
   * every spawn from now on (BoxRequiredError "self-check-failed"); a check that only warns never does. */
  noteChecks(checks: BoxChecks, log: (line: string) => void = (line) => console.log(line)): void {
    this.checks = checks;
    if (!this.required || !this.runner) return;
    const failing = checks.error ? ["no-answer"] : mustPassFailures(checks.failed);
    if (!failing.length) return;
    this.checkRefusal = failing;
    log(`bot box: REQUIRED and its self-check failed (${failing.join(", ")}): every bot's command is refused until the server starts again with a self-check that passes.`);
    // What started before the check answered (an engine kept warm, a shared app-server) stops too, so no later turn
    // reaches a box that may not hold through a process that is already running.
    stopRunningBoxes(log);
  }

  report(): BoxReport {
    return {
      box: this.detection.box,
      reason: this.detection.reason,
      checks: this.checks,
      bridge: this.detection.tools ? (this.detection.tools.socat ? "socat" : "node") : null,
      boxed: this.boxed,
      refused: { egress: this.egress?.refused ?? 0, harness: this.harness?.refused ?? 0 },
      broker: { on: this.credentials !== null, ...(this.credentials?.stats() ?? { tokens: 0, forwarded: 0, refused: 0 }), unbrokered: [...this.unbrokered].sort() },
      hardening: {
        seccomp: this.runner ? (this.seccompFile ? "on" : "unsupported") : "off", denied: this.seccompFile ? DENIED_SYSCALLS.length : 0,
        hidepid: process.platform === "linux" && procHidepid(), flyApiPrivate: process.platform === "linux" && existsSync("/.fly") ? flyApiPrivate() : true,
      },
    };
  }

  startOptions(): StartOptions | null { return this.started; }

  async stop(): Promise<void> {
    await Promise.all([this.egress?.close(), this.harness?.close(), this.credentials?.close()]);
    this.egress = null;
    this.harness = null;
    this.credentials = null;
    this.seccompFile = null;
    this.runner = null;
    distrustHomePrograms(null);
    resetPathCache();
  }
}

export const botBox = new BotBox();
