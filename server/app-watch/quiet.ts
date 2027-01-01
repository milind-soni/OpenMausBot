// The follow-ups: what a bot sent and nobody answered, once per conversation.
import { randomUUID } from "node:crypto";

import { localDate } from "../host/check-plan.ts";
import { cardNow, isOver } from "./card.ts";
import { readQuiet } from "./check.ts";
import { appOf, onlyMine, rowOf, sameAccount, type Context } from "./context.ts";
import { awake, nextMorning, quietAt } from "./hours.ts";
import { quietPrompt } from "./prompts.ts";
import { CLOCKS_MS, type Presses } from "./press.ts";
import { listenerFor } from "./sift.ts";
import { NO_MORE_TODAY } from "./tell.ts";
import type { Card, CardRow, Followed, Happening, Round } from "./types.ts";

const AT_ONCE = 5;
const TRY_AGAIN_MS = 30 * 60_000;
/** A conversation without an id is only known to be quiet from a check that found no answer. */
const CHECKED_MS = 2 * 60 * 60_000;

/** The conversations a follow-up can still be offered for, and from when, longest quiet first. */
function waiting(ctx: Context): { one: Followed; at: number }[] {
  const live = ctx.live();
  const hears = ctx.hears(), news = new Set(live.items.map((item) => listenerFor(hears, item.happening)).map((listener) => listener && rowOf(listener).id));
  const same = (one: Followed, other: Followed) => one.id === other.id || (one.subjectId !== undefined && one.subjectId === other.subjectId && sameAccount(one, other));
  return live.followed
    .filter((one) => ctx.open(one) && one.answeredAt === undefined && !news.has(one.id) && ctx.able(one) && Object.values(named(ctx, one)).some(Boolean)
      && !live.followed.some((other) => same(one, other) && (other.followUpAt !== undefined || other.startedAt > one.startedAt)))
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((one) => ({ one, at: quietAt(one.startedAt, ctx.zone()) }));
}

const offeredToday = (ctx: Context, botId: string) =>
  ctx.state.get().followed.some((one) => one.botId === botId && one.followUpAt !== undefined && localDate(one.followUpAt, ctx.zone()) === ctx.today());

export function nextFollowUp(ctx: Context): number | null {
  const morning = nextMorning(ctx.now(), ctx.zone());
  const times = waiting(ctx).map(({ one, at }) => (at <= ctx.now() || offeredToday(ctx, one.botId) ? Math.max(at, morning) : at));
  return times.length ? Math.min(...times) : null;
}

/** Hands what was found to the engine's intake. */
type Take = (found: readonly Happening[]) => void;

/** Offers a bot's follow-ups when they are due, and is null when none are. */
export function createFollowUps(ctx: Context, take: Take, prepare: Presses["offer"]): (botId: string) => Promise<void> | null {
  const triedAt = new Map<string, number>();
  /** Conversations whose mailbox was too full to tell, and the day that was found out: they are looked at again the next. */
  const unknown = new Map<string, string>();
  return (botId) => {
    const now = ctx.now();
    if (!awake(now, ctx.zone()) || Math.abs(now - (triedAt.get(botId) ?? -Infinity)) < TRY_AGAIN_MS || offeredToday(ctx, botId)) return null;
    const ready = waiting(ctx).filter(({ one, at }) => one.botId === botId && at <= now && unknown.get(one.id) !== ctx.today()).map(({ one }) => one);
    if (!ready.length) return null;
    triedAt.set(botId, now);
    return offer(ctx, prepare, botId, ready, async (one, round) => {
      const outcome = await stillQuiet(ctx, take, one, round);
      if (outcome === "unknown") unknown.set(one.id, ctx.today());
      return outcome === "unknown" ? null : outcome;
    });
  };
}

async function offer(ctx: Context, prepare: Presses["offer"], botId: string, ready: readonly Followed[], look: (one: Followed, round: Round) => Promise<Followed | null>): Promise<void> {
  const quiet: Followed[] = [], account = ctx.accountOf(botId);
  // The message goes to the chat that waited longest. On another AI account it is a plain one about that chat alone.
  let prepared = true;
  const first: Round = { since: ready[0]!.startedAt, lists: new Map() }, lookedAt = ctx.now();
  for (const one of ready) {
    if (quiet.length === AT_ONCE) break;
    if (quiet.length && (prepared ? !ctx.ownAi(one) : one.threadId !== quiet[0]!.threadId)) continue;
    const now = await look(one, first).catch(() => null);
    if (!now) continue;
    if (!quiet.length) prepared = ctx.ownAi(now);
    quiet.push(now);
  }
  const holds = (rows: readonly Followed[]) => ctx.accountOf(botId) === account
    && rows.every((one) => ctx.ownAi(one) === prepared && waiting(ctx).some((other) => other.one.id === one.id && other.one.startedAt === one.startedAt && sameAccount(other.one, one)));
  if (!quiet.length || !holds(quiet)) return;
  const writer = prepared ? ctx.deps.writer(botId) : null;
  const mayWrite = writer !== null && ctx.spend(botId, "write");
  const sent = mayWrite ? await Promise.all(quiet.map(ctx.ownText)) : null;
  const answer = sent && await ctx.ask(botId, writer!, quietPrompt({
    conversations: quiet.map((one, i) => ({ to: one.to, title: one.title, sentAt: one.startedAt, sent: sent[i]!, chat: ctx.deps.chat(one.botId, one.threadId) })),
    memory: ctx.deps.memory(botId), language: ctx.language(), now: ctx.nowText(),
  }), () => holds(quiet));
  if (!holds(quiet)) return;
  const texts = answer ? readQuiet(answer, quiet.length) : [];
  const last: Round = { since: lookedAt - CLOCKS_MS, lists: new Map() };
  const after = await Promise.all(quiet.map((one) => look(one, last).catch(() => one)));
  const rows = await Promise.all(quiet.map((one, i) => ({ one, text: texts[i] })).filter((_, i) => after[i]).map(async ({ one, text }) => ({ one, text, out: text ? await prepare(one, { ownId: one.itemId, subjectId: one.subjectId, at: one.startedAt, to: one.to }) : undefined })));
  if (!rows.length || !holds(rows.map(({ one }) => one))) return;
  const card: Card = {
    id: randomUUID(), botId, threadId: rows[0]!.one.threadId, postedAt: ctx.now(), language: ctx.deps.language(),
    rows: rows.map(({ one: { id: followId, itemId: ownId, threadId, app, accountId, subjectId, startedAt, to, title: about }, text, out }, i): CardRow =>
      ({ threadId, app, accountId, followId, ownId, subjectId, at: startedAt, ...named(ctx, rows[i]!.one), from: to[0] ?? "", about, body: "", reply: text, out, ...(writer && !mayWrite && i === rows.length - 1 ? { note: NO_MORE_TODAY } : {}) })),
  };
  ctx.post(card, cardNow(card), false, { items: [], answered: [], offered: rows.map(({ one }) => one.id) }, isOver(card) ? undefined : card);
}

/** What the message calls a conversation; both are "" when nothing safe is known. */
const named = (ctx: Context, one: Followed) =>
  ctx.safe({ eventId: "", itemId: "", subjectId: "", preview: "", at: one.startedAt, app: one.app, accountId: one.accountId, from: one.to[0] ?? "", title: one.title }, "", "");

/** The conversation as it is now, or null when somebody wrote in it or it is none. */
async function stillQuiet(ctx: Context, take: Take, one: Followed, round: Round): Promise<Followed | "unknown" | null> {
  const update = (more: Partial<Followed>) => ctx.change((data) => ({ ...data, followed: data.followed.map((other) => (other.id === one.id ? { ...other, ...more } : other)) }));
  const own = await ctx.own(one);
  if (onlyMine(one.app, one.to, own)) {
    update({ closed: true });
    return null;
  }
  if (one.subjectId === undefined) {
    const check = ctx.state.get().checks.find((other) => sameAccount(other, one));
    return check && !check.page && ctx.now() - check.good <= CHECKED_MS ? one : null;
  }
  const { said, whole } = await ctx.conversation(one, one.subjectId, one.startedAt, round);
  const mine = Math.max(...said.filter((each) => each.mine).map((each) => each.happening.at));
  const startedAt = mine > one.startedAt + CLOCKS_MS ? mine : one.startedAt;
  if (startedAt !== one.startedAt) update({ startedAt });
  // An answer that neither an event nor the hourly check brought. An automatic one is only marked as seen.
  const answers = said.filter((each) => !each.mine && each.happening.at > startedAt).map((each) => each.happening);
  take(answers);
  if (quietAt(startedAt, ctx.zone()) > ctx.now() || !waiting(ctx).some((other) => other.one.id === one.id)) return null;
  // One that was dropped before anybody read it.
  if (answers.some((happening) => !appOf(one).neverNews(happening, own, true))) {
    update({ answeredAt: ctx.now() });
    return null;
  }
  return whole ? { ...one, startedAt } : "unknown";
}
