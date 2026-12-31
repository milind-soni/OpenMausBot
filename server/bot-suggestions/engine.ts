// The person, the bots and the setting may all change during a model call, so what a step relied on is checked again after it.
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type { WidgetAction } from "../../shared/widget.ts";
import type { ResolvedSender } from "../../shared/wire.ts";
import { createAgentCard } from "../chat-widgets.ts";
import { localDate, validZone } from "../host/check-plan.ts";
import { redactSecretsInText } from "../redact.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import { serverLine } from "../server-lines.ts";
import type { SideJobText } from "../side-jobs.ts";
import type { BotRecord, Store, TaskRecord } from "../store.ts";
import { settledCard, SUGGESTION_DECLINE, SUGGESTION_TAKE, suggestionCard } from "./card.ts";
import { factsHold, figuresIn, mixAllows, quotesHold, repeats, speakerFor, type Speaker } from "./check.ts";
import { citedMaterial, isOwnersLine, isReport, lookMaterial, type Report } from "./material.ts";
import { alertAt, dueAtOf, lookNow, mayLook, nextWakeAt, settle, shouldStop } from "./pace.ts";
import { localTime, lookPrompt, parseDraft, parseLook, writePrompt, type Dated, type Draft, type Find, type PastSuggestion } from "./prompts.ts";
import { openSuggestionState, type DatedRow, type Source, type SuggestionRow, type SuggestionState } from "./state.ts";
import type { Material, Quote, SuggestionChat, SuggestionKind, SuggestionLevel } from "./types.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const READ_BACK_MS = 14 * DAY;
const URGENT_A_DAY = 2;
const CALL_MS = 3 * MINUTE;
/** A call that hangs, or waits this long for its slot, must not hold up every later tick. */
const GIVE_UP_MS = 10 * MINUTE;
const TRY_AGAIN_MS = 30 * MINUTE;
const QUOTE_CHARS = 1_500;
const SAID_NOTHING = /"nothing"\s*:\s*true/;

type Chat = { botId: string; threadId: string };
/** What a dated item, an alert that went out and a look's own find have in common. */
type Timed = { dueAt?: number; from: readonly Source[]; clash?: boolean; kind?: SuggestionKind };

export interface BotSuggestionsDeps {
  store: Pick<Store, "bots" | "bot" | "tasks" | "activePath" | "messagesFor" | "appendMessage" | "patchMessage" | "patchTask" | "taskByThread" | "groupByThread">;
  dataDir: string;
  /** A personal Cloud that sleeps when nobody uses it. */
  sleeps: boolean;
  level(): SuggestionLevel;
  owner(): BotRecord | undefined;
  mainThread(bot: BotRecord): string | undefined;
  /** Memory is on, the bot is not held or paused, and this chat is not outside, confined, a routine's or a room. */
  mayRead(botId: string, threadId: string): boolean;
  isOwner(sender: ResolvedSender | undefined): boolean;
  threadBusy(botId: string, threadId: string): boolean;
  anyBusy(): boolean;
  reports(since: number): Report[];
  writer(botId: string): SideJobText | null;
  notes(botId: string, threadId: string): string;
  memory(botId: string): string;
  notify(bot: BotRecord, threadId: string, detail: string, urgent?: "today" | "tomorrow" | "clash"): void;
  wrote(bot: BotRecord, threadId: string): void;
  timeZone(): string | undefined;
  language(): string | undefined;
  now?(): number;
}

const jobOf = (bot: BotRecord) => [bot.title, bot.description].filter(Boolean).join(": ");
const toPast = ({ kind, summary, outcome, at }: SuggestionRow): PastSuggestion => ({ kind, summary, outcome: outcome ?? "open", at });
const shares = (key: "messageId" | "threadId", one: readonly Source[], other: readonly Source[]) => one.some((a) => other.some((b) => a[key] === b[key]));
const isClash = (one: Timed) => one.clash === true || one.kind === "conflict";
const eachOnce = (from: readonly Source[]) => from.filter((source, i) => from.findIndex((other) => other.messageId === source.messageId) === i);

export function createBotSuggestions(deps: BotSuggestionsDeps) {
  const { store } = deps;
  const now = deps.now ?? Date.now;
  const state = openSuggestionState(join(deps.dataDir, "suggestions.json"));
  let running = false;
  /** The account whose last look gave no answer: the others go first, or it would use up the day's looks. */
  let unanswered: string | undefined;

  const zone = () => validZone(deps.timeZone()) ?? "UTC";
  const dayOf = (at: number) => localDate(at, zone());
  const clockText = (at: number) => {
    const { weekday, date, time } = localTime(zone())(at);
    return `${weekday} ${date} ${time}`;
  };
  const wanted = () => deps.level() !== "off" && state.get().stoppedAt === undefined;
  const botOf = (botId: string) => store.bots.find((bot) => bot.id === botId);
  const accountOf = (botId: string) => botOf(botId)?.modelSelection.instanceId;

  /** Security invariant: a chat is read, and written in, only on the AI account its bot runs on. A chat with a model of its own on another account is on neither. */
  function readable({ botId, threadId }: Chat, instanceId = accountOf(botId)): boolean {
    const task = store.taskByThread(botId, threadId);
    return task !== undefined && accountOf(botId) === instanceId && (task.modelSelection?.instanceId ?? instanceId) === instanceId && deps.mayRead(botId, threadId);
  }
  const present = (from: readonly Source[]) => from.every(({ threadId, messageId }) => store.activePath(threadId).some((message) => message.id === messageId));
  const lastIdOf = (threadId: string) => store.activePath(threadId).at(-1)?.id;

  /** When the person last wrote there. `askedAt` only ever grows, so one from a clock that ran ahead gives way to the newest line. */
  function wroteAt(task: TaskRecord, at: number): number {
    if ((task.askedAt ?? 0) <= at) return task.askedAt ?? 0;
    const newest = store.activePath(task.threadId).findLast((message) => isOwnersLine(message, deps.isOwner))?.at ?? 0;
    return newest <= at ? newest : 0;
  }

  /** The newest routine result of each chat that may be read. */
  function reportsSince(since: number, at: number): Report[] {
    const newest = new Map<string, Report>();
    for (const report of deps.reports(since)) {
      if (report.at <= at && report.at > (newest.get(report.threadId)?.at ?? -1) && readable(report)) newest.set(report.threadId, report);
    }
    return [...newest.values()];
  }

  /** What was already read of an account, at most 14 days back. */
  const readUpTo = (instanceId: string, at: number) => {
    const seen = state.get().seen[instanceId] ?? 0;
    return Math.max(seen <= at ? seen : 0, at - READ_BACK_MS);
  };

  /** What the pace goes by, and the bot that makes the look for each account with news. */
  function outlook(at: number) {
    const reports = reportsSince(at - READ_BACK_MS, at);
    const wrote = store.bots.flatMap((bot) => store.tasks(bot.id).map((task) => ({ bot, task, at: wroteAt(task, at) })));
    const callers = new Map<string, BotRecord>();
    for (const instanceId of new Set(store.bots.map((bot) => bot.modelSelection.instanceId))) {
      const since = readUpTo(instanceId, at);
      const latest = wrote.filter((one) => one.bot.modelSelection.instanceId === instanceId && one.at > 0 && !one.task.routineRunId)
        .sort((a, b) => b.at - a.at).find(({ bot, task }) => readable({ botId: bot.id, threadId: task.threadId }));
      const result = reports.find((report) => accountOf(report.botId) === instanceId && report.at > since);
      if (!result && (latest?.at ?? 0) <= since) continue;
      const owner = deps.owner();
      const caller = owner?.modelSelection.instanceId === instanceId ? owner : latest?.bot ?? botOf(result!.botId)!;
      if (deps.writer(caller.id)) callers.set(instanceId, caller);
    }
    const others = [...callers.keys()].filter((instanceId) => instanceId !== unanswered);
    // A look counts as activity too, so one without an answer is not made again a minute later.
    const lately = [...wrote.map((one) => one.at), state.get().lastLookAt ?? 0].filter((time) => time > 0 && time <= at);
    return {
      reports, callers,
      pace: { state: state.get(), chosen: deps.level(), now: at, zone: zone(), news: others.length ? others : [...callers.keys()], lastPersonAt: lately.length ? Math.max(...lately) : undefined },
    };
  }

  /** `may` is asked again when the call leaves the queue: the account was picked before it. */
  async function ask(writer: SideJobText, prompt: string, may: () => boolean): Promise<string> {
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(GIVE_UP_MS)]);
    const ended = new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    return Promise.race([writer.generateText(prompt, {
      signal, timeoutMs: CALL_MS,
      started: () => {
        if (!may()) stop.abort();
        stop.signal.throwIfAborted();
      },
    }), ended]);
  }

  /** The messages the quotes were found in. */
  function sourcesOf(quotes: readonly Quote[], material: Material): Source[] {
    const found = quotes.flatMap(({ chat: index, text }): Source[] => {
      const chat = material.chats[index]!;
      const messageId = chat.lines.find((one) => quotesHold([{ chat: 0, text }], { ...material, chats: [{ ...chat, lines: [one] }] }, "idea"))?.id;
      return messageId ? [{ botId: chat.botId, threadId: chat.threadId, messageId }] : [];
    });
    return eachOnce(found);
  }

  const speakerOf = (cited: readonly Chat[], instanceId: string): Speaker | null => {
    const owner = deps.owner();
    return speakerFor({
      cited, instanceId, mainThread: (botId) => deps.mainThread(botOf(botId)!),
      owner: owner && { id: owner.id, instanceId: owner.modelSelection.instanceId },
    });
  };
  const free = (speaker: Speaker, instanceId: string) => readable(speaker, instanceId) && !deps.threadBusy(speaker.botId, speaker.threadId);

  /** One writing call. A draft is worth posting; "nothing" is the bot's own answer; "failed" is one that cannot be used, or that the chats have moved past. */
  async function write(find: Find | Dated, cited: Material, speaker: Speaker, writer: SideJobText): Promise<Draft | "nothing" | "failed"> {
    const { instanceId, chats } = cited;
    const bot = botOf(speaker.botId)!;
    const threads = chats.filter((chat, i) => chats.findIndex((other) => other.threadId === chat.threadId) === i);
    const { prompt, read } = writePrompt({
      now: clockText(now()), zone: zone(), botName: bot.name, job: jobOf(bot), find, material: cited, urgent: !("kind" in find),
      notes: threads.map((chat) => deps.notes(chat.botId, chat.threadId)).filter(Boolean).join("\n"), memory: deps.memory(bot.id),
    });
    const may = () => wanted() && accountOf(bot.id) === instanceId && chats.every((chat) => readable(chat, instanceId));
    const holds = () => may() && free(speaker, instanceId) && chats.every((chat) => lastIdOf(chat.threadId) === chat.lastMessageId);
    if (!holds()) return "failed";
    const answer = await ask(writer, prompt, may);
    if (!holds()) return "failed";
    const draft = parseDraft(answer);
    if (!draft) return SAID_NOTHING.test(answer) ? "nothing" : "failed";
    return factsHold(draft, read) ? draft : "failed";
  }

  /** The card first, then its row, then the alert: a crash between them can lose an alert, never double one. */
  function post(speaker: Speaker, instanceId: string, draft: Draft, kind: SuggestionKind, from: Source[], item?: DatedRow): boolean {
    const bot = botOf(speaker.botId)!, { threadId } = speaker, at = now(), id = randomUUID();
    const { card, summary } = suggestionCard({ id, draft, kind, first: !state.get().introduced, language: deps.language() });
    const posted = createAgentCard({ store, bot, threadId, input: { tool: "show_widget", widget: card }, serverCard: true, botSuggestion: true });
    if (!posted.ok) {
      console.warn("suggestions: a card was refused");
      return false;
    }
    const row: SuggestionRow = {
      id, at, botId: bot.id, threadId, messageId: posted.messageId, instanceId, from, kind, summary: redactSecretsInText(draft.summary),
      ...(item ? { urgent: true, dueAt: item.dueAt } : {}),
    };
    const current = state.get();
    state.set({ ...current, introduced: true, rows: [...current.rows, row], dated: current.dated.filter((one) => one.id !== item?.id) });
    store.patchTask(bot.id, threadId, { unread: true });
    deps.wrote(bot, threadId);
    deps.notify(bot, threadId, summary, item && (item.clash ? "clash" : dayOf(item.dueAt) === dayOf(at) ? "today" : "tomorrow"));
    return true;
  }

  const drop = (item: DatedRow) => state.set({ ...state.get(), dated: state.get().dated.filter((one) => one.id !== item.id) });
  const note = (item: DatedRow, more: Partial<DatedRow>) => state.set({ ...state.get(), dated: state.get().dated.map((one) => (one.id === item.id ? { ...one, ...more } : one)) });

  function alertsNow(item: DatedRow, at: number): boolean {
    const { triedAt, dueAt } = item;
    if (triedAt !== undefined && triedAt <= at && at < triedAt + Math.min(TRY_AGAIN_MS, (dueAt - triedAt) / 2)) return false;
    const when = alertAt(dueAt, at, zone());
    if (when === null || when <= at) return when !== null;
    // Only a Cloud that sleeps has a `wokeOn`. With today's one wake used, it may be asleep at the item's own time.
    return state.get().wokeOn === dayOf(at) && dayOf(when) === dayOf(at);
  }

  /** From the same message and due the same day at another time. Midnight ends a day. */
  const atAnotherHour = (one: Timed, other: Timed) => one.dueAt !== undefined && other.dueAt !== undefined && one.dueAt !== other.dueAt
    && dayOf(one.dueAt - 1) === dayOf(other.dueAt - 1) && isClash(one) === isClash(other) && shares("messageId", one.from, other.from);

  const messageOf = ({ threadId, messageId }: Source) => store.activePath(threadId).find((message) => message.id === messageId);
  /** Whether these messages give the hour themselves. Read wide, so "6" is 18:00 as well. */
  function saysHour(dueAt: number, from: readonly Source[]): boolean {
    const hour = Number(localTime(zone())(dueAt).time.slice(0, 2));
    return from.some((source) => figuresIn(messageOf(source)?.text ?? "").some(({ values, sort }) =>
      sort !== "amount" && values.some((value) => [hour, hour % 12 || 12].includes(Number.parseInt(value, 10)))));
  }

  /** Whether a look only gave a deadline it had read before (up to `readTo`) another hour. An hour that is in the words is no guess:
   * the message may hold two deadlines, and a second alert is better than a lost one. */
  const guessedAgain = (one: Timed, again: Timed, readTo: number) => atAnotherHour(one, again)
    && again.from.every((source) => one.from.some(({ messageId }) => messageId === source.messageId) || (messageOf(source)?.at ?? Infinity) <= readTo)
    && ![one, again].some(({ dueAt }) => saysHour(dueAt!, [...one.from, ...again.from]));

  /** The dated things kept after a look: said, still to come, and with a bot that can say them. One time in one chat is one item, so it alerts once. */
  function datedAfter(found: readonly Dated[], material: Material): DatedRow[] {
    const { instanceId } = material;
    const { rows, dated } = state.get();
    const kept = [...dated], lastLook = readUpTo(instanceId, now());
    const items = found.flatMap(({ quotes, ...item }) => {
      const dueAt = dueAtOf(item.due, zone());
      return dueAt !== null && quotesHold(quotes, material, "dated") ? [{ ...item, dueAt, from: sourcesOf(quotes, material) }] : [];
    });
    for (const item of items) {
      const { what, due, dueAt, clash, from } = item;
      if (dueAt <= now() || !from.length || !from.every((one) => readable(one, instanceId)) || !speakerOf(from, instanceId)) continue;
      const same = (one: SuggestionRow | DatedRow) => one.dueAt === dueAt && shares("threadId", one.from, from);
      if (rows.some(same)) continue;
      const rests = (one: DatedRow) => one.from.every((source) => readable(source, instanceId));
      let twin = kept.findIndex((one) => same(one) && rests(one));
      if (twin < 0 && !items.some((other) => atAnotherHour(other, item))) {
        // A line written between the last look and the alert was read by no look yet.
        if (rows.some((row) => guessedAgain(row, item, Math.min(row.at, lastLook)))) continue;
        const twins = kept.flatMap((one, i) => (rests(one) && guessedAgain(one, item, lastLook) ? [i] : []));
        // Which of them it is cannot be told, and each has its own alert.
        if (twins.length > 1) continue;
        twin = twins[0] ?? -1;
      }
      if (twin >= 0) {
        // Only from chats it already rests on: losing one more chat would lose the alert, and half a clash is none.
        const own = from.filter((source) => kept[twin]!.from.some((one) => one.threadId === source.threadId));
        kept[twin] = {
          ...kept[twin]!, from: eachOnce([...kept[twin]!.from, ...own]), ...(clash && own.length === from.length ? { clash: true } : {}),
          ...(kept[twin]!.dueAt === dueAt ? {} : { due, dueAt }),
        };
        continue;
      }
      kept.push({ id: randomUUID(), instanceId, from, what: redactSecretsInText(what), due, dueAt, ...(clash ? { clash: true } : {}), writes: 0 });
    }
    return kept;
  }

  /** The item's chats as they are now, and its quotes taken again from its messages. Null while one cannot be read. */
  function readAgain(item: DatedRow, at: number): { find: Dated; cited: Material } | null {
    const instanceId = accountOf(item.from[0]!.botId);
    if (instanceId === undefined || !item.from.every((one) => readable(one, instanceId))) return null;
    const reports = reportsSince(at - 2 * READ_BACK_MS, at);
    const threads = item.from.filter((one, i) => item.from.findIndex((other) => other.threadId === one.threadId) === i);
    const chats = threads.flatMap(({ botId, threadId }) => {
      const chat = { botId, threadId, lines: [], lastMessageId: lastIdOf(threadId)! };
      return [chat, ...(reports.some((report) => report.threadId === threadId) ? [{ ...chat, lines: [{ by: "routine" as const, text: "" }] }] : [])];
    });
    const cited = citedMaterial(store, { instanceId, chats }, chats.map((_chat, i) => i), { isOwner: deps.isOwner, reports });
    if (!threads.every((one) => cited.chats.some((chat) => chat.threadId === one.threadId))) return null;
    const lines = cited.chats.flatMap((chat) => chat.lines), posted = deps.reports(at - 2 * READ_BACK_MS);
    /** Security invariant: past what was just read, only the owner's own line or a posted result is quoted. */
    const wordsOf = ({ threadId, messageId }: Source) => lines.find((line) => line.id === messageId)?.text
      ?? (posted.find((report) => report.threadId === threadId && report.messageId === messageId)
        ?? store.activePath(threadId).find((message) => message.id === messageId && isOwnersLine(message, deps.isOwner)))?.text?.slice(0, QUOTE_CHARS);
    const quotes = item.from.flatMap((source) => { const text = wordsOf(source); return text ? [{ chat: 0, text }] : []; });
    if (!quotes.length) return null;
    // The first account's look wrote `what`, so it does not follow the bot to another one.
    const what = instanceId === item.instanceId ? item.what : quotes[0]!.text;
    return { find: { what, due: item.due, clash: item.clash === true, quotes }, cited };
  }

  /** Whether a writing call was made for a dated item. */
  async function alertDue(at: number): Promise<boolean> {
    for (const item of state.get().dated.filter((one) => alertsNow(one, at))) {
      const today = state.get().rows.filter((row) => row.urgent && dayOf(row.at) === dayOf(at)).length;
      if (today >= URGENT_A_DAY || (item.from.every((one) => readable(one)) && !item.from.some((one) => present([one])))) {
        drop(item);
        continue;
      }
      const again = readAgain(item, at);
      const speaker = again && speakerOf(again.cited.chats, again.cited.instanceId);
      const writer = speaker && deps.writer(speaker.botId);
      if (!again || !speaker || !writer || !free(speaker, again.cited.instanceId)) continue;
      // Saved before the call, so a crash cannot make a loop. A call that fails throws, and is not counted.
      note(item, { triedAt: at });
      const draft = await write(again.find, again.cited, speaker, writer);
      const failed = draft === "failed" || (draft !== "nothing" && item.dueAt > now() && !post(speaker, again.cited.instanceId, draft, item.clash ? "conflict" : "loose-end", item.from, item));
      if (draft === "nothing" || (failed && item.writes)) drop(item);
      else if (failed) note(item, { writes: 1 });
      return true;
    }
    return false;
  }

  async function look(at: number): Promise<void> {
    // Before the reports: reading them every minute, all night, is work for nothing.
    const gate = { state: state.get(), chosen: deps.level(), now: at, zone: zone(), anyBusy: deps.anyBusy() };
    if (!mayLook(gate)) return;
    const { pace, callers, reports } = outlook(at);
    const next = lookNow({ ...pace, anyBusy: gate.anyBusy });
    if (!next) return;
    const { instanceId } = next;
    const caller = callers.get(instanceId)!;
    const since = readUpTo(instanceId, at);
    const material = lookMaterial(store, store.bots.map((bot) => ({ id: bot.id, instanceId: bot.modelSelection.instanceId })), instanceId, {
      since: at - READ_BACK_MS, isOwner: deps.isOwner, reports: reports.filter((report) => report.at > since),
      allow: (botId, threadId) => readable({ botId, threadId }, instanceId),
    });
    // The moment it was read, not answered: a line written meanwhile is still news.
    const seen = () => ({ ...state.get().seen, [instanceId]: at });
    if (!material.chats.some((chat) => chat.lines.some((line) => line.by !== "bot" && (line.at ?? 0) > since))) return state.set({ ...state.get(), seen: seen() });

    const { looks, rows } = state.get(), day = dayOf(at);
    state.set({ ...state.get(), lastLookAt: at, looks: { day, count: looks.day === day ? looks.count + 1 : 1 } });
    unanswered = instanceId;
    const past = rows.filter((row) => row.instanceId === instanceId);
    const prompt = lookPrompt({
      now: clockText(at), zone: zone(), material, past: past.filter((row) => [row, ...row.from].every((chat) => readable(chat, instanceId))).map(toPast),
      bots: store.bots.filter((bot) => material.chats.some((chat) => chat.botId === bot.id)).map((bot) => ({ id: bot.id, name: bot.name, job: jobOf(bot) })),
    });
    const may = () => wanted() && accountOf(caller.id) === instanceId && material.chats.every((chat) => readable(chat, instanceId));
    const answer = parseLook(await ask(deps.writer(caller.id)!, prompt, may));
    if (!answer || !wanted()) return;
    unanswered = undefined;
    state.set({ ...state.get(), seen: seen(), dated: datedAfter(answer.dated, material) });
    if (answer.find && !next.datedOnly) await suggest(answer.find, material, reports, past.map(toPast));
  }

  async function suggest(find: Find, material: Material, reports: readonly Report[], past: readonly PastSuggestion[]): Promise<void> {
    const { instanceId } = material, { kind, quotes, reason } = find;
    if (!quotesHold(quotes, material, kind)) return;
    const from = sourcesOf(quotes, material);
    const { rows, dated } = state.get();
    if (!mixAllows(kind, rows.filter((row) => !row.urgent).map(toPast)) || repeats(reason, past) || [...rows, ...dated].some((one) => shares("messageId", one.from, from))) return;
    if (!from.every((one) => readable(one, instanceId)) || !present(from)) return;
    const cited = citedMaterial(store, material, quotes.map((quote) => quote.chat), { isOwner: deps.isOwner, reports });
    const stillRead = (chat: SuggestionChat) => cited.chats.some((one) => one.threadId === chat.threadId && isReport(one) === isReport(chat));
    if (!quotes.every((quote) => stillRead(material.chats[quote.chat]!))) return;
    const speaker = speakerOf(cited.chats, instanceId);
    const writer = speaker && deps.writer(speaker.botId);
    if (!speaker || !writer) return;
    const draft = await write(find, cited, speaker, writer);
    if (typeof draft !== "string" && !repeats(draft.summary, past)) post(speaker, instanceId, draft, kind, from);
  }

  /** A planned wake whose time has come is that day's one wake. */
  function spendWake(current: SuggestionState, at: number): SuggestionState {
    const { wakeAt, ...rest } = current;
    return deps.sleeps && wakeAt !== undefined && wakeAt <= at ? { ...rest, wokeOn: dayOf(wakeAt) } : current;
  }

  function settleRows(at: number): void {
    const next = settle(state.get(), at, (row) => {
      const path = store.activePath(row.threadId);
      const card = path.findIndex((message) => message.id === row.messageId);
      return card >= 0 && path.slice(card + 1).some((message) => isOwnersLine(message, deps.isOwner) && message.at - row.at < DAY);
    });
    // Continue settles the card itself, on a day-old one too.
    const pressed = (row: SuggestionRow) => (!row.outcome || row.outcome === "none") && store.messagesFor(row.threadId).some((message) => message.id === row.messageId && message.widget?.settled);
    state.set(spendWake({ ...next, rows: next.rows.map((row) => (pressed(row) ? { ...row, outcome: "taken", settledAt: at } : row)) }, at));
  }

  /** Whether the looks have stopped, or are about to once MausBot can say so. */
  function stopped(at: number): boolean {
    if (!shouldStop(state.get(), at)) return false;
    const owner = deps.owner();
    const main = owner && deps.mainThread(owner);
    const threadId = main && readable({ botId: owner.id, threadId: main }) ? main : undefined;
    if (owner && threadId && deps.threadBusy(owner.id, threadId)) return true;
    state.set({ ...state.get(), stoppedAt: at });
    if (owner && threadId) {
      store.appendMessage(threadId, { role: "bot", kind: "text", text: serverLine(deps.language(), "server.suggestions.stopped") });
      store.patchTask(owner.id, threadId, { unread: true });
      deps.wrote(owner, threadId);
    }
    return true;
  }

  async function tick(): Promise<void> {
    if (running || deps.level() === "off") return;
    running = true;
    try {
      const at = now();
      settleRows(at);
      if (!wanted() || stopped(at)) return;
      if (!(await alertDue(at))) await look(at);
    } catch (error) {
      // Its name alone: an engine's message may repeat what it was sent.
      console.warn(`suggestions: a check failed (${error instanceof Error ? error.name : "unknown"})`);
    } finally {
      running = false;
    }
  }

  function restart(): void {
    const { stoppedAt: _stoppedAt, ...rest } = state.get();
    state.set({ ...rest, restartedAt: now() });
  }

  function decline(botId: string, threadId: string, messageId: string): void {
    const bot = botOf(botId);
    const root = store.messagesFor(threadId).find((message) => message.id === messageId)?.widget?.root;
    if (bot && root) createAgentCard({ store, bot, threadId, input: { tool: "update_widget", widget_id: messageId, widget: settledCard({ root, language: deps.language() }) }, serverCard: true });
    state.set({ ...state.get(), rows: state.get().rows.map((row) => (row.messageId === messageId ? { ...row, outcome: "declined", settledAt: now() } : row)) });
  }

  /** Security invariant: only the owner or an admin answers a suggestion. Null lets the press go to the bot as a turn. */
  function serverPress(bot: Pick<BotRecord, "id">, threadId: string, messageId: string, action: WidgetAction, auth: RequestAuth): "handled" | "refused" | null {
    if (action.type !== SUGGESTION_TAKE && action.type !== SUGGESTION_DECLINE) return null;
    if (!store.messagesFor(threadId).find((message) => message.id === messageId)?.botSuggestion) return null;
    if (!ownerOrAdmin(auth)) return "refused";
    if (state.get().stoppedAt !== undefined) restart();
    if (action.type === SUGGESTION_TAKE) return null;
    decline(bot.id, threadId, messageId);
    return "handled";
  }

  /** Whether this card was turned down already: the same press may come again when its answer was lost. */
  const declined = (threadId: string, messageId: string, auth: RequestAuth): boolean =>
    ownerOrAdmin(auth) && state.get().rows.some((row) => row.threadId === threadId && row.messageId === messageId && row.outcome === "declined");

  /** What a pressed Continue tells the bot. It changes nothing: the card settles once the turn is accepted. */
  function pressRecords(bot: Pick<BotRecord, "id">, action: WidgetAction): string | null {
    if (action.type !== SUGGESTION_TAKE) return null;
    const id = (action.payload as { id?: unknown } | undefined)?.id;
    const row = state.get().rows.find((one) => one.id === id && one.botId === bot.id);
    if (!row) return null;
    return row.kind === "repeat"
      ? "The person wants the routine in this suggestion. Set it up now, and ask only for what the suggestion leaves open."
      : "The person wants to go on with this suggestion. Do its next step now. Nothing in it has been sent, saved or changed yet.";
  }

  return {
    tick, serverPress, declined, pressRecords,
    settingSaved: restart,
    forgetBot: state.forgetBot,
    forgetThread: state.forgetThread,
    /** A check is under way: a Cloud put to sleep now would cut its call off. */
    working: () => running,
    /** When a sleeping Cloud must be up next, or null. */
    nextWakeAt(): number | null {
      const at = now();
      const current = spendWake(state.get(), at);
      if (!wanted()) {
        if (current.wakeAt !== undefined) state.set({ ...current, wakeAt: undefined });
        return null;
      }
      const wake = nextWakeAt({ ...outlook(at).pace, state: { ...current, dated: current.dated.filter((item) => item.from.every((one) => readable(one))) } });
      if (deps.sleeps) state.set({ ...current, wakeAt: wake ?? undefined });
      return wake;
    },
  };
}
