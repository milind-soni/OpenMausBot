import { randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { DeviceLinks, LinkedComputer } from "./device-links.ts";
import { awayNotice, deviceWord, lendScreenSteps, LENT_PLATFORMS, type LentComputers, type LentPlatform } from "./lent-computers.ts";
import type { LentCopies } from "./lent-copies.ts";
export { LentComputers } from "./lent-computers.ts";

const folder = z.object({ id: z.string().uuid(), name: z.string().min(1).max(120), write: z.boolean() }).strict();
export const sharedComputerRegistration = z.object({
  id: z.string().uuid(), name: z.string().min(1).max(120), environmentId: z.string().uuid(),
  folders: z.array(folder).max(20), terminal: z.boolean(), computer: z.boolean(),
  /** Sent only to a server that advertises lendingDetails; older servers refuse unknown fields. */
  platform: z.enum(LENT_PLATFORMS).optional(),
  /** Its internet connection, for the bots' browsers; sent only to a server that advertises deviceLink. */
  internet: z.boolean().optional(),
  /** Its real Chrome, for the bots' browser; sent only to a server that advertises myChromeLink. */
  chrome: z.boolean().optional(),
  /** It takes and honours run_command's timeout_seconds; sent only to a server that advertises commandTimeouts. Older
   * desktops refuse a job with a field they do not know, and stop every command at 30 seconds. */
  commandTimeouts: z.literal(true).optional(),
  /** It runs a command for up to 900 seconds, not 240; sent only to a server that advertises longCommands. */
  longCommands: z.literal(true).optional(),
  /** It takes edit_file, append_file and delete_file; sent only to a server that advertises fileEdits. */
  fileEdits: z.literal(true).optional(),
  /** It runs the MCP servers this server keeps for it (mcp_tools, mcp_call); sent only to a server that advertises lentMcp. */
  mcpServers: z.literal(true).optional(),
  /** The environment ids of its own OpenMausBot installs, which an MCP server's `runsOn` names; sent with mcpServers. */
  environments: z.array(z.string().uuid()).max(8).optional(),
  /** It passes an MCP call's caller on to the MCP server; sent only to a server that advertises mcpCaller. */
  mcpCaller: z.literal(true).optional(),
  /** It runs several actions at once, never two on its screen; sent only to a server that advertises parallelJobs. Older
   * desktops refuse a second job while one runs, so they keep getting one at a time. */
  parallelJobs: z.literal(true).optional(),
}).strict();
const wireSecrets = z.record(z.string().min(1).max(256), z.string().max(16_384));
/** An MCP server as this server keeps it for a lent computer: that computer starts, or reaches, exactly this and nothing else. */
export const lentMcpServer = z.union([
  z.object({ name: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/u), command: z.string().min(1).max(1_024), args: z.array(z.string().max(4_096)).max(64), env: wireSecrets }).strict(),
  z.object({ name: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/u), url: z.string().min(1).max(2_048), type: z.enum(["http", "sse"]), headers: wireSecrets }).strict(),
]);
export type LentMcpServer = z.infer<typeof lentMcpServer>;
export const sharedComputerOperation = z.object({
  computer_id: z.string().uuid(),
  action: z.enum(["list_files", "read_file", "write_file", "edit_file", "append_file", "delete_file", "run_command", "computer_tools", "computer_call", "mcp_tools", "mcp_call"]),
  folder_id: z.string().uuid().optional(), path: z.string().max(2048).optional(),
  content: z.string().max(350_000).optional(), encoding: z.enum(["utf8", "base64"]).optional(),
  old_text: z.string().min(1).max(350_000).optional(), new_text: z.string().max(350_000).optional(),
  expected_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  command: z.string().max(8000).optional(), timeout_seconds: z.number().int().min(1).max(900).optional(), tool_name: z.string().max(256).optional(),
  arguments: z.record(z.string(), z.unknown()).optional(), server: lentMcpServer.optional(),
}).strict();
/** Which bot and conversation made an MCP call: a hint for the MCP server, never proof of identity. Only this server's
 * own lent-MCP route sets it; a bot's shared_computer operation can't (sharedComputerOperation refuses the field). */
export type McpCaller = { botId: string; threadId: string };
type Registration = z.infer<typeof sharedComputerRegistration>;
type Operation = z.infer<typeof sharedComputerOperation> & { caller?: McpCaller };
const COMMAND_SECONDS = 120;
const OLD_MAX_COMMAND_SECONDS = 240;
/** The desktop gives a server's first start (a package runner fetching it) 130 seconds and a tool call 300. */
const MCP_DEADLINE_MS = { mcp_tools: 145_000, mcp_call: 315_000 } as const;
/** How long an MCP call waits behind the computer's current action, since an engine calls its tools side by side. */
const MCP_QUEUE_MS = 30_000;
const isMcp = (operation: Pick<Operation, "action">): operation is Operation & { action: "mcp_tools" | "mcp_call" } => operation.action === "mcp_tools" || operation.action === "mcp_call";
/** How many actions a computer that runs them side by side takes at once. */
const SIDE_BY_SIDE = 4;
const onScreen = (operation: Pick<Operation, "action">) => operation.action.startsWith("computer_");
/** Whether `operation` must wait: an older desktop runs one action at a time; one that runs them side by side never
 * runs two on its screen at once. */
const busyFor = (entry: { registration: Registration; jobs: Map<string, { operation: Pick<Operation, "action"> }> }, operation: Operation) =>
  !entry.registration.parallelJobs ? entry.jobs.size >= 1
    : entry.jobs.size >= SIDE_BY_SIDE || (onScreen(operation) && [...entry.jobs.values()].some(job => onScreen(job.operation)));
/** A command's deadline is its own limit on the desktop plus time for the result to come back. */
const jobDeadlineMs = (registration: Registration, operation: Operation) =>
  isMcp(operation) ? MCP_DEADLINE_MS[operation.action]
    : operation.action === "run_command" && registration.commandTimeouts ? (operation.timeout_seconds ?? COMMAND_SECONDS) * 1000 + 15_000 : 45_000;
/** The registering session alone may poll, answer and disconnect; only that person's bot turns may see or use it. */
export type SharedComputerOwner = { session: string; person: string };
export type SharedComputerStatus = {
  id: string; name: string; online: boolean; busy: boolean; lastSeenAt: number;
  scopes: { folders: { id: string; name: string; write: boolean }[]; terminal: boolean; screen: boolean; internet: boolean; chrome: boolean };
};
/** A computer lent now or before: what the person's own Cloud page shows, online or not, across restarts. */
export type KnownLentComputer = {
  id: string; name: string; platform: "darwin" | "win32" | "linux" | null; online: boolean; busy: boolean; lent: boolean;
  lastSeenAt: number; lastUsedAt: number | null; scopes: { folders: number; terminal: boolean; screen: boolean; internet: boolean; chrome: boolean };
  /** The person typed this turn's line on it: the session that sent the line lends it, online now. */
  typing?: true;
  /** Local environment UUIDs reported by this desktop, for strong cross-source device correlation. */
  environments?: string[];
};
/** The bot an action is for, so the lent computer's menu can name it with its colour. */
export type ActingBot = { name: string; color: string };
type Job = {
  id: string; operation: Operation; by?: ActingBot; active: () => boolean; sent: boolean; leased: boolean; resolve: (result: unknown) => void; reject: (error: Error) => void;
  timer: NodeJS.Timeout; delivery?: NodeJS.Timeout;
};
/** One workflow's use of a lent screen: until it is released, no other screen action comes between its own. */
export interface ScreenHold { release(): void }
type Computer = { registration: Registration; owner: SharedComputerOwner; secret: string; seen: number; jobs: Map<string, Job>; wake?: () => void; polls: number };
const failure = (message: string, status = 409) => Object.assign(new Error(message), { status });
const TOTAL = 100;
const RETAIN_MS = 14 * 24 * 60 * 60_000;
/** The desktop leases a job before it runs it, so a job not leased by then went to a poll whose answer never arrived. */
const DELIVERY_MS = 10_000;
/** How long a request waits for a computer seen this recently to finish reconnecting. */
const RECONNECTING_MS = 60_000;
const RECONNECT_WAIT_MS = 15_000;
/** Longer than a desktop takes to notice a wake (the Admin's power read, then its own 15 s session read, about 75 s at
 * worst): while a Cloud sleeps its desktops stop calling, so a computer lent to it is not offline, just not back yet. */
const WAKE_WAIT_MS = 90_000;
const OFFLINE = "This shared computer is offline. Keep its desktop app open; do not substitute files on the server.";
const RESTARTING = "This server is restarting. Lending resumes by itself once it is back.";
const lentButOffline = (name: string, seen: number, device: "PC" | "Mac" | "computer" = "computer") => `${name} is lent but has been offline for ${Math.max(1, Math.round((Date.now() - seen) / 60_000))} min: OpenMausBot on it is closed, the ${device} is asleep or locked, or its desktop app is signed out of MausBot Cloud. Tell the person in one sentence to open OpenMausBot on that ${device}; do not substitute files on the server.`;

/** Aborts when the client of a long poll goes away before it is answered. */
export function responseGone(res: { once(event: "close", listener: () => void): unknown; readonly writableEnded: boolean }): AbortSignal {
  const gone = new AbortController();
  res.once("close", () => { if (!res.writableEnded) gone.abort(); });
  return gone.signal;
}

/** The desktop's grant is the authority and checks every operation again; the server just never queues work outside what it lends. */
export function sharedComputerScopeRefusal(registration: Registration, operation: Pick<Operation, "action" | "folder_id" | "server">, askTool: string | null = null): string | null {
  switch (operation.action) {
    case "mcp_tools":
    case "mcp_call": {
      const device = deviceWord(registration.platform);
      if (!registration.mcpServers) return `${registration.name} runs an older OpenMausBot that can't run MCP servers for this server. Tell the person in one sentence to update OpenMausBot on that ${device}.`;
      if (!operation.server) return "Name the MCP server.";
      if (!("command" in operation.server) || registration.terminal) return null;
      // Security: a command server starts a program on the person's computer, which is what its terminal switch lends.
      const starts = `${operation.server.name} starts a program on ${registration.name}, which doesn't let this server run programs right now.`;
      return askTool ? `${starts} Call ${askTool} with need "terminal" and why: it asks them with a one-tap Turn on, and you carry on once it's on. Never run it another way or anywhere else.`
        : `${starts} Tell the person in one sentence that they can turn on "Let Clouds run commands on this ${device}" from the OpenMausBot icon in its ${device === "Mac" ? "menu bar" : "taskbar"}.`;
    }
    case "run_command":
      if (!registration.terminal && askTool) return `${registration.name} doesn't let this Cloud run commands right now. Call ${askTool} with need "terminal" and why: it asks them with a one-tap Turn on, and you carry on once it's on. Never run the command another way or anywhere else.`;
      return registration.terminal ? null : `${registration.name} does not lend its terminal, so commands cannot run there. Do not try to run the command another way or anywhere else; use its folders, or tell the person in one sentence what to run themselves, or, when it is their own Cloud, that they can turn on "Let Clouds run commands on this ${deviceWord(registration.platform)}" from the OpenMausBot icon in its menu bar or taskbar.`;
    case "computer_tools":
    case "computer_call":
      if (!registration.computer && askTool) return `Apps and screen are not lent to this Cloud right now. ${askHint(askTool, "screen")}`;
      return registration.computer ? null : `Apps and screen are not lent to this server. ${lendScreenSteps(deviceWord(registration.platform))}`;
    case "list_files":
    case "read_file":
    case "write_file":
    case "edit_file":
    case "append_file":
    case "delete_file": {
      const lent = registration.folders.find(entry => entry.id === operation.folder_id);
      // On the person's own Cloud the bot can say where a folder is lent from; an ask can't lend one.
      if (!lent) return askTool ? `That folder isn't lent to this Cloud: use a folder_id list_shared_computers gives. If the folder they mean isn't there, say in one sentence that they can share it from the OpenMausBot desktop app, under Files.` : "This folder has not been shared with this server.";
      if (operation.action === "list_files" || operation.action === "read_file") return null;
      if (!lent.write) return "This folder is read-only.";
      return operation.action === "write_file" || registration.fileEdits ? null
        : `${registration.name} runs an older OpenMausBot that only writes whole files: read the file and write it whole with write_file, and tell the person that updating OpenMausBot there lets you change files by a passage.`;
    }
  }
}

/** What a bot does on the person's own Cloud when their computer can't give what it needs: ask, never explain the fix. */
const askHint = (askTool: string, need: "screen" | "folders" | "terminal") =>
  `Call ${askTool} with need "${need}" and what you want to do: it asks them with a one-tap Turn on, and you carry on once it's on. Don't explain the fix in chat, and don't use your own cloud computer instead unless they ask.`;

/** The person behind a request proven for this exact turn generation, not stopped, from a person's message; anything else is nobody. */
export function provenRequestPerson(
  request: { messageId?: string; generations: ReadonlySet<string>; stopped?: boolean } | undefined,
  generation: string,
  personOf: (messageId: string) => string | undefined,
): string | null {
  if (!request?.messageId || request.stopped || !request.generations.has(generation)) return null;
  return personOf(request.messageId) ?? null;
}

/** In-memory rendezvous: authority stays on the desktop, and restart/disconnect never replays an operation with an unknown outcome.
 * Keyed by registering session and desktop id, so no other session takes over an id and a turn sees only its person's computers. */
export class SharedComputers {
  private computers = new Map<string, Computer>();
  private closed = false;
  private sessionLive: (id: string) => boolean;
  private lent: LentComputers | undefined;
  private links: Pick<DeviceLinks, "drop"> | undefined;
  /** A Cloud home's copies of lent folders: what a computer that is away still lends (server/lent-copies.ts). */
  private copies: Pick<LentCopies, "away" | "answer"> | undefined;
  /** A computer connected, changed what it lends, or stopped. */
  changed: () => void = () => {};
  /** When this server last woke from sleep; null when it never slept (off a Cloud home, or a plain restart). */
  wokeAt: () => number | null = () => null;
  /** On the person's own Cloud, the bots' tool that asks them to turn on what their computer doesn't give now. */
  askTool: string | null = null;
  constructor(sessionLive: (id: string) => boolean, lent?: LentComputers, links?: Pick<DeviceLinks, "drop">, copies?: Pick<LentCopies, "away" | "answer">) {
    this.sessionLive = sessionLive; this.lent = lent; this.links = links; this.copies = copies;
  }
  private static key(session: string, id: string) { return `${session}\n${id}`; }
  register(registration: Registration, owner: SharedComputerOwner, secret: string) {
    if (this.closed) throw failure(RESTARTING, 503);
    if (!/^[a-f0-9]{64}$/.test(secret)) throw failure("Invalid computer credential", 400);
    const key = SharedComputers.key(owner.session, registration.id);
    const old = this.computers.get(key);
    // Same session, same person: refresh it. Its person changed (a server that became, or stopped being, one person's own):
    // it is replaced below, so it is found under the key its session has now.
    if (old && old.owner.person === owner.person) {
      this.authorize(registration.id, owner.session, secret);
      // Its link was let in for the internet connection and Chrome as lent then: lent or taken back since, the link starts over.
      if ((old.registration.internet === true) !== (registration.internet === true) || (old.registration.chrome === true) !== (registration.chrome === true)) this.links?.drop(key);
      old.registration = registration; old.seen = Date.now();
      this.remember(registration, old.owner.person, owner.session);
      this.changed();
      return;
    }
    // Its person changed: the former person's record of it is no longer lent, not merely away.
    if (old) this.lent?.stopped(old.owner.person, registration.id);
    this.reap();
    // A new id from the same session replaces its entry; no other session can reach, replace or squat this key.
    for (const [stale, entry] of this.computers) {
      if (entry.owner.session !== owner.session) continue;
      this.computers.delete(stale); entry.wake?.(); this.links?.drop(stale);
      for (const job of entry.jobs.values()) this.finish(entry, job, failure("This computer's access changed. An in-flight action may have completed; inspect before retrying."));
    }
    if (this.computers.size >= TOTAL) throw failure("Too many shared computers");
    this.computers.set(key, { registration, owner: { ...owner }, secret, seen: Date.now(), jobs: new Map(), polls: 0 });
    this.remember(registration, owner.person, owner.session);
    this.changed();
  }
  private remember(registration: Registration, person: string, session: string) {
    this.lent?.connected(person, { id: registration.id, name: registration.name, platform: registration.platform,
      folders: registration.folders.length, terminal: registration.terminal, screen: registration.computer, internet: registration.internet === true, chrome: registration.chrome === true,
      ...(registration.environments ? { environments: registration.environments } : {}), session });
  }
  private reap() {
    for (const [key, entry] of this.computers) {
      if (entry.jobs.size === 0 && (!this.sessionLive(entry.owner.session) || Date.now() - entry.seen > RETAIN_MS)) { this.computers.delete(key); this.links?.drop(key); }
    }
  }
  private wakeLeft() {
    const at = this.wokeAt();
    return at === null ? 0 : Math.max(0, at + WAKE_WAIT_MS - Date.now());
  }
  /** A computer lent here and not stopped, which a server that just woke should wait for: known even after a boot that lost the live list. */
  private lentAndExpected(principal: string, id: string) {
    return this.lent?.list(principal).some(record => record.id === id && record.stoppedAt === null) ?? false;
  }
  private online(entry: Computer) { return this.sessionLive(entry.owner.session) && Date.now() - entry.seen < 40_000; }
  /** One computer can be registered twice after the desktop pairs again: the old session stays signed in, so its entry
   * remains, and it is the one inserted first. A request or the known list has to use the entry that is polling. */
  private prefer(current: Computer | undefined, candidate: Computer): Computer {
    if (!current) return candidate;
    const currentOnline = this.online(current);
    const candidateOnline = this.online(candidate);
    if (candidateOnline !== currentOnline) return candidateOnline ? candidate : current;
    return candidate.seen >= current.seen ? candidate : current;
  }
  private chosen(principal: string, id: string): Computer | undefined {
    let best: Computer | undefined;
    for (const candidate of this.computers.values()) {
      if (candidate.registration.id !== id || candidate.owner.person !== principal) continue;
      best = this.prefer(best, candidate);
    }
    return best;
  }
  /** The desktop takes a 401 or 403 for a lost sign-in and signs in again, so a stopping server answers 503. */
  private authorize(id: string, session: string, secret: string) {
    if (this.closed) throw failure(RESTARTING, 503);
    const entry = this.computers.get(SharedComputers.key(session, id));
    if (!entry || !this.sessionLive(session) || !/^[a-f0-9]{64}$/.test(secret) || !timingSafeEqual(Buffer.from(secret), Buffer.from(entry.secret))) throw failure("Shared computer is disconnected or not authorized", 403);
    return entry;
  }
  /** Some computer is lent here, online or away: only then do the bots of a server that takes its admins' computers see the tools. */
  anyLent(): boolean { return this.computers.size > 0 || (this.lent?.any() ?? false); }
  list(principal: string | null) {
    if (!principal) return [];
    return [...this.computers.values()].filter(entry => entry.owner.person === principal && this.online(entry)).map(({ registration: { platform, ...rest } }) => ({ ...rest, ...(platform ? { device: deviceWord(platform) } : {}) }));
  }
  /** What each of this person's online computers lends: its apps and screen, its terminal. */
  lendingNow(principal: string | null): { id: string; name: string; platform?: LentPlatform; computer: boolean; terminal: boolean }[] {
    if (!principal) return [];
    return [...this.computers.values()].filter(entry => entry.owner.person === principal && this.online(entry))
      .map(({ registration: { id, name, platform, computer, terminal } }) => ({ id, name, ...(platform ? { platform } : {}), computer, terminal }));
  }
  /** The computer of this person's that `runsOn` names: online now (and what it lends), else as last known, else neither.
   * It is known by its installs' environment ids, or, from a desktop that never said them, by its name. */
  runsOn(principal: string | null, runsOn: { environmentId: string; label: string }): {
    online: { id: string; name: string; platform: LentPlatform | null; terminal: boolean; mcpServers: boolean } | null;
    known: { name: string; platform: LentPlatform | null; lent: boolean } | null;
  } {
    if (!principal) return { online: null, known: null };
    const names = (environments: readonly string[] | undefined, name: string) => environments?.includes(runsOn.environmentId) ?? name === runsOn.label;
    const entry = [...this.computers.values()].find((candidate) => candidate.owner.person === principal && this.online(candidate) && names(candidate.registration.environments, candidate.registration.name));
    const record = this.lent?.list(principal).find((candidate) => names(candidate.environments, candidate.name));
    return {
      online: entry ? { id: entry.registration.id, name: entry.registration.name, platform: entry.registration.platform ?? null, terminal: entry.registration.terminal, mcpServers: entry.registration.mcpServers === true } : null,
      known: record ? { name: record.name, platform: record.platform, lent: record.stoppedAt === null } : null,
    };
  }
  /** This person's online computers that run MCP servers for this server, each with the session that lent it and its first
   * install's environment id: where a server added here that needs their computer is marked as running. */
  mcpLenders(principal: string | null): { id: string; name: string; platform: LentPlatform | null; session: string; environmentId: string; seen: number }[] {
    if (!principal) return [];
    return [...this.computers.values()].filter((entry) => entry.owner.person === principal && this.online(entry) && entry.registration.mcpServers === true && entry.registration.environments?.length)
      .map((entry) => ({ id: entry.registration.id, name: entry.registration.name, platform: entry.registration.platform ?? null, session: entry.owner.session, environmentId: entry.registration.environments![0]!, seen: entry.seen }))
      .sort((a, b) => b.seen - a.seen);
  }
  /** Every computer this person lent, now or before, newest first: online, offline since, or no longer lent.
   * `sending`: the session that sent this turn's line. The desktop lends its computer with its window's own session, so
   * an online computer lent by that session is the one they type on: marked, and put first. */
  known(principal: string | null, sending?: string): KnownLentComputer[] {
    if (!principal) return [];
    const typing = sending === undefined ? undefined
      : [...this.computers.values()].find(entry => entry.owner.person === principal && entry.owner.session === sending && this.online(entry));
    const records = this.lent?.list(principal) ?? [];
    const known = records.map((record): KnownLentComputer => {
      const entry = this.chosen(principal, record.id);
      const environments = entry?.registration.environments ?? record.environments;
      return { ...(record.id === typing?.registration.id ? { typing: true as const } : {}), id: record.id, name: record.name, platform: record.platform, online: entry ? this.online(entry) : false, busy: (entry?.jobs.size ?? 0) > 0,
        lent: record.stoppedAt === null, lastSeenAt: entry ? Math.max(entry.seen, record.lastSeenAt) : record.lastSeenAt, lastUsedAt: record.lastUsedAt,
        scopes: { folders: record.folders, terminal: record.terminal, screen: record.screen, internet: record.internet === true, chrome: record.chrome === true },
        ...(environments?.length ? { environments } : {}) };
    });
    // Two computers with one name share one record, kept for the newer, so the one they type on can have none: listed live.
    const unrecorded = typing && !records.some(record => record.id === typing.registration.id) ? [typing] : [];
    return [
      ...unrecorded.map(({ registration, jobs, seen }): KnownLentComputer => ({ typing: true, id: registration.id, name: registration.name, platform: registration.platform ?? null,
        online: true, busy: jobs.size > 0, lent: true, lastSeenAt: seen, lastUsedAt: null,
        scopes: { folders: registration.folders.length, terminal: registration.terminal, screen: registration.computer, internet: registration.internet === true, chrome: registration.chrome === true },
        ...(registration.environments?.length ? { environments: registration.environments } : {}) })),
      ...known.filter(computer => computer.typing), ...known.filter(computer => !computer.typing),
    ];
  }
  /** For a bot: which known computer is offline and since when, and the sentence to say; nothing while one is online. */
  away(principal: string | null) {
    if (!principal) return {};
    const online = this.list(principal);
    return { ...awayNotice(this.lent?.list(principal) ?? [], new Set(online.map(registration => registration.id)), this.askTool), ...this.copies?.away(principal, online) };
  }
  /** For a bot: how the person lends apps and screen, when an online computer of theirs lends neither. */
  screenNotLent(principal: string | null): { screen?: string } {
    if (!principal) return {};
    const entry = [...this.computers.values()].find(candidate => candidate.owner.person === principal && this.online(candidate) && !candidate.registration.computer);
    if (!entry) return {};
    if (this.askTool) return { screen: `${entry.registration.name} doesn't lend its apps and screen right now. To use them, ${askHint(this.askTool, "screen").replace(/^Call/, "call")}` };
    return { screen: `${entry.registration.name} does not lend its apps and screen. ${lendScreenSteps(deviceWord(entry.registration.platform))}` };
  }
  /** A computer that lends its internet connection but is away: the bots' browsers here use My Cloud's own connection
   * meanwhile, and say so once. Nothing while one is online, or when none lends it. */
  internetAway(principal: string): { away: "PC" | "Mac" | "computer" } | null {
    const online = new Set(this.list(principal).map(registration => registration.id));
    const lending = (this.lent?.list(principal) ?? []).filter(record => record.internet === true && record.stoppedAt === null);
    if (!lending.length || lending.some(record => online.has(record.id))) return null;
    return { away: deviceWord(lending[0]!.platform) };
  }
  /** The computer lending its Chrome, preferring the online one lent by `sending` (the session typing now), else the newest; null when none lends it. */
  chromeLender(principal: string, sending?: string): { name: string; device: "PC" | "Mac" | "computer"; online: boolean } | null {
    if (sending !== undefined) {
      const typing = [...this.computers.values()].find(entry => entry.owner.person === principal && entry.owner.session === sending && entry.registration.chrome === true && this.online(entry));
      if (typing) return { name: typing.registration.name, device: deviceWord(typing.registration.platform), online: true };
    }
    const record = (this.lent?.list(principal) ?? []).find(candidate => candidate.chrome === true && candidate.stoppedAt === null);
    if (!record) return null;
    return { name: record.name, device: deviceWord(record.platform), online: this.list(principal).some(registration => registration.id === record.id) };
  }
  /** The registered computer behind a device link: the same session and secret as its poll. */
  linkable(id: string, session: string, secret: string): LinkedComputer {
    const entry = this.authorize(id, session, secret);
    entry.seen = Date.now();
    return { key: SharedComputers.key(session, id), person: entry.owner.person, computerId: id, session, internet: entry.registration.internet === true, chrome: entry.registration.chrome === true, seenAs: null,
      live: () => this.sessionLive(session), used: () => this.lent?.used(entry.owner.person, id) };
  }
  status(principal: string | null): SharedComputerStatus[] {
    if (!principal) return [];
    this.reap();
    const shown = new Map<string, Computer>();
    for (const entry of this.computers.values()) {
      if (entry.owner.person !== principal) continue;
      shown.set(entry.registration.id, this.prefer(shown.get(entry.registration.id), entry));
    }
    return [...shown.values()].map(entry => ({
      id: entry.registration.id, name: entry.registration.name, online: this.online(entry), busy: entry.jobs.size > 0, lastSeenAt: entry.seen,
      scopes: {
        folders: entry.registration.folders.map(({ id, name, write }) => ({ id, name, write })),
        terminal: entry.registration.terminal, screen: entry.registration.computer, internet: entry.registration.internet === true, chrome: entry.registration.chrome === true,
      },
    }));
  }
  /** The newest poll wins: one whose client dropped never takes the next job, and the reconnecting desktop is not refused. */
  /** `person`: who the polling session is now; when it is no longer who registered, the computer is dropped (403) so the
   * desktop connects again under its current key. */
  async poll(id: string, session: string, secret: string, gone?: AbortSignal, person?: string) {
    const entry = this.authorize(id, session, secret);
    if (person !== undefined && person !== entry.owner.person) {
      this.disconnect(id, session, secret);
      throw failure("This computer's access changed. Connect it again.", 403);
    }
    const mine = ++entry.polls;
    entry.wake?.();
    entry.seen = Date.now();
    this.lent?.seen(entry.owner.person, id);
    const next = () => {
      if (entry.polls !== mine || gone?.aborted) return null;
      for (const job of entry.jobs.values()) {
        if (!job.active()) { this.finish(entry, job, failure("The requesting turn ended")); continue; }
        if (!job.sent) { this.send(entry, job); return { id: job.id, operation: job.operation, ...(job.by ? { by: job.by } : {}) }; }
      }
      return null;
    };
    const queued = next();
    if (queued) return queued;
    await new Promise<void>(resolve => {
      const wake = () => { clearTimeout(timer); gone?.removeEventListener("abort", wake); if (entry.wake === wake) entry.wake = undefined; resolve(); };
      const timer = setTimeout(wake, 20_000);
      gone?.addEventListener("abort", wake, { once: true });
      entry.wake = wake;
    });
    this.authorize(id, session, secret);
    // A poll whose client already left, or that a newer poll replaced, must not mark this registration
    // just seen. After a re-pair that would make the old session look like the live one.
    if (entry.polls === mine && !gone?.aborted) {
      entry.seen = Date.now();
      this.lent?.seen(entry.owner.person, id);
    }
    return next();
  }
  private send(entry: Computer, job: Job) {
    job.sent = true;
    job.delivery = setTimeout(() => {
      if (job.leased || entry.jobs.get(job.id) !== job) return;
      entry.jobs.delete(job.id);
      job.id = randomUUID(); job.sent = false;
      entry.jobs.set(job.id, job); entry.wake?.();
    }, DELIVERY_MS);
  }
  liveJob(id: string, session: string, secret: string, jobId: string) {
    const entry = this.authorize(id, session, secret);
    entry.seen = Date.now();
    const job = entry.jobs.get(jobId);
    if (job?.sent !== true) return false;
    job.leased = true; clearTimeout(job.delivery);
    return job.active();
  }
  complete(id: string, session: string, secret: string, jobId: string, result: unknown) {
    const entry = this.authorize(id, session, secret);
    const job = entry.jobs.get(jobId);
    if (!job || !job.sent) throw failure("This computer operation expired; it will not be replayed");
    this.lent?.used(entry.owner.person, id);
    this.finish(entry, job, job.active() ? null : failure("The requesting turn ended"), result);
  }
  /** `paused`: the desktop still lends and comes back by itself (waiting for its Cloud sign-in), so it reads as offline,
   * not as no longer lent. Older desktops never send it. */
  disconnect(id: string, session: string, secret: string, paused = false) {
    const entry = this.authorize(id, session, secret);
    if (paused) this.lent?.seen(entry.owner.person, id); else this.lent?.stopped(entry.owner.person, id);
    this.computers.delete(SharedComputers.key(session, id)); entry.wake?.(); this.links?.drop(SharedComputers.key(session, id));
    for (const job of entry.jobs.values()) this.finish(entry, job, failure("Computer disconnected. An in-flight action may have completed; inspect before retrying."));
    this.changed();
  }
  /** That paired session ended: its computers can no longer lend here, even when their desktop never sent its goodbye (it
   * raced the sign-out, or the session was removed from another device). */
  sessionEnded(session: string) {
    let changed = false;
    for (const [key, entry] of this.computers) {
      if (entry.owner.session !== session) continue;
      this.drop(key, entry, "Computer disconnected. An in-flight action may have completed; inspect before retrying.");
      changed = true;
    }
    const survivor = (person: string, id: string) => [...this.computers.values()]
      .find(entry => entry.owner.person === person && entry.registration.id === id && this.sessionLive(entry.owner.session))?.owner.session;
    if (this.lent?.stopEnded(ended => ended === session, survivor)) changed = true;
    if (changed) this.changed();
  }
  /** Before the person removes a computer they lent: refused while it is online (it still lends; turning lending off on it
   * is how that stops), else the paired sessions it lent with, which the caller ends first so a desktop that is merely
   * asleep doesn't connect again on waking. Changes nothing, so a removal that fails part way can be retried. */
  lenders(principal: string | null, id: string): { sessions: string[] } | "online" | "unknown" {
    if (!principal) return "unknown";
    const live = [...this.computers.values()].filter(entry => entry.owner.person === principal && entry.registration.id === id);
    if (live.some(entry => this.online(entry))) return "online";
    const record = this.lent?.list(principal).find(candidate => candidate.id === id);
    if (!live.length && !record) return "unknown";
    // A session that has since lent another computer, online or away, serves that one now: ending it would cut it off too.
    const elsewhere = (session: string) => [...this.computers.values()].some(entry => entry.owner.session === session && entry.registration.id !== id)
      || (this.lent?.list(principal) ?? []).some(other => other.session === session && other.id !== id && other.stoppedAt === null);
    const candidates = [...live.map(entry => entry.owner.session), ...(record?.session ? [record.session] : [])];
    return { sessions: [...new Set(candidates)].filter(session => !elsewhere(session)) };
  }
  /** The person removes a computer they lent that is away: it is no longer listed, nor offered to their bots. "failed": the
   * removal could not be saved, so the record is kept and a retry works. */
  forget(principal: string | null, id: string): "forgotten" | "unknown" | "failed" {
    if (!principal) return "unknown";
    const live = [...this.computers.entries()].filter(([, entry]) => entry.owner.person === principal && entry.registration.id === id);
    const outcome = this.lent?.forget(principal, id) ?? "unknown";
    if (outcome === "failed") return outcome;
    for (const [key, entry] of live) this.drop(key, entry, "This computer was removed. An in-flight action may have completed; inspect before retrying.");
    if (!live.length && outcome === "unknown") return "unknown";
    this.changed();
    return "forgotten";
  }
  private drop(key: string, entry: Computer, why: string) {
    this.computers.delete(key); entry.wake?.(); this.links?.drop(key);
    for (const job of entry.jobs.values()) this.finish(entry, job, failure(why));
  }
  private readonly screenHolds = new Map<string, ScreenHold>();
  holdScreen(principal: string, id: string): ScreenHold {
    const key = `${principal}\u0000${id}`;
    if (this.screenHolds.has(key)) throw failure("This shared computer's screen is already in use.");
    const hold: ScreenHold = { release: () => { if (this.screenHolds.get(key) === hold) this.screenHolds.delete(key); } };
    this.screenHolds.set(key, hold);
    return hold;
  }
  /** Another person's computer answers exactly like one that does not exist. `hold`: the caller's own holdScreen. */
  async request(operation: Operation, principal: string | null, active: () => boolean, by?: ActingBot | null, hold?: ScreenHold): Promise<unknown> {
    if (!principal) throw failure("This conversation cannot use a shared computer: only a conversation started by the person who shared it can.", 403);
    const lent = () => this.chosen(principal, operation.computer_id);
    for (const deadline = Date.now() + RECONNECT_WAIT_MS; ;) {
      const known = lent();
      if (known && this.online(known)) break;
      const reconnecting = known !== undefined && Date.now() - known.seen <= RECONNECTING_MS && Date.now() < deadline;
      const waking = this.wakeLeft() > 0 && (known ? this.sessionLive(known.owner.session) : this.lentAndExpected(principal, operation.computer_id));
      if ((!reconnecting && !waking) || !active()) {
        // Away: its lent folders answer from their copy here, a write to one lent with editing waits for it.
        const copy = active() ? this.copies?.answer(operation, principal, this.list(principal)) : null;
        if (copy) return copy;
        const why = known && this.sessionLive(known.owner.session)
          ? lentButOffline(known.registration.name, known.seen, deviceWord(known.registration.platform))
          : this.offline(principal, operation.computer_id);
        throw failure(this.askTool ? `${why} ${askHint(this.askTool, operation.action === "run_command" ? "terminal" : operation.action.startsWith("computer_") ? "screen" : "folders")}` : why);
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    let entry = lent()!;
    const refusal = sharedComputerScopeRefusal(entry.registration, operation, this.askTool);
    if (refusal) throw failure(refusal, 403);
    if (operation.action === "run_command" && entry.registration.commandTimeouts && !entry.registration.longCommands && (operation.timeout_seconds ?? 0) > OLD_MAX_COMMAND_SECONDS) {
      throw failure(`${entry.registration.name} runs an older OpenMausBot that stops a command after at most ${OLD_MAX_COMMAND_SECONDS} seconds. Give timeout_seconds of ${OLD_MAX_COMMAND_SECONDS} or less, or run longer jobs in the background with output to a file.`, 400);
    }
    const heldByOther = () => {
      const holder = this.screenHolds.get(`${principal}\u0000${operation.computer_id}`);
      return onScreen(operation) && holder !== undefined && holder !== hold;
    };
    for (const until = Date.now() + (isMcp(operation) || hold ? MCP_QUEUE_MS : 0); heldByOther() || busyFor(entry, operation);) {
      if (Date.now() >= until || !active()) throw failure("This shared computer is busy. Wait for its current action to finish.");
      await new Promise(resolve => setTimeout(resolve, 250));
      const again = lent();
      if (!again || !this.online(again)) throw failure(this.offline(principal, operation.computer_id));
      entry = again;
    }
    if (!active()) throw failure("The requesting turn ended", 401);
    const { timeout_seconds: _timeout, ...withoutTimeout } = operation;
    const timed = entry.registration.commandTimeouts ? operation : withoutTimeout;
    const { old_text: _old, new_text: _new, ...withoutEdits } = timed;
    const edited = entry.registration.fileEdits ? timed : withoutEdits;
    const { caller: _caller, ...withoutCaller } = edited;
    const forDesktop = entry.registration.mcpCaller && operation.action === "mcp_call" ? edited : withoutCaller;
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const job: Job = { id, operation: forDesktop, ...(by ? { by: { name: by.name, color: by.color } } : {}), active, sent: false, leased: false, resolve, reject, timer: setTimeout(() => this.finish(entry, job, failure("Computer action timed out. Its outcome is unknown; inspect before retrying.")), jobDeadlineMs(entry.registration, operation)) };
      entry.jobs.set(id, job); entry.wake?.();
    });
  }
  /** A server that just woke holds a bot's look at its computers until one of this person's lent ones is back, or the wait ends. */
  async settledAfterWake(principal: string | null, active: () => boolean): Promise<void> {
    if (!principal) return;
    while (this.wakeLeft() > 0 && active() && this.list(principal).length === 0 && (this.lent?.list(principal) ?? []).some(record => record.stoppedAt === null)) {
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  /** Names the computer and its kind when it is known, so a bot says "your PC" to a Windows user, never "your Mac". */
  private offline(principal: string, id: string): string {
    const known = this.lent?.list(principal).find(computer => computer.id === id);
    if (!known) return OFFLINE;
    const device = deviceWord(known.platform);
    return known.stoppedAt === null
      ? `${known.name} is offline: OpenMausBot on that ${device} is closed, or the ${device} is asleep or off. Ask them to open it; it reconnects by itself. Do not substitute files on the server.`
      : `${known.name} is no longer lent: lending was turned off on that ${device}. Do not substitute files on the server.`;
  }
  close() {
    this.closed = true;
    for (const key of this.computers.keys()) this.links?.drop(key);
    for (const entry of this.computers.values()) {
      entry.wake?.();
      for (const job of entry.jobs.values()) this.finish(entry, job, failure("Workspace stopped. Inspect any in-flight action before retrying."));
    }
    this.computers.clear();
  }
  private finish(entry: Computer, job: Job, error: Error | null, result?: unknown) {
    clearTimeout(job.timer); clearTimeout(job.delivery); entry.jobs.delete(job.id);
    if (error) job.reject(error); else job.resolve(result);
  }
}
