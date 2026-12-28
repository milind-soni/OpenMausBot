import { readFileSync, renameSync } from "node:fs";
import { z } from "zod";

import { OwnedFile } from "../atomic.ts";
import { keepNewest } from "../host/check-plan.ts";
import { FOLLOW_MS, MAX_BOT_SENT, MAX_FOLLOWED_PER_ACCOUNT, MAX_SEEN, type Check, type Followed, type Happening, type Item, type Pending, type Sending, type Watch } from "./types.ts";

export interface WatchData {
  version: 1;
  watches: Watch[];
  followed: Followed[];
  /** In the order they came. */
  items: Item[];
  checks: Check[];
  sending?: Sending;
  /** Emails bots sent, until it is known from which account. */
  sent: Pending[];
  /** `seenKey`s of the emails bots sent, oldest first: from the person's address, but not written by them. */
  botSent: { key: string; at: number }[];
  /** Accounts found disconnected at night, to be said in the morning. */
  lost: string[];
  /** `seenKey`s of handled items, oldest first. */
  seen: string[];
  /** AI calls by bot, on `day` in the person's time zone. */
  counts: Record<string, { day: string; decide: number; write: number }>;
}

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
  /** Whether this item was handled. Mark it by adding its `seenKey` to `seen` in the `set` that stores the outcome. */
  seen(item: SeenItem): boolean;
  /** Counts one more call and returns how many that makes on `day`. */
  count(botId: string, kind: "decide" | "write", day: string): number;
}

const row = { id: z.string(), botId: z.string(), threadId: z.string(), app: z.string(), accountId: z.string() };
const keys = z.array(z.string());
const stateSchema: z.ZodType<WatchData> = z.object({
  version: z.literal(1),
  watches: z.array(z.object({ ...row, state: z.enum(["offered", "on", "stopped"]), rules: z.array(z.string()), startedAt: z.number().optional() })),
  followed: z.array(z.object({
    ...row, subjectId: z.string().optional(), to: z.array(z.string()), title: z.string(), startedAt: z.number(),
    answeredAt: z.number().optional(), followUpAt: z.number().optional(), closed: z.literal(true).optional(),
  })),
  items: z.array(z.object({
    happening: z.object({
      eventId: z.string(), app: z.string(), accountId: z.string(), itemId: z.string(), subjectId: z.string(), from: z.string(), title: z.string(), preview: z.string(),
      at: z.number(), bulk: z.boolean().optional(), automatic: z.boolean().optional(),
    }),
    stage: z.enum(["waiting", "held", "roundup"]), since: z.number(), due: z.number().optional(), tries: z.number().optional(), failedAt: z.number().optional(), busy: z.literal(true).optional(),
  })),
  checks: z.array(z.object({ app: z.string(), accountId: z.string(), began: z.number(), good: z.number(), page: z.object({ until: z.number(), startedAt: z.number() }).optional() })),
  sending: z.object({ id: z.string(), botId: z.string(), threadId: z.string(), title: z.string(), urgent: z.boolean(), items: keys, answered: keys, offered: keys }).optional(),
  sent: z.array(z.object({
    id: z.string(), botId: z.string(), threadId: z.string(), at: z.number(), own: z.boolean(),
    mail: z.object({ app: z.enum(["gmail", "outlook"]), account: z.string().optional(), conversationId: z.string().optional(), messageId: z.string().optional(), to: z.array(z.string()), subject: z.string() }),
  })),
  botSent: z.array(z.object({ key: z.string(), at: z.number() })),
  lost: keys,
  seen: keys,
  counts: z.record(z.string(), z.object({ day: z.string(), decide: z.number(), write: z.number() })),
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

/** The bot already holding an account that `next` turns on, or offers, for another. */
function heldBy(current: WatchData, next: WatchData): string | undefined {
  const wasOn = (watch: Watch) => current.watches.some((one) => one.id === watch.id && one.state === "on");
  const on = next.watches.filter((watch) => watch.state === "on").sort((a, b) => Number(wasOn(b)) - Number(wasOn(a)));
  for (const watch of next.watches) {
    if (watch.state === "stopped" || (watch.state === "offered" && current.watches.some((one) => one.id === watch.id))) continue;
    const holder = on.find((one) => one.app === watch.app && one.accountId === watch.accountId);
    if (holder && holder.botId !== watch.botId) return holder.botId;
  }
  return undefined;
}

export function createWatchState(file: string, now: () => number = Date.now): WatchState {
  let state: WatchData = { version: 1, watches: [], followed: [], items: [], checks: [], sent: [], botSent: [], lost: [], seen: [], counts: {} };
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
    const saved = stateSchema.parse({ ...next, followed: tidy(next.followed, now()), sent: next.sent.slice(-MAX_BOT_SENT), botSent: next.botSent.filter((one) => now() - one.at <= FOLLOW_MS).slice(-MAX_BOT_SENT), seen: keepNewest(next.seen, MAX_SEEN) });
    if (!disk) throw new Error(`app watch: ${file} could not be read, so nothing is saved over it`);
    disk.write(textOf(saved));
    state = saved;
  }

  function forget(gone: (row: { botId: string; threadId: string; app: string; accountId?: string }) => boolean, counts = state.counts): boolean {
    const found = state.watches.some(gone) || state.followed.some(gone);
    const sent = state.sent.filter(({ botId, threadId, mail }) => !gone({ botId, threadId, app: mail.app, accountId: mail.account }));
    if (found || sent.length !== state.sent.length || counts !== state.counts) save({ ...state, watches: state.watches.filter((one) => !gone(one)), followed: state.followed.filter((one) => !gone(one)), sent, counts });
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
      const { [botId]: counted, ...counts } = state.counts;
      return forget((one) => one.botId === botId, counted ? counts : undefined);
    },
    forgetThread: (threadId) => forget((one) => one.threadId === threadId),
    forgetAccount: (app, accountId) => forget((one) => one.app === app && (accountId === undefined || one.accountId === accountId)),
    seen: (item) => state.seen.includes(seenKey(item)),
    count(botId, kind, day) {
      const today = state.counts[botId]?.day === day ? state.counts[botId] : { day, decide: 0, write: 0 };
      const next = { ...today, [kind]: today[kind] + 1 };
      save({ ...state, counts: { ...state.counts, [botId]: next } });
      return next[kind];
    },
  };
}
