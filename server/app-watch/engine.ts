import { randomUUID } from "node:crypto";

import type { AppEventWatch, AppEventWatches } from "../app-trigger-watches.ts";
import type { EmailHeader } from "../connected-reads.ts";
import { clip } from "../host/text-clip.ts";
import { serverLine } from "../server-lines.ts";
import type { Message } from "../store.ts";
import { watchedApp } from "./apps/index.ts";
import { listed } from "./apps/mail.ts";
import { appOf, createContext, keyOf, onlyMine, rowOf, sameAccount, type AppWatchDeps, type Row } from "./context.ts";
import { createAsk, type WatchAnswer, type WatchAsk, type WatchAsker } from "./ask.ts";
import { recordOf, readRecord, switchedOff, withArrived, withParked, withPassedOn } from "./moving.ts";
import { accountKey, createChecks, OVERLAP_MS, pauseChecks, refreshChecks } from "./hourly.ts";
import { awake, nextMorning } from "./hours.ts";
import { createOffers, type Offers } from "./offer.ts";
import { goOnWith, keepAddresses } from "./reconnect.ts";
import { createFollowUps, nextFollowUp } from "./quiet.ts";
import { tellRoundups } from "./roundup.ts";
import { listenerFor } from "./sift.ts";
import { createPresses, type Presses } from "./press.ts";
import { errorName, seenKey, type Moving, type WatchData, type WatchState } from "./state.ts";
import { goesOut, tellBatch, type Heard } from "./tell.ts";
import { FOLLOW_MS, type Check, type Followed, type Happening, type Item, type Listener, type MailApp, type Pending, type SentMail } from "./types.ts";

export type { AppWatchDeps } from "./context.ts";

const GATHER_MS = 10_000;
const BATCH = 10;
const WORDS_MAX = 300;
/** How long an email waits to be saved, or for its account, and how long the former keeps a Cloud awake. */
const PENDING_MS = 24 * 60 * 60_000;
const UNSAVED_AWAKE_MS = 10 * 60_000;

export interface AppWatchEngine extends AppEventWatches, Pick<Presses, "serverPress" | "pressRecords">, Pick<Offers, "start" | "turnDone" | "list" | "named" | "knownNames"> {
  readonly state: WatchState;
  /** Saved at once, and followed as soon as `accountId` knows the account. */
  sent(botId: string, threadId: string, mails: SentMail[]): void;
  accountsKnown(): void;
  /** Goes on with the accounts that were connected again. */
  goOn(): Promise<void>;
  /** Whether a bot tells the person itself when this account cannot be read any more. */
  tells(accountId: string): boolean;
  /** The person does not want to hear of any answer in this chat; `id` is on its quiet line. */
  stopFollowing(threadId: string, id: string): void;
  /** Once a minute. */
  tick(): Promise<void>;
  /** Since when a bot tells this account's news itself (Infinity: none can now), and up to when no news waits to be told: null when neither is so. */
  watched(app: string, accountId: string): { since: number; done: number } | null;
  /** The inbox check found these: answers to a bot that may tell them now are that bot's, and from here on `state.seen`. */
  toFollower(app: MailApp, accountId: string, emails: readonly EmailHeader[]): void;
  /** The inbox check told the person this email. */
  told(app: MailApp, accountId: string, email: EmailHeader): void;
  /** The person wants this watch no more; false when there is none. */
  stop(id: string): boolean;
  /** The bot's own tool. */
  tool(asker: WatchAsker, ask: WatchAsk): Promise<WatchAnswer>;
  watchInstead: NonNullable<AppEventWatches["watchInstead"]>;
  listens: NonNullable<AppEventWatches["listens"]>;
  /** Something is on its way to the person: a Cloud must stay awake. */
  working(): boolean;
  /** When a sleeping Cloud is needed again. */
  nextWakeAt(): number | null;
  /** The bots that watch or follow something here, or have emails that wait to be followed. */
  switches(): string[];
  /** What this bot takes along to another place, or, unless it is `leaving`, what waits here to be switched on. */
  moves(botId: string, leaving: boolean): Moving | null;
  /** Another place does this bot's work now: it stops here. What was on waits, for the bot's way back. */
  switchOff(botId: string): void;
  /** The bot is no longer this person's: all it had ends. */
  leave(botId: string): void;
  /** The place the bot moved to sent it on to a third one, and may have told until now what waits here for its way back. */
  passedOn(botId: string): void;
  /** The bot comes here: its record waits until `arrive`. False: it is none. */
  park(botId: string, record: unknown): boolean;
  /** What an earlier move brought for this bot is old. */
  unpark(botId: string): void;
  /** The bot lives here now, and goes on where the other place stopped. Once more changes nothing. False: `record` is none. */
  arrive(botId: string, record?: unknown): boolean;
  forgetBot(botId: string): void;
  forgetThread(threadId: string): void;
  /** One account of an app, or all of them. */
  forgetAccount(app: string, accountId?: string): void;
}

/** Tells a person what matters in the apps their bots watch, and sends what a bot prepared when they press Send. */
export function createAppWatch(deps: AppWatchDeps): AppWatchEngine {
  const ctx = createContext(deps);
  const { state, now } = ctx;
  const presses = createPresses(ctx, { sent, unfollow });
  const followUps = createFollowUps(ctx, take, presses.offer);
  const offers = createOffers(ctx, () => { changed(); void pass(); }, goOn);
  /** Accounts that came here with a bot. Until the service tells of them here, their news reaches only the home the bot
   *  left, so they are checked right after that and not up to an hour later.
   *  shortcut: only until this server stops; after a restart in between, the hourly check finds that news. */
  const arrived = new Set<string>(), due = new Map<string, symbol>();
  const checkAccounts = createChecks(ctx, take, lose, goOn, due);
  /** The bots at work now. */
  const lanes = new Set<string>();
  /** Emails that could not be saved yet. */
  const unsaved: Pending[] = [];
  let running: Promise<void> | undefined;
  let timerAt: number | undefined;

  const warn = (what: string, error: unknown) => console.warn(`app watch: ${what}: ${errorName(error)}`);

  /** An unfinished message that cannot be ended yet, as when its chat cannot be read, holds up nothing but the next message. */
  function recover(): void {
    for (const part of [ctx, presses]) {
      try { part.recover(); } catch (error) { warn("an unfinished message waits", error); }
    }
  }

  /** The hourly check covers what the service was not told of. */
  function changed(): void {
    try { deps.watchesChanged(); } catch (error) { warn("the service does not know of a change", error); }
  }

  /** One that fails leaves all as it was, for the next. */
  function goOn(): Promise<void> {
    return goOnWith(ctx, (account) => { arrived.add(accountKey(account)); changed(); offers.showAgain(account); }).catch((error: unknown) => warn("an account that is connected again waits", error));
  }

  function arm(): void {
    if (timerAt !== undefined && timerAt > now() && timerAt <= now() + GATHER_MS) return;
    timerAt = now() + GATHER_MS;
    deps.schedule(GATHER_MS, () => { timerAt = undefined; return pass(); });
  }

  /** What an account's listener hears of begins here: before it, the setting was off or nobody watched. */
  function floor(listener: Listener): number {
    const row = rowOf(listener), check = state.get().checks.find((one) => sameAccount(one, row));
    if (check && !check.good) return Infinity;
    return Math.max("watch" in listener ? row.startedAt ?? 0 : 0, check?.began ?? 0);
  }

  /** The one way in, for events and for the hourly check: throws, with nothing stored, when it cannot be saved. */
  function take(found: readonly Happening[], checked?: Check): void {
    const live = ctx.hears(), keys: string[] = [], items: Item[] = [];
    let left = checked?.left;
    for (const raw of found) {
      const happening = { ...raw, at: raw.at || now(), from: clip(raw.from, WORDS_MAX), title: clip(raw.title, WORDS_MAX) };
      const key = seenKey(happening), listener = listenerFor(live, happening);
      if (!listener || state.seen(happening) || keys.includes(key)) continue;
      const row = rowOf(listener);
      if (happening.at < floor(listener)) continue;
      const elsewhere = "watch" in listener ? deps.toldElsewhere(happening) : undefined;
      // A bot that may not work now is left to the hourly check, which goes on from here once it may. Another bot's check
      // takes nothing for its watch either: the inbox check has that mail meanwhile. Nor is what a run of that check still
      // holds taken: it may give it back.
      if (((!checked || "watch" in listener) && !ctx.able(row)) || elsewhere === "held") {
        left = Math.min(left ?? Infinity, happening.at);
        continue;
      }
      keys.push(key);
      if (elsewhere) continue;
      if (!appOf(row).neverNews(happening, ctx.knownOwn(row), "followed" in listener)) items.push({ happening, stage: "waiting", since: now() });
    }
    if (!keys.length && !checked) return;
    ctx.change((data) => ({
      ...data, items: [...data.items, ...items], seen: [...data.seen, ...keys],
      watches: checked ? data.watches.map(({ lost, ...one }) => (lost && !sameAccount(one, checked) ? { ...one, lost } : one)) : data.watches,
      checks: checked ? data.checks.map((one) => (one.app === checked.app && one.accountId === checked.accountId ? { ...checked, ...(left === undefined ? {} : { left }) } : one)) : data.checks,
    }));
    if (items.length) arm();
  }

  const gathered = (item: Item) => item.since + GATHER_MS <= now() || item.since > now();

  /** What is to be handled now, by watch or by the chat whose conversations it belongs to. */
  function groups(skip: (item: Item, group: string) => boolean = () => false): Map<string, Heard[]> {
    const live = ctx.hears(), all = new Map<string, Heard[]>();
    for (const item of live.items) {
      if (item.stage === "roundup" || (item.stage === "held" && !goesOut(ctx, item.due))) continue;
      const listener = listenerFor(live, item.happening);
      if (!listener || !ctx.able(rowOf(listener))) continue;
      const row = rowOf(listener), group = "watch" in listener ? row.id : JSON.stringify([row.threadId, row.app]);
      if (!skip(item, group)) all.set(group, [...(all.get(group) ?? []), { item, ...listener }]);
    }
    return all;
  }

  /** One thing for this bot to do, begun, or null when there is none. `tried`: items and groups not to begin with again.
   *  `room`: how many more answers a chat gets as messages of their own. */
  function next(botId: string, tried: Set<string>, room: Map<string, { left: number }>): Promise<void> | null {
    const ready = [...groups((item, group) => tried.has(keyOf(item)) || tried.has(group))]
      .find(([, heard]) => (heard[0]!.watch ?? heard[0]!.followed)!.botId === botId && heard.some(({ item }) => item.stage === "held" || gathered(item)));
    if (!ready) return followUps(botId);
    const [group, heard] = ready, batch = heard.slice(0, BATCH);
    for (const { item } of batch) tried.add(keyOf(item));
    if (!room.has(group)) room.set(group, { left: BATCH });
    return tellBatch(ctx, presses.offer, batch, room.get(group)!).then((outcome) => { if (outcome === "unanswered") tried.add(group); });
  }

  /** Every bot works by itself, one thing at a time: an AI call that hangs holds up nobody else's news. */
  function startLanes(): void {
    for (const { id } of deps.store.bots) {
      if (lanes.has(id)) continue;
      const tried = new Set<string>(), room = new Map<string, { left: number }>();
      let job = next(id, tried, room);
      if (!job) continue;
      lanes.add(id);
      void (async () => {
        for (; job; job = next(id, tried, room)) await job.catch((error: unknown) => warn(`${id}'s news waits`, error));
      })().catch((error: unknown) => warn(`${id} stopped`, error)).finally(() => { lanes.delete(id); });
    }
  }

  /** The person's setting is off: what waited is dropped, and what comes meanwhile is never told. */
  function rest(): void {
    unsaved.length = 0;
    recover();
    if (state.get().items.length) ctx.drop(state.get().items, true);
    if (state.get().lost.length || state.get().sent.length) ctx.change((data) => ({ ...data, lost: [], sent: [] }));
    pauseChecks(ctx);
  }

  /** A watch whose chat was deleted goes on in its bot's main chat, or waits until there is one. */
  function rehome(): boolean {
    const homes = new Map(state.get().watches.filter((one) => ctx.botOf(one.botId) && !ctx.there(one)).map((one) => [one.id, ctx.mainChat(one.botId)]));
    if (![...homes.values()].some(Boolean)) return false;
    ctx.change((data) => ({ ...data, watches: data.watches.map((one) => ({ ...one, threadId: homes.get(one.id) ?? one.threadId })) }));
    return true;
  }

  /** Drops what belongs to a bot or a chat that is gone, and items nobody may hear of any more or that waited too long. */
  function sweep(): void {
    rehome();
    const data = state.get(), live = ctx.live();
    if (live.watches.length !== data.watches.length || live.followed.length !== data.followed.length || !data.cards.every(ctx.there)) {
      ctx.change((current) => ({ ...current, watches: live.watches, followed: live.followed, cards: current.cards.filter(ctx.there) }));
    }
    const hears = ctx.hears(), over = live.items.filter((item) => {
      const listener = listenerFor(hears, item.happening), row = listener && rowOf(listener);
      return !row || now() - item.since > FOLLOW_MS || !deps.mayUse(row.botId, row.app, row.accountId);
    });
    if (over.length) ctx.drop(over, true);
  }

  /** The chat that hears that an account is gone: the watch's, or else the newest that follows a conversation there. */
  function lostRow(accountId: string): Row | undefined {
    const { watches, followed } = ctx.live();
    const here = (row: Row) => row.accountId === accountId && deps.mayFollow(row.botId, row.threadId);
    return watches.find((one) => one.state === "on" && here(one)) ?? followed.filter((one) => ctx.open(one) && here(one)).sort((a, b) => b.startedAt - a.startedAt)[0];
  }

  function sayLost(row: Row): void {
    // It goes on by itself only with an account it can know again, and may use whichever id that has.
    const known = row.address !== undefined && deps.mayUse(row.botId, row.app, "");
    const { key, params } = deps.mayUse(row.botId, row.app, row.accountId) ? { key: known ? "watch.card.lost" as const : "watch.card.lostUnknown" as const, params: { app: appOf(row).name(row.app) } } : ctx.noRight(row.app);
    const line = serverLine(deps.language(), key, params);
    deps.store.appendMessage(row.threadId, { role: "bot", kind: "text", text: line });
    ctx.tellPerson(ctx.botOf(row.botId)!, row.threadId, line, false);
  }

  /** Said once: a watch keeps that it was, until a check of its account works again. */
  function lose(accountId: string): void {
    if (deps.on()) keepAddresses(ctx);
    const row = deps.on() ? lostRow(accountId) : undefined;
    if (!row || ("state" in row && row.lost)) return;
    if ("state" in row) ctx.change((data) => ({ ...data, watches: data.watches.map((one) => (one.id === row.id ? { ...one, lost: true } : one)) }));
    if (awake(now(), ctx.zone())) sayLost(row);
    else ctx.change((data) => ({ ...data, lost: [...new Set([...data.lost, accountId])] }));
  }

  /** In the morning: what was found out at night and still holds. */
  async function sayLostAtNight(): Promise<void> {
    if (!awake(now(), ctx.zone())) return;
    for (const accountId of state.get().lost) {
      const row = lostRow(accountId);
      const back = row && deps.mayUse(row.botId, row.app, row.accountId) && await appOf(row).own(ctx.reads(row), row.app).then(() => true, () => false);
      if (!deps.on()) return;
      ctx.change((data) => ({ ...data, lost: data.lost.filter((one) => one !== accountId) }));
      if (row && !back && ctx.there(row)) sayLost(row);
    }
  }

  /** What needs no waiting: it also runs while a pass still reads, so a slow read holds up nobody's news. */
  function begin(): void {
    if (!deps.on()) return rest();
    takeSent();
    recover();
    sweep();
    refreshChecks(ctx);
    keepAddresses(ctx);
    for (const one of ctx.live().watches) if (one.state === "on" && !deps.paused(one.botId) && !deps.mayUse(one.botId, one.app, one.accountId)) lose(one.accountId);
    startLanes();
  }

  async function work(): Promise<void> {
    begin();
    for (const [what, step] of [["lost accounts", sayLostAtNight], ["roundups", () => tellRoundups(ctx)], ["the hourly check", checkAccounts]] as const) {
      if (!deps.on()) return;
      try { await step(); } catch (error) { warn(`${what} failed`, error); }
    }
    if ([...groups().values()].flat().some(({ item }) => item.stage === "waiting" && !gathered(item))) arm();
  }

  function pass(): Promise<void> {
    if (!running) running = work().catch((error: unknown) => warn("a pass stopped", error)).finally(() => { running = undefined; });
    else try { begin(); } catch (error) { warn("news waits", error); }
    return running;
  }

  /** Saves the emails that wait for it; one that cannot be saved now stays, and holds up no other. */
  function saveSent(): void {
    const left = unsaved.splice(0).filter((one) => {
      try {
        ctx.change((data) => ({ ...data, sent: [...data.sent, one] }));
        return false;
      } catch (error) {
        warn("a sent email is not saved yet", error);
        return now() - one.at < PENDING_MS;
      }
    });
    unsaved.push(...left);
  }

  /** Which of the saved emails are a bot's, and the conversations to follow, as far as their accounts are known. */
  function followSent(): void {
    const ids: string[] = [];
    let data = state.get();
    for (const one of data.sent) {
      const { botId, threadId, at, mail } = one, accountId = deps.accountId(botId, mail.app, mail.account);
      if (accountId === undefined && now() - at < PENDING_MS) continue;
      data = { ...data, sent: data.sent.filter((other) => other !== one) };
      if (!accountId) continue;
      if (mail.messageId) data = { ...data, botSent: [...data.botSent, { key: seenKey({ app: mail.app, accountId, itemId: mail.messageId }), at }] };
      if (!one.own || !ctx.there(one) || !deps.mayFollow(botId, threadId) || !deps.mayUse(botId, mail.app, accountId) || onlyMine(mail.app, mail.to, ctx.knownOwn({ app: mail.app, accountId }))) continue;
      const next = followOf(data, { botId, threadId, accountId, at }, mail);
      data = { ...data, followed: [...data.followed.filter((other) => other.id !== next.id), next] };
      ids.push(next.id);
    }
    if (data !== state.get()) ctx.change(() => data);
    if (!ids.length) return;
    changed();
    void (async () => { for (const id of new Set(ids)) await greet(id); })().catch((error: unknown) => warn("the line about an email was not shown", error));
  }

  function takeSent(): void {
    saveSent();
    try { followSent(); } catch (error) { warn("sent emails are not followed yet", error); }
  }

  /** The follow of this email: a new one, or the renewed one of its conversation. */
  function followOf(data: WatchData, { botId, threadId, accountId, at }: { botId: string; threadId: string; accountId: string; at: number }, { app, to, subject: title, conversationId: subjectId, messageId }: SentMail): Followed {
    const known = data.followed.find((one) => one.botId === botId && one.app === app && one.accountId === accountId && one.subjectId === subjectId
      && (subjectId !== undefined || (one.title === title && one.to.join() === to.join())));
    // One that had to wait does not undo a later one's.
    if (known && known.startedAt > at) return known;
    return {
      id: known?.id ?? randomUUID(), botId, threadId, app, accountId, ...(subjectId ? { subjectId } : {}), ...(messageId ? { itemId: messageId } : {}), to: to.length ? to : known?.to ?? [], title: title || (known?.title ?? ""), startedAt: at,
      ...(known?.followUpAt === undefined ? {} : { followUpAt: known.followUpAt }),
    };
  }

  /** Says once in a chat that its emails are followed. */
  async function greet(id: string): Promise<void> {
    const one = state.get().followed.find((other) => other.id === id);
    if (!one) return;
    const own = await ctx.own(one).catch(() => []);
    if (onlyMine(one.app, one.to, own)) {
      ctx.change((data) => ({ ...data, followed: data.followed.filter((other) => other.id !== one.id) }));
      changed();
      return;
    }
    if (!ctx.able(one) || !state.get().followed.some((other) => other.id === one.id) || deps.store.messagesFor(one.threadId).some((message) => message.appFollow && !message.appFollow.closed)) return;
    deps.store.appendMessage(one.threadId, { role: "bot", kind: "activity", tool: { name: serverLine(deps.language(), "watch.card.following"), ok: true }, appFollow: { id: one.id } });
  }

  function close(which: (one: Followed) => boolean): void {
    if (!state.get().followed.some((one) => !one.closed && which(one))) return;
    ctx.change((data) => ({ ...data, followed: data.followed.map((one) => (which(one) ? { ...one, closed: true } : one)) }));
    changed();
  }
  const lineIn = (threadId: string) => deps.store.messagesFor(threadId).find((message) => message.appFollow && !message.appFollow.closed);
  function endLine(threadId: string, { id, appFollow }: Message): void {
    deps.store.patchMessage(threadId, id, { tool: { name: serverLine(deps.language(), "watch.card.notFollowing"), ok: true }, appFollow: { id: appFollow!.id, closed: true } });
  }

  /** The line speaks for its whole chat, also when what it began with is long over. */
  function stopFollowing(threadId: string, id: string): void {
    const line = lineIn(threadId);
    if (line?.appFollow!.id !== id) return;
    close((one) => one.threadId === threadId);
    endLine(threadId, line);
  }

  function unfollow(id: string): void {
    const threadId = state.get().followed.find((one) => one.id === id)?.threadId;
    close((one) => one.id === id);
    const line = threadId === undefined ? undefined : lineIn(threadId);
    if (line && !state.get().followed.some((one) => one.threadId === threadId && ctx.open(one))) endLine(threadId!, line);
  }

  function sent(botId: string, threadId: string, mails: SentMail[]): void {
    if (!deps.on() || !mails.length) return;
    const own = deps.mayFollow(botId, threadId);
    unsaved.push(...mails.map((mail) => ({ id: randomUUID(), botId, threadId, at: now(), own, mail: { ...mail, subject: clip(mail.subject, WORDS_MAX) } })));
    takeSent();
  }

  const forgets = (forget: () => boolean) => {
    try {
      if (forget() && deps.on()) changed();
    } catch (error) {
      // The next pass drops what is left, once it can be saved.
      warn("not forgotten yet", error);
    }
  };

  /** The bot that wrote tells an answer with its next one ready; the inbox check would only show it. */
  function toFollower(app: MailApp, accountId: string, emails: readonly EmailHeader[]): void {
    const live = ctx.hears(), answers = emails.map((email) => listed(email, app, accountId)).filter((one) => {
      const listener = listenerFor(live, one);
      return listener && "followed" in listener && listener.followed.startedAt <= one.at && ctx.able(listener.followed);
    });
    try {
      if (answers.length) take(answers);
    } catch (error) {
      warn("an answer stays with the inbox check", error);
    }
  }

  /** So no bot tells it again, also one that begins to follow its conversation later. */
  function told(app: MailApp, accountId: string, email: EmailHeader): void {
    if (!deps.on()) return;
    const happening = listed(email, app, accountId), listener = listenerFor(ctx.live(), happening);
    try {
      ctx.change((data) => ({ ...data, seen: [...data.seen, seenKey(happening)] }));
      if (listener && "followed" in listener && !appOf(listener.followed).neverNews(happening, ctx.knownOwn(listener.followed), true)) ctx.settle({ items: [], answered: ctx.answeredBy(happening, listener.followed) });
    } catch (error) {
      warn("an email the inbox check told is not noted", error);
    }
  }

  /** What waited for it is not told by it; the inbox check may, or another bot that watches the account. */
  function stop(id: string): boolean {
    const watch = state.get().watches.find((one) => one.id === id && one.state === "on");
    if (!watch) return false;
    ctx.change((data) => {
      const items = data.items.filter((item) => {
        const listener = listenerFor(data, item.happening);
        return listener !== null && rowOf(listener).id !== id;
      });
      const watches = data.watches.map((one) => (one.id === id ? { ...one, state: "stopped" as const } : one));
      const on = [...watches.filter((one) => one.state === "on"), ...data.followed.filter((one) => !one.closed)];
      const { sending, ...rest } = data;
      const untold = data.items.filter((item) => !items.includes(item) && !sending?.items.includes(keyOf(item)));
      const goesOn = sending && (items.some((item) => sending.items.includes(keyOf(item))) || on.some((one) => sending.offered.includes(one.id)));
      return { ...ctx.giveBack(rest, untold), ...(goesOn ? { sending } : {}), watches, items, lost: data.lost.filter((accountId) => on.some((one) => one.accountId === accountId)) };
    });
    changed();
    offers.showAgain(watch);
    return true;
  }

  const leaves = (botId: string): Moving | null => {
    const data = state.get(), { sending } = data;
    const record = recordOf({ ...data, sent: [...data.sent, ...unsaved] }, botId, now(), sending && deps.store.messagesFor(sending.threadId).find((message) => message.watchCard === sending.id)?.at);
    return record && deps.on() ? { ...record, settingOn: true } : record;
  };
  /** First what was brought, then what the bot took along from here, which has the last word. */
  const waiting = (botId: string) => state.get().arriving.filter((one) => one.botId === botId).reverse();
  function off(botId: string, keep: boolean): void {
    const record = leaves(botId);
    if (!record?.enabled) return;
    ctx.change((data) => switchedOff(keep ? withParked(data, botId, record, now(), true) : data, botId, record.items));
    unsaved.splice(0, unsaved.length, ...unsaved.filter((one) => one.botId !== botId));
    changed();
    for (const one of record.watches) if (one.state === "on") offers.showAgain(one);
  }
  function unpark(botId: string): void {
    if (waiting(botId).length) ctx.change((data) => ({ ...data, arriving: data.arriving.filter((one) => one.botId !== botId) }));
  }
  function arrive(botId: string, raw?: unknown): boolean {
    const sent = raw === undefined ? null : readRecord(botId, raw), coming = sent ? [{ record: sent }] : raw === undefined ? waiting(botId) : [];
    if (!coming.length) return raw === undefined;
    if (coming.some(({ record }) => record.enabled && record.settingOn)) deps.turnOn();
    ctx.change((data) => coming.reduce((all, { record, own }: { record: Moving; own?: true }) => withArrived(all, botId, record, now(), own), data));
    for (const { record } of coming) for (const one of [...record.watches, ...record.followed]) arrived.add(accountKey(one));
    changed();
    for (const { record } of coming) for (const one of record.watches) offers.showAgain(one);
    if (deps.on()) void pass();
    return true;
  }

  const { tool, watchInstead } = createAsk(ctx, offers, stop);

  return {
    state,
    tick: pass,

    wanted() {
      if (!deps.on()) return [];
      const { watches, followed } = ctx.live(), wanted: AppEventWatch[] = [];
      const add = ({ botId, app, accountId }: Row, conversations: string[] | null) => {
        for (const { event, config } of watchedApp(app)?.events(app) ?? []) wanted.push({ botId, app, event, accountId, config, conversations });
      };
      const whole = watches.filter((one) => one.state === "on");
      for (const watch of whole) add(watch, null);
      const byAccount = new Map<string, Followed[]>();
      for (const one of followed) {
        if (!ctx.open(one) || one.subjectId === undefined || whole.some((watch) => watch.botId === one.botId && watch.app === one.app && watch.accountId === one.accountId)) continue;
        const key = JSON.stringify([one.botId, one.app, one.accountId]);
        byAccount.set(key, [...(byAccount.get(key) ?? []), one]);
      }
      for (const all of byAccount.values()) add(all[0]!, [...new Set(all.map((one) => one.subjectId!))]);
      return wanted;
    },
    receive(watch, event) {
      const happening = watchedApp(watch.app)?.happening(event, watch.app, watch.accountId);
      if (happening) take([happening]);
    },
    listens(watch) {
      const key = accountKey(watch);
      if (!arrived.delete(key)) return;
      due.set(key, Symbol());
      void pass();
    },
    lost: lose,

    sent, toFollower, told, goOn,
    tells(accountId) {
      const row = deps.on() ? lostRow(accountId) : undefined;
      return row !== undefined && "state" in row;
    },
    stopFollowing, pressRecords: presses.pressRecords,
    accountsKnown() { if (deps.on()) takeSent(); },
    serverPress: (bot, threadId, messageId, action, auth) => offers.press(bot, threadId, messageId, action, auth) ?? presses.serverPress(bot, threadId, messageId, action, auth),
    start: offers.start, turnDone: offers.turnDone, list: offers.list, named: offers.named, knownNames: offers.knownNames, stop, tool, watchInstead,
    watched(app, accountId) {
      const account = { app, accountId }, watch = offers.holderOf(account);
      const waits = Math.min(...state.get().items.filter((item) => sameAccount(item.happening, account)).map((item) => item.happening.at));
      if (!watch || watch.lost || !ctx.able(watch)) return waits < Infinity ? { since: Infinity, done: waits } : null;
      const since = floor({ watch }), check = state.get().checks.find((one) => sameAccount(one, account));
      return { since, done: Math.min(Math.max(since, Math.min(check?.good ?? 0, check?.left ?? Infinity) - OVERLAP_MS), waits) };
    },
    working: () => presses.working() || deps.on() && (running !== undefined || lanes.size > 0 || unsaved.some((one) => now() - one.at < UNSAVED_AWAKE_MS) || groups().size > 0),
    nextWakeAt() {
      if (!deps.on()) return null;
      const live = ctx.hears();
      const waits = live.items.some((item) => {
        const listener = item.stage === "waiting" ? null : listenerFor(live, item.happening);
        return listener !== null && ctx.able(rowOf(listener));
      });
      const times = [waits || state.get().lost.length ? nextMorning(now(), ctx.zone()) : null, nextFollowUp(ctx)].filter((time) => time !== null);
      return times.length ? Math.min(...times) : null;
    },
    switches: () => [...new Set([...state.get().watches, ...state.get().followed, ...state.get().sent, ...unsaved].map((one) => one.botId))].filter((botId) => leaves(botId)?.enabled),
    moves: (botId, leaving) => (leaving ? undefined : waiting(botId)[0]?.record) ?? leaves(botId),
    switchOff: (botId) => off(botId, true),
    leave(botId) { off(botId, false); unpark(botId); },
    passedOn(botId) { if (waiting(botId).length) ctx.change((data) => withPassedOn(data, botId, now())); },
    park(botId, raw) {
      const record = readRecord(botId, raw);
      if (record) ctx.change((data) => withParked(data, botId, record, now()));
      return record !== null;
    },
    unpark, arrive,
    forgetBot: (botId) => forgets(() => state.forgetBot(botId)),
    forgetThread: (threadId) => forgets(() => { const found = state.forgetThread(threadId); return rehome() || found; }),
    forgetAccount: (app, accountId) => forgets(() => state.forgetAccount(app, accountId)),
  };
}
