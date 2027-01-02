import { readFileSync, renameSync } from "node:fs";
import { z } from "zod";

import { OwnedFile } from "../atomic.ts";
import { keepNewest } from "../host/check-plan.ts";
import { listenerFor } from "./sift.ts";
import { FOLLOW_MS, MAX_BOT_SENT, MAX_CARDS, MAX_FOLLOWED_PER_ACCOUNT, MAX_SEEN, type Card, type Check, type Followed, type Happening, type Item, type Note, type Offer, type Pending, type Sending, type Watch } from "./types.ts";

export interface WatchData {
  version: 1;
  watches: Watch[];
  followed: Followed[];
  /** In the order they came. */
  items: Item[];
  checks: Check[];
  sending?: Sending;
  /** Messages that can still be pressed, oldest first. */
  cards: Card[];
  /** Newest last. */
  offers: Offer[];
  /** Emails bots sent, until it is known from which account. */
  sent: Pending[];
  /** `seenKey`s of the emails bots sent, oldest first: from the person's address, but not written by them. */
  botSent: { key: string; at: number }[];
  /** Accounts found disconnected at night, to be said in the morning. */
  lost: string[];
  /** `seenKey`s of handled items, oldest first. */
  seen: string[];
  /** `seenKey`s of news that left untold with its bot, oldest first: it may come back with it. */
  gone: string[];
  /** What a bot brings from another place, or took along to one (`own`), until the move switches it on here. */
  arriving: { botId: string; at: number; record: Moving; own?: true }[];
  /** Bots whose record another place sent and this one took: what they have here now stands for all of it. */
  took: string[];
  /** AI calls by bot, on `day` in the person's time zone. */
  counts: Record<string, { day: string; decide: number; write: number }>;
}

/** All one bot watches and follows, as it goes along when the bot moves. `enabled`: some of it is on. `settingOn`: the person's setting is on where it comes from.
 *  `took`: that place had taken this bot's record from the one before it; without it, what waits where the bot comes to still holds. */
export interface Moving extends Pick<WatchData, "watches" | "followed" | "items" | "checks" | "offers" | "sent" | "botSent" | "seen"> { enabled: boolean; settingOn?: true; took?: true }

type SeenItem = Pick<Happening, "app" | "accountId" | "itemId">;
export const seenKey = ({ app, accountId, itemId }: SeenItem): string => JSON.stringify([app, accountId, itemId]);

export interface WatchState {
  get(): WatchData;
  /** Saves `next`, and throws when it cannot, leaving what `get` returns as it was. When it gives a second bot an account one already watches, nothing is saved and that bot's id is
   *  returned. */
  set(next: WatchData): string | undefined;
  /** Each returns whether there was anything to forget. */
  forgetBot(botId: string): boolean;
  forgetThread(threadId: string): boolean;
  /** One account of an app, or all of them. */
  forgetAccount(app: string, accountId?: string): boolean;
  /** Whether this item was handled, under whichever id its account had then: one that is connected again has another. Mark
   *  it by adding its `seenKey` to `seen` in the `set` that stores the outcome. */
  seen(item: Pick<SeenItem, "app" | "itemId">): boolean;
  /** Counts one more call and returns how many that makes on `day`. */
  count(botId: string, kind: "decide" | "write", day: string): number;
}

const row = { id: z.string(), botId: z.string(), threadId: z.string(), app: z.string(), accountId: z.string(), address: z.string().optional() };
const keys = z.array(z.string());
// "offered" is from files of before offers had a list of their own.
const watchState = z.enum(["on", "stopped", "offered"]).transform((state) => (state === "on" ? state : "stopped"));
// Written by this server alone: a key it no longer knows shows as the key.
const note = z.object({ key: z.string(), params: z.record(z.string(), z.string()).optional() }) as unknown as z.ZodType<Note>;
const travels = {
  watches: z.array(z.object({ ...row, state: watchState, rules: z.array(z.string()), notUseful: z.array(z.object({ from: z.string(), title: z.string() })).optional(), startedAt: z.number().optional(), lost: z.literal(true).optional() })),
  followed: z.array(z.object({
    ...row, subjectId: z.string().optional(), itemId: z.string().optional(), to: z.array(z.string()), title: z.string(), startedAt: z.number(),
    answeredAt: z.number().optional(), followUpAt: z.number().optional(), closed: z.literal(true).optional(),
  })),
  items: z.array(z.object({
    happening: z.object({
      eventId: z.string(), app: z.string(), accountId: z.string(), itemId: z.string(), subjectId: z.string(), from: z.string(), title: z.string(), preview: z.string(),
      at: z.number(), bulk: z.boolean().optional(), automatic: z.boolean().optional(), sent: z.boolean().optional(),
    }),
    stage: z.enum(["waiting", "held", "roundup"]), since: z.number(), due: z.number().optional(), tries: z.number().optional(), failedAt: z.number().optional(), busy: z.literal(true).optional(),
  })),
  checks: z.array(z.object({ app: z.string(), accountId: z.string(), began: z.number(), good: z.number(), left: z.number().optional(), page: z.object({ until: z.number(), startedAt: z.number() }).optional(), was: z.object({ began: z.number(), good: z.number() }).optional(), came: z.literal(true).optional() })),
  offers: z.array(z.object({
    id: z.string(), botId: z.string(), threadId: z.string(), closed: z.literal(true).optional(),
    accounts: z.array(z.object({ app: z.string(), accountId: z.string(), name: z.string(), note: note.optional() })),
  })).default([]),
  sent: z.array(z.object({
    id: z.string(), botId: z.string(), threadId: z.string(), at: z.number(), own: z.boolean(),
    mail: z.object({ app: z.enum(["gmail", "outlook"]), account: z.string().optional(), conversationId: z.string().optional(), messageId: z.string().optional(), to: z.array(z.string()), subject: z.string() }),
  })),
  botSent: z.array(z.object({ key: z.string(), at: z.number() })),
  seen: keys,
};
export const movingSchema: z.ZodType<Moving, unknown> = z.object({ enabled: z.boolean(), settingOn: z.literal(true).optional(), took: z.literal(true).optional(), ...travels });
export const stateSchema: z.ZodType<WatchData, unknown> = z.object({
  ...travels,
  version: z.literal(1),
  sending: z.object({ id: z.string(), botId: z.string(), threadId: z.string(), title: z.string(), urgent: z.boolean(), items: keys, answered: keys, offered: keys }).optional(),
  cards: z.array(z.object({
    id: z.string(), botId: z.string(), threadId: z.string(), postedAt: z.number(), language: z.string().optional(), title: z.string().optional(), text: z.string().optional(), line: note.optional(),
    rows: z.array(z.object({
      threadId: z.string(), app: z.string(), accountId: z.string(), followId: z.string().optional(), itemId: z.string().optional(), ownId: z.string().optional(), subjectId: z.string().optional(), at: z.number(), who: z.string(), title: z.string(), from: z.string(), about: z.string(), body: z.string(),
      reply: z.string().optional(), out: z.object({ from: z.string(), to: keys, cc: keys, replyTo: z.string().optional() }).optional(),
      claim: z.enum(["looking", "calling"]).optional(), note: note.optional(), done: z.literal(true).optional(),
    })),
  })),
  lost: keys,
  counts: z.record(z.string(), z.object({ day: z.string(), decide: z.number(), write: z.number() })),
  gone: keys.default([]),
  arriving: z.array(z.object({ botId: z.string(), at: z.number(), record: movingSchema, own: z.literal(true).optional() })).default([]),
  took: keys.default([]),
});

const textOf = (state: WatchData) => `${JSON.stringify(state)}\n`;

/** Its name only: an error's text may quote what a stranger wrote. */
export function errorName(error: unknown): string {
  if (!(error instanceof Error)) return "error";
  return "code" in error && typeof error.code === "string" ? error.code : error.name;
}

/** Drops conversations past their time and closes those over an account's limit: answered ones first, then the oldest. */
function tidy(followed: readonly Followed[], now: number): Followed[] {
  const kept = followed.filter((one) => now - one.startedAt <= FOLLOW_MS);
  const open = new Map<string, Followed[]>();
  for (const one of kept) {
    if (one.closed) continue;
    const account = JSON.stringify([one.app, one.accountId]);
    open.set(account, [...(open.get(account) ?? []), one]);
  }
  const over = new Set([...open.values()].flatMap((list) => list
    .sort((a, b) => Number(b.answeredAt !== undefined) - Number(a.answeredAt !== undefined) || a.startedAt - b.startedAt)
    .slice(0, Math.max(0, list.length - MAX_FOLLOWED_PER_ACCOUNT))));
  return kept.map((one) => (over.has(one) ? { ...one, closed: true as const } : one));
}

/** The bot already holding an account that `next` turns on for another. */
function heldBy(current: WatchData, next: WatchData): string | undefined {
  const wasOn = (watch: Watch) => current.watches.some((one) => one.id === watch.id && one.state === "on");
  const on = next.watches.filter((watch) => watch.state === "on").sort((a, b) => Number(wasOn(b)) - Number(wasOn(a)));
  const holderOf = (watch: Watch) => on.find((one) => one.app === watch.app && one.accountId === watch.accountId)!;
  return on.map((watch) => ({ watch, holder: holderOf(watch) })).find(({ watch, holder }) => holder.botId !== watch.botId)?.holder.botId;
}

type Gone = (row: { botId: string; threadId: string; app: string; accountId?: string; state?: Watch["state"] }) => boolean;
const waits = (gone: Gone) => ({ botId, threadId, mail }: Pending) => !gone({ botId, threadId, app: mail.app, accountId: mail.account });
const rowsOf = ({ watches, followed, sent }: Moving) => watches.length + followed.length + sent.length;

/** What waits for a bot's way back, without these rows and the news that was theirs. */
function recordWithout(record: Moving, gone: Gone): Moving {
  const watches = record.watches.filter((one) => !gone(one)), followed = record.followed.filter((one) => !gone(one)), sent = record.sent.filter(waits(gone));
  return { ...record, watches, followed, sent, enabled: followed.length + sent.length > 0 || watches.some((one) => one.state === "on"), items: record.items.filter(({ happening }) => listenerFor({ watches, followed }, happening)) };
}

export function createWatchState(file: string, now: () => number = Date.now): WatchState {
  let state: WatchData = { version: 1, watches: [], followed: [], items: [], checks: [], cards: [], offers: [], sent: [], botSent: [], lost: [], seen: [], gone: [], arriving: [], took: [], counts: {} };
  let disk: OwnedFile | undefined = new OwnedFile(file, { mode: 0o600 });
  try {
    state = stateSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    disk.loaded(textOf(state));
    state = { ...state, followed: tidy(state.followed, now()) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      const aside = `${file}.unreadable`;
      try {
        renameSync(file, aside);
        console.warn(`app watch: could not read ${file}, kept as ${aside}: ${errorName(error)}`);
      } catch (moveError) {
        // It stays where it is, so nothing is written over it.
        disk = undefined;
        console.warn(`app watch: could not read or move ${file}: ${errorName(moveError)}`);
      }
    }
  }

  function save(next: WatchData): void {
    const saved = stateSchema.parse({ ...next, followed: tidy(next.followed, now()), cards: next.cards.filter((one) => now() - one.postedAt <= FOLLOW_MS).slice(-MAX_CARDS), sent: next.sent.slice(-MAX_BOT_SENT), botSent: next.botSent.filter((one) => now() - one.at <= FOLLOW_MS).slice(-MAX_BOT_SENT), seen: keepNewest(next.seen, MAX_SEEN), gone: keepNewest(next.gone, MAX_SEEN) });
    if (!disk) throw new Error(`app watch: ${file} could not be read, so nothing is saved over it`);
    disk.write(textOf(saved));
    state = saved;
  }

  function forget(gone: Gone, counts = state.counts): boolean {
    const found = state.watches.some(gone) || state.followed.some(gone);
    const sent = state.sent.filter(waits(gone)), arriving = state.arriving.map((one) => ({ ...one, record: recordWithout(one.record, gone) })), left = arriving.some((one, i) => rowsOf(one.record) !== rowsOf(state.arriving[i]!.record));
    const cards = state.cards.filter(({ botId, threadId, rows }) => !rows.every(({ app, accountId }) => gone({ botId, threadId, app, accountId })));
    if (found || cards.length !== state.cards.length || sent.length !== state.sent.length || left || counts !== state.counts) save({ ...state, watches: state.watches.filter((one) => !gone(one)), followed: state.followed.filter((one) => !gone(one)), cards, sent, arriving, counts });
    return found;
  }

  return {
    get: () => state,
    set(next) {
      const holder = heldBy(state, next);
      if (holder === undefined) save(next);
      return holder;
    },
    forgetBot(botId) {
      const { [botId]: counted, ...counts } = state.counts, other = (one: { botId: string }) => one.botId !== botId, offers = state.offers.filter(other), arriving = state.arriving.filter(other), took = state.took.filter((one) => one !== botId);
      if (offers.length !== state.offers.length || arriving.length !== state.arriving.length || took.length !== state.took.length) save({ ...state, offers, arriving, took });
      return forget((one) => one.botId === botId, counted ? counts : undefined);
    },
    // A watch goes on in another chat of its bot.
    forgetThread: (threadId) => forget((one) => one.threadId === threadId && one.state === undefined),
    forgetAccount: (app, accountId) => forget((one) => one.app === app && (accountId === undefined || one.accountId === accountId)),
    seen({ app, itemId }) {
      const start = `[${JSON.stringify(app)},`, end = `,${JSON.stringify(itemId)}]`;
      return state.seen.some((key) => key.startsWith(start) && key.endsWith(end));
    },
    count(botId, kind, day) {
      const today = state.counts[botId]?.day === day ? state.counts[botId] : { day, decide: 0, write: 0 };
      const next = { ...today, [kind]: today[kind] + 1 };
      save({ ...state, counts: { ...state.counts, [botId]: next } });
      return next[kind];
    },
  };
}
