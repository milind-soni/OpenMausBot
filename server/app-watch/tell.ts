// What a bot does with one batch of news: read it, decide, and tell the person, keep it for a roundup or drop it.
import { randomUUID } from "node:crypto";

import { clip } from "../host/text-clip.ts";
import { cardNow, roundupCard } from "./card.ts";
import { readDecisions, readWritten, type Written } from "./check.ts";
import { appOf, keyOf, type Context, type Row } from "./context.ts";
import { awake, nextMorning } from "./hours.ts";
import { decidePrompt, writePrompt } from "./prompts.ts";
import type { Presses } from "./press.ts";
import type { Card, Followed, Happening, Item, Note, Watch } from "./types.ts";

const READ_AGAIN_MS = 30 * 60_000;
/** More than this at once of what a bot watches are one message that lists them. */
const ONE_BY_ONE = 3;
const DECIDE_TRIES = 2;
/** Of what the other side wrote, for a bot that is asked to change its answer. */
const BODY_MAX = 2_000;

/** An item, and the watch or the conversation it belongs to. */
export type Heard = { item: Item } & ({ watch: Watch; followed?: undefined } | { followed: Followed; watch?: undefined });
interface Loaded { heard: Heard; item: Item; row: Row; happening: Happening; body: string; account: string | undefined }

/** Whether an item that is to be told at once may go out at this hour. */
export function goesOut(ctx: Context, due: number | undefined): boolean {
  const now = ctx.now(), zone = ctx.zone();
  return awake(now, zone) || (due !== undefined && due > now && due < nextMorning(now, zone));
}

/** Tells one batch, all of one watch or of one chat's conversations. `room`: how many answers in these are still told one by
 *  one; only what is beyond is listed. Returns "unanswered" when the AI gave no decision. */
export async function tellBatch(ctx: Context, offer: Presses["offer"], batch: readonly Heard[], room: { left: number }): Promise<"unanswered" | undefined> {
  const loaded = (await Promise.all(batch.map((heard) => load(ctx, heard)))).filter((one) => one !== undefined);
  const night = !awake(ctx.now(), ctx.zone());
  // An answer in a followed conversation is always told. At night the decision only says whether it can wait for the morning.
  const told = loaded.filter((one) => one.item.stage === "held" || (one.heard.followed && !night));
  const undecided = loaded.filter((one) => !told.includes(one));
  const decided = undecided.length ? await decide(ctx, undecided) : [];
  const at = ctx.now();
  const now: Loaded[] = [];
  for (const one of loaded.filter((each) => told.includes(each) || decided?.includes(each))) {
    if (goesOut(ctx, one.item.due)) now.push(one);
    else ctx.update([one.item], { stage: "held", since: at, due: one.item.due, failedAt: undefined });
  }
  const followed = batch[0]?.followed !== undefined;
  const beyond = followed ? now.splice(room.left) : now.length > ONE_BY_ONE ? now.splice(0) : [];
  if (followed) room.left -= now.length;
  const open = await Promise.all(beyond.map((one) => unanswered(ctx, one)));
  const list = beyond.filter((one, i) => open[i] && still(ctx, one));
  if (list.length > (followed ? 0 : ONE_BY_ONE)) tellTogether(ctx, list);
  else now.push(...list);
  for (const one of now) await tellOne(ctx, offer, one);
  return decided ? undefined : "unanswered";
}

const still = (ctx: Context, { item, row, account }: Loaded) =>
  ctx.accountOf(row.botId) === account && ctx.stillHears(item.happening, row) && ctx.state.get().items.some((one) => keyOf(one) === keyOf(item));

/** Notes a read that failed. False when it has failed for so long that the item goes on without it. */
function triesAgain(ctx: Context, item: Item, more: Partial<Item> = {}): boolean {
  const failedAt = item.failedAt ?? ctx.now();
  if (ctx.now() - failedAt >= READ_AGAIN_MS) return false;
  ctx.update([item], { ...more, failedAt });
  return true;
}

/** The item with its whole text; undefined when that must be tried again, or it is no news after all. */
async function load(ctx: Context, heard: Heard): Promise<Loaded | undefined> {
  const { item } = heard, row = heard.followed ?? heard.watch, app = appOf(row), account = ctx.accountOf(row.botId);
  let body = "", happening = item.happening, own = ctx.knownOwn(row);
  try {
    const [whole, addresses] = await Promise.all([app.read(ctx.reads(row), item.happening), ctx.own(row)]);
    if (!whole) {
      ctx.drop([item]);
      return undefined;
    }
    own = addresses;
    const { body: text, ...facts } = whole;
    body = text;
    happening = { ...happening, ...facts };
  } catch {
    if (triesAgain(ctx, item)) return undefined;
  }
  if (app.neverNews(happening, own, heard.followed !== undefined)) {
    ctx.settle({ items: [keyOf(item)] });
    return undefined;
  }
  return { heard, item, row, happening, body, account };
}

/** Those to tell at once; the rest is dropped or put in the roundup. Null when the AI gave no answer. Answers in followed
 *  conversations all come back, with a `due` where the AI gave one. */
async function decide(ctx: Context, asked: readonly Loaded[]): Promise<Loaded[] | null> {
  const { row: { botId }, heard: { watch } } = asked[0]!;
  const mayAsk = () => asked.every((one) => still(ctx, one));
  if (!mayAsk()) return [];
  const writer = ctx.deps.writer(botId);
  if (writer && !ctx.spend(botId, "decide")) {
    if (!watch) return [...asked];
    toRoundup(ctx, asked, { busy: true });
    return [];
  }
  const answer = writer && await ctx.ask(botId, writer, decidePrompt({
    happenings: asked.map(({ happening, body }) => ({ ...happening, body })), matters: appOf(asked[0]!.row).matters, rules: watch?.rules ?? [], notUseful: watch?.notUseful, now: ctx.nowText(),
  }), mayAsk);
  const left = asked.filter((one) => still(ctx, one));
  if (!answer) {
    if (!watch) return left;
    const again = left.filter(({ item }) => (item.tries ?? 0) + 1 < DECIDE_TRIES);
    for (const { item } of again) ctx.update([item], { tries: (item.tries ?? 0) + 1 });
    toRoundup(ctx, left.filter((one) => !again.includes(one)));
    return null;
  }
  const decisions = new Map(readDecisions(answer, asked.map(({ item }) => item.happening.itemId)).map((one) => [one.itemId, one]));
  for (const one of left) one.item = { ...one.item, due: decisions.get(one.item.happening.itemId)!.due };
  if (!watch) return left;
  const judged = (verdict: string) => left.filter(({ item }) => decisions.get(item.happening.itemId)!.verdict === verdict);
  ctx.settle({ items: judged("nothing").map(({ item }) => keyOf(item)) });
  toRoundup(ctx, judged("roundup"));
  return judged("now");
}

/** Only what its line will show is kept: the text a secret would be known by is not there later. */
function toRoundup(ctx: Context, all: readonly Loaded[], more: Partial<Item> = {}): void {
  for (const { item, happening, body } of all) {
    const { who, title } = ctx.safe(happening, body);
    ctx.update([item], { ...more, stage: "roundup", since: ctx.now(), happening: { ...item.happening, from: who, title, preview: "" } });
  }
}

/** Whether the person has not answered it. One they have is settled; one whose conversation cannot be read waits, but not for ever. */
async function unanswered(ctx: Context, { heard, item, row, happening }: Loaded): Promise<boolean> {
  try {
    if (!(await ctx.answered(row, happening))) return true;
    ctx.settle({ items: [keyOf(item)], answered: ctx.answeredBy(happening, heard.followed) });
    return false;
  } catch {
    return !triesAgain(ctx, item, { stage: "held", due: item.due });
  }
}

const settles = (ctx: Context, all: readonly Loaded[]) =>
  ({ items: all.map(({ item }) => keyOf(item)), answered: all.flatMap(({ heard, happening }) => ctx.answeredBy(happening, heard.followed)), offered: [] });

function tellTogether(ctx: Context, all: readonly Loaded[]): void {
  const lines = all.map(({ happening, body }) => lineOf(ctx.safe(happening, body)));
  const { row } = all[0]!;
  ctx.post(row, roundupCard({ app: appOf(row).name(row.app), lines, count: all.length, urgent: !all[0]!.heard.followed, language: ctx.deps.language() }), true, settles(ctx, all));
}

export const lineOf = ({ who, title }: { who: string; title: string }) => (title ? `${who}: ${title}` : who);

async function tellOne(ctx: Context, offer: Presses["offer"], one: Loaded): Promise<void> {
  const { heard, item, row, happening, body } = one, language = ctx.deps.language();
  if (!(await unanswered(ctx, one)) || !still(ctx, one)) return;
  const outcome = await write(ctx, one), written = outcome === "no more today" ? null : outcome;
  if (!still(ctx, one)) return;
  const { itemId, subjectId, at, from, title: about } = happening;
  const [answered, out] = await Promise.all([ctx.answered(row, happening).catch(() => false), written?.reply ? offer(row, { itemId, subjectId, at }) : undefined]);
  if (answered) ctx.settle({ items: [keyOf(item)], answered: ctx.answeredBy(happening, heard.followed) });
  if (answered || !still(ctx, one)) return;
  const safe = ctx.safe(heard.followed?.title ? { ...happening, title: heard.followed.title } : happening, body);
  const own = written && ctx.ownAi(row) ? written : null, { botId, threadId, app, accountId } = row;
  const card: Card = {
    id: randomUUID(), botId, threadId, postedAt: ctx.now(), language,
    ...(own ? { title: own.title, text: own.text } : { line: { key: appOf(row).line(heard.followed !== undefined, safe.title !== ""), params: { ...safe } } }),
    rows: [{ threadId, app, accountId, ...(heard.followed ? { followId: heard.followed.id } : {}), itemId, subjectId, at, ...safe, from, about, body: clip(body || happening.preview, BODY_MAX), ...(own?.reply ? { reply: own.reply, out } : {}), ...(outcome === "no more today" ? { note: NO_MORE_TODAY } : {}) }],
  };
  ctx.post(row, cardNow(card), true, settles(ctx, [one]), card);
}

/** On a message without a prepared answer, since the day's are used up. */
export const NO_MORE_TODAY: Note = { key: "watch.card.noAnswerToday" };

/** The bot's own message, or null when none came that can be shown. */
async function write(ctx: Context, one: Loaded): Promise<Written | "no more today" | null> {
  const { heard: { followed }, row, happening, body } = one;
  const writer = ctx.deps.writer(row.botId);
  if (!writer || !ctx.ownAi(row)) return null;
  if (!ctx.spend(row.botId, "write")) return "no more today";
  const sent = followed ? await ctx.ownText(followed) : "";
  const answer = await ctx.ask(row.botId, writer, writePrompt({
    happening, body, chat: ctx.deps.chat(row.botId, row.threadId), memory: ctx.deps.memory(row.botId), language: ctx.language(), now: ctx.nowText(),
    ...(followed ? { why: `"${followed.title}", sent to ${followed.to.join(", ")}\n${sent}` } : {}),
  }), () => still(ctx, one));
  return answer === null ? null : readWritten(answer, { title: happening.title, body: `${body || happening.preview}\n${sent}` });
}
