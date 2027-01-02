// The proactive main agent, wired from ordinary routines: the checks a routine runs before any AI turn, the
// read-and-draft fence its runs work inside, the brief its results become, and the proactive bot's default "Keep an eye
// on my day" routine, created once with no button on a personal install or a personal Cloud that can reach connected
// apps, and never on a team's. The brief is there only while that routine is on.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import type { NeedsYouItem } from "../../shared/today.ts";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import { appWatchOn } from "../../shared/app-watch.ts";
import { accountSignedOut } from "../../shared/connector-accounts.ts";
import { accountLimit, connectorAccessDecision } from "../../shared/connector-scopes.ts";
import type { Notification } from "../../shared/notification.ts";
import type { RequestAuth } from "../request-auth.ts";
import { writeFileAtomic } from "../atomic.ts";
import { cloudPowerNow } from "../cloud-power.ts";
import { createBotSuggestions, type BotSuggestionsDeps } from "../bot-suggestions/engine.ts";
import type { AppConfig } from "../config.ts";
import type { AccountsRead } from "../connected-accounts.ts";
import { createConnectedReads, OUTLOOK_LIST_TOOL, READ_APPS, type ReadApp } from "../connected-reads.ts";
import { evaluateConnectorTools } from "../connector-verdict.ts";
import type { DecisionRow } from "../decision-log.ts";
import type { ProviderAdapter } from "../contracts.ts";
import { createReadAndDraft, isReadAndDraftEngine, readAppOf, wrongAccountCall, type ReadAndDraftDeps } from "../read-and-draft.ts";
import type { ConnectorCall } from "../../shared/outbound.ts";
import { heldRoutineOf, routineWhereOf } from "../routine-list.ts";
import type { Routine, RoutineChecks, RoutineManager, RoutineRun } from "../routines.ts";
import type { BotRecord, Store } from "../store.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import { deciderEnabled, type Decider } from "../decider/index.ts";
import type { Extractor } from "../extractor/index.ts";
import { createAppWatchHost, type AppWatchHost, type AppWatchHostDeps } from "./app-watch-host.ts";
import { watchPressed } from "../app-watch/press.ts";
import { fromPressed } from "../app-watch/send-from.ts";
import { createBrief, type BriefDeps, type MorningDeps } from "./brief.ts";
import { WATCH_EVERY_MINUTES, WATCH_INSTRUCTIONS, WATCH_NAME } from "./default-watch.ts";
import { createHelperSuggestion } from "./helper-suggestion.ts";
import { createInboxTriage } from "./inbox-triage.ts";
import { mainChief, proactiveOwner } from "./proactive-owner.ts";
import { createRoutineChecks, type ConnectedLook } from "./routine-checks.ts";
import { createSignedOutApps, type SignedOutAppsDeps } from "./signed-out-apps.ts";
import type { ValueKind } from "./value-ledger.ts";

export { WATCH_NAME } from "./default-watch.ts";
export const WATCH_FILE = "watch.json";
const READ_SLUG: Record<ReadApp, string> = { gmail: "GMAIL_FETCH_EMAILS", outlook: OUTLOOK_LIST_TOOL, googlecalendar: "GOOGLECALENDAR_EVENTS_LIST" };
const ACTIVE = new Set(["queued", "running", "waiting"]);
const MAX_HANDED = 50;
const watchSchema = z.object({
  version: z.literal(1),
  routineId: z.string().max(512).optional(),
  /** The default routine was made here: it is never made again. */
  createdAt: z.number().finite().nonnegative().optional(),
  /** Each briefing routine, by id, and the proactive bot it was placed on: it is handed to a bot once, so one the person
   * moves off it later is left where they put it. */
  handed: z.record(z.string().max(512), z.string().max(512)).optional(),
});
type WatchRecord = Omit<z.infer<typeof watchSchema>, "version">;
const isWatch = (routine: Routine): boolean => routine.target === "bot" && routine.deliver === "brief" && Boolean(routine.checks?.length);

type RequestOpened = Extract<RuntimeEvent, { type: "request.opened" }>;

export interface ProactiveDeps {
  store: Store;
  cfg: AppConfig;
  composio: {
    configured(cfg: AppConfig): boolean;
    connectedServices(cfg: AppConfig): Promise<Record<string, { connected: boolean; pending?: boolean; accounts?: ReadonlyArray<{ id: string; status: string; alias?: string }> }>>;
    relayMcp(cfg: AppConfig, payload: never, transportSessionId?: string, beforeSend?: () => void, signal?: AbortSignal): Promise<{ status: number; bytes: Uint8Array; transportSessionId?: string }>;
    connectionChanges?(): number;
    connectionStartedAt?(): number | null;
    onInventoryRead?(reader: (read: AccountsRead) => void): () => void;
  };
  registry: { get(instanceId: string): { driverKind: string; adapter: ProviderAdapter } | null | undefined };
  dataDir: string;
  /** A hosted team workspace or a Team Cloud. */
  team: boolean;
  /** This computer's bots moved to My Cloud: nothing here is changed. */
  frozen?: () => boolean;
  /** Any Cloud (a Cloud home included): the add-a-key suggestion is never shown there. */
  cloud?: boolean;
  routines(): RoutineManager | null;
  /** The model a routine's next run works on when it is not the bot's own (a continued conversation's, or the routine's own). */
  routineModel?: (routine: Routine) => ModelSelection | undefined;
  mainThread: BriefDeps["mainThread"];
  threadBusy: BriefDeps["threadBusy"];
  notify(notification: Notification | null): void;
  engineName(instanceId: string): string;
  needsYou(): NeedsYouItem[];
  decisions?: BriefDeps["decisions"];
  hostTimeZone(): string | undefined;
  decide(row: Omit<DecisionRow, "at">): void;
  stale(event: RequestOpened): boolean;
  release(threadId: string, requestId: string | undefined): void;
  /** A routine the server made for the owner is the owner's, as one they made here. */
  owned(routine: Routine): void;
  /** The decision and extraction models: with them on, they sort the inbox on any engine. */
  helpers?: { decider: Pick<Decider, "choose">; extractor: Pick<Extractor, "extract"> };
  /** What the proactive bot did, counted as it happens: emails sorted, replies drafted, meetings prepared. */
  counted?(kind: ValueKind, count: number): void;
  /** A new Cloud's first look, confined like a read-and-draft run. */
  look?: ReadAndDraftDeps["look"];
  morning?: MorningDeps;
  /** The workspace is being backed up or restored. */
  maintenance?(): boolean;
  /** What the bots bring up themselves, from the person's own chats. */
  suggestions?: Omit<BotSuggestionsDeps, "store" | "dataDir" | "owner" | "mainThread" | "threadBusy" | "timeZone" | "language">;
  /** The apps the bots watch for the person. */
  appWatch?: Omit<AppWatchHostDeps, "store" | "relay">;
  /** What becomes of an app its provider signed out. */
  signedOut?: SignedOutAppsDeps;
}

export function createProactive(deps: ProactiveDeps) {
  const { store, cfg, composio } = deps;
  const reads = createConnectedReads({
    // Several accounts of one app: read the newest active one, as Composio refuses a read that names none. A bot limited
    // to some accounts reads one of those, named even when it is the app's only one; with none of them active the read
    // names the first anyway, so it is refused rather than run as another account, also while the lookup fails.
    accounts: async (botId) => {
      const scopes = botId ? store.bot(botId)?.connectorScopes : undefined;
      const services = await composio.connectedServices(cfg);
      return Object.fromEntries(READ_APPS.flatMap((app) => {
        const active = (services[app]?.accounts ?? []).filter((one) => /^active$/i.test(one.status)).map((one) => one.id);
        const allowed = accountLimit(scopes, app);
        if (allowed) return [[app, active.find((id) => allowed.includes(id)) ?? allowed[0]!]];
        return active.length > 1 ? [[app, active[0]!]] : [];
      }));
    },
    fallbackAccounts: (botId) => {
      const scopes = botId ? store.bot(botId)?.connectorScopes : undefined;
      return Object.fromEntries(READ_APPS.flatMap((app) => {
        const allowed = accountLimit(scopes, app);
        return allowed ? [[app, allowed[0]!]] : [];
      }));
    },
    relay: (payload, session, signal) => composio.relayMcp(cfg, payload as never, session, undefined, signal),
  });

  /** One look for a routine's checks: what is connected, and each read app's accounts here to pick from: the active ones
   * newest first, every one, and the bot's own account limit as it is when asked. */
  const look = async (): Promise<ConnectedLook | null> => {
    if (!composio.configured(cfg)) return null;
    const services = await composio.connectedServices(cfg);
    // First what a bot watched goes on, so that the inbox check does not tell again what that bot told.
    await appWatch?.goOn();
    return {
      apps: Object.fromEntries(READ_APPS.map((app) => [app, services[app]?.connected === true || (services[app]?.pending === true && "pending")])),
      accounts: (botId) => Object.fromEntries(READ_APPS.map((app) => {
        const listed = services[app]?.accounts ?? [];
        const allowed = accountLimit(store.bot(botId)?.connectorScopes, app);
        const aliases = Object.fromEntries(listed.flatMap((one) => (one.alias ? [[one.id, one.alias]] : [])));
        const ended = listed.filter((one) => accountSignedOut(one.status)).map((one) => one.id), worked = ended.filter((id) => signedOut?.worked(id));
        return [app, { active: listed.filter((one) => /^active$/i.test(one.status)).map((one) => one.id), listed: listed.map((one) => one.id),
          ...(ended.length ? { signedOut: ended } : {}), ...(worked.length ? { worked } : {}), ...(allowed ? { allowed } : {}), ...(Object.keys(aliases).length ? { aliases } : {}) }];
      })),
    };
  };

  /** Connected apps are on for this bot, and its own app switches and tool grants let it read this app. */
  function mayRead(botId: string, app: ReadApp): boolean {
    const bot = store.bot(botId);
    if (!bot || bot.composio === false || !composio.configured(cfg)) return false;
    const slug = READ_SLUG[app];
    // Its reads name one of its allowed accounts (accounts above), so the check names one too.
    const account = accountLimit(bot.connectorScopes, app)?.[0];
    return connectorAccessDecision(bot.connectorScopes, [{ slug, ...(account ? { account } : {}) }], [...READ_APPS]).ok && evaluateConnectorTools([slug], bot.connectorTools, [...READ_APPS]).allowed;
  }
  const fenced = (routine: Routine): boolean => {
    const bot = store.bot(routine.botId);
    const selection = bot && (deps.routineModel?.(routine) ?? bot.modelSelection);
    return Boolean(selection && isReadAndDraftEngine(deps.registry.get(selection.instanceId)?.driverKind));
  };
  const runs = (): RoutineRun[] => [...(deps.routines()?.listRuns() ?? [])].reverse();
  const owner = () => proactiveOwner(store);
  /** The owner's briefing routine, while it is on: pausing or deleting it switches the brief off. */
  const briefRoutine = (): Routine | undefined => {
    const bot = owner();
    return bot ? routineWhereOf(deps.routines(), (routine) => routine.botId === bot.id && routine.deliver === "brief" && routine.enabled) : undefined;
  };
  const watching = (): boolean => briefRoutine() !== undefined;

  const brief = createBrief({
    store, dataDir: deps.dataDir, hosted: deps.team, watching, mainThread: deps.mainThread, threadBusy: deps.threadBusy, runs,
    decisions: deps.decisions, needsYou: deps.needsYou, engineName: deps.engineName, hostTimeZone: deps.hostTimeZone, language: () => cfg.language,
    notify: (bot, threadId, detail) => deps.notify(briefNotification(bot, threadId, detail)),
    // The brief reads back what its routine's checks found, from the same accounts.
    session: () => {
      if (!composio.configured(cfg)) return null;
      const routine = briefRoutine();
      return reads.session(owner()?.id, routine ? checks.inUse(routine.id) : {});
    },
    address: () => checks.address(),
    addressOf: (key) => checks.addressOf(key),
    failRun: (runId, why) => deps.routines()?.rejectResult(runId, why),
    keep: (key) => checks.commit(key),
    told: (email) => {
      const app = email.app ?? "gmail", account = checks.readAs(briefRoutine()?.id ?? "", app);
      if (account) appWatch?.told(app, account, email);
    },
    items: (key) => checks.items(key),
    prepped: () => deps.counted?.("prepped", 1),
    ...(deps.morning ? { morning: deps.morning } : {}),
  });
  const inbox = deps.helpers ? createInboxTriage({ ...deps.helpers, config: () => cfg }) : undefined;
  const suggestion = createHelperSuggestion({
    store, dataDir: deps.dataDir, cloud: deps.cloud !== false || deps.team, owner, mainThread: deps.mainThread, threadBusy: deps.threadBusy,
    // Set up and on, or switched off on purpose: either way there is nothing to suggest.
    settled: () => deciderEnabled(cfg) || cfg.decider?.enabled === false || cfg.decider?.provider === "off",
  });
  const checks = createRoutineChecks({
    dataDir: deps.dataDir, reads, look, mayRead, fenced, runs, timeZone: brief.timeZone, dismissedFrom: brief.dismissedFrom,
    report: async (found) => {
      await brief.report(found);
      if (found.gmail) suggestion.consider({ gmailConnected: found.gmail.connected, ...(found.gmail.address ? { inbox: found.gmail.address } : {}) });
    },
    ...(inbox ? { inbox } : {}),
    ...(composio.connectionChanges ? { connectionChanges: composio.connectionChanges } : {}),
    ...(composio.connectionStartedAt ? { connectionStartedAt: composio.connectionStartedAt } : {}),
    sleptUntil: () => cloudPowerNow()?.sleptUntil() ?? null,
    watched: (app, accountId) => appWatch?.watched(app, accountId) ?? null, takenByWatch: (app, itemId) => appWatch?.state.seen({ app, itemId }) === true,
    toFollower: (app, accountId, emails) => appWatch?.toFollower(app, accountId, emails),
    sorted: (routineId, count) => {
      if (heldRoutineOf(deps.routines(), routineId)?.botId === owner()?.id) deps.counted?.("sorted", count);
    },
  });
  /** One brief, the main agent's: a briefing routine of any other bot finds nothing to do. */
  const readsNothing = (routine: Routine): boolean => deps.team || (routine.deliver === "brief" && routine.botId !== owner()?.id);
  const routineChecks: RoutineChecks = {
    check: (routine, context) => (readsNothing(routine) ? Promise.resolve({}) : checks.check(routine, context)),
    sleepReads: (routine) => (readsNothing(routine) ? "nothing" : checks.sleepReads(routine)),
    release: checks.release,
    settled: (run) => {
      checks.settled(run);
      if (run.deliver === "brief" && run.status === "failed") void brief.refresh();
    },
  };
  const fence = createReadAndDraft({
    runFor: (threadId) => deps.routines()?.runForThread(threadId) ?? null,
    adapter: (instanceId) => deps.registry.get(instanceId)?.adapter,
    stale: deps.stale, decide: deps.decide, release: deps.release,
    mayDraft: checks.mayDraft, drafted: checks.drafted, accountsOf: checks.accountsOf, aliasesOf: checks.aliasesOf,
    ...(deps.look ? { look: deps.look } : {}),
    wroteDrafts: (botId, count) => { if (botId === owner()?.id) deps.counted?.("drafted", count); },
  });

  /** Security invariant: never on a team's place, where one person's chats would reach another. */
  const suggestions = deps.suggestions && !deps.team ? createBotSuggestions({
    ...deps.suggestions, store, dataDir: deps.dataDir, owner: () => owner() ?? undefined, mainThread: (bot) => deps.mainThread(bot.id), threadBusy: deps.threadBusy,
    timeZone: brief.timeZone, language: brief.language,
    // A call already out when the bots move answers into nothing.
    level: () => (deps.frozen?.() ? "off" : deps.suggestions!.level()),
    mayRead: (botId, threadId) => !fence.confines(threadId) && deps.suggestions!.mayRead(botId, threadId),
  }) : null;
  const stopped = (): boolean => Boolean(deps.frozen?.() || deps.maintenance?.() || store.botsUnreadable);
  /** Security invariant: as the suggestions, never on a team's place. */
  const appWatch = deps.appWatch && !deps.team ? createAppWatchHost({
    ...deps.appWatch, store, relay: (payload, session, signal, beforeSend) => composio.relayMcp(cfg, payload as never, session, beforeSend, signal),
  }, { dataDir: deps.dataDir, timeZone: brief.timeZone, language: brief.language, confines: fence.confines, mainThread: (botId) => deps.mainThread(botId),
    toldElsewhere({ itemId }) {
      const found = (deps.routines()?.listRoutines() ?? []).filter(isWatch).map((routine) => checks.has(routine.id, itemId));
      return found.find((one) => one === "settled") ?? found.find(Boolean);
    }, // With its bots unreadable every watch would look like a deleted bot's.
    connectionChanges: composio.connectionChanges, stopped }) : null;
  /** Security invariant: as the suggestions, never on a team's place. */
  const signedOut = deps.signedOut && !deps.team ? createSignedOutApps({
    ...deps.signedOut, store, dataDir: deps.dataDir, routines: deps.routines, checks, mainThread: deps.mainThread, threadBusy: deps.threadBusy, notify: deps.notify,
    timeZone: brief.timeZone, language: brief.language, stopped, watches: appWatch,
  }) : null;
  store.onChange((change) => {
    if (change.type === "bot.deleted") for (const one of [suggestions, appWatch]) one?.forgetBot(change.botId);
    if (change.type === "thread.deleted") for (const one of [suggestions, appWatch]) one?.forgetThread(change.threadId);
  });

  const watchFile = join(deps.dataDir, WATCH_FILE);
  let record: WatchRecord | undefined;
  const watchRecord = (): WatchRecord => {
    if (!record) {
      try {
        const parsed = watchSchema.safeParse(JSON.parse(readFileSync(watchFile, "utf8")));
        record = parsed.success ? { ...parsed.data } : {};
      } catch {
        record = {};
      }
    }
    return record;
  };
  const remember = (next: WatchRecord): void => {
    record = next;
    try {
      writeFileAtomic(watchFile, `${JSON.stringify({ version: 1, ...next })}\n`, { mode: 0o600 });
    } catch (error) {
      console.warn(`watch: could not save ${watchFile}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /** The watch the main Chief holds becomes the proactive bot's, once: the same routine, so its switch, the instructions
   * the person edited, its checks' cursors and seen ids and its daily cap stay as they are. Never while one of its runs
   * is queued or working. A briefing routine newly on the bot, handed over or arrived with it, is the one: every other is
   * paused, never deleted, and the brief moves to the bot's chat. A restart between the steps finishes them. */
  function handOver(manager: RoutineManager, bot: BotRecord): void {
    const kept = watchRecord();
    const handed = { ...kept.handed };
    const watches = manager.listRoutines().filter(isWatch);
    const chief = mainChief(store);
    const before = chief && chief.id !== bot.id ? watches.filter((routine) => routine.botId === chief.id && handed[routine.id] !== bot.id) : [];
    const runs = before.length ? manager.listRuns() : [];
    if (before.some((routine) => runs.some((run) => run.routineId === routine.id && ACTIVE.has(run.status)))) return;
    const placed = watches.filter((routine) => routine.botId === bot.id && handed[routine.id] !== bot.id).sort((a, b) => a.updatedAt - b.updatedAt);
    for (const routine of before) {
      const moved = manager.update(routine.id, { botId: bot.id });
      if (moved) placed.push(moved);
    }
    const watch = placed.at(-1);
    if (!watch) return;
    for (const other of manager.listRoutines()) if (isWatch(other) && other.id !== watch.id && other.enabled) manager.update(other.id, { enabled: false });
    brief.moveTo(bot.id);
    for (const routine of placed) handed[routine.id] = bot.id;
    remember({ ...kept, handed: Object.fromEntries(Object.entries(handed).slice(-MAX_HANDED)) });
  }

  /** The proactive bot's default routine, once, when connected apps are there to read: pausing or deleting it is how it
   * is switched off, so it is never made again. Asked at start and every minute, since a Cloud's access arrives later,
   * and a MausBot can arrive after the routine was made. */
  function ensureWatch(): Routine | null {
    const manager = deps.routines();
    const bot = owner();
    if (deps.team || deps.frozen?.() || !manager || !bot) return null;
    try {
      handOver(manager, bot);
    } catch (error) {
      console.warn(`watch: not handed over yet: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    if (!composio.configured(cfg) || watchRecord().createdAt) return null;
    const existing = manager.listRoutines().find((routine) => routine.botId === bot.id && isWatch(routine));
    const routine = existing ?? manager.create({
      name: WATCH_NAME, prompt: WATCH_INSTRUCTIONS, botId: bot.id, enabled: true, timeoutMinutes: 15,
      schedule: { type: "interval", everyMinutes: WATCH_EVERY_MINUTES, anchorAt: Date.now() + WATCH_EVERY_MINUTES * 60_000 },
      checks: ["calendar", "mail", "runs"], access: "read-and-draft", deliver: "brief",
    });
    if (!existing) deps.owned(routine);
    remember({ ...watchRecord(), routineId: routine.id, createdAt: Date.now(), handed: { ...watchRecord().handed, [routine.id]: bot.id } });
    return routine;
  }

  let timer: ReturnType<typeof setInterval> | null = null, hearNoMore: (() => void) | undefined;
  return {
    checks: routineChecks, fence, brief, suggestions, appWatch, signedOut,
    /** A team's place watches nothing: a press on a message that came along from another place does nothing there. */
    appWatchPress: ((bot, threadId, messageId, action, auth) => (appWatch ? appWatch.serverPress(bot, threadId, messageId, action, auth)
      : watchPressed(store, threadId, messageId, action) || fromPressed(store, threadId, messageId, action) ? "handled" : null)) satisfies AppWatchHost["serverPress"],
    /** The status lists the level only where there are suggestions, so nothing offers it elsewhere. */
    suggestionStatus: () => ({ ...(suggestions ? { suggestions: deps.suggestions!.level() } : {}), ...(appWatch ? { appWatch: appWatchOn(deps.appWatch!.features()) ? "on" as const : "off" as const } : {}) }),
    /** A call in a checked run's conversation to an app whose account its checks read, naming none or another: what the
     * run is told instead. Null when the call may go. */
    accountRefusal(threadId: string, calls: readonly ConnectorCall[]): string | null {
      const run = deps.routines()?.runForThread(threadId);
      if (!run?.checkKey || run.threadId !== threadId) return null;
      const accounts = checks.accountsOf(run.checkKey);
      const wrong = wrongAccountCall(calls, accounts, checks.aliasesOf(run.checkKey));
      const app = wrong ? readAppOf(wrong.slug) : undefined;
      if (!app || !accounts?.[app]) return null;
      const name = app === "gmail" ? "Gmail" : app === "outlook" ? "Outlook" : "Google Calendar";
      return `This routine reads one ${name} account. Name account id "${accounts[app]}" in the account field of every ${name} call.`;
    },
    /** The brief is on: the proactive bot's briefing routine is. */
    briefOn: watching,
    /** Not now on the add-a-key suggestion; the inbox connected now is remembered with it. */
    suggestionNotNow: (threadId: string, messageId: string, auth: RequestAuth) => {
      const address = checks.address();
      return suggestion.notNow(threadId, messageId, auth, address ? [address] : []);
    },
    ensureWatch,
    /** A routine run's turn ended: a briefing run's answer becomes the brief's rows. */
    runSettled: (run: RoutineRun, turnId: string | undefined): void => void brief.consume(run, turnId).catch((error: unknown) => console.warn("brief: a run's answer was not kept", error)),
    start(): void {
      if (timer || deps.team) return;
      if (signedOut) hearNoMore = composio.onInventoryRead?.(signedOut.saw);
      timer = setInterval(() => {
        brief.tick();
        if (!deps.maintenance?.()) void suggestions?.tick();
        void appWatch?.tick().catch((error: unknown) => console.warn("app watch: not looked at", error));
        void signedOut?.tick();
        try { ensureWatch(); } catch (error) { console.warn("watch: not made yet", error); }
      }, 60_000);
      timer.unref?.();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = null;
      hearNoMore?.();
    },
  };
}

function briefNotification(bot: BotRecord, threadId: string, detail: string): Notification | null {
  if (bot.notifications === false) return null;
  return { kind: "brief", botId: bot.id, botName: bot.name, threadId, title: bot.name, body: detail.slice(0, 200), ...(bot.avatarUrl ? { avatarUrl: bot.avatarUrl } : {}) };
}

export type Proactive = ReturnType<typeof createProactive>;
