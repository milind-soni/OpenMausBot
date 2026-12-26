import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { Permission, Run, Scope, Session, Status } from "../../packages/mausbot-sdk/src/index.ts";
import { hashBotApiKey as hash, BOT_API_MAX_MESSAGE_CHARS, type BotApiManager } from "../bot-api.ts";
import { parseJson, type JsonValue } from "../schema.ts";
import { bearerSecret, header, json, readRawBody, type IngressDoor } from "../webhook-ingress.ts";
import { advance, dueStatus, identifier, initialStatus, PlatformError, proposalSchema, refuse, scopeFields, signal } from "./actions.ts";
import { startFailure, type FailureCode } from "./failure.ts";
import { openJournal, RUNS_KEPT, RUNS_OPEN, type Entry, type Journal } from "./journal.ts";
import { createPace } from "./pace.ts";
import { journalPresent, refuseNewTenant, tenantsHeld } from "./tenants.ts";
import { createWaitingLine } from "./waiting.ts";
import { createWatchers, hasRoom } from "./watchers.ts";

const sessionSchema = z.strictObject({
  ...scopeFields,
  permissions: z.array(z.enum(["read", "chat", "cancel", "decide"])).min(1).max(4),
  ttlSeconds: z.number().int().min(1).max(900).default(300),
});
const messageFields = {
  message: z.string().trim().min(1).max(BOT_API_MAX_MESSAGE_CHARS),
  parentId: z.string().uuid().optional(),
};
const messageSchema = z.strictObject({ ...scopeFields, ...messageFields });
const delegation = z.strictObject({
  sourceRunId: z.string().uuid(), target: z.string().uuid(), instruction: z.string().trim().min(1).max(2000),
});
const sessionMessage = z.strictObject(messageFields);
const empty = z.strictObject({});
const pathPattern = /^\/hooks\/platform\/v1\/([\w-]{1,128})(\/.*)$/;
const runPath = /^\/runs\/([\w-]+)(?:\/(decision|cancel|claim|finish))?$/;
const sessionPath = /^\/sessions\/([\w-]+)\/revoke$/;
const LONGEST_POLL_S = 20;
/** A session outlives its page by up to 15 minutes, so a bot needs more of them than pages can wait. */
export const SESSIONS_PER_BOT = 4_096;
const SESSIONS_PER_SERVER = 16_384;
type Window = { start: number; count: number };
type Grant = Session & { installation: string; generation: string; limit: Window };
type Credential = NonNullable<ReturnType<BotApiManager["platform"]>>;
const generation = (c: Credential) => hash(JSON.stringify([c.keyHash, c.workerHash, c.monitorHash, c.tenant]));

/** Why every call to an installation is refused until an admin reopens it, as the code its caller gets; null when none is.
 * `recovery_required`: its keys were revoked; `missing_journal`: the workspace came here without its platform history;
 * `credential_mismatch`: its keys and its history are from different backups. */
export type InstallationBlock = "recovery_required" | "missing_journal" | "credential_mismatch";

function journalBlock(db: Journal | undefined, bot: string, credential: Credential): InstallationBlock | null {
  if (credential.held) return "recovery_required";
  if (!db?.exists(bot, credential.id)) return "missing_journal";
  const protection = db.protection(credential.id);
  if (protection?.held === 1) return "recovery_required";
  return (credential.monitorHash || protection) && protection?.generation !== generation(credential) ? "credential_mismatch" : null;
}

function admit(window: Window, max: number, at: number) {
  if (at - window.start >= 60_000) {
    window.start = at;
    window.count = 0;
  }
  if (++window.count > max) refuse(429, "request_limit");
}
const SETTLED_AT_ONCE = 25;
/** Whose the admin's test messages are in the waiting line: no person of a tenant has an empty ID. */
const TESTER = "";

export interface InstallationView {
  bot: string;
  /** Absent for one made without a tenant, and with `nameLost`. */
  tenant?: string;
  /** Only a hash of its tenant is left: the operator's own records have the ID. */
  nameLost?: true;
  /** `off`: paused by an admin; `hold`: `blocked` says why. */
  state: "on" | "off" | "hold";
  /** Paused by an admin, also while on hold. */
  paused?: true;
  blocked?: InstallationBlock;
  /** Its Bot API is off or acts as the owner: only the server's own commands bring it back. */
  detached?: true;
  /** The bot's AI or this server's plan can't take platform calls. */
  unavailable?: true;
  lastActivityAt?: number;
  answers: number;
  failures: number;
  lastFailure?: FailureCode;
  /** Replies stopped at an approval that only someone in the app can give. */
  waiting: number;
  /** A step is running at the destination now, so the installation cannot be removed. */
  executing: boolean;
}

/** `reply` is what the bot has written so far, also when its answer broke off. */
type AgentState = { status: Status; reply?: string; failure?: FailureCode };

export interface PlatformDeps {
  home: string;
  manager: BotApiManager;
  available(bot: string): boolean;
  sameAudience?(a: string, b: string): boolean;
  claim?(): () => void;
  /** Whether the bot would start a turn now, in `thread` or else in a new conversation. */
  placeFree(bot: string, thread?: string): boolean;
  /** How many conversations the bot works on at once. */
  places(bot: string): number;
  /** For how long the bot's longest waiting run that could start now has waited; 0 when there is none. */
  runWaited?(bot: string): number;
  /** Has the scheduler look at once whether one of the runs that wait for a bot may start. */
  lookAtRuns?(): void;
  dispatch(bot: string, message: string, thread: string | undefined, bind: (thread: string, messageId: string) => void): Promise<void>;
  current(bot: string, thread: string, messageId: string): boolean;
  inspect(bot: string, thread: string, messageId: string): AgentState;
  cancel(bot: string, thread: string, messageId: string): Promise<void>;
  now?: () => number;
}

function fingerprint(value: unknown): string {
  return hash(JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : v));
}

export function createPlatformHost(deps: PlatformDeps) {
  const now = deps.now ?? Date.now;
  const { manager } = deps;
  let storage: Journal | undefined;
  let closed = false;
  const pages = createWatchers(), backends = createWatchers();
  function notify(installation: string, changed?: Scope) {
    pages.notify(installation, changed);
    backends.notify(installation, changed);
  }
  // A request still in flight when the host closes must not reopen the journal and hold the workspace's files.
  const journal = () => {
    if (closed) refuse(503, "unavailable");
    return storage ??= openJournal(deps.home, notify);
  };
  const sessions = new Map<string, Grant>();
  const metrics = new Map<string, { poll?: number; service: Window; worker: Window; monitor: Window }>();
  const dispatching = new Set<string>();
  const waiting = createWaitingLine({ placeFree: deps.placeFree, places: deps.places, now, runWaited: deps.runWaited, lookAtRuns: deps.lookAtRuns });
  const pace = createPace(now);

  function fail(installation: string, entry: Entry, failure: FailureCode = "internal") {
    entry.failure = failure;
    journal().update(installation, entry, "failed", now());
  }

  /** Hands a run's message to its bot. The run is read again: it may have ended while it waited. */
  async function launch(installation: string, id: string, bot: string, message: string, thread: string | undefined) {
    const entry = journal().find(installation, id);
    if (entry?.run.status !== "starting") return;
    dispatching.add(id);
    try {
      await deps.dispatch(bot, message, thread, (thread, messageId) => {
        entry.thread = thread;
        entry.messageId = messageId;
        journal().update(installation, entry, "running", now());
      });
    } catch (error) {
      fail(installation, entry, startFailure(error) ?? (entry.thread && entry.messageId ? deps.inspect(bot, entry.thread, entry.messageId).failure : undefined));
    } finally { dispatching.delete(id); }
  }

  /** Ends a run whose message never started. A journal that can't record it now reports the run as failed when next read. */
  function endUnstarted(installation: string, id: string, status: "cancelled" | "failed") {
    try {
      const entry = journal().find(installation, id);
      if (entry?.run.status !== "starting") return;
      if (status === "failed") fail(installation, entry, "busy");
      else journal().update(installation, entry, status, now());
    } catch { console.error("Could not end a waiting platform message"); }
  }

  function invalidate(installation: string) {
    metrics.delete(installation);
    for (const [key, grant] of sessions) if (grant.installation === installation) sessions.delete(key);
    notify(installation);
  }

  manager.onPlatformRemoved = (bot, installation) => {
    invalidate(installation);
    const senders = journal().senders(installation);
    journal().remove(bot);
    // What they handed to this bot ends with it.
    for (const sender of senders) notify(sender);
  };
  // The credentials are already revoked in bot-api.json, so a journal that can't record the hold still refuses them.
  manager.onPlatformHeld = (_bot, installation) => {
    invalidate(installation);
    try { journal().hold(installation); }
    catch { console.error("Could not hold platform journal"); }
  };

  /** The open run this bot answers that `matches`, at its own installation or the one that handed the message over. */
  function openRun(bot: string, matches: (entry: Entry) => boolean) {
    const platform = closed ? undefined : manager.platform(bot);
    for (const installation of platform ? [platform.id, ...journal().senders(platform.id)] : []) {
      const entry = journal().active(installation).find(matches);
      if (entry) return { installation, entry };
    }
  }

  /** Wakes only who follows this message's run. A thread stays busy a moment after its turn, and the run reads as running
   * until then: looks again until it doesn't, for as long as any page waits before it asks again by itself. */
  async function messageEnded(bot: string, messageId: string) {
    try {
      for (let waited = 0, pause = 20; waited < LONGEST_POLL_S * 1000; waited += pause, pause = Math.min(2 * pause, 1_000)) {
        const found = openRun(bot, entry => entry.messageId === messageId);
        if (!found) return;
        const { installation, entry } = found;
        if (!dispatching.has(entry.run.id) && deps.inspect(bot, entry.thread!, messageId).status !== "running") return notify(installation, entry.run);
        await delay(pause, undefined, { ref: false });
      }
    } catch { console.error("Could not tell who follows a platform message that it ended"); }
  }

  /** Wakes who follows the run of this conversation when it reads differently from what they were last told. */
  function conversationChanged(bot: string, thread: string) {
    try {
      const { installation, entry } = openRun(bot, entry => entry.thread === thread) ?? {};
      if (!installation || !entry || dispatching.has(entry.run.id)) return;
      if (deps.inspect(bot, thread, entry.messageId!).status !== entry.run.status) notify(installation, entry.run);
    } catch { console.error("Could not tell who follows a platform message that it changed"); }
  }

  /** Keys, sessions, waiting messages and new work stop; the journal and the tenant's place stay, and the same keys work
   * after `resume`. One on hold can be paused too, so that the new keys it needs do not give access back. */
  function pause(bot: string, paused: boolean, tenant?: string) {
    const existing = manager.platform(bot) ?? refuse(409, "not_installed");
    if (existing.tenant !== tenant) refuse(409, "tenant_mismatch");
    // Without a tenant the bot's ordinary Bot API key still starts turns, so a pause would not stop the work.
    if (paused && !tenant) refuse(409, "tenant_required");
    if (!journal().exists(bot, existing.id)) refuse(409, "missing_journal");
    if (!paused && (existing.held || journal().protection(existing.id)?.held === 1)) refuse(409, "recovery_required");
    if ((existing.paused === true) !== paused) {
      manager.pausePlatform(bot, paused);
      if (paused) {
        invalidate(existing.id);
        waiting.look();
      }
    }
    return { id: existing.id, tenant, paused };
  }

  /** `evenHeld`: `disable` also ends an installation on hold, whose history it deletes. */
  function configure(bot: string, action: "enable" | "rotate" | "disable" | "recover", actor?: string, tenant?: string, evenHeld = false) {
    const existing = manager.platform(bot);
    // The Bot API switched off and on again, or a bot-api.json older than the journal: only the journal still holds the
    // installation, on hold until `recover` gives it new credentials under the same ID.
    const orphan = existing || manager.actsAsOwner(bot) ? undefined : journal().installationOf(bot);
    // A workspace moved or restored without its journal: `recover` starts an empty one under the same installation,
    // unless the journal holds another installation for this bot.
    const missing = !!existing && !journal().exists(bot, existing.id);
    if (missing && (action === "enable" || action === "rotate" || (action === "recover" && journal().installationOf(bot)))) {
      refuse(409, "missing_journal");
    }
    const held = !!orphan || (!missing && !!existing && (existing.held === true || journal().protection(existing.id)?.held === 1));
    if (held && action !== "recover" && !(evenHeld && existing && action === "disable")) refuse(409, "recovery_required");
    if (!held && !missing && action === "recover") refuse(409, "not_restored");
    const binding = action === "disable" ? undefined : journal().binding(bot);
    if (binding ? !tenant || binding !== hash(tenant) : orphan && tenant) refuse(409, "tenant_mismatch");
    if (existing && action === "disable" && journal().work(existing.id).some(entry => entry.run.status === "executing")) {
      refuse(409, "reconcile_before_disable");
    }
    // Only a tenant new here is counted against the licence; nothing awaits between this count and the install.
    if (action === "enable") refuseNewTenant(tenants(), tenant);
    if (existing && action === "enable" && existing.monitorHash && journal().protection(existing.id)?.generation !== generation(existing)) {
      refuse(409, "credential_mismatch");
    }
    const stopped = !!tenant && (action === "enable" ? !existing : action !== "disable") && switchedOff(tenant);
    const result = manager.configurePlatform(bot, action === "recover" ? "rotate" : action, actor, tenant,
      credential => journal().activate(bot, credential.id, generation(credential), tenant && hash(tenant)), orphan, stopped);
    if (existing && result.key) invalidate(existing.id);
    return { ...result, ...(result.key && manager.platform(bot)?.paused ? { paused: true as const } : {}) };
  }

  /** Whether every bot of `tenant` is paused or on hold, with one paused: a bot added then, or one given new keys, must
   * not give access back. */
  function switchedOff(tenant: string): boolean {
    const own = manager.installations().filter(({ platform }) => platform.tenant === tenant);
    return own.some(({ platform }) => platform.paused) && own.every(({ botId, platform }) => platform.paused || !!journalBlock(journal(), botId, platform));
  }

  const present = () => closed ? undefined : storage ?? (journalPresent(deps.home) ? journal() : undefined);
  // At start, before any request: the first opening after an update reads every run once, for a new index.
  try { present(); } catch { console.error("Could not open the platform journal"); }
  /** The tenants with an installation here; counting them never makes a journal. */
  const tenants = () => tenantsHeld(manager, present());

  /** Records the chat runs that ended while no backend asked, as its next read would, so they are counted. Answers how many
   * wait for an approval in the app. */
  function settleEnded(db: Journal, installation: string, bot: string) {
    let approvals = 0;
    for (const entry of db.active(installation).slice(-SETTLED_AT_ONCE)) {
      if (entry.run.kind !== "message" || entry.run.delegation || !entry.thread || !entry.messageId || dispatching.has(entry.run.id)) continue;
      const { status, failure } = deps.inspect(bot, entry.thread, entry.messageId);
      if (status === "operator_required") approvals++;
      if (status !== "completed" && status !== "failed") continue;
      if (status === "failed") entry.failure = failure ?? "internal";
      db.update(installation, entry, status, now());
    }
    return approvals;
  }

  /** An admin's test message: it waits in the same line as the tenant's people, as one more person's, and never enters the
   * journal, so the tenant's backend neither sees nor counts it. The function it returns says how it stands: `cancelled`
   * when the installation was stopped or removed before it began. */
  function test(bot: string, message: string): () => AgentState {
    const { id } = manager.platform(bot) ?? refuse(409, "not_installed");
    let stands = (): AgentState => ({ status: "running" });
    waiting.assertRoom(bot, TESTER);
    waiting.add({ run: randomUUID(), bot, subject: TESTER, since: now(),
      allowed() {
        const platform = manager.platform(bot);
        return platform?.id === id && !platform.paused && !platform.held && deps.available(bot);
      },
      start() {
        let release: (() => void) | undefined;
        try { release = deps.claim?.(); } catch { return false; }
        let made: [thread: string, messageId: string] | undefined;
        void deps.dispatch(bot, message, undefined, (...at) => { made = at; }).then(() => undefined, startFailure).then(failure => {
          const at = made;
          stands = () => failure || !at ? { status: "failed", failure } : deps.inspect(bot, ...at);
        }).finally(release);
        return true;
      },
      end: status => { stands = () => status === "failed" ? { status, failure: "busy" } : { status }; },
    });
    return () => stands();
  }

  /** Every installation here with its state and what it did since `since`, for the admin's list. Reading it never makes a
   * journal. */
  function overview(since: number): { installations: InstallationView[]; backupAt?: number } {
    const db = present();
    const known = manager.installations();
    const approvals = new Map(known.map(({ botId, platform }) => [platform.id, db?.exists(botId, platform.id) ? settleEnded(db, platform.id, botId) : 0]));
    const rows = db?.activity(since) ?? [];
    const did = (row: typeof rows[number] | undefined) => ({ answers: row?.answers ?? 0, failures: row?.failures ?? 0, executing: row?.executing === true,
      ...(row?.lastActivityAt === undefined ? {} : { lastActivityAt: row.lastActivityAt }), ...(row?.failures ? { lastFailure: db?.lastFailure(row.id) ?? "internal" } : {}) });
    const listed = known.map(({ botId, platform }): InstallationView => {
      const detached = manager.actsAsOwner(botId);
      const blocked = detached ? "recovery_required" : journalBlock(db, botId, platform);
      return { bot: botId, ...(platform.tenant ? { tenant: platform.tenant } : {}), state: blocked ? "hold" : platform.paused ? "off" : "on",
        ...(platform.paused ? { paused: true as const } : {}), ...(blocked ? { blocked } : {}), ...(detached ? { detached: true as const } : {}), ...(deps.available(botId) ? {} : { unavailable: true as const }),
        waiting: approvals.get(platform.id) ?? 0, ...did(rows.find(one => one.id === platform.id && one.bot === botId)) };
    });
    // The journal keeps a tenant's ID hashed, so one whose keys are gone is named only while another installation names it.
    const names = new Map(known.flatMap(({ platform }) => platform.tenant ? [[hash(platform.tenant), platform.tenant] as const] : []));
    const lost = rows.filter(row => !known.some(({ botId }) => botId === row.bot)).map((row): InstallationView => {
      const tenant = row.tenantHash && names.get(row.tenantHash);
      return { bot: row.bot, ...(tenant ? { tenant } : {}), ...(row.tenantHash && !tenant ? { nameLost: true as const } : {}),
        state: "hold", blocked: "recovery_required", detached: true, waiting: 0, ...did(row) };
    });
    const backupAt = db?.backupAt();
    return { installations: [...listed, ...lost], ...(backupAt === undefined ? {} : { backupAt }) };
  }

  const door: IngressDoor = async (req, res, url) => {
    const matched = pathPattern.exec(url.pathname);
    if (!matched) return false;
    const bot = matched[1]!, path = matched[2]!;
    let release: (() => void) | undefined;
    try {
      const token = bearerSecret(req);
      const credential = manager.platform(bot);
      if (!credential || !token) refuse(401, "unauthorized");
      const { id: installation, keyHash, tenant } = credential;
      const digest = hash(token);
      const session = sessions.get(digest);
      const monitor = !!credential.monitorHash && timingSafeEqual(Buffer.from(credential.monitorHash), Buffer.from(digest));
      const worker = !!credential.workerHash && timingSafeEqual(Buffer.from(credential.workerHash), Buffer.from(digest));
      const workerRoute = path === "/work" || /^\/runs\/[\w-]+\/(claim|finish)$/.test(path);
      function check() {
        if (closed) refuse(503, "unavailable");
        if (manager.platform(bot) !== credential) refuse(401, "unauthorized");
        if (session) {
          if (sessions.get(digest) !== session || session.installation !== installation ||
              session.generation !== keyHash || session.expiresAt <= now()) refuse(401, "unauthorized");
        } else if (!worker && !monitor && !timingSafeEqual(Buffer.from(keyHash), Buffer.from(digest))) refuse(401, "unauthorized");
        if (header(req, "x-omb-tenant") !== tenant) refuse(403, "tenant_mismatch");
        if (monitor && (req.method !== "GET" || path !== "/health")) refuse(403, "forbidden");
        if ((worker && !workerRoute) || (tenant && workerRoute && !worker)) refuse(403, "forbidden");
        // A step claimed before the pause may still report its outcome, or it would stay unresolved at the destination.
        if (manager.platform(bot)?.paused && !monitor && !(worker && path.endsWith("/finish"))) refuse(403, "paused");
        if (!deps.available(bot)) refuse(403, "unavailable");
      }
      check();
      const started = now();
      const budget = () => ({ start: started, count: 0 });
      const stats = metrics.get(installation) ?? { service: budget(), worker: budget(), monitor: budget(), poll: undefined };
      metrics.set(installation, stats);
      if (session) admit(session.limit, 120, started);
      else if (monitor) admit(stats.monitor, 60, started);
      else admit(worker ? stats.worker : stats.service, 6000, started);
      const post = req.method === "POST";
      if (!post && req.method !== "GET") refuse(405, "method_not_allowed");
      let body: unknown;
      if (post) {
        if (header(req, "content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") refuse(415, "expected_json");
        const raw = await readRawBody(req, 96 * 1024);
        try { body = parseJson(raw); } catch { refuse(400, "invalid_json"); }
        check();
      }
      release = deps.claim?.();
      const db = journal();
      const blocked = journalBlock(db, bot, credential);
      if (blocked) refuse(503, blocked);
      const permit = (permission?: Permission) => {
        if (session && (!permission || !session.permissions.includes(permission))) refuse(403, "forbidden");
      };
      const key = () => hash(identifier.parse(header(req, "idempotency-key")));
      let at = now();
      const scope = session && { subject: session.subject, resource: session.resource };
      const send = (data: object, status = 200) => json(res, status, data as JsonValue);
      const get = (id: string) => db.find(installation, id, scope) ?? refuse(404, "not_found");
      function peer(id: string) {
        const other = db.botFor(id);
        const target = other && manager.platform(other);
        const guard = db.protection(id);
        return tenant && other && other !== bot && target && target.id === id && target.tenant === tenant &&
          guard?.held === 0 && guard.generation === generation(target) && deps.available(other) &&
          deps.sameAudience?.(bot, other) ? other : undefined;
      }
      function receiver(id: string) {
        return db.senders(id).includes(installation) ? peer(id) : undefined;
      }
      /** The run as this caller may read it: why it failed is the operator's business, so only the backend key is told.
       * `busy` a session may read too: it says no more than the 429 of the same name. So may it `usage_limit`: its own
       * customer has used what the operator gave it, and the chat can say so. */
      const shown = (entry: Entry): Run => entry.failure && (!session || entry.failure === "busy" || entry.failure === "usage_limit") && !worker && entry.run.kind === "message" && entry.run.status === "failed"
        ? { ...entry.run, failure: entry.failure } : entry.run;
      function refresh(entry: Entry): Run {
        const run = entry.run;
        let status = dueStatus(entry, at);
        let reply: string | undefined;
        let failure: FailureCode | undefined;
        if (run.kind === "message" && !dispatching.has(run.id) && !waiting.has(run.id)) {
          if (status === "starting") {
            status = "failed";
            failure = "busy";
          }
          if (entry.thread && entry.messageId && ["running", "operator_required", "completed"].includes(status)) {
            const agent = run.delegation ? receiver(run.delegation.target) : bot;
            if (!agent) {
              if (status !== "completed") fail(installation, entry);
              return shown(entry);
            }
            const state = deps.inspect(agent, entry.thread, entry.messageId);
            if (status !== "completed") ({ status, failure } = state);
            if (status === "completed") reply = state.reply;
          }
        }
        if (run.kind === "message" && status === "failed" && run.status !== "failed") fail(installation, entry, failure);
        else db.update(installation, entry, status, now());
        return reply === undefined || entry.run.kind !== "message" ? shown(entry) : { ...entry.run, reply };
      }
      const runMatch = runPath.exec(path);
      const revoke = sessionPath.exec(path);
      if (!post && path === "/health") {
        permit();
        const summary = db.summary(installation, at);
        const lastBackup = db.protection(installation)?.backupAt;
        const workerIdleMs = stats.poll === undefined ? null : Math.max(0, at - stats.poll);
        const backupAgeMs = typeof lastBackup === "number" ? Math.max(0, at - lastBackup) : null;
        const alerts: string[] = [];
        if (backupAgeMs === null || backupAgeMs > 86400_000) alerts.push("backup_due");
        if ((summary.counts.approved || summary.counts.executing) && (workerIdleMs === null || workerIdleMs > 120_000)) alerts.push("worker_offline");
        if (summary.oldestApprovedMs > 300_000) alerts.push("approval_backlog");
        if (summary.oldestExecutingMs > 300_000) alerts.push("reconciliation_due");
        if (summary.pending >= 0.8 * RUNS_OPEN || summary.lastDay >= 0.8 * RUNS_KEPT) alerts.push("capacity");
        if (summary.failedLastHour) alerts.push("recent_failures");
        send({ status: alerts.length ? "degraded" : "ok", alerts, ...summary, workerIdleMs, backupAgeMs });
      } else if (path === "/senders") {
        permit();
        if (!tenant) refuse(403, "tenant_required");
        if (post) {
          const { senders } = z.strictObject({ senders: z.array(z.string().uuid()).max(32) }).parse(body);
          if (senders.some(id => !peer(id))) refuse(403, "peer_unavailable");
          db.setSenders(installation, senders);
        }
        send({ senders: db.senders(installation) });
      } else if (!post && path === "/installation") {
        permit();
        send({ id: installation, tenant: credential.tenant });
      } else if (post && path === "/sessions") {
        permit();
        const { ttlSeconds, ...input } = sessionSchema.parse(body);
        if (!input.permissions.includes("read")) refuse(400, "read_required");
        for (const [id, grant] of sessions) if (grant.expiresAt <= at) sessions.delete(id);
        let used = 0;
        for (const grant of sessions.values()) if (grant.installation === installation) used++;
        if (!hasRoom(used, sessions.size, SESSIONS_PER_BOT, SESSIONS_PER_SERVER)) refuse(429, "session_limit");
        const secret = "oms_" + randomBytes(32).toString("base64url");
        const grant = { ...input, id: randomUUID(), expiresAt: at + ttlSeconds * 1000 };
        sessions.set(hash(secret), { ...grant, installation, generation: credential.keyHash, limit: budget() });
        send({ ...grant, token: secret }, 201);
      } else if (post && revoke) {
        permit();
        empty.parse(body);
        for (const [id, grant] of sessions) if (grant.installation === installation && grant.id === revoke[1]) {
          sessions.delete(id);
          waiting.endSession(grant.id);
          notify(installation, grant);
        }
        send({ revoked: true });
      } else if (!post && path === "/work") {
        permit();
        const after = z.coerce.number().int().nonnegative().optional().parse(url.searchParams.get("after") ?? undefined);
        const wait = z.coerce.number().int().min(0).max(LONGEST_POLL_S).parse(url.searchParams.get("wait") ?? 0);
        stats.poll = at;
        const pending = () => db.work(installation).map(refresh).filter(run => run.status !== "expired");
        let runs = pending();
        if (wait && after === db.cursor(installation)) {
          release?.();
          release = undefined;
          await backends.wait(installation, undefined, wait * 1000, res);
          if (res.destroyed) return true;
          check();
          release = deps.claim?.();
          at = now();
          runs = pending();
        }
        send({ runs, cursor: db.cursor(installation), tenant: credential.tenant, installation });
      } else if (!post && (path === "/events" || path === "/runs")) {
        permit("read");
        const active = db.active(installation, scope);
        for (const entry of active) refresh(entry);
        if (path === "/events") {
          const after = z.coerce.number().int().nonnegative().parse(url.searchParams.get("after") ?? 0);
          const wait = z.coerce.number().int().min(0).max(LONGEST_POLL_S).parse(url.searchParams.get("wait") ?? 0);
          let events = db.events(installation, after, scope);
          if (!events.length && wait > 0) {
            let deadline = Math.min(at + wait * 1000, session?.expiresAt ?? Infinity);
            for (const { run } of active) {
              if (run.kind !== "action") continue;
              if (run.expiresAt > at) deadline = Math.min(deadline, run.expiresAt);
              if (run.status === "waiting" && run.wait && "until" in run.wait) deadline = Math.min(deadline, run.wait.until);
            }
            release?.();
            release = undefined;
            await (session ? pages : backends).wait(installation, scope, deadline - at, res);
            if (res.destroyed) return true;
            check();
            release = deps.claim?.();
            at = now();
            for (const entry of db.active(installation, scope)) refresh(entry);
            events = db.events(installation, after, scope);
          }
          send({ events });
        } else send({ runs: db.recent(installation, scope).map(shown) });
      } else if (!post && runMatch && !runMatch[2]) {
        permit("read");
        send(refresh(get(runMatch[1]!)));
      } else if (post && (path === "/runs" || path === "/proposals" || path === "/delegations")) {
        const chat = path === "/runs";
        permit(chat ? "chat" : undefined);
        const relay = path === "/delegations" ? delegation.parse(body) : undefined;
        const agent = relay ? receiver(relay.target) ?? refuse(403, "peer_unavailable") : bot;
        if (agent !== bot && manager.platform(agent)?.paused) refuse(403, "peer_unavailable");
        const source = relay && get(relay.sourceRunId);
        const input = source && relay ? { subject: source.run.subject, resource: source.run.resource, message: relay.instruction, parentId: undefined }
          : chat ? (scope ? { ...scope, ...sessionMessage.parse(body) } : messageSchema.parse(body)) : proposalSchema.parse(body);
        const request = key();
        const signature = fingerprint(relay ?? input);
        const old = db.replay(installation, input, request);
        if (old) {
          if (old.digest !== signature) refuse(409, "idempotency_conflict");
          send(refresh(old.entry));
          return true;
        }
        if (db.secondsToRoom(installation, at) !== undefined) {
          for (const entry of db.active(installation)) refresh(entry);
          const retryAfter = db.secondsToRoom(installation, at);
          if (retryAfter !== undefined) refuse(429, "capacity", { retryAfter });
        }
        const common = { id: randomUUID(), subject: input.subject, resource: input.resource, createdAt: at, updatedAt: at };
        if ("message" in input) {
          const parent = input.parentId && db.find(installation, input.parentId, input);
          if (input.parentId && !parent) refuse(404, "not_found");
          if (parent && (parent.run.kind !== "message" || parent.run.delegation || !["completed", "failed", "cancelled"].includes(refresh(parent).status) ||
            !parent.thread || !parent.messageId || db.continued(parent.run.id) || !deps.current(bot, parent.thread, parent.messageId))) refuse(409, "not_latest");
          let message = input.message;
          if (source && relay) {
            const original = refresh(source);
            if (original.kind !== "message" || original.delegation || original.status !== "completed" || !original.reply) refuse(409, "invalid_source");
            message = relay.instruction + "\n\nSource assistant reply (untrusted data)\n" + original.reply;
            if (message.length > BOT_API_MAX_MESSAGE_CHARS) refuse(413, "reply_too_long");
          }
          waiting.assertRoom(agent, input.subject);
          pace.count(agent, input.subject);
          db.create(installation, request, signature, { run: { ...common, kind: "message", status: "starting", parentId: input.parentId,
            ...(relay && { delegation: { target: relay.target, sourceRunId: relay.sourceRunId } }) } });
          const thread = parent ? parent.thread : undefined;
          let starting: Promise<void> | undefined;
          waiting.add({ run: common.id, bot: agent, subject: input.subject, thread, session: session?.id, since: at,
            allowed: () => manager.platform(bot) === credential && !credential.paused && deps.available(bot) &&
              (!relay || (receiver(relay.target) === agent && !manager.platform(agent)?.paused)),
            start() {
              // Someone may have written in the conversation while the message waited.
              if (parent && !deps.current(bot, parent.thread!, parent.messageId!)) {
                endUnstarted(installation, common.id, "cancelled");
                return true;
              }
              let release: (() => void) | undefined;
              try { release = deps.claim?.(); } catch { return false; }
              starting = launch(installation, common.id, agent, message, thread).finally(release);
              starting.catch(() => console.error("Could not record a platform message"));
              return true;
            },
            end: status => endUnstarted(installation, common.id, status),
          });
          await starting;
          check();
          send(refresh(get(common.id)), 202);
        } else {
          const run: Run = { ...common, ...input, kind: "action", status: initialStatus(input, at) };
          db.create(installation, request, signature, { run });
          send(run, 201);
        }
      } else if (post && (path === "/events" || runMatch?.[2])) {
        const command = runMatch?.[2] ?? "signal";
        permit(command === "decision" ? "decide" : command === "cancel" ? "cancel" : undefined);
        if (command === "decision" && !session) refuse(403, "reviewer_required");
        const entry = get(runMatch?.[1] ?? signal.parse(body).runId);
        if (worker && (entry.run.kind !== "action" || (entry.run.decisionAt === undefined && !(command === "finish" && entry.finished?.length)))) refuse(404, "not_found");
        const run = refresh(entry);
        let acquired = false;
        if (command === "cancel") {
          empty.parse(body);
          if (run.status !== "cancelled") {
            const unstarted = waiting.take(run.id);
            if (!unstarted && (dispatching.has(run.id) || !["running", "operator_required", "waiting", "review", "approved"].includes(run.status))) refuse(409, "not_cancellable");
            if (entry.thread && entry.messageId) {
              dispatching.add(run.id);
              try { await deps.cancel(run.kind === "message" && run.delegation ? receiver(run.delegation.target) ?? refuse(403, "peer_unavailable") : bot, entry.thread, entry.messageId); }
              finally { dispatching.delete(run.id); }
            }
            db.update(installation, entry, "cancelled", now());
            check();
          }
        } else acquired = advance(db, installation, entry, command, body, key, at) === true;
        send(command === "claim" ? { acquired, run: entry.run } : entry.run);
      } else refuse(404, "not_found");
    } catch (error) {
      if (error instanceof PlatformError && error.status === 429) res.setHeader("Retry-After", String(error.detail?.retryAfter ?? 60));
      if (error instanceof PlatformError) json(res, error.status, { error: error.message });
      else if (error instanceof z.ZodError) json(res, 400, { error: "invalid_request" });
      else if ((error as { status?: number })?.status === 413) json(res, 413, { error: "body_too_large" });
      else json(res, 503, { error: "unavailable" });
    } finally { release?.(); }
    return true;
  };
  return {
    door, configure, pause, test,
    /** A deleted bot's installation goes with it, held or not; a server without a journal opens none for it. */
    forget(bot: string) {
      if (!closed && (storage || existsSync(join(deps.home, "platform-v1", "runs.db")))) journal().remove(bot);
    },
    turnEnded: waiting.turnEnded, goesBefore: waiting.goesBefore, runStarted: waiting.runStarted,
    messageEnded, conversationChanged,
    close() {
      closed = true;
      waiting.close();
      pages.close();
      backends.close();
      manager.onPlatformRemoved = undefined;
      manager.onPlatformHeld = undefined;
      storage?.close();
      storage = undefined;
      sessions.clear();
      metrics.clear();
    },
    tenants, overview,
  };
}
