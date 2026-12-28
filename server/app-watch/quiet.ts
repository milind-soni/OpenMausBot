// The follow-ups: what a bot sent and nobody answered, once per conversation.
import { localDate } from "../host/check-plan.ts";
import { quietCard } from "./card.ts";
import { readQuiet } from "./check.ts";
import { appOf, rowOf, sameAccount, type Context } from "./context.ts";
import { awake, nextMorning, quietAt } from "./hours.ts";
import { quietPrompt } from "./prompts.ts";
import { listenerFor } from "./sift.ts";
import type { Followed } from "./types.ts";

const AT_ONCE = 5;
const TRY_AGAIN_MS = 30 * 60_000;
/** The other clock's time of the bot's own email may be a little later than ours. */
const CLOCKS_MS = 5 * 60_000;
/** A conversation without an id is only known to be quiet from a check that found no answer. */
const CHECKED_MS = 2 * 60 * 60_000;

/** The conversations a follow-up can still be offered for, and from when, longest quiet first. */
function waiting(ctx: Context): { one: Followed; at: number }[] {
  const live = ctx.live();
  const news = new Set(live.items.map((item) => listenerFor(live, item.happening)).map((listener) => listener && rowOf(listener).id));
  const same = (one: Followed, other: Followed) => one.id === other.id || (one.subjectId !== undefined && one.subjectId === other.subjectId && sameAccount(one, other));
  return live.followed
    .filter((one) => ctx.open(one) && one.answeredAt === undefined && !news.has(one.id) && ctx.able(one)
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

export function createFollowUps(ctx: Context): () => Promise<void> {
  const triedAt = new Map<string, number>();
  return async () => {
    const now = ctx.now();
    if (!awake(now, ctx.zone())) return;
    const ready = waiting(ctx).filter(({ at }) => at <= now).map(({ one }) => one);
    for (const botId of new Set(ready.map((one) => one.botId))) {
      if (offeredToday(ctx, botId) || Math.abs(now - (triedAt.get(botId) ?? -Infinity)) < TRY_AGAIN_MS) continue;
      triedAt.set(botId, now);
      await offer(ctx, botId, ready.filter((one) => one.botId === botId));
    }
  };
}

async function offer(ctx: Context, botId: string, ready: readonly Followed[]): Promise<void> {
  const quiet: Followed[] = [], account = ctx.accountOf(botId);
  for (const one of ready) {
    if (quiet.length === AT_ONCE) break;
    const now = await stillQuiet(ctx, one).catch(() => null);
    if (now) quiet.push(now);
  }
  const holds = () => ctx.accountOf(botId) === account && quiet.every((one) => waiting(ctx).some((other) => other.one.id === one.id && other.one.startedAt === one.startedAt));
  if (!quiet.length || !holds()) return;
  const writer = ctx.deps.writer(botId), language = ctx.deps.language();
  const answer = writer && ctx.spend(botId, "write") && await ctx.ask(botId, writer, quietPrompt({
    conversations: quiet.map((one) => ({ to: one.to, title: one.title, sentAt: one.startedAt, chat: ctx.chat(one) })),
    memory: ctx.deps.memory(botId), language: ctx.language(), now: ctx.nowText(),
  }), holds);
  if (!holds()) return;
  const texts = answer ? readQuiet(answer, quiet.length) : [];
  const after = await Promise.all(quiet.map((one) => stillQuiet(ctx, one).catch(() => one)));
  const rows = quiet.map((one, i) => ({ one, text: texts[i] })).filter((_, i) => after[i]);
  if (!rows.length || !rows.every(({ one }) => waiting(ctx).some((other) => other.one.id === one.id)) || ctx.accountOf(botId) !== account) return;
  ctx.post(rows[0]!.one, quietCard({
    rows: rows.map(({ one, text }) => {
      const { who, title } = ctx.safe({ eventId: "", itemId: "", subjectId: "", preview: "", at: one.startedAt, app: one.app, accountId: one.accountId, from: one.to[0] ?? "", title: one.title }, "");
      return { who, title, ...(text ? { text } : {}) };
    }),
    language,
  }), false, { items: [], answered: [], offered: rows.map(({ one }) => one.id) });
}

/** The conversation as it is now, or null when somebody wrote in it, or it is none. */
async function stillQuiet(ctx: Context, one: Followed): Promise<Followed | null> {
  const own = await ctx.own(one);
  if (one.to.length && one.to.every((address) => own.includes(address))) {
    ctx.change((data) => ({ ...data, followed: data.followed.map((other) => (other.id === one.id ? { ...other, closed: true as const } : other)) }));
    return null;
  }
  if (one.subjectId === undefined) {
    const check = ctx.state.get().checks.find((other) => sameAccount(other, one));
    return check && !check.page && ctx.now() - check.good <= CHECKED_MS ? one : null;
  }
  const said = await appOf(one).conversation(ctx.reads(one), one.app, one.subjectId, one.startedAt);
  const mine = Math.max(...said.filter((message) => message.mine).map((message) => message.at));
  const startedAt = mine > one.startedAt + CLOCKS_MS ? mine : one.startedAt;
  if (startedAt !== one.startedAt) ctx.change((data) => ({ ...data, followed: data.followed.map((other) => (other.id === one.id ? { ...other, startedAt } : other)) }));
  // What was seen and is not an answer, such as an automatic one, leaves it quiet.
  const answered = said.some((message) => !message.mine && message.at > startedAt && !ctx.state.seen({ app: one.app, accountId: one.accountId, itemId: message.id }));
  return answered || quietAt(startedAt, ctx.zone()) > ctx.now() ? null : { ...one, startedAt };
}
