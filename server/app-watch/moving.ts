// What one bot watches and follows, as it goes along when the bot moves to another place of its person: the record the
// old home gives, what the new one makes of it, and what a restored backup keeps for the way home. The two homes go one
// after the other: off there, here, on here (docs/memory.md, "A move").
import { watchedApp } from "./apps/index.ts";
import { keyOf, rowOf, sameAccount } from "./context.ts";
import { listenerFor } from "./sift.ts";
import { movingSchema, stateSchema, type Moving, type WatchData } from "./state.ts";
import { FOLLOW_MS, type Check, type Item, type Watch } from "./types.ts";

type OfBot = { botId: string };

/** Null: this bot watches and follows nothing, and brought nothing. `told`: when its unfinished message came in the chat. */
export function recordOf(data: WatchData, botId: string, now: number, told: number | undefined): Moving | null {
  const mine = (one: OfBot) => one.botId === botId, { sending } = data, done = told !== undefined && sending && mine(sending) ? sending : null;
  // That an account is gone is said there when nobody said it here yet.
  const watches = data.watches.filter(mine).map(({ lost, ...one }): Watch => (lost && !data.lost.includes(one.accountId) ? { ...one, lost } : one));
  const followed = data.followed.filter((one) => mine(one) && !one.closed && now - one.startedAt <= FOLLOW_MS)
    .map((one) => ({ ...one, ...(done?.answered.includes(one.id) ? { answeredAt: told } : {}), ...(done?.offered.includes(one.id) ? { followUpAt: told } : {}) }));
  const sent = data.sent.filter(mine), offers = data.offers.filter(mine), took = data.took.includes(botId);
  if (!took && !watches.length && !followed.length && !sent.length && !offers.length) return null;
  const on = watches.filter((one) => one.state === "on"), rows = [...on, ...followed];
  const accounts = rows.map(({ app, accountId }) => `${JSON.stringify([app, accountId]).slice(0, -1)},`), ofAccount = (key: string) => accounts.some((start) => key.startsWith(start));
  return {
    enabled: rows.length > 0 || sent.length > 0, ...(took ? { took } : {}), watches, followed, sent, offers,
    items: data.items.filter((item) => {
      const listener = listenerFor(data, item.happening);
      return listener !== null && mine(rowOf(listener)) && !done?.items.includes(keyOf(item));
    }),
    // Together with what was handled since, the last good check is where the new home goes on: nothing is lost or told twice.
    checks: data.checks.filter((check) => rows.some((one) => sameAccount(one, check))).map(({ page: _page, came: _came, was, ...check }) => ({ ...check, ...was })),
    seen: data.seen.filter(ofAccount), botSent: data.botSent.filter((one) => ofAccount(one.key)),
  };
}

/** A record from another place, kept to what is this bot's and in an app this version knows; null when it is none. */
export function readRecord(botId: string, raw: unknown): Moving | null {
  const parsed = movingSchema.safeParse(raw);
  if (!parsed.success) return null;
  const record = parsed.data, mine = <T extends OfBot & { app: string }>(rows: T[]) => rows.filter((one) => one.botId === botId && watchedApp(one.app));
  return {
    ...record, watches: mine(record.watches), followed: mine(record.followed), sent: record.sent.filter((one) => one.botId === botId),
    offers: record.offers.filter((one) => one.botId === botId && one.accounts.every(({ app }) => watchedApp(app))), items: record.items.filter(({ happening }) => watchedApp(happening.app)),
  };
}

/** Nothing of this bot is on here any more, and nothing it had is told here; what the person set up stays, to start again. */
export function switchedOff(data: WatchData, botId: string, untold: readonly Item[]): WatchData {
  const { sending, ...rest } = data, other = (one: OfBot) => one.botId !== botId;
  const watches = data.watches.map((one) => (other(one) || one.state !== "on" ? one : { ...one, state: "stopped" as const }));
  const followed = data.followed.map((one) => (other(one) ? one : { ...one, closed: true as const }));
  const on = [...watches.filter((one) => one.state === "on"), ...followed.filter((one) => !one.closed)];
  return {
    ...rest, ...(sending && other(sending) ? { sending } : {}), watches, followed, sent: data.sent.filter(other),
    items: data.items.filter((item) => { const listener = listenerFor(data, item.happening); return listener !== null && other(rowOf(listener)); }),
    gone: [...data.gone, ...untold.map(keyOf)], lost: data.lost.filter((accountId) => on.some((one) => one.accountId === accountId)),
    checks: data.checks.filter((check) => on.some((one) => sameAccount(one, check))),
  };
}

const parked = (data: WatchData, botId: string) => data.arriving.filter((one) => one.botId !== botId);
const offersWith = (data: WatchData, { offers }: Pick<Moving, "offers">) => [...data.offers.filter((one) => !offers.some(({ id }) => id === one.id)), ...offers];
/** This bot has one watch of an account at most. */
const without = (watches: readonly Watch[], arriving: readonly Watch[]) => watches.filter((one) => !arriving.some((other) => other.id === one.id || (other.botId === one.botId && sameAccount(other, one))));

/** Kept until the move switches it on here. What does nothing by itself is here at once: that it was offered, and what the person set up.
 *  `own`: the bot takes it along. That still holds beside what a place brings that never took it. */
export function withParked(data: WatchData, botId: string, record: Moving, now: number, own = false): WatchData {
  const on = data.watches.filter((one) => one.state === "on"), arriving = record.watches.filter((one) => without([one], on).length).map((one) => ({ ...one, state: "stopped" as const }));
  return { ...data, arriving: [...data.arriving.filter((one) => one.botId !== botId || (one.own && !own && !record.took)), { botId, at: now, record, ...(own ? { own } : {}) }], offers: offersWith(data, record), watches: [...without(data.watches, arriving), ...arriving] };
}

/** What waits here for this bot goes on from now on, without the news that waited. */
export function withPassedOn(data: WatchData, botId: string, now: number): WatchData {
  return { ...data, arriving: data.arriving.map((one) => (one.botId === botId ? { ...one, record: { ...one.record, items: [], checks: one.record.checks.map(({ left: _left, ...check }) => ({ ...check, began: now, good: now })) } } : one)) };
}

/** A check that also covers what `other`, of the same mail, had yet to find. */
export const withCheck = (check: Check, other: Check | undefined): Check =>
  (other?.good ? { ...check, began: Math.min(check.began, other.began), left: Math.min(check.left ?? Infinity, other.left ?? Infinity, other.good) } : check);
/** No further back than an email is followed. One that starts afresh stays so. */
export const withinReach = (check: Check, now: number): Check => (!check.good ? check : { ...check, good: Math.max(check.good, now - FOLLOW_MS), ...(check.left === undefined ? {} : { left: Math.max(check.left, now - FOLLOW_MS) }) });

/** On here, from where the other place stopped, but no further back than an email is followed. */
export function withArrived(data: WatchData, botId: string, { checks, ...record }: Moving, now: number, own = false): WatchData {
  const brought = checks.map((one) => withinReach(one, now));
  // An account a bot here watches already stays that bot's.
  const taken = (one: Watch) => data.watches.some((other) => other.botId !== botId && other.state === "on" && sameAccount(other, one));
  const watches = record.watches.map((one) => (one.state === "on" && taken(one) ? { ...one, state: "stopped" as const } : one));
  const fresh = record.items.filter((item) => { const key = keyOf(item); return !data.items.some((one) => keyOf(one) === key) && (!data.seen.includes(key) || data.gone.includes(key)); });
  const back = new Set(fresh.map(keyOf));
  const goesOn = (check: Check): Check => {
    const from = brought.find((one) => sameAccount(one, check));
    return from?.good && !check.good ? { ...from, came: true } : withCheck(check, from);
  };
  return {
    ...data, arriving: parked(data, botId), took: own || data.took.includes(botId) ? data.took : [...data.took, botId], offers: offersWith(data, record), watches: [...without(data.watches, watches), ...watches],
    followed: [...data.followed.filter((one) => !record.followed.some(({ id }) => id === one.id)), ...record.followed], sent: [...data.sent.filter((one) => !record.sent.some(({ id }) => id === one.id)), ...record.sent],
    checks: [...data.checks.map(goesOn), ...brought.filter((one) => !data.checks.some((check) => sameAccount(check, one))).map((one) => ({ ...one, came: true as const }))],
    items: [...data.items, ...fresh], gone: data.gone.filter((key) => !back.has(key)),
    seen: [...data.seen, ...record.seen.filter((key) => !data.seen.includes(key))], botSent: [...data.botSent, ...record.botSent.filter(({ key }) => !data.botSent.some((one) => one.key === key))],
  };
}

/** A backup's app-watch.json as it opens here: everything off, since where it was made may still go on. What was on waits
 *  like the record of a move, so that the bots' way home can switch it on. One the engine could not read stays as it is. */
export function restoredWatches(raw: object, now: number): object {
  const parsed = stateSchema.safeParse(raw);
  if (!parsed.success) return raw;
  let data = parsed.data;
  for (const botId of new Set([...data.watches, ...data.followed, ...data.sent].map((one) => one.botId))) {
    const record = recordOf(data, botId, now, now);
    data = switchedOff(data, botId, record?.items ?? []);
    if (record?.enabled) data = { ...data, arriving: [...parked(data, botId), { botId, at: now, record }] };
  }
  const { sending: _sending, ...rest } = data;
  return { ...rest, items: [], gone: [...rest.gone, ...rest.items.map(keyOf)], lost: [] };
}
