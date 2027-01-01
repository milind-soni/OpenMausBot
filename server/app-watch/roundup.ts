// The three messages a day that list what is worth knowing without any hurry. No AI.
import { roundupCard } from "./card.ts";
import { appOf, keyOf, rowOf, type Context, type Row } from "./context.ts";
import { awake, nextSlot } from "./hours.ts";
import { listenerFor } from "./sift.ts";
import { lineOf } from "./tell.ts";
import { errorName } from "./state.ts";
import type { Item } from "./types.ts";

const LINES = 10;

type Listed = { item: Item; row: Row };

export async function tellRoundups(ctx: Context): Promise<void> {
  if (!awake(ctx.now(), ctx.zone())) return;
  const live = ctx.hears(), chats = new Map<string, Listed[]>();
  for (const item of live.items.filter((one) => one.stage === "roundup")) {
    const listener = listenerFor(live, item.happening), row = listener && rowOf(listener);
    if (!row || !ctx.able(row)) continue;
    const key = JSON.stringify([row.botId, row.threadId, row.app]);
    chats.set(key, [...(chats.get(key) ?? []), { item, row }]);
  }
  for (const listed of chats.values()) {
    if (nextSlot(Math.min(...listed.map(({ item }) => item.since)), ctx.zone()) > ctx.now()) continue;
    try { await tellRoundup(ctx, listed); } catch (error) { console.warn(`app watch: a roundup waits: ${errorName(error)}`); }
  }
}

async function tellRoundup(ctx: Context, listed: Listed[]): Promise<void> {
  const answered: Item[] = [], shown: Item[] = [];
  let more = 0;
  for (const { item, row } of listed.sort((a, b) => b.item.happening.at - a.item.happening.at)) {
    if (shown.length === LINES) more += 1;
    else if (await ctx.answered(row, item.happening).catch(() => false)) answered.push(item);
    else shown.push(item);
  }
  // Something changed during the reads: the next tick looks again.
  if (!listed.every(({ item, row }) => ctx.stillHears(item.happening, row))) return;
  const settles = { items: listed.map(({ item }) => keyOf(item)), answered: answered.flatMap((item) => ctx.answeredBy(item.happening)), offered: [] };
  if (!shown.length) return ctx.settle(settles);
  const { row } = listed[0]!;
  ctx.post(row, roundupCard({
    app: appOf(row).name(row.app), lines: shown.map(({ happening }) => lineOf(ctx.safe(happening, ""))), count: shown.length + more,
    busy: listed.some(({ item }) => item.busy), language: ctx.deps.language(),
  }), false, settles);
}
