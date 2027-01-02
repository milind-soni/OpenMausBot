// An app the person connected was signed out by its provider: whoever depends on it says so once, in the person's own
// chat, with the card that reconnects it. Signing in again makes another account, and everything that used the old one
// goes on with that.
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type { ConnectorCardData } from "../../shared/connector-card.ts";
import { accountLimit, type ConnectorScopes } from "../../shared/connector-scopes.ts";
import type { Notification } from "../../shared/notification.ts";
import type { ConnectorCall } from "../../shared/outbound.ts";
import { NEEDS_YOU_WINDOW_MS } from "../../shared/today.ts";
import type { AppTriggerManager } from "../app-triggers.ts";
import { awake } from "../app-watch/hours.ts";
import { errorName } from "../app-watch/state.ts";
import { CONNECTED_ACCOUNTS_FILE, createConnectedAccounts, sameLabel, type AccountsRead, type KnownAccount, type Succession } from "../connected-accounts.ts";
import type { ReadApp } from "../connected-reads.ts";
import { jitteredWait } from "../connection-health-check.ts";
import { appCallOutcome } from "../connection-outcome.ts";
import { buildNotification } from "../notify.ts";
import { scriptRoutineId } from "../routine-script-thread.ts";
import type { RoutineManager } from "../routines.ts";
import { serverLine } from "../server-lines.ts";
import type { BotRecord, Store } from "../store.ts";
import { createAccountNeeds, isReadApp, type AccountNeedsDeps, type Need, type PastCall } from "./account-needs.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** How often the accounts are read when nothing else reads them. Everyone's share one service, so this is rare. */
const READ_EVERY_MS = 6 * HOUR;
/** What was read this long ago is read again before the person is told. */
const FRESH_MS = 15 * MINUTE;
/** The least time between two reads that refused calls ask for. */
const REFUSED_MS = 5 * MINUTE;
/** An account nobody needs is looked at again this much later. */
const UNNEEDED_MS = 6 * HOUR;
const MAX_CARDS = 3;

export interface SignedOutAppsDeps extends Pick<AccountNeedsDeps, "calls"> {
  /** The app's name as the person knows it. */
  appName(app: string): Promise<string>;
  /** Reads this server's own connected accounts; what it finds arrives through `saw`. */
  read(): Promise<unknown>;
  /** Deletes an account at the connected-apps service. */
  remove(app: string, accountId: string): Promise<unknown>;
  automations(): Pick<AppTriggerManager, "list" | "accountReplaced"> | null;
  cards: {
    /** The conversations with a connect card since a time. */
    since(at: number): readonly string[];
    /** Shows the open cards for an app's account as connected. */
    settle(app: string, alias?: string): void;
  };
  /** Security invariant: a chat of the owner's own with the bot. */
  ownChat(botId: string, threadId: string): boolean;
  /** The server wrote a line there: the bot's next turn reads it. */
  wrote(bot: BotRecord, threadId: string): void;
  /** A signed-out account was removed for good: nobody signed in to it again. */
  gone(app: string, accountId: string): void;
}

export interface SignedOutAppsPlace {
  store: Pick<Store, "bots" | "bot" | "botByThread" | "messagesFor" | "appendMessage" | "patchBot" | "patchTask">;
  dataDir: string;
  routines(): Pick<RoutineManager, "listRoutines" | "listRuns" | "runForThread" | "setSignedOut" | "clearSignedOut" | "accountReplaced"> | null;
  checks: { readAs: AccountNeedsDeps["readAs"]; accountReplaced(app: ReadApp, from: string, to: string): void };
  mainThread(botId: string): string | undefined;
  threadBusy(botId: string, threadId: string): boolean;
  notify(notification: Notification | null): void;
  timeZone(): string | undefined;
  language(): string | undefined;
  /** The bots moved away, or the workspace is being backed up. */
  stopped(): boolean;
  watches: {
    /** A bot watches this account for the person, and tells them itself. */
    tells(accountId: string): boolean;
    /** The bots that watched an account that is connected again go on. */
    goOn(): Promise<void>;
  } | null;
  now?: () => number;
}

interface Notice { account: KnownAccount; name: string; automation?: string }
interface Chat { bot: BotRecord; threadId: string }

const labelled = (app: string, { alias }: KnownAccount): string => (alias ? `${app} (${alias})` : app);

export function createSignedOutApps(deps: SignedOutAppsDeps & SignedOutAppsPlace) {
  const { store } = deps;
  const now = deps.now ?? Date.now;
  const accounts = createConnectedAccounts(join(deps.dataDir, CONNECTED_ACCOUNTS_FILE), now);
  const needs = createAccountNeeds({ store, accounts, calls: deps.calls, routines: deps.routines, automations: deps.automations, readAs: deps.checks.readAs, now });
  const readEvery = jitteredWait(READ_EVERY_MS, Math.random);
  let askedAt = 0, readAt = now() - readEvery + FRESH_MS, wholeAt = -Infinity;
  /** An app refused a call for want of a sign-in, or the service said that an account is signed out. */
  let readSoon = false;
  const unneededUntil = new Map<string, number>();
  let last: Promise<void> = Promise.resolve();

  const warn = (what: string) => (error: unknown) => console.warn(`signed-out apps: ${what}: ${errorName(error)}`);
  /** One thing after another, so that nothing is told or carried over twice. */
  const inTurn = (what: string, step: () => Promise<void>): Promise<void> => (last = last.then(step).catch(warn(what)));

  /** The automations that wait for this account show it. */
  async function mark(account: KnownAccount, calls: readonly PastCall[] = []): Promise<void> {
    const waiting = needs.routines(account, calls).filter(({ signedOut }) => !signedOut?.some((one) => one.app === account.app));
    if (!waiting.length) return;
    const name = await deps.appName(account.app);
    for (const { id, botId } of waiting) {
      const another = needs.usable(botId, account.app).length > 0;
      deps.routines()?.setSignedOut(id, { app: account.app, name: another ? labelled(name, account) : name, ...(another ? { account: account.id } : {}) });
    }
  }
  const marks = () => (deps.routines()?.listRoutines() ?? []).flatMap(({ id, botId, signedOut }) => (signedOut ?? []).map(({ app, account }) => ({ id, botId, app, account })));
  /** Until their app works for them again. */
  function unmark(): void {
    for (const { id, botId, app, account } of marks()) {
      const working = needs.usable(botId, app);
      if (account ? working.some((one) => one.id === accounts.latest(account)) : working.length) deps.routines()?.clearSignedOut(id, app, true);
    }
  }
  /** Nobody signs in to it again. */
  function giveUp(gone: KnownAccount): void {
    deps.gone(gone.app, gone.id);
    const another = accounts.signedOut().some((one) => one.app === gone.app);
    for (const { id, app, account } of marks()) {
      if (app !== gone.app) continue;
      const waitedForIt = account ? account === gone.id : !another;
      if (waitedForIt) deps.routines()?.clearSignedOut(id, app, false);
    }
  }

  /** The bots that may use only chosen accounts may use the new one in place of the old one. */
  function allow({ app, from, to }: Succession): void {
    for (const bot of store.bots) {
      const scopes: ConnectorScopes | undefined = bot.connectorScopes, allowed = accountLimit(scopes, app);
      if (!scopes || !allowed?.includes(from)) continue;
      const connectorScopes: ConnectorScopes = { ...scopes, accounts: { ...scopes.accounts, [app]: [...new Set(allowed.map((one) => (one === from ? to.id : one)))] } };
      store.patchBot(bot.id, { connectorScopes });
    }
  }

  const waits = warn("an automation waits for its new account");
  /** Each kind goes on by itself, so that one that can't be reached or saved yet does not hold up the others. It is over
   *  once all of them did. */
  async function carry({ app, from, to }: Succession): Promise<void> {
    const moves = await Promise.allSettled([
      async () => deps.routines()?.accountReplaced(app, from, to.id),
      async () => { if (isReadApp(app)) deps.checks.accountReplaced(app, from, to.id); },
      async () => deps.automations()?.accountReplaced(app, from, to),
    ].map((move) => move()));
    const left = moves.filter((move) => move.status === "rejected");
    for (const { reason } of left) waits(reason);
    if (!left.length) accounts.carried(from);
  }

  async function goOn(works: readonly KnownAccount[]): Promise<void> {
    const successions = accounts.successions();
    for (const { app, alias } of [...works, ...successions.flatMap((one) => accounts.account(one.from) ?? [])]) deps.cards.settle(app, alias);
    // What the bots may use comes first for all of them: an automation goes on only with an account its bot may use, and
    // one that could not go at once may have missed an account in between.
    const allowed = successions.filter((one) => { try { allow(one); return true; } catch (error) { waits(error); return false; } });
    for (const one of allowed) await carry(one).catch(waits);
    unmark();
    await deps.watches?.goOn();
  }

  function chatOf({ botId }: Need): Chat | null {
    const bot = store.bot(botId), threadId = bot && deps.mainThread(botId);
    return bot && threadId && !bot.hidden && !bot.home && !bot.movedTo && bot.composio !== false && deps.ownChat(botId, threadId) ? { bot, threadId } : null;
  }

  /** A card without a label asks for the app, which is this account when the person has no other. */
  const only = (account: KnownAccount): boolean => !accounts.working(account.app).length && accounts.signedOut().filter((one) => one.app === account.app).length === 1;
  function asksFor(card: ConnectorCardData, at: number, account: KnownAccount): boolean {
    if (card.source !== undefined || card.status === "connected" || card.slug !== account.app) return false;
    const names = sameLabel(card.alias, account.alias) || (!card.alias && only(account));
    const closed = card.dismissed || card.superseded || card.stopped;
    return names && (!closed || at >= account.signedOutAt! - HOUR);
  }
  /** A bot's own card asks for this account, or asked since it was signed out. */
  const asked = (account: KnownAccount): boolean => deps.cards.since(now() - NEEDS_YOU_WINDOW_MS)
    .some((threadId) => store.messagesFor(threadId).some(({ at, connector }) => connector !== undefined && asksFor(connector, at, account)));
  /** A card names its account only by its label, so one without a label stands for an app's only account. */
  const oneOfSeveral = ({ account }: Notice): boolean => account.alias === undefined && accounts.working(account.app).length > 0;

  function textOf(notice: Notice): string {
    const { name: app, automation } = notice, language = deps.language();
    if (oneOfSeveral(notice)) return serverLine(language, "server.connect.signedOutOne", { app });
    return automation ? serverLine(language, "server.connect.signedOutFor", { app, automation }) : serverLine(language, "server.connect.signedOut", { app });
  }

  function say({ bot, threadId }: Chat, notices: readonly Notice[]): void {
    const apps = new Intl.ListFormat(deps.language() ?? "en").format(notices.map((one) => one.name));
    const lines = notices.length > MAX_CARDS ? [{ text: serverLine(deps.language(), "server.connect.signedOutMany", { apps }) }]
      : notices.map((notice) => ({ text: textOf(notice), ...(oneOfSeveral(notice) ? {} : { card: notice }) }));
    for (const { text, card } of lines as Array<{ text: string; card?: Notice }>) {
      store.appendMessage(threadId, card ? { role: "bot", kind: "connector", text, connector: {
        slug: card.account.app, label: card.name, description: text, status: "required", resumeKey: `signed-out-${randomUUID()}`, signedOut: true,
        ...(card.account.alias ? { alias: card.account.alias } : {}),
      } } : { role: "bot", kind: "text", text });
    }
    store.patchTask(bot.id, threadId, { unread: true });
    deps.wrote(bot, threadId);
    deps.notify(buildNotification("sign-in", { ...bot, threadId }, threadId, lines[0]!.text, { app: apps, ...(bot.avatarUrl ? { avatarUrl: bot.avatarUrl } : {}) }));
  }

  const waiting = (): KnownAccount[] => (awake(now(), deps.timeZone()) ? accounts.toTell().filter(({ id }) => (unneededUntil.get(id) ?? 0) <= now()) : []);

  /** Security: one line in one chat of the owner's own, never in a room or a chat someone else has a part in. */
  async function tell(): Promise<void> {
    const handled = new Set<string>(), chats = new Map<string, Chat & { notices: Notice[] }>();
    const alike = (account: KnownAccount) => accounts.signedOut().filter((one) => one.app === account.app && sameLabel(one.alias, account.alias)).map((one) => one.id);
    for (const account of waiting()) {
      if (handled.has(account.id)) continue;
      for (const id of alike(account)) handled.add(id);
      if (deps.watches?.tells(account.id) || asked(account)) { accounts.told(alike(account)); continue; }
      const need = needs.of(account).find((one) => chatOf(one)), chat = need && chatOf(need);
      if (!chat) { unneededUntil.set(account.id, now() + UNNEEDED_MS); continue; }
      const app = await deps.appName(account.app), there = chats.get(chat.bot.id) ?? { ...chat, notices: [] };
      there.notices.push({ account, name: labelled(app, account), ...(need.automation ? { automation: need.automation } : {}) });
      chats.set(chat.bot.id, there);
    }
    for (const chat of chats.values()) {
      const left = new Set(accounts.toTell().map((one) => one.id)), notices = chat.notices.filter(({ account }) => left.has(account.id));
      if (!notices.length || deps.stopped() || deps.threadBusy(chat.bot.id, chat.threadId)) continue;
      accounts.told(notices.flatMap(({ account }) => alike(account)));
      say(chat, notices);
    }
  }

  const fresh = (): boolean => now() - wholeAt < FRESH_MS;
  const worksAlone = (): boolean => [...(deps.routines()?.listRoutines() ?? []), ...(deps.automations()?.list() ?? [])].some((one) => one.enabled);
  function readDue(): boolean {
    if (readSoon) return now() - askedAt >= REFUSED_MS;
    return now() - askedAt >= FRESH_MS && !fresh() && (waiting().length > 0 || (now() - readAt >= readEvery && worksAlone()));
  }
  async function readAccounts(): Promise<void> {
    askedAt = now();
    await deps.read();
    readSoon = false;
  }

  return {
    /** Any read of this server's own accounts. */
    saw(read: AccountsRead): void {
      if (deps.stopped()) return;
      if (read.all) readAt = now();
      if (read.all && read.complete) wholeAt = now();
      const { signedOut, works } = accounts.saw(read);
      for (const account of signedOut) void inTurn("an automation does not show what it waits for", () => mark(account, needs.past(account)));
      if (works.length) void inTurn("something has not gone on yet", () => goOn(works));
    },
    /** A bot's call to a connected app was answered: one refused for want of a sign-in has the accounts read. */
    called(threadId: string, calls: readonly ConnectorCall[], answer: { status: number; bytes: Uint8Array; contentType: string }): void {
      const outcome = appCallOutcome(answer.status, answer.bytes, answer.contentType);
      if (outcome === null || outcome.ok || outcome.error !== "sign-in") return;
      const routineId = scriptRoutineId(threadId) ?? deps.routines()?.runForThread(threadId)?.routineId;
      if (routineId) needs.refusedRun(routineId, calls);
      readSoon = true;
    },
    /** The service said that an account is signed out. */
    expired(): void { readSoon = true; },
    /** The person removed an account here. True when it was signed out: signing in again may follow. */
    removed: accounts.removed,
    /** The person began to sign in to an app, so that what they removed of it is still waited for. */
    signingIn: accounts.signingIn,
    /** This server saw this account work. */
    worked: (id: string): boolean => accounts.account(id)?.worked === true,
    /** The person reconnects from this server's own card. The signed-out account goes first, so that the new one can have
     *  its name. False when there is nothing to reconnect any more. */
    async makeRoom({ slug, alias }: Pick<ConnectorCardData, "slug" | "alias">): Promise<boolean> {
      const ended = () => accounts.signedOut().filter((one) => one.app === slug && sameLabel(one.alias, alias));
      if (!ended().length) return true;
      const pressed = now();
      await readAccounts();
      const gone = ended();
      // Security: an account that may work again is not deleted, nor one of several that the card can't tell apart.
      if (wholeAt < pressed || (!alias && gone.length > 1)) return true;
      for (const { app, id } of gone) {
        await deps.remove(app, id);
        accounts.removed(app, id);
      }
      return gone.length > 0 || !accounts.working(slug).some((one) => sameLabel(one.alias, alias));
    },
    /** Once a minute. */
    async tick(): Promise<void> {
      if (deps.stopped()) return;
      if (readDue()) await readAccounts().catch(warn("the accounts could not be read"));
      await inTurn("the person was not told", async () => {
        for (const account of accounts.givenUp()) giveUp(account);
        if (accounts.successions().length) await goOn([]);
        for (const account of accounts.signedOut()) await mark(account);
        unmark();
        if (fresh()) await tell();
      });
    },
  };
}

export type SignedOutApps = ReturnType<typeof createSignedOutApps>;
