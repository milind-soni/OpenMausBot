// `openmausbot` on the command line: run the server anywhere and pair devices to it.
//
//   openmausbot setup [--data-dir ~/.openmausbot]
//   openmausbot start [serve options]
//   openmausbot serve [--port 8799] [--data-dir ~/.openmausbot] [--label "cab mini"]
//                     [--public-url https://host] [--tailscale | --tunnel | --domain HOST] [--relay] [--no-pair]
//   openmausbot pair  [--label "My MacBook"] [--client] [--public-url https://host]
//   openmausbot sessions [revoke <id>]
//   openmausbot account status
//   openmausbot account login [--email you@example.com] [--relay]
//   openmausbot account logout
//   openmausbot run | send | wait | doctor | team apply | export | …
//
// This module only exports: openmausbot.ts runs main(), so bundling this file into other entries never runs it twice.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { phonePairingLink } from "../shared/pairing-link.ts";
import { parseAllowList } from "./account-signin.ts";
import { appendAdminAction, flushAdminActivity, sharedSignIn } from "./admin-activity.ts";
import { bindDecisionRetention, decisionRetentionDays } from "./decision-log.ts";
import { hostedWorkspaceConfigured } from "./enterprise.ts";
import { reportableServerVersion, serverVersion } from "./environment.ts";
import { resolveLoopbackTrust } from "./request-auth.ts";
import { CRASH_EXIT_CODE, crashed, restartLine, restartPolicy } from "./restart.ts";
import { writeFileAtomic } from "./atomic.ts"; import { webhookPublicUrlForEdge } from "./webhook-ingress.ts";
import { ensureCaddy, normalizeDomainOption, startCaddy, type RunningCaddy } from "./caddy.ts";
import { runServiceCommand, wayInArgs } from "./service-cli.ts";
import { runSentinelCli } from "./sentinel/cli.ts";
import { runFleetCommand, type FleetInput } from "./fleet-cli.ts";
import { startFleetAgent } from "./fleet-agent.ts";
import { fleetLayout } from "./fleet.ts";
import { clearLeftoverTailscaleServe, DEFAULT_HTTPS_SERVE_PORTS, explainTailscaleFailure, tailnetListenFallback, tailscaleServe, tailscaleStatus, type TailscaleStatus } from "./tailscale.ts";
import { defaultSetupIo, SetupCancelled, type SetupIo } from "./cli-prompts.ts";
import { routeCli } from "./cli-usage.ts";
import { api, readGivenToken, refusedAsRemote, refusedAsService, serviceTrustHelp, setServeOwnerToken } from "./cli-local-server.ts";
import { normalizePhoneOrigin, runPhoneSetup } from "./cli-phone-setup.ts";
import { desktopOwnedRefusal, formatSessions, pairingBlock, RELAY_NOT_WITH_TUNNEL, relayPairingBlock, showRelayPairing } from "./cli-pairing.ts";
import { askForSignInCode } from "./cli-sign-in-code.ts"; import { cliCommand, commandFor, type ServerPlace } from "./cli-invocation.ts"; import { atRunningServer, onFreePort, runningBehindProxy, runningElsewhere, serverUp } from "./cli-ports.ts"; import { defaultDataDir, type DataHomes } from "./data-dir.ts";
import { endsWithConnection, inMargin, nextText, openDashboard, phoneLaterText, phoneText, runningText, sayStarted, starting, stopFirstText, stoppedText } from "./cli-running.ts";
import { personsTerminal } from "./headless/bot-shell.ts"; import type { Terminal } from "./terminal/terminal.ts";
import { checkReach, envPublicUrl, lanProblem, localLinkBase, noRouteLines, publicUrlProblem, reachLines, waitForReach, type Route } from "./cli-reach.ts";
import { lanUrl } from "./lan-address.ts"; import { requireDeclaredNode } from "./old-node.mjs";
import { isLoopbackHost } from "../electron/server-address.mjs";
import { describeMs, parseDuration, serveReadyTimeoutMs, uiDirectory } from "./headless/args.ts"; import { createServeChildStopper, drainOnStopEnabled } from "./drain-on-stop.ts";
import type { AppConfig } from "./config.ts"; import { signInFromEnv } from "./sign-in-env.ts";
import {
  cleanupTunnelOrigin,
  createTunnelAccount,
  createTunnelOrigin,
  describeTunnelAccount,
  describeTunnelState,
  ensureCloudflared,
  FLEET_CREDENTIAL_ENV,
  fleetAccess,
  fleetCredential,
  guardianEntry,
  startTunnel,
  tunnelAccess,
  type CompanionOriginEndpoint,
  type ManagedTunnelAccess,
  type RunningTunnel,
  type TunnelAccount,
  type TunnelRecovery,
} from "./tunnel.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

export interface CliOptions {
  command: "setup" | "start" | "serve" | "pair" | "sessions" | "status" | "login" | "logout" | "access" | "service" | "browser" | "fleet" | "help" | "version";
  port: number;
  /** `--port`, OMB_PORT or OMB_WEBHOOK_PORT named it. */
  portChosen?: boolean;
  dataDir: string;
  label?: string;
  publicUrl?: string;
  /** `serve --domain host`: HTTPS on your own domain through a managed Caddy. */
  domain?: string;
  tailscale: boolean;
  tunnel: boolean;
  relay?: boolean;
  /** `serve --lan`: every private address of this machine, plain http, each connection held to private ends. */
  lan?: boolean;
  client: boolean;
  pair: boolean;
  revoke?: string;
  /** `access list|add|remove` */
  accessAction?: "list" | "add" | "remove";
  chatOnly?: boolean;
  /** `service install|uninstall` */
  serviceAction?: "install" | "uninstall";
  sentinel?: boolean;
  email?: string;
  /** `browser install [--with-deps]` */
  browserAction?: "install" | "status";
  /** `fleet init|create|list|users|suspend|resume|delete|upgrade|agent` */
  fleetAction?: FleetInput["action"] | "agent";
  operator?: string;
  socket?: string;
  group?: string;
  slug?: string;
  admins?: string[];
  members?: string[];
  brandFile?: string;
  anthropicKeyFile?: string;
  cap?: number;
  licenseKey?: string;
  memory?: string;
  dryRun?: boolean;
  yes?: boolean;
  keepData?: boolean;
  fleetUserAction?: "add" | "remove";
  withDeps?: boolean;
  json: boolean;
  /** Explicitly ignore saved remote access for this launch. */
  local?: boolean;
  open?: boolean;
  guided?: boolean;
  phone?: "ios" | "android";
  /** `pair --ttl 24h`: how long the code stays open. */
  pairTtlMs?: number;
  /** `pair` and `devices`: a file with an admin's token, for a server that does not take this machine as its owner. */
  tokenFile?: string;
  /** `serve --drain-on-stop`: wait for active turns to finish on SIGTERM/SIGINT; a second signal forces stop. */
  drainOnStop?: boolean;
}

const COMMANDS = ["setup", "start", "serve", "pair", "sessions", "devices", "status", "login", "logout", "access", "service", "browser", "fleet", "help", "--help", "-h", "--version", "-v", "version"];

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env, homes: DataHomes = {}): CliOptions | { error: string } {
  const implicitStart = !argv.length || (argv[0]!.startsWith("--") && argv[0] !== "--help" && argv[0] !== "--version");
  const [command = "start", ...rest] = implicitStart ? ["start", ...argv] : argv;
  if (!COMMANDS.includes(command)) {
    return { error: `unknown command "${command}"` };
  }
  const options: CliOptions = {
    command: command === "--help" || command === "-h" ? "help" : command === "--version" || command === "-v" ? "version" : command === "devices" ? "sessions" : (command as CliOptions["command"]),
    port: Number(env.OMB_PORT || 8799), ...(env.OMB_PORT || env.OMB_WEBHOOK_PORT ? { portChosen: true } : {}),
    dataDir: rest.includes("--data-dir") ? "" : defaultDataDir(env, homes.under, homes.realHome),
    tailscale: false,
    tunnel: false,
    client: false,
    pair: true,
    withDeps: false,
    json: false,
    chatOnly: false,
  };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    const value = () => {
      const v = rest[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`${arg} needs a value`);
      i += 1;
      return v;
    };
    try {
      if (arg === "--port") { options.port = Number(value()); options.portChosen = true; }
      else if (arg === "--data-dir") options.dataDir = resolve(value());
      else if (arg === "--label") options.label = value();
      else if (arg === "--public-url") options.publicUrl = value().replace(/\/+$/, "");
      else if (arg === "--tailscale") options.tailscale = true;
      else if (arg === "--lan") options.lan = true;
      else if (arg === "--domain") {
        const domain = normalizeDomainOption(value());
        if (typeof domain !== "string") return domain;
        options.domain = domain;
      }
      else if (arg === "--tunnel" || arg === "--relay") options[arg === "--tunnel" ? "tunnel" : "relay"] = true;
      else if (arg === "--client" || (options.command === "pair" && arg === "--chat-only")) options.client = true;
      // Which phone will scan; only Android needs a different QR. `pair --phone` alone is a chat-only code for any phone.
      else if (arg === "--phone") {
        const kind = rest[i + 1]?.toLowerCase();
        if (kind === "ios" || kind === "android") { options.phone = kind; i += 1; }
        else if (options.command === "pair") options.phone = "ios";
        else return { error: "--phone takes ios or android" };
      }
      else if (options.command === "pair" && arg === "--ttl") options.pairTtlMs = parseDuration(value(), "--ttl", { min: 60_000 });
      else if ((options.command === "pair" || options.command === "sessions") && arg === "--token-file") options.tokenFile = value();
      else if (arg === "--help" || arg === "-h") options.command = "help";
      else if (arg === "--no-pair") options.pair = false;
      else if (arg === "--no-open") options.open = false;
      else if (arg === "--drain-on-stop") options.drainOnStop = true;
      else if (arg === "--local") options.local = true;
      else if (arg === "--json") options.json = true;
      else if (arg === "--email") options.email = value();
      else if (options.command === "sessions" && (arg === "revoke" || arg === "list")) { if (arg === "revoke") options.revoke = value(); }
      else if (options.command === "access" && !options.accessAction && (arg === "list" || arg === "add" || arg === "remove")) {
        options.accessAction = arg;
        if (arg !== "list") options.email = value();
      } else if (options.command === "access" && arg === "--chat-only") options.chatOnly = true;
      else if (options.command === "service" && !options.serviceAction && (arg === "install" || arg === "uninstall")) options.serviceAction = arg;
      else if (options.command === "service" && arg === "--sentinel") options.sentinel = true;
      else if (options.command === "browser" && (arg === "install" || arg === "status")) options.browserAction = arg;
      else if (options.command === "browser" && arg === "--with-deps") options.withDeps = true;
      else if (options.command === "fleet" && !options.fleetAction && ["init", "create", "list", "users", "suspend", "resume", "delete", "upgrade", "agent"].includes(arg)) options.fleetAction = arg as FleetInput["action"] | "agent";
      else if (options.command === "fleet" && options.fleetAction && !["init", "list", "upgrade", "agent"].includes(options.fleetAction) && !options.slug && !arg.startsWith("--")) options.slug = arg;
      else if (options.command === "fleet" && arg === "--operator") options.operator = value();
      else if (options.command === "fleet" && arg === "--socket") options.socket = value();
      else if (options.command === "fleet" && arg === "--group") options.group = value();
      else if (options.command === "fleet" && options.fleetAction === "users" && options.slug && !options.fleetUserAction && (arg === "add" || arg === "remove")) { options.fleetUserAction = arg; options.email = value(); }
      else if (options.command === "fleet" && arg === "--admin") options.admins = [...(options.admins ?? []), value()];
      else if (options.command === "fleet" && arg === "--member") options.members = [...(options.members ?? []), value()];
      else if (options.command === "fleet" && arg === "--brand") options.brandFile = resolve(value());
      else if (options.command === "fleet" && arg === "--anthropic-key-file") options.anthropicKeyFile = resolve(value());
      else if (options.command === "fleet" && arg === "--cap") options.cap = Number(value());
      else if (options.command === "fleet" && arg === "--license-key") options.licenseKey = value();
      else if (options.command === "fleet" && arg === "--memory") options.memory = value();
      else if (options.command === "fleet" && arg === "--dry-run") options.dryRun = true;
      else if (options.command === "fleet" && arg === "--yes") options.yes = true;
      else if (options.command === "fleet" && arg === "--keep-data") options.keepData = true;
      else if (options.command === "fleet" && arg === "--chat-only") options.chatOnly = true;
      else return { error: `unknown argument "${arg}"` };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65_535) return { error: "--port must be 1-65535" };
  const publicUrlRefusal = options.publicUrl ? publicUrlProblem(options.publicUrl) : null;
  if (publicUrlRefusal) return { error: publicUrlRefusal };
  if (options.tunnel && (options.tailscale || options.relay)) return { error: options.relay ? "choose one of --relay (phones through MausBot Relay) and --tunnel (a public address)" : "choose one of --tailscale (your tailnet) and --tunnel (a public address)" };
  if (options.command === "access" && !options.accessAction) return { error: "access needs one of: list, add EMAIL [--chat-only], remove EMAIL" };
  if (options.command === "service" && !options.serviceAction) return { error: "service needs one of: install [the same options as serve], uninstall" };
  if (options.domain && (options.tailscale || options.tunnel || options.publicUrl)) return { error: "--domain already gives the server its address; drop --tailscale, --tunnel and --public-url" };
  if (options.local && (options.tailscale || options.tunnel || options.publicUrl || options.lan || options.relay)) return { error: "--local cannot be combined with a remote-access option" };
  if (options.command === "browser" && !options.browserAction) return { error: "browser needs an action: install or status" };
  if (options.command === "fleet") {
    if (!options.fleetAction) return { error: "fleet needs one of: init --domain HOST [--operator USER], create NAME --admin EMAIL, list, users NAME add|remove EMAIL, suspend NAME, resume NAME, delete NAME --yes, upgrade, agent" };
    if (["create", "users", "suspend", "resume", "delete"].includes(options.fleetAction) && !options.slug) return { error: `fleet ${options.fleetAction} needs a workspace name` };
    if (options.fleetAction === "users" && !options.fleetUserAction) return { error: "fleet users needs: NAME add|remove EMAIL [--chat-only]" };
    if (options.cap !== undefined && (!Number.isFinite(options.cap) || options.cap < 0)) return { error: "--cap must be a dollar amount of 0 or more" };
  }
  return options;
}

export interface CliIo {
  log(line: string): void;
  error(line: string): void;
  ask(question: string): Promise<string>;
}

export function defaultIo(): CliIo {
  return {
    log: (line) => console.log(line),
    error: (line) => console.error(line),
    ask: async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
  };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Never attach to another workspace just because it listens on the requested port. */
export async function isWorkspaceRunning(options: CliOptions): Promise<boolean> {
  try {
    const { status, body } = await api(options.port, "/api/health");
    if (status !== 200 || body?.app !== "openmausbot") return false;
    const expected = readFileSync(join(options.dataDir, "environment-id"), "utf8").trim();
    const descriptor = await api(options.port, "/.well-known/openmausbot/environment");
    return /^[0-9a-f-]{36}$/i.test(expected) && descriptor.status === 200 && descriptor.body?.environmentId === expected;
  } catch { return false; }
}

/** Something already answers there as a MausBot server (before this one has started). */
const answersAsMausBot = async (origin: string) => typeof (await fetch(`${origin}/.well-known/openmausbot/environment`, { signal: AbortSignal.timeout(3_000) }).then((r) => r.json() as Promise<{ environmentId?: unknown }>).catch(() => null))?.environmentId === "string";

/** Its public descriptor must identify this exact server; never sends a pairing code or credential. */
export async function verifyPhoneEndpoint(port: number, origin: string): Promise<boolean> {
  return Boolean(normalizePhoneOrigin(origin)) && (await checkReach(port, origin)).ok;
}

export function applyStartupPreferences(options: CliOptions, saved: AppConfig["cliStartup"]): CliOptions {
  if (options.local) return { ...options, tunnel: false, tailscale: false, publicUrl: undefined, phone: undefined };
  if (!saved || options.tunnel || options.tailscale || options.publicUrl) return options; if (options.relay && saved.access === "tunnel") throw new Error(RELAY_NOT_WITH_TUNNEL);
  if (saved.access === "public-url" && (!saved.publicUrl || !normalizePhoneOrigin(saved.publicUrl))) {
    throw new Error(`The saved phone address is not a valid HTTPS origin. Run ${commandFor(options)("setup")} to correct it, or ${commandFor(options)("--local")} to start only on this computer.`);
  }
  return {
    ...options,
    tunnel: saved.access === "tunnel", tailscale: saved.access === "tailscale",
    publicUrl: saved.access === "public-url" ? saved.publicUrl : undefined,
    phone: saved.access === "local" ? undefined : saved.phone,
  };
}

function startupPreferences(options: CliOptions): NonNullable<AppConfig["cliStartup"]> {
  const access = options.local ? "local" : options.tunnel ? "tunnel" : options.tailscale ? "tailscale" : options.publicUrl ? "public-url" : "local";
  const publicUrl = access === "public-url" ? normalizePhoneOrigin(options.publicUrl!) : null;
  if (access === "public-url" && !publicUrl) throw new Error("Use an HTTPS origin without a password, path or query for saved phone access. The address was not saved.");
  return {
    access,
    ...(publicUrl ? { publicUrl } : {}),
    ...(!options.local && options.phone ? { phone: options.phone } : {}),
  };
}

async function showPhonePairing(options: CliOptions, origin: string | undefined, log: (line: string) => void, terminal: Terminal | undefined): Promise<boolean> {
  if (options.relay) return showRelayPairing({ tty: process.stdout.isTTY === true, status: async () => (await api(options.port, "/api/auth/pairing")).body?.relay, mint: () => mintPairing(options, { client: true, label: options.label ?? (options.phone === "android" ? "Android" : "iPhone / iPad"), phone: options.phone ?? "ios" }), log: (text) => log(inMargin(text, terminal)), command: commandFor(options) });
  const android = options.phone === "android";
  const reached = origin && await verifyPhoneEndpoint(options.port, origin) ? normalizePhoneOrigin(origin) : null;
  if (!reached) {
    log(phoneLaterText(commandFor(options)(`pair --phone${android ? " android" : ""}`), terminal));
    return false;
  }
  const body = await mintCode(options, { label: options.label ?? (android ? "Android" : "iPhone / iPad"), scopes: ["client"] });
  log(phoneText({ origin: reached, code: body.code, expiresAt: body.expiresAt, invite: android ? inviteOf(body, reached) : null }, terminal));
  return true;
}

async function mintCode(server: ServerPlace, request: { label?: string; scopes?: string[]; ttlMs?: number }): Promise<any> {
  const { status, body } = await api(server.port, "/api/auth/pairing", { method: "POST", body: JSON.stringify(request) });
  const refusal = refusedAsService(status, body) ? serviceTrustHelp(commandFor(server)) : desktopOwnedRefusal(status, body);
  if (refusal || status !== 200) throw new Error(refusal ?? `server refused to mint a pairing code: ${typeof body?.error === "string" ? body.error : status}`);
  return body;
}

const inviteOf = (body: any, reachable: string | null): string | null => (reachable && typeof body.credential === "string" ? phonePairingLink({ address: reachable, token: body.credential, name: typeof body.serverName === "string" ? body.serverName : undefined }) : null) ?? (typeof body.inviteUrl === "string" ? body.inviteUrl : null);

async function mintPairing(server: ServerPlace, options: { label?: string; client?: boolean; publicUrl?: string; phone?: "ios" | "android"; ttlMs?: number }): Promise<string> {
  const chatOnly = Boolean(options.client || options.phone);
  const body = await mintCode(server, { ...(options.label ? { label: options.label } : {}), ...(chatOnly ? { scopes: ["client"] } : {}), ...(options.ttlMs ? { ttlMs: options.ttlMs } : {}) });
  const reachable = options.publicUrl && !isLoopbackHost(new URL(options.publicUrl).hostname) ? options.publicUrl : null;
  const link = reachable ? `${reachable}/pair#code=${body.code}` : typeof body.url === "string" && !isLoopbackHost(new URL(body.url).hostname) ? body.url : null;
  const local = localLinkBase(options.publicUrl ?? null, server.port), command = commandFor(server);
  return relayPairingBlock(body, chatOnly, command) ?? pairingBlock({ code: body.code, expiresAt: body.expiresAt, chatOnly, link, adminLink: typeof body.adminUrl === "string" ? body.adminUrl : null, localLink: `${local.base}/pair#code=${body.code}`, localPlace: local.place, inviteUrl: inviteOf(body, reachable), phone: options.phone, command });
}

/** Never asks anything: the running server's own address (its routes) goes in the link. */
export async function runPair(options: CliOptions): Promise<number> {
  const unread = readGivenToken(options.tokenFile);
  if (unread) { console.error(unread); return 2; }
  const ask = (port: number) => api(port, "/api/auth/pairing").catch(() => ({ status: 0, body: {} as any }));
  let advertised = await serverUp(options.port) ? await ask(options.port) : null;
  if (!advertised || refusedAsRemote(advertised.status, advertised.body)) {
    const { running, text } = await (advertised ? runningBehindProxy(options, (port) => isWorkspaceRunning({ ...options, port })) : runningElsewhere(options)); console.error(running ? `${text}, so the code is for that one. For another server, add its --port.` : text);
    if (!running) return 1;
    options = running; advertised = await ask(options.port);
  }
  const origin = options.publicUrl ?? (typeof advertised.body?.publicUrl === "string" ? advertised.body.publicUrl : undefined);
  console.log(await mintPairing(options, { label: options.label, client: options.client, publicUrl: origin, phone: options.phone, ttlMs: options.pairTtlMs }));
  if (origin && origin.startsWith("https:") && !isLoopbackHost(new URL(origin).hostname)) {
    const reach = await checkReach(options.port, origin);
    if (!reach.ok) for (const line of [...reachLines("public-url", origin, options.port, commandFor(options), reach), "The code works once the address answers."]) console.log(line);
  }
  return 0;
}

export async function runSessions(options: CliOptions): Promise<number> {
  const unread = readGivenToken(options.tokenFile);
  if (unread) { console.error(unread); return 2; }
  if (!(await serverUp(options.port))) {
    console.error(`no OpenMausBot server on http://127.0.0.1:${options.port}`);
    return 1;
  }
  if (options.revoke) {
    const { status, body } = await api(options.port, `/api/auth/sessions/${encodeURIComponent(options.revoke)}`, { method: "DELETE" });
    if (refusedAsService(status, body)) {
      console.error(serviceTrustHelp(commandFor(options)));
      return 1;
    }
    if (status !== 200) {
      console.error(desktopOwnedRefusal(status, body) ?? `could not revoke: ${typeof body?.error === "string" ? body.error : status}`);
      return 1;
    }
    console.log(`revoked ${options.revoke}: that device is signed out and its stream is closed`);
    return 0;
  }
  const { status, body } = await api(options.port, "/api/auth/sessions");
  if (refusedAsService(status, body)) {
    console.error(serviceTrustHelp(commandFor(options)));
    return 1;
  }
  if (status !== 200) {
    console.error(`could not list sessions: ${typeof body?.error === "string" ? body.error : status}`);
    return 1;
  }
  const sessions: Array<{ id: string; label: string; scopes: string[]; lastSeenAt: number; expiresAt: number }> = Array.isArray(body?.sessions) ? body.sessions : [];
  if (options.json) {
    console.log(JSON.stringify(sessions, null, 2));
    return 0;
  }
  if (!sessions.length) {
    console.log(`no paired devices yet: run ${commandFor(options)("pair")}`);
    return 0;
  }
  console.log(formatSessions(sessions, commandFor(options)));
  return 0;
}

export async function runStatus(options: CliOptions, io: CliIo = defaultIo()): Promise<number> {
  const body: any = await fetch(`http://127.0.0.1:${options.port}/.well-known/openmausbot/environment`).then((r) => r.json()).catch(() => null);
  if (body && options.json) io.log(JSON.stringify(body, null, 2));
  if (!body) { const { running, text } = await runningElsewhere(options); io.error(running ? `${text}: ${commandFor(running)("account status")}` : text); }
  if (body && !options.json) {
    io.log(`Server "${body.label}"   running · MausBot ${body.version} on ${body.platform}\n  Local        127.0.0.1:${options.port}`);
    const address = await api(options.port, "/api/auth/pairing").then((r) => (typeof r.body?.publicUrl === "string" ? r.body.publicUrl as string : null)).catch(() => null);
    if (!address || isLoopbackHost(new URL(address).hostname)) io.log(`  Address      none: reachable from this machine only. Ways in: ${cliCommand("serve --help")}`);
    else for (const line of reachLines(address.startsWith("http:") ? "lan" : "public-url", address, options.port, commandFor(options), address.startsWith("http:") ? undefined : await checkReach(options.port, address))) io.log(`  ${line.replace(/^Reach   /, "Address     ")}`);
    const sessions = await api(options.port, "/api/auth/sessions").catch(() => null);
    if (Array.isArray(sessions?.body?.sessions)) io.log(`Paired   ${sessions.body.sessions.length} device${sessions.body.sessions.length === 1 ? "" : "s"}   ${commandFor(options)("devices")}`);
  }
  const account = options.json ? null : describeTunnelAccount(createTunnelAccount({ dataDir: options.dataDir, version: reportableServerVersion() }).credentials.read());
  if (!options.json && fleetCredential()) io.log(`MausBot web address: managed by the fleet (${FLEET_CREDENTIAL_ENV} is set)`);
  else if (account?.address) io.log(`MausBot web address: ${account.address} (signed in as ${account.email ?? "?"}; serve it with ${commandFor(options)("serve --tunnel")})`);
  return body ? 0 : 1;
}

/** Edits the sign-in allow-list in config.json, server live or stopped (read per request); OMB_SIGNIN_EMAILS wins when it names someone. */
export async function runAccess(options: CliOptions, io: CliIo = defaultIo()): Promise<number> {
  const file = join(options.dataDir, "config.json");
  let raw: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
      raw = Object.fromEntries(Object.entries(parsed));
    } catch (error) {
      io.error(`${file} could not be read (${message(error)}); fix it before changing who can sign in`);
      return 1;
    }
  }
  const current = typeof raw.signIn === "object" && raw.signIn !== null ? Object(raw.signIn) : {};
  const list = (value: unknown) => parseAllowList(Array.isArray(value) ? value.map(String).join(",") : "");
  const admins = list(Reflect.get(current, "admins"));
  const members = list(Reflect.get(current, "members"));
  const overridden = Object.keys(signInFromEnv()).length > 0; // a variable that names nobody leaves the list to this file
  const write = async (next: { admins: string[]; members: string[] }) => {
    mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(file, `${JSON.stringify({ ...raw, signIn: next }, null, 2)}\n`, { mode: 0o600 });
    if (!sharedSignIn({ admins, members }) && !sharedSignIn(next) && !hostedWorkspaceConfigured()) return;
    const decisions = raw.decisions && typeof raw.decisions === "object" ? (raw.decisions as { retentionDays?: unknown }).retentionDays : undefined;
    bindDecisionRetention(() => decisionRetentionDays(typeof decisions === "number" ? decisions : undefined));
    const changed = (["admins", "members"] as const).filter((key) => next[key].join(",") !== (key === "admins" ? admins : members).join(","));
    appendAdminAction(options.dataDir, {
      category: "people", action: "people.update", target: { kind: "settings" }, actor: { kind: "cli" },
      changed: changed.map((key) => `signIn.${key}`),
      before: Object.fromEntries(changed.map((key) => [`signIn.${key}`, key === "admins" ? admins : members])),
      after: Object.fromEntries(changed.map((key) => [`signIn.${key}`, next[key]])),
    });
    await flushAdminActivity(options.dataDir);
  };
  if (options.accessAction === "list") {
    if (!admins.length && !members.length) {
      io.log(`nobody can sign in with an email yet; pairing codes only. Add someone with: ${commandFor(options)("access add you@example.com")}`);
      return 0;
    }
    for (const entry of admins) io.log(`${entry.padEnd(40)} full access`);
    for (const entry of members) io.log(`${entry.padEnd(40)} chat and approvals`);
    if (overridden) io.log("(OMB_SIGNIN_EMAILS / OMB_SIGNIN_MEMBER_EMAILS are set in the environment and win over this list while the server runs)");
    return 0;
  }
  const entry = (options.email ?? "").trim().toLowerCase();
  if (!entry || (!entry.startsWith("@") && !entry.includes("@")) || /\s/.test(entry)) {
    io.error("give an email address, or @domain for everyone at that domain");
    return 2;
  }
  const without = (items: string[]) => items.filter((item) => item !== entry);
  if (options.accessAction === "remove") {
    if (!admins.includes(entry) && !members.includes(entry)) {
      io.error(`${entry} is not on the list`);
      return 1;
    }
    await write({ admins: without(admins), members: without(members) });
    io.log(`${entry} can no longer sign in (existing sessions stay until they expire or are revoked with ${commandFor(options)("devices revoke ID")})`);
    return 0;
  }
  await write(options.chatOnly ? { admins: without(admins), members: [...without(members), entry] } : { admins: [...without(admins), entry], members: without(members) });
  io.log(`${entry} can sign in at /pair with an emailed code (${options.chatOnly ? "chat and approvals" : "full access"})`);
  if (overridden) io.log("note: OMB_SIGNIN_EMAILS / OMB_SIGNIN_MEMBER_EMAILS are set in the environment and win over this list while the server runs");
  return 0;
}

export async function runLogin(options: CliOptions, io: CliIo = defaultIo()): Promise<number> {
  const account = createTunnelAccount({ dataDir: options.dataDir, version: reportableServerVersion(), relayOnly: options.relay === true });
  if (fleetCredential()) io.log(`note: ${FLEET_CREDENTIAL_ENV} is set, so serve --tunnel will use that credential rather than this account`);
  if (account.credentials.status === "unavailable") {
    io.error(`${account.credentials.file} exists but could not be read; fix or remove it, then try again`);
    return 1;
  }
  if (!account.controlPlane) {
    io.error("OMB_CONTROL_PLANE_URL is set but is not an https address");
    return 1;
  }
  const existing = describeTunnelAccount(account.credentials.read());
  if (existing.address) io.log(`already signed in as ${existing.email ?? "?"} (${existing.address}); signing in again refreshes it`);
  const email = (options.email ?? (await io.ask("Email for your OpenMausBot account: "))).trim();
  if (!email) {
    io.error(`an email address is needed: ${commandFor(options)("login --email you@example.com")}`);
    return 1;
  }
  const code = await askForSignInCode(account.service, email, io);
  if (code === null) return 1;
  let state;
  try {
    state = await account.service.verifyCode(email, code);
  } catch (error) {
    io.error(`sign-in failed: ${message(error)}`);
    return 1;
  }
  const signedIn = describeTunnelAccount(account.credentials.read());
  if (!signedIn.address && !(options.relay && signedIn.installationId)) {
    io.error(`signed in, but no public address was issued${state.message ? `: ${state.message}` : ""}`);
    return 1;
  }
  io.log(`Signed in as ${signedIn.email ?? email}.`);
  io.log(signedIn.address ? `This machine's public address: ${signedIn.address}` : "No public address reserved: phones reach this machine through MausBot Relay.");
  io.log(`Serve there with:  ${commandFor(options)(signedIn.address ? "serve --tunnel" : "serve --relay")}`);
  return 0;
}

export async function runLogout(options: CliOptions, io: CliIo = defaultIo()): Promise<number> {
  const account = createTunnelAccount({ dataDir: options.dataDir, version: reportableServerVersion() });
  const before = describeTunnelAccount(account.credentials.read());
  if (!before.email) {
    io.log("this machine is not signed in");
    return 0;
  }
  let state;
  try {
    state = await account.service.signOut();
  } catch (error) {
    io.error(`sign-out failed: ${message(error)}`);
    return 1;
  }
  const after = describeTunnelAccount(account.credentials.read());
  if (after.email) {
    io.error(`still signed in${state.message ? `: ${state.message}` : ""}`);
    return 1;
  }
  io.log(`Signed out ${before.email}${before.address ? `; ${before.address} is released` : ""}.`);
  return 0;
}

export async function runBrowser(options: CliOptions, io: CliIo = defaultIo()): Promise<number> {
  const { browserEngineStatus, describeBrowserEngine, ensureChrome, installAgentBrowserBinary, resolveAgentBrowserBinary } = await import("./browser-engine.ts");
  const status = browserEngineStatus({ dataDir: options.dataDir });
  if (options.browserAction === "status") {
    io.log(describeBrowserEngine(status, status.kind === "ready" ? new (await import("./browser/chrome/launcher.ts")).ChromeLauncher({ dataDir: options.dataDir }).describe() : undefined));
    if (status.kind !== "ready" && status.installable) io.log("install it with:  openmausbot browser install");
    return status.kind === "ready" ? 0 : 1;
  }
  let binary = resolveAgentBrowserBinary({ dataDir: options.dataDir });
  if (binary) {
    io.log(`agent-browser is already here: ${binary}`);
  } else {
    if (status.kind !== "ready" && !status.installable) {
      io.error(status.reason);
      return 1;
    }
    try {
      binary = await installAgentBrowserBinary({ dataDir: options.dataDir, log: io.log });
    } catch (error) {
      io.error(`could not install agent-browser: ${message(error)}`);
      return 1;
    }
    io.log(`installed ${binary}`);
  }
  try {
    await ensureChrome(binary, { withDeps: options.withDeps === true, log: io.log });
  } catch (error) {
    io.error(`Chrome is not ready: ${message(error)}`);
    if (process.platform === "linux" && !options.withDeps) io.error(`on Linux, install Chrome's system libraries with: sudo env "PATH=$PATH" ${cliCommand("browser install --with-deps")}, then retry ${cliCommand("browser install")} as the user running serve`);
    return 1;
  }
  io.log("browser installed for this user and data directory; run serve as the same user, then turn it on in Settings → Desktops & browser and for each bot");
  if (process.platform === "linux" && options.withDeps) io.log(`if serve runs as another user, run ${cliCommand("browser install")} from that user's login shell too`);
  return 0;
}

export function serverEntry(here = HERE): { command: string; args: string[]; staticDir: string | null; skillsDir: string | null } {
  const bundled = join(here, "index.js");
  const root = resolve(here, "..");
  if (existsSync(bundled)) {
    const staticDir = [join(root, "dist"), join(here, "..", "ui")].find((d) => existsSync(join(d, "index.html"))) ?? null;
    const skillsDir = existsSync(join(root, "skills")) ? join(root, "skills") : null;
    return { command: process.execPath, args: [bundled], staticDir, skillsDir };
  }
  const source = join(here, "index.ts");
  const staticDir = existsSync(join(root, "dist", "index.html")) ? join(root, "dist") : null;
  return { command: process.execPath, args: ["--experimental-strip-types", source], staticDir, skillsDir: existsSync(join(root, "skills")) ? join(root, "skills") : null };
}

interface TunnelPlan {
  access: ManagedTunnelAccess;
  binary: string;
  guardian: string;
  origin: CompanionOriginEndpoint;
  account: TunnelAccount | null;
}

/** Fails closed: never a silent fallback to a local-only server. */
async function planTunnel(options: CliOptions, log: (line: string) => void, recovery: TunnelRecovery): Promise<TunnelPlan | { error: string }> {
  let access: ManagedTunnelAccess | null = null;
  let account: TunnelAccount | null = null;
  const fail = (error: string) => {
    account?.service.dispose();
    return { error };
  };
  const credential = fleetCredential();
  if (credential) {
    log(`tunnel: using the installation credential from ${FLEET_CREDENTIAL_ENV}`);
    try {
      access = await fleetAccess({ credential, version: reportableServerVersion() });
    } catch (error) {
      return { error: `--tunnel: ${message(error)}` };
    }
  } else {
    account = createTunnelAccount({ dataDir: options.dataDir, version: reportableServerVersion(), recovery, log: (line) => log(`tunnel: ${line}`) });
    if (account.credentials.status === "unavailable") return fail(`${account.credentials.file} exists but could not be read; fix or remove it`);
    if (!describeTunnelAccount(account.credentials.read()).email) {
      return fail(`no account on this machine yet: run ${commandFor(options)("account login")} first, then ${commandFor(options)("serve --tunnel")}`);
    }
    try {
      const state = await account.service.retry();
      const saved = tunnelAccess(account.credentials.read()) !== null;
      if (state.status === "signed-out") log(`tunnel: the sign-in on this machine expired; run ${commandFor(options)("account login")} to renew it${saved ? " (serving the saved address until then)" : ""}`);
      else if (state.message) log(`tunnel: ${state.message}${saved ? " Serving the saved address for now." : ""}`);
    } catch (error) {
      log(`tunnel: control plane not reachable right now (${message(error)}); using the saved address`);
    }
    access = tunnelAccess(account.credentials.read());
    if (!access) return fail(`this machine has no public address; run ${commandFor(options)("account login")} again`);
  }
  let binary: string;
  try {
    binary = await ensureCloudflared({ dataDir: options.dataDir, log });
  } catch (error) {
    return fail(`--tunnel: ${message(error)}`);
  }
  const guardian = guardianEntry();
  if (!guardian) return fail("--tunnel: the connector guardian is missing from this install");
  return { access, binary, guardian, origin: createTunnelOrigin(), account };
}

export async function runServe(options: CliOptions, log: (line: string) => void = console.log): Promise<number> {
  const { browserEngineStatus, describeBrowserEngine } = await import("./browser-engine.ts"), running = await atRunningServer({ ...options, portChosen: false });
  if (await serverUp(running.port)) {
    console.error(`something already answers on http://127.0.0.1:${running.port}; use ${commandFor(running)("pair")} against it, or give a second server its own --port and --data-dir`);
    return 1;
  }
  let publicUrl = options.publicUrl ?? (options.local ? undefined : envPublicUrl(process.env, log));
  let tailscale: TailscaleStatus | null = null;
  if (await clearLeftoverTailscaleServe(options.dataDir) && !options.tailscale) log(`Turned off a Tailscale share an earlier run left on. Add --tailscale to share again.`);
  if (options.tailscale) {
    const probe = await tailscaleStatus();
    if ("failure" in probe) {
      console.error(`--tailscale: ${explainTailscaleFailure(probe.failure)}`);
      return 1;
    }
    tailscale = probe.status;
  }
  let plan: TunnelPlan | null = null;
  const serving: { tunnel: RunningTunnel | null } = { tunnel: null };
  if (options.tunnel) {
    const planned = await planTunnel(options, log, { running: () => serving.tunnel });
    if ("error" in planned) {
      console.error(planned.error);
      return 1;
    }
    plan = planned;
    if (publicUrl && publicUrl !== plan.access.endpoint) log(`note: --public-url is ignored with --tunnel; the address is ${plan.access.endpoint}`);
    publicUrl = plan.access.endpoint;
  }
  let caddyBinary: string | null = null;
  if (options.domain) {
    try {
      caddyBinary = await ensureCaddy({ dataDir: options.dataDir, log });
    } catch (error) {
      console.error(`--domain: ${message(error)}`);
      return 1;
    }
    publicUrl = `https://${options.domain}`;
  }
  const entry = serverEntry();
  const staticDir = uiDirectory(entry.staticDir); if (!staticDir) log("note: no built UI found next to the server; the API runs but browsers get no page (build with `pnpm exec vite build`)");
  const drainOnStop = options.drainOnStop === true || drainOnStopEnabled(process.env);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OMB_DATA_DIR: options.dataDir,
    OMB_PORT: String(options.port),
    OMB_WEBHOOK_PORT: process.env.OMB_WEBHOOK_PORT || String(options.port + 1), ...(options.relay ? { OMB_PHONE_RELAY: "1" } : {}), ...(drainOnStop ? { OMB_DRAIN_ON_STOP: "1" } : {}),
  };
  const webhookPublicUrl = webhookPublicUrlForEdge({ configured: env.OMB_WEBHOOK_PUBLIC_URL, edge: Boolean(plan || options.domain), publicUrl }); if (webhookPublicUrl) env.OMB_WEBHOOK_PUBLIC_URL = webhookPublicUrl; if (options.local) delete env.OMB_PUBLIC_URL;
  // The per-launch secret goes over stdin, not the environment that every engine the server starts inherits.
  const serviceTrust = resolveLoopbackTrust({ env, desktopManaged: false, hostedWorkspace: hostedWorkspaceConfigured(env) }).trust === "service";
  const ownerToken = serviceTrust ? randomBytes(32).toString("base64url") : undefined, place = serviceTrust ? { ...options, tokenFile: "FILE" } : options, command = commandFor(place);
  if (ownerToken) env.OMB_CLI_OWNER_STDIN = "1";
  else delete env.OMB_CLI_OWNER_STDIN;
  if (staticDir) env.OMB_STATIC_DIR = staticDir;
  if (entry.skillsDir && !process.env.OMB_SKILLS_DIR) env.OMB_SKILLS_DIR = entry.skillsDir;
  if (options.label && !process.env.OMB_ENVIRONMENT_LABEL) env.OMB_ENVIRONMENT_LABEL = options.label;
  if (plan) Object.assign(env, { OMB_TUNNEL_SOCKET: plan.origin.socketPath, OMB_SERVES_TUNNEL: "1" });
  const lanRefusal = options.lan ? lanProblem() : null;
  if (lanRefusal) log(lanRefusal);
  if (options.lan && !lanRefusal) env.OMB_LAN = "1";
  else delete env.OMB_LAN;
  const interactive = process.stdout.isTTY === true, mintsAtTerminal = options.pair && interactive && !options.phone && !options.relay && (Boolean(publicUrl) || options.tailscale || env.OMB_LAN === "1" || serviceTrust);
  if ((options.guided && options.pair) || mintsAtTerminal) env.OMB_TERMINAL_START = "1"; else delete env.OMB_TERMINAL_START;
  let logPath: string | undefined;
  let logFd: number | undefined;
  let tailscaleShare: { origin: string; stop(): Promise<void> } | null = null;
  let startupCancelled = false;
  const cancelStartup = () => { startupCancelled = true; };
  process.on("SIGINT", cancelStartup);
  process.on("SIGTERM", cancelStartup);
  let child: ChildProcess;
  try {
    if (options.guided) {
      const logsDir = join(options.dataDir, "logs");
      mkdirSync(logsDir, { recursive: true, mode: 0o700 });
      logPath = join(logsDir, `server-${Date.now()}-${process.pid}.log`);
      logFd = openSync(logPath, "wx", 0o600);
    }
    if (tailscale) {
      const served = await tailscaleServe(tailscale, options.port, { dataDir: options.dataDir, fallbackPorts: DEFAULT_HTTPS_SERVE_PORTS, otherServer: answersAsMausBot });
      const listening = "failure" in served ? tailnetListenFallback(served.failure, tailscale, options.port) : null;
      tailscaleShare = "failure" in served ? listening && { origin: listening.origin, stop: async () => {} } : served;
      if (startupCancelled || !tailscaleShare) throw startupCancelled ? new SetupCancelled() : new Error(`--tailscale: ${explainTailscaleFailure("failure" in served ? served.failure : "unknown")}`);
      Object.assign(env, listening?.env, !("failure" in served) && tailscale.dnsName && new URL(served.origin).port !== "" ? { OMB_TAILNET_NAME: tailscale.dnsName, OMB_TAILNET_SERVED: served.origin } : null); publicUrl = tailscaleShare.origin; // serve on 8443/10000 (443 taken) keeps the tailnet listener too, so saved http://<name>:<port> addresses answer
      log(listening?.line ?? `tailscale: serving ${tailscaleShare.origin} → http://127.0.0.1:${options.port} (only your tailnet can reach it)`);
    }
    if (startupCancelled) throw new SetupCancelled();
    if (publicUrl) env.OMB_PUBLIC_URL = publicUrl;
    // A terminal interrupt reaches the whole foreground group. Only the launcher should forward it.
    child = spawn(entry.command, entry.args, {
      env, detached: drainOnStop, windowsHide: true,
      stdio: [ownerToken ? "pipe" : "ignore", logFd ?? "inherit", logFd ?? "inherit", ...(drainOnStop ? ["ipc" as const] : [])],
    });
    if (ownerToken) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(`${ownerToken}\n`);
      setServeOwnerToken(ownerToken);
    }
  } catch (error) {
    await tailscaleShare?.stop().catch(() => undefined);
    plan?.account?.service.dispose();
    if (plan) cleanupTunnelOrigin(plan.origin);
    if (error instanceof SetupCancelled) {
      log("Startup cancelled. No server was started; your saved work is unchanged.");
      return 130;
    }
    throw error;
  } finally {
    if (logFd !== undefined) closeSync(logFd);
    process.removeListener("SIGINT", cancelStartup);
    process.removeListener("SIGTERM", cancelStartup);
  }
  let exited: number | null = null;
  let tunnel: RunningTunnel | null = null;
  let caddy: RunningCaddy | null = null;
  let stopper: ReturnType<typeof createServeChildStopper> | undefined;
  const childExit = new Promise<number>((done) => {
    child.once("error", () => { exited = 1; done(1); });
    child.once("exit", (code, signal) => { exited = stopper?.isStopping() ? 0 : code ?? (signal === "SIGTERM" || signal === "SIGINT" ? 0 : crashed(null, signal) ? CRASH_EXIT_CODE : 1); done(exited); }); // However it ends during a stop, that is the stop: a server killed over a log it cannot finish is not started again.
  });
  stopper = createServeChildStopper({
    child, childExit, isExited: () => exited !== null, drainOnStop, isReady: () => ready,
    stopEdges: async () => {
      serving.tunnel = null;
      plan?.account?.service.dispose();
      // The gateway and the edge stop accepting before the server they forward to goes away.
      if (tunnel) await tunnel.stop().catch(() => undefined);
      if (caddy) await caddy.stop().catch(() => undefined);
      await tailscaleShare?.stop().catch(() => undefined);
    },
    afterExit: () => { if (plan) cleanupTunnelOrigin(plan.origin); },
  });
  const stop = stopper.stop;
  let ready = false; const onSignal = stopper.onSignal, onReload = () => { if (ready && exited === null && !stopper.isStopping()) try { child.kill("SIGHUP"); } catch {} };
  // The guided server lives in this window and goes with it, even when a write to the closed window ends this process first.
  const onHangUp = options.guided ? onSignal : onReload, onGone = () => { if (options.guided && exited === null) child.kill("SIGTERM"); };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal); if (options.guided || process.platform !== "win32") process.on("SIGHUP", onHangUp); process.on("exit", onGone);

  const terminal = options.guided ? personsTerminal(process.stdout) : undefined;
  const settle = options.guided ? starting(terminal, log) : () => undefined;
  try {
    const readyTimeoutMs = serveReadyTimeoutMs(env);
    for (const deadline = Date.now() + readyTimeoutMs; Date.now() < deadline && exited === null && !stopper.isStopping(); await new Promise((r) => setTimeout(r, 250))) {
      if (await serverUp(options.port, child.pid)) break;
    }
    settle();
    if (exited !== null) {
      if (exited !== 0) log(`OpenMausBot could not start.${logPath ? ` Details: ${logPath}` : " See the output above."}`);
      return exited;
    }
    if (stopper.isStopping()) return await childExit;
    if (!(await serverUp(options.port, child.pid))) {
      console.error(`OpenMausBot did not become ready within ${describeMs(readyTimeoutMs)}.${logPath ? ` Details: ${logPath}` : " See its output above."}`);
      await stop();
      return 1;
    }
    ready = true; if (stopper.isStopping() || exited !== null) return await childExit;
    if (options.domain && caddyBinary) {
      try {
        caddy = await startCaddy({ binary: caddyBinary, dataDir: options.dataDir, domain: options.domain, appPort: options.port, webhookPort: Number(env.OMB_WEBHOOK_PORT), log });
        log(`https: Caddy serves ${publicUrl} → http://127.0.0.1:${options.port}; it gets the certificate from Let's Encrypt once DNS for ${options.domain} points at this machine`);
        void caddy.exited.then((code) => {
          if (!stopper.isStopping()) log(`caddy: stopped (exit ${code ?? "signal"}); ${publicUrl} is no longer served. Stop and start the server again.`);
        });
      } catch (error) {
        console.error(`--domain: ${message(error)}`);
        await stop();
        return 1;
      }
    }
    if (plan && child.pid) {
      tunnel = startTunnel({
        dataDir: options.dataDir,
        access: plan.access,
        originTarget: { pid: child.pid, socketPath: plan.origin.socketPath },
        binaryPath: plan.binary,
        guardian: plan.guardian,
        onState: (state) => log(describeTunnelState(state, plan.access.endpoint)),
      });
      tunnel.started.catch((error: unknown) => log(`tunnel: ${message(error)}`));
      serving.tunnel = tunnel;
      void plan.account?.service.restore().catch(() => undefined);
    }
    const described = await api(options.port, "/.well-known/openmausbot/environment").catch(() => null);
    const route: Route | null = plan ? "tunnel" : options.domain ? "domain" : tailscaleShare ? "tailscale" : publicUrl ? "public-url" : env.OMB_LAN === "1" ? "lan" : null;
    const origin = route === "lan" ? lanUrl(options.port, env) : publicUrl ?? null;
    if (options.guided) {
      await sayStarted({ version: serverVersion(), address: `http://127.0.0.1:${options.port}`, log: logPath }, {
        mint: options.pair && !stopper.isStopping() && exited === null ? () => mintCode(place, options.label ? { label: `${options.label} owner` } : {}) : undefined,
        open: async () => options.open !== false && openDashboard(options.port),
      }, terminal, log);
    } else {
      log("");
      log(`MausBot ${serverVersion()} · server "${described?.body?.label ?? options.label ?? "this machine"}"`);
      log(`data: ${options.dataDir}`);
      log(describeBrowserEngine(browserEngineStatus({ dataDir: options.dataDir })));
    }
    const reach = route && origin && route !== "lan" ? await waitForReach(options.port, origin, route === "public-url" ? 3_000 : 15_000) : undefined;
    const say = (text: string) => log(inMargin(text, terminal));
    if (route && origin && !(options.guided && options.phone && reach?.ok)) for (const line of ["", ...reachLines(route, origin, options.port, command, reach)].slice(options.guided ? 0 : 1)) say(line);
    if (options.pair && (options.phone || options.relay)) {
      if (options.relay) log("");
      if (!stopper.isStopping() && exited === null) await showPhonePairing(place, publicUrl, log, terminal).catch((error: unknown) => say(`no pairing code: ${message(error)}`));
    } else if (options.guided ? options.pair && route : mintsAtTerminal) {
      log("");
      try {
        say(await mintPairing(place, { label: options.label ? `${options.label} owner` : undefined, client: options.client, publicUrl: origin ?? undefined }));
        if (reach && !reach.ok) say("The code works once the address answers.");
      } catch (error) {
        say(`no pairing code: ${message(error)}`);
      }
    } else if (!options.guided && !route) {
      log("");
      for (const line of noRouteLines(options.port, command, !serviceTrust)) log(line);
    } else if (!options.guided && !serviceTrust) {
      log(`Get a pairing code: ${command("pair")}`);
    }
    if (serviceTrust && !(options.pair && interactive)) log(`This shared server takes no pairing commands from this machine. Let people sign in with their email: ${command("access add you@example.com")}\nOr make a code with an admin's token: ${command("pair")}`);
    if (interactive && !options.guided) log(`New code later   ${command("pair")}${serviceTrust ? "   (an admin's token)" : ""}\nStop with Ctrl+C`);
    if (options.guided) log(nextText(command, { routed: Boolean(route), service: endsWithConnection() ? ["service install", ...wayInArgs(options)].join(" ") : undefined }, terminal));
    return await childExit;
  } finally {
    settle();
    setServeOwnerToken(undefined);
    await stop();
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal); process.removeListener("SIGHUP", onHangUp); process.removeListener("exit", onGone);
  }
}

/** A server exiting with RESTART_EXIT_CODE is started again here at the same address, without a second pairing code. */
export async function serveUntilStopped(given: CliOptions, run: (options: CliOptions) => Promise<number> = runServe, now: () => number = Date.now): Promise<number> {
  requireDeclaredNode();
  const policy = restartPolicy(now), options = await onFreePort(given);
  for (let launch = options; ; launch = { ...options, pair: false, open: false }) {
    const code = await run(launch);
    if (!policy.again(code)) return code;
    console.log(`\n${restartLine(code, policy.delayMs())}`); if (policy.delayMs() > 0) await new Promise((resume) => setTimeout(resume, policy.delayMs()));
  }
}

/** Setup imports stay behind the data-dir override: config binds its paths when first imported. */
export async function runOnboardingCommand(
  options: CliOptions,
  io: CliIo = defaultIo(),
  startServer: (options: CliOptions) => Promise<number> = serveUntilStopped,
  flow: { prompts?: SetupIo; phoneSetup?: typeof runPhoneSetup; running?: typeof isWorkspaceRunning; open?: typeof openDashboard } = {},
): Promise<number> {
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true, terminal = personsTerminal(process.stdout);
  if (options.command === "setup" && !interactive) {
    io.error(`Setup needs an interactive terminal. Run ${commandFor(options)("setup")} in a terminal, or start unattended with ${commandFor(options)("serve")}.`);
    return 1;
  }
  process.env.OMB_DATA_DIR = options.dataDir;
  if (await (flow.running ?? isWorkspaceRunning)(options)) {
    if (options.command === "setup") {
      io.error(stopFirstText(commandFor(options)("setup"), `http://127.0.0.1:${options.port}`, personsTerminal(process.stderr)));
      return 1;
    }
    if (options.local || options.tunnel || options.tailscale || options.publicUrl) {
      io.error("This workspace is already running. Stop it before changing local or remote access; the current connection was not changed.");
      return 1;
    }
    const opened = interactive && options.open !== false && await (flow.open ?? openDashboard)(options.port);
    io.log(runningText({ already: true, address: `http://127.0.0.1:${options.port}`, opened }, terminal));
    io.log(nextText(commandFor(options), { already: true }, terminal));
    return 0;
  }
  requireDeclaredNode();
  const { runSetup, isSetupComplete, readCliStartup, saveCliStartup } = await import("./cli-setup.ts");
  const prompts = flow.prompts ?? defaultSetupIo();
  let asked = false;
  try {
    if (options.command === "setup" || !(await isSetupComplete(options.dataDir))) {
      if (!interactive) {
        io.error(`No setup yet. Run ${commandFor(options)("setup")} in an interactive terminal first, or start unattended with ${commandFor(options)("serve")}.`);
        return 1;
      }
      if (!(await runSetup({ dataDir: options.dataDir, port: options.port }, prompts))) return 130;
      asked = true;
    }
    const saved = readCliStartup(options.dataDir);
    // Only setup revisits the access choice; normal starts reuse consent and never turn a local session public.
    let launch = options.command === "setup" ? options : applyStartupPreferences(options, saved);
    if (interactive && options.pair && !options.local && (options.command === "setup" || !saved)) {
      if (!asked) prompts.open("MausBot setup");
      asked = true;
      const result = await (flow.phoneSetup ?? runPhoneSetup)(launch, prompts, {
        accountReady: (value) => !!describeTunnelAccount(createTunnelAccount({ dataDir: value.dataDir, version: reportableServerVersion() }).credentials.read()).email,
        login: (value, ui) => runLogin(value, {
          log: ui.log, error: ui.log,
          ask: (question) => /code/i.test(question) ? ui.secret(question) : ui.ask(question),
        }),
      });
      launch = { ...result.options, phone: result.phone };
      saveCliStartup(options.dataDir, startupPreferences(launch));
    }
    if (asked) prompts.close(options.command === "setup" ? `All set. Start with: ${commandFor(options)()}` : "All set");
    if (options.command === "setup") return 0;
    if (saved && !interactive) io.log("\nWelcome back. Using your saved AI connection.");
    const code = await startServer({ ...launch, guided: interactive });
    if (interactive && code === 0) io.log(stoppedText(commandFor(options)(), terminal));
    return code;
  } catch (error) {
    if (!(error instanceof SetupCancelled)) throw error;
    prompts.close(`Setup stopped. Your AI is saved; ${commandFor(options)(options.command === "setup" ? "setup" : undefined)} goes on from here.`);
    return 130;
  }
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  if (argv[0] === "help" && ["sentinel", "config"].includes(argv[1] ?? "")) argv = [argv[1]!, "--help"];
  if (argv[0] === "sentinel") return runSentinelCli(argv.slice(1));
  if (argv[0] === "config") return (await import("./config-cli.ts")).runConfigCli(argv.slice(1));
  const routed = routeCli(argv); if (routed.headless) return (await import("./headless/main.ts")).runHeadless(routed.argv); argv = routed.argv;
  const parsed = parseArgs(argv);
  if ("error" in parsed) return (await import("./headless/help.ts")).refuse(parsed.error, argv);
  process.env.OMB_DATA_DIR = parsed.dataDir;
  const options = parsed.command === "service" ? parsed : await atRunningServer(parsed);
  switch (options.command) {
    case "setup":
    case "start":
      return runOnboardingCommand(options);
    case "serve":
      return serveUntilStopped(options);
    case "pair":
      return runPair(options);
    case "sessions":
      return runSessions(options);
    case "status":
      return runStatus(options);
    case "login":
      return runLogin(options);
    case "access":
      return runAccess(options);
    case "service":
      return runServiceCommand({
        action: options.serviceAction ?? "install", dataDir: options.dataDir, port: options.port, domain: options.domain, tunnel: options.tunnel,
        tailscale: options.tailscale, publicUrl: options.publicUrl, lan: options.lan, relay: options.relay, label: options.label, sentinel: options.sentinel, drainOnStop: options.drainOnStop, script: process.argv[1] ?? "", node: process.execPath,
      }, { log: (line) => console.log(line), error: (line) => console.error(line) });
    case "fleet":
      if (options.fleetAction === "agent") {
        const layout = fleetLayout();
        await startFleetAgent({
          socketPath: options.socket ?? layout.socketPath,
          group: options.group,
          node: process.execPath,
          script: process.argv[1] ?? "",
          licenseKey: options.licenseKey ?? process.env.OMB_LICENSE_KEY,
        }, { log: (line) => console.log(line) });
        await new Promise<void>((resolveStop) => {
          for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => resolveStop());
        });
        return 0;
      }
      return runFleetCommand({
        action: options.fleetAction as FleetInput["action"],
        slug: options.slug,
        domain: options.domain,
        operator: options.operator ?? process.env.SUDO_USER,
        admins: options.admins ?? [],
        members: options.members ?? [],
        brandFile: options.brandFile,
        anthropicKeyFile: options.anthropicKeyFile,
        cap: options.cap,
        licenseKey: options.licenseKey ?? process.env.OMB_LICENSE_KEY,
        memory: options.memory,
        dryRun: options.dryRun ?? false,
        yes: options.yes ?? false,
        keepData: options.keepData ?? false,
        userAction: options.fleetUserAction,
        email: options.email,
        chatOnly: options.chatOnly,
        node: process.execPath,
        script: process.argv[1] ?? "",
      }, { log: (line) => console.log(line), error: (line) => console.error(line) });
    case "logout":
      return runLogout(options);
    case "version":
      console.log(serverVersion());
      return 0;
    case "browser":
      return runBrowser(options);
    default:
      return (await import("./headless/help.ts")).showUsage(argv);
  }
}
