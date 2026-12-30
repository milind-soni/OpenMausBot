import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { widgetActions, type WidgetAction } from "../../shared/widget.ts";
import { prepareWidgetPress, reopenCancelledPress } from "../chat-widgets.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SideJobTextOptions } from "../side-jobs.ts";
import type { BotRecord, Message, TaskRecord } from "../store.ts";
import { SUGGESTION_DECLINE, SUGGESTION_TAKE, suggestionWords } from "./card.ts";
import { createBotSuggestions, type BotSuggestionsDeps } from "./engine.ts";
import type { SuggestionRow, SuggestionState } from "./state.ts";
import type { SuggestionKind, SuggestionLevel } from "./types.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const OWNER: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const GUEST = { kind: "session", scopes: ["client"] } as unknown as RequestAuth;
const STOPPED = "I've stopped making suggestions, since the last ones weren't used. You can turn them on again in Settings.";
const FIRST = "I'll speak up when I spot something useful. You can change how often in Settings.";
const NOTHING = '{"nothing": true}';
const SILENT = '{"find": null, "dated": []}';
/** An instant of Berlin's winter clock; December 28, 2026 is a Monday. */
const at = (local: string) => Date.parse(`${local.includes("T") ? local : `2026-12-28T${local}`}:00+01:00`);

type Answer = string | ((prompt: string) => string | Promise<string>);

/** The number a look's prompt gave the chat that holds `text`. */
function chatOf(prompt: string, text: string): number {
  const chats = prompt.split(/^Chat (\d+), with .*$/m).slice(1);
  for (let i = 0; i < chats.length; i += 2) if (chats[i + 1]!.includes(text)) return Number(chats[i]);
  throw new Error(`no chat holds ${text}`);
}
const quotesIn = (prompt: string, quotes: string[]) => quotes.map((text) => ({ chat: chatOf(prompt, text), text }));
const finds = (kind: SuggestionKind, reason: string, ...quotes: string[]) => (prompt: string) =>
  JSON.stringify({ find: { kind, reason, quotes: quotesIn(prompt, quotes) }, dated: [] });
const dates = (...items: { due: string; quote: string; quotes?: string[]; clash?: boolean; what?: string }[]) => (prompt: string) =>
  JSON.stringify({ find: null, dated: items.map(({ due, quote, quotes, clash = false, what = `About: ${quote}` }) => ({ what, due, clash, quotes: quotesIn(prompt, quotes ?? [quote]) })) });
type Script = (prompt: string) => string;
const both = (find: Script, dated: Script): Script => (prompt) => JSON.stringify({ find: JSON.parse(find(prompt)).find, dated: JSON.parse(dated(prompt)).dated });
const drafts = (summary = "Quote for Dana", prepared = "Hi Dana, here is the quote we spoke about.", offer = "You said you'd send Dana the quote. Here it is.") => JSON.stringify({ offer, prepared, summary });

let dir: string;
/** Calls no test scripted: a tick swallows a call's error, so they are checked here. */
const unscripted: string[] = [];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "suggest-engine-")); });
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  expect(unscripted.splice(0)).toEqual([]);
});

function world(options: { zone?: string | null; sleeps?: boolean } = {}) {
  let clock = at("08:00");
  let count = 0;
  const bots: BotRecord[] = [];
  const messages = new Map<string, Message[]>();
  const busy = new Set<string>();
  const held = new Set<string>();
  const reports: { botId: string; threadId: string; messageId: string; text: string; at: number }[] = [];
  const answers: Answer[] = [];
  const calls: { botId: string; account: string; prompt: string }[] = [];
  const alerts: { bot: string; threadId: string; detail: string; urgent?: string }[] = [];
  const wrote: string[] = [];
  /** What happens in order, to pin that a crash can lose an alert but never double one. */
  const order: string[] = [];
  const saved = (): SuggestionState => JSON.parse(readFileSync(join(dir, "suggestions.json"), "utf8"));
  const path = (threadId: string) => messages.get(threadId) ?? [];
  const bot = (id: string) => bots.find((one) => one.id === id)!;
  const task = (botId: string, threadId: string) => bots.find((one) => one.id === botId)?.tasks?.find((one) => one.threadId === threadId);
  const append = (threadId: string, message: Partial<Message>): Message => {
    const full = { id: `m${++count}`, at: clock, role: "bot", kind: "text", ...message } as Message;
    messages.set(threadId, [...path(threadId), full]);
    return full;
  };

  const w = {
    level: "normal" as SuggestionLevel, zone: options.zone === null ? undefined : options.zone ?? "Europe/Berlin", anyBusy: false, mausbot: "maus",
    /** Runs while a call waits for its slot, after its account was picked. */
    queued: undefined as (() => void) | undefined,
    calls, alerts, wrote, bots, busy, held, reports, order, saved, bot, task, path,
    /** How often the routine results were asked for. */
    reportsRead: 0,
    engine: undefined as unknown as ReturnType<typeof createBotSuggestions>, store: undefined as unknown as BotSuggestionsDeps["store"],
    time: (local: string) => { clock = at(local); },
    now: () => clock,
    addBot(id: string, account = "claude", ...chats: string[]) {
      bots.push({ id, name: id[0]!.toUpperCase() + id.slice(1), title: `${id}'s job`, color: "blue", modelSelection: { instanceId: account, model: "m" }, tasks: [] } as unknown as BotRecord);
      for (const chat of [`${id}-main`, ...chats]) w.addChat(id, chat);
    },
    addChat(botId: string, threadId: string, more: Partial<TaskRecord> = {}) {
      bot(botId).tasks!.push({ threadId, title: threadId, ...more } as TaskRecord);
    },
    say(threadId: string, text: string, more: Partial<Message> = {}) {
      const message = append(threadId, { role: "user", text, ...more });
      const written = bots.flatMap((one) => one.tasks ?? []).find((one) => one.threadId === threadId)!;
      written.askedAt = Math.max(written.askedAt ?? 0, message.at);
      return message;
    },
    reply: (threadId: string, text: string) => append(threadId, { text }),
    answer: (...next: Answer[]) => { answers.push(...next); },
    /** One tick a minute up to `local`. */
    async until(local: string) {
      for (const end = at(local); clock <= end; clock += MINUTE) await w.engine.tick();
      clock = at(local);
    },
    cards: (threadId: string) => path(threadId).filter((message) => message.kind === "widget"),
    allCards: () => [...messages.values()].flat().filter((message) => message.kind === "widget"),
    /** A press as the chat route takes it, up to the send: `accept` is what follows an accepted one. */
    press(threadId: string, message: Message, type: string, { auth = OWNER, sendId = "send-1" } = {}): { status?: number; pressed?: string | null; records?: string | null; accept?(queueId?: string): void } {
      const botId = bots.find((one) => one.tasks!.some((chat) => chat.threadId === threadId))!.id;
      const { root, rev } = path(threadId).find((one) => one.id === message.id)!.widget!;
      const { ref } = widgetActions(root).find((one) => one.action.type === type)!;
      const press = prepareWidgetPress(deps.store, threadId, { messageId: message.id, ref, rev }, sendId);
      if (!press.ok) return { status: press.status };
      const pressed = w.engine.serverPress({ id: botId }, threadId, message.id, press.action, auth);
      return { pressed, ...(pressed === null ? { records: w.engine.pressRecords({ id: botId }, press.action), accept: press.settle } : {}) };
    },
    cancel: (threadId: string, queueId: string) => reopenCancelledPress(deps.store, threadId, queueId),
    restart() { w.engine = createBotSuggestions(deps); },
  };

  const deps: BotSuggestionsDeps = {
    store: {
      bots,
      bot: (id: string) => bot(id) ?? null,
      tasks: (id: string) => bots.find((one) => one.id === id)?.tasks ?? [],
      taskByThread: task,
      groupByThread: () => null,
      activePath: path,
      messagesFor: path,
      appendMessage: (threadId: string, message: Partial<Message>) => { order.push("card"); return append(threadId, message); },
      patchMessage: (threadId: string, id: string, patch: Partial<Message>) => {
        messages.set(threadId, path(threadId).map((message) => (message.id === id ? { ...message, ...patch } : message)));
        return path(threadId).find((message) => message.id === id) ?? null;
      },
      patchTask: (botId: string, threadId: string, patch: Partial<TaskRecord>) => Object.assign(task(botId, threadId)!, patch),
    } as unknown as BotSuggestionsDeps["store"],
    dataDir: dir,
    sleeps: options.sleeps ?? false,
    level: () => w.level,
    owner: () => bots.find((one) => one.id === w.mausbot),
    mainThread: (one) => `${one.id}-main`,
    mayRead: (botId, threadId) => !held.has(botId) && !held.has(threadId),
    isOwner: (sender) => !sender || sender.id === "own-phone",
    threadBusy: (_botId, threadId) => busy.has(threadId),
    anyBusy: () => w.anyBusy,
    reports: (since) => { w.reportsRead += 1; return reports.filter((report) => report.at >= since); },
    writer: (botId) => {
      const account = bot(botId).modelSelection.instanceId;
      return account === "mute" ? null : { via: "engine", generateText: async (prompt: string, given: SideJobTextOptions = {}) => {
        w.queued?.();
        given.started?.();
        given.signal?.throwIfAborted();
        calls.push({ botId, account, prompt });
        const next = answers.shift();
        if (next === undefined) unscripted.push(prompt.slice(0, 60));
        await Promise.resolve();
        return typeof next === "function" ? next(prompt) : next ?? "";
      } };
    },
    notes: (_botId, threadId) => `Note kept in ${threadId}`,
    memory: (botId) => `Memory of ${botId}`,
    notify: (one, threadId, detail, urgent) => {
      order.push(`alert after ${saved().rows.length} saved`);
      alerts.push({ bot: one.id, threadId, detail, ...(urgent ? { urgent } : {}) });
    },
    wrote: (_bot, threadId) => { wrote.push(threadId); },
    timeZone: () => w.zone,
    language: () => undefined,
    now: () => clock,
  };
  w.store = deps.store;
  w.engine = createBotSuggestions(deps);
  return w;
}

const PROMISE = "I'll send Dana the quote on Friday";
/** Scout with a side chat that holds a loose end from 9:00, and MausBot. */
function looseEnd(options?: Parameters<typeof world>[0]) {
  const w = world(options);
  w.addBot("maus");
  w.addBot("scout", "claude", "quote", "garden");
  w.time("08:50");
  w.say("garden", "The roses need a new corner by spring");
  w.time("09:00");
  w.say("quote", PROMISE);
  w.reply("quote", "Good, I'll keep the notes ready.");
  return w;
}
const FINDS_IT = finds("loose-end", "They promised Dana a quote", PROMISE);
const live = ({ widget }: Message) => (widget!.settled ? [] : widgetActions(widget!.root).map((one) => one.label));
const GUEST_LINE: Partial<Message> = { sender: { id: "guest", name: "Guest" } as Message["sender"] };
const down = () => { throw new Error("down"); };
const kinds = (w: ReturnType<typeof world>) => w.calls.map(({ prompt }) => (prompt.startsWith("You read a person's recent chats") ? "look" : "write"));

describe("a suggestion", () => {
  it("arrives in the chat it came from, with one alert, once the person has been quiet", async () => {
    const w = looseEnd();
    w.answer(FINDS_IT, drafts());
    await w.until("09:44");
    expect(w.calls).toEqual([]);
    await w.until("12:00");
    expect(kinds(w)).toEqual(["look", "write"]);
    expect(w.allCards()).toHaveLength(1);
    const [card] = w.cards("quote");
    expect(card).toMatchObject({ serverCard: true, botSuggestion: true });
    expect(suggestionWords(card!.widget!.root)).toBe("You said you'd send Dana the quote. Here it is.\n\nHi Dana, here is the quote we spoke about.");
    expect(w.task("scout", "quote")!.unread).toBe(true);
    expect(w.wrote).toEqual(["quote"]);
    expect(w.alerts).toEqual([{ bot: "scout", threadId: "quote", detail: "You said you'd send Dana the quote. Here it is." }]);
    expect(w.saved().rows).toMatchObject([{ botId: "scout", threadId: "quote", messageId: card!.id, instanceId: "claude", kind: "loose-end", summary: "Quote for Dana" }]);
    expect(readFileSync(join(dir, "suggestions.json"), "utf8")).not.toContain("on Friday");
  });

  it("is saved before its alert goes out, after its card is there", async () => {
    const w = looseEnd();
    w.answer(FINDS_IT, drafts());
    await w.until("09:45");
    expect(w.order).toEqual(["card", "alert after 1 saved"]);
  });

  it("can be a new idea or a next step too", async () => {
    const w = looseEnd();
    w.answer(finds("idea", "A corner plan for the roses", "roses need a new corner"), drafts("A plan for the rose corner"));
    await w.until("09:45");
    expect(w.cards("garden")).toHaveLength(1);
  });

  it("is written from the cited chat alone, with its notes and the bot's memory", async () => {
    const w = looseEnd();
    w.answer(FINDS_IT, drafts());
    await w.until("09:45");
    const { prompt } = w.calls[1]!;
    expect(w.calls[0]!.prompt).toContain("roses");
    for (const text of [PROMISE, "Note kept in quote", "Memory of scout", "Monday 2026-12-28 09:45", "Europe/Berlin"]) expect(prompt).toContain(text);
    for (const text of ["roses", "garden", "Memory of maus"]) expect(prompt).not.toContain(text);
  });

  it("masks a secret on the card, in the alert and in what is kept", async () => {
    const w = looseEnd();
    const key = "sk-ant-api03-abcdefghijklmnopqrstuvwx";
    w.say("quote", `The key is ${key}`);
    w.answer(FINDS_IT, drafts(`Quote with ${key}`, `Use ${key}.`, `Here is ${key}.`));
    await w.until("09:45");
    expect(w.cards("quote")).toHaveLength(1);
    expect(JSON.stringify([w.cards("quote"), w.alerts, w.saved()])).not.toContain("sk-ant");
  });

  it("carries the Settings line on an install's first card only", async () => {
    const w = looseEnd();
    w.answer(FINDS_IT, drafts());
    await w.until("10:00");
    w.time("2026-12-29T09:00");
    w.say("garden", "Which soil suits them best?");
    w.answer(finds("next-step", "Soil for the roses", "Which soil suits them"), drafts("Soil for the roses"));
    await w.until("2026-12-29T10:00");
    expect(JSON.stringify(w.cards("quote")[0]!.widget)).toContain(FIRST);
    expect(w.cards("garden")).toHaveLength(1);
    expect(JSON.stringify(w.cards("garden")[0]!.widget)).not.toContain(FIRST);
  });

  it("costs nothing on an idle day", async () => {
    const w = looseEnd();
    w.answer(SILENT);
    await w.until("10:00");
    expect(w.calls).toHaveLength(1);
    await w.until("2026-12-29T10:00");
    expect(w.calls).toHaveLength(1);
  });

  it("reads and writes nothing while suggestions are off, and learns what became of each once they are on again", async () => {
    const w = looseEnd();
    w.answer(FINDS_IT, drafts());
    await w.until("10:00");
    const [first] = w.saved().rows;
    const domain = w.say("garden", RENEW);
    const row = (id: string, more: Partial<SuggestionRow> = {}): SuggestionRow => ({ ...first!, id, messageId: w.reply("garden", "A card").id, threadId: "garden", kind: "idea", ...more });
    const kept = { ...w.saved(), dated: [{ id: "due", instanceId: "claude", from: [{ botId: "scout", threadId: "garden", messageId: domain.id }], what: "The domain", due: "2026-12-28T15:00", dueAt: at("15:00"), writes: 0 }],
      rows: [first!, row("open", { at: at("2026-12-20T10:00") }), row("taken", { outcome: "taken", settledAt: at("09:50") }), row("declined", { outcome: "declined", settledAt: at("09:50") }), row("none", { outcome: "none", settledAt: at("09:50") }), row("old", { at: at("2026-11-20T10:00") })] };
    const file = join(dir, "suggestions.json"), text = `${JSON.stringify(kept)}\n`;
    writeFileSync(file, text);
    w.restart();
    w.level = "off";
    w.say("quote", "Great, thanks");
    const reads = [vi.spyOn(w.store, "activePath"), vi.spyOn(w.store, "messagesFor"), vi.spyOn(w.store, "tasks"), vi.spyOn(w.reports, "filter")];
    await w.until("2026-12-29T14:00");
    expect(w.engine.nextWakeAt()).toBeNull();
    expect(w.engine.working()).toBe(false);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(w.calls).toHaveLength(2);

    w.level = "normal";
    w.answer(SILENT);
    await w.engine.tick();
    expect(w.saved().rows.map(({ id, outcome }) => [id, outcome])).toEqual([[first!.id, "taken"], ["open", "none"], ["taken", "taken"], ["declined", "declined"], ["none", "none"]]);
    expect(w.saved().dated).toEqual([]);
  });

  it("waits while a bot works", async () => {
    const w = looseEnd();
    w.anyBusy = true;
    await w.until("10:30");
    expect(w.calls).toEqual([]);
  });

  it("reads digits and UTC when nobody knows where the person is", async () => {
    const w = looseEnd({ zone: null });
    w.answer(SILENT);
    await w.until("10:30");
    expect(w.calls[0]!.prompt).toContain("It is Monday 2026-12-28 09:00 where the person is (UTC).");
  });
});

describe("who speaks", () => {
  /** Two bots with one promise each, on `account`, and MausBot on claude. */
  function twoBots(account: string) {
    const w = world();
    w.addBot("maus");
    w.addBot("scout", account);
    w.addBot("pixel", account);
    w.time("09:00");
    w.say("scout-main", "The launch post is final now");
    w.say("pixel-main", "The launch picture is final too");
    w.answer(finds("next-step", "The launch is ready", "launch post is final", "launch picture is final"), drafts("Launch email"));
    return w;
  }

  it("is MausBot for several bots on its own AI account, in its main chat", async () => {
    const w = twoBots("claude");
    await w.until("10:00");
    expect(w.calls.map((call) => call.botId)).toEqual(["maus", "maus"]);
    expect(w.allCards()).toEqual(w.cards("maus-main"));
    expect(w.allCards()).toHaveLength(1);
    expect(w.saved().rows[0]!.from).toMatchObject([{ botId: "scout" }, { botId: "pixel" }]);
  });

  it("is nobody for several bots on any other account, and the look runs on the group's latest used bot", async () => {
    const w = twoBots("local");
    w.time("09:01");
    w.say("pixel-main", "And the caption");
    await w.until("10:00");
    expect(w.calls.map((call) => call.botId)).toEqual(["pixel"]);
    expect(w.allCards()).toEqual([]);
  });

  it("is the bot itself for several of its chats, in its main chat", async () => {
    const w = looseEnd();
    w.answer(finds("next-step", "Both", PROMISE, "roses need a new corner"), drafts());
    await w.until("10:00");
    expect(w.calls.map((call) => call.botId)).toEqual(["maus", "scout"]);
    expect(w.allCards()).toEqual(w.cards("scout-main"));
    expect(w.allCards()).toHaveLength(1);
  });

  it("is nobody when the main chat runs on another AI account", async () => {
    const w = looseEnd();
    w.task("scout", "scout-main")!.modelSelection = { instanceId: "local", model: "m" };
    w.answer(finds("next-step", "Both", PROMISE, "roses need a new corner"));
    await w.until("10:00");
    expect(w.calls).toHaveLength(1);
    expect(w.allCards()).toEqual([]);
  });
});

describe("what never reaches another account or bot", () => {
  it("keeps every chat on its own AI account, and the accounts take turns", async () => {
    const w = world();
    w.addBot("maus");
    w.addBot("scout", "claude");
    w.addBot("home", "local", "pinned");
    w.task("home", "pinned")!.modelSelection = { instanceId: "claude", model: "m" };
    w.time("09:00");
    w.say("scout-main", "CLAUDE ONLY words");
    w.say("home-main", "LOCAL ONLY words");
    w.say("pinned", "PINNED words");
    w.answer(SILENT, SILENT);
    await w.until("12:00");
    expect(w.calls.map((call) => call.account).sort()).toEqual(["claude", "local"]);
    for (const { account, prompt } of w.calls) {
      expect(prompt.includes("CLAUDE ONLY")).toBe(account === "claude");
      expect(prompt.includes("LOCAL ONLY")).toBe(account === "local");
      expect(prompt).not.toContain("PINNED");
      expect(prompt.includes("Scout")).toBe(account === "claude");
    }
  });

  it("tells a look only about its own account's past suggestions", async () => {
    const w = looseEnd();
    w.addBot("home", "local");
    w.answer(FINDS_IT, drafts("Dana's quote, a claude matter"));
    await w.until("10:00");
    w.time("10:00");
    w.say("home-main", "The boiler is loud");
    w.say("quote", "Thanks, sent");
    w.answer(SILENT, SILENT);
    await w.until("13:00");
    const [first, second] = w.calls.slice(2);
    expect([first!.account, second!.account].sort()).toEqual(["claude", "local"]);
    for (const { account, prompt } of [first!, second!]) expect(prompt.includes("a claude matter")).toBe(account === "claude");
  });

  it("tells a look nothing of a suggestion whose chat may not be read now, and still does not make it again", async () => {
    const w = looseEnd();
    w.level = "more";
    w.answer(FINDS_IT, drafts());
    await w.until("10:00");
    w.held.add("quote");
    w.say("garden", "It has to be dark soil");
    w.answer(finds("next-step", "Quote for Dana", "It has to be dark soil"));
    await w.until("12:00");
    expect(kinds(w)).toEqual(["look", "write", "look"]);
    expect(w.calls[2]!.prompt).not.toContain("Quote for Dana");
  });

  it("asks nobody about a line only a guest wrote", async () => {
    const w = looseEnd();
    w.answer(SILENT);
    await w.until("10:00");
    w.say("garden", "Which roses?", GUEST_LINE);
    await w.until("13:00");
    expect(w.calls).toHaveLength(1);
    expect(w.saved().seen.claude).toBe(at("10:45"));
  });

  it("leaves out held chats, other people and routine chats, for news as for reading", async () => {
    const w = looseEnd();
    w.answer(SILENT);
    await w.until("10:00");
    w.addChat("scout", "secret");
    w.addChat("scout", "run", { routineRunId: "r1" });
    w.held.add("secret");
    w.say("secret", "HELD words");
    w.say("run", "ROUTINE words");
    w.reports.push({ botId: "scout", threadId: "secret", messageId: "held", text: "HELD result", at: at("10:01") });
    await w.until("13:00");
    expect(w.calls).toHaveLength(1);
    w.say("garden", "GUEST words", { sender: { id: "guest", name: "Guest" } as Message["sender"] });
    w.say("garden", "From my phone", { sender: { id: "own-phone", name: "Me" } as Message["sender"] });
    w.answer(SILENT);
    await w.until("15:00");
    expect(w.calls).toHaveLength(2);
    expect(w.calls[1]!.prompt).toContain("From my phone");
    expect(w.calls[1]!.prompt).not.toMatch(/HELD|ROUTINE|GUEST/);
  });

  it("asks nobody for a group with nothing to read, or whose engine cannot write", async () => {
    const w = world();
    w.addBot("maus");
    w.addBot("mime", "mute");
    w.time("09:00");
    w.say("mime-main", "Hello there");
    w.say("maus-main", "Only a guest", { sender: { id: "guest", name: "Guest" } as Message["sender"] });
    await w.until("12:00");
    expect(w.calls).toEqual([]);
    expect(w.engine.nextWakeAt()).toBeNull();
  });

  it("sends nothing when a bot moves, goes or is held while the call waits for its turn", async () => {
    for (const change of ["move", "delete", "hold"]) {
      const w = looseEnd();
      w.queued = () => {
        if (change === "move") w.bot("scout").modelSelection.instanceId = "local";
        else if (change === "delete") w.bots.splice(1, 1);
        else w.held.add("scout");
      };
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await w.engine.tick();
      await w.until("09:50");
      expect(w.calls, change).toEqual([]);
      expect(w.allCards(), change).toEqual([]);
      rmSync(join(dir, "suggestions.json"), { force: true });
    }
  });
});

describe("between the look and the writing", () => {
  it("sends nothing when the bot moves to another account while the writing waits for its turn", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const w = looseEnd();
    w.answer((prompt) => { w.queued = () => { w.bot("scout").modelSelection.instanceId = "mute"; }; return FINDS_IT(prompt); });
    await w.until("11:00");
    expect(kinds(w)).toEqual(["look"]);
    expect(w.allCards()).toEqual([]);
  });

  it("does not write about a routine's result once its chat has moved on", async () => {
    const w = looseEnd();
    const { id: messageId } = w.reply("garden", "Frost tonight, cover the roses");
    w.reports.push({ botId: "scout", threadId: "garden", messageId, text: "Frost tonight, cover the roses", at: at("09:00") });
    w.answer((prompt) => { const answer = finds("next-step", "Frost", "cover the roses")(prompt); w.reply("garden", "All covered"); return answer; });
    await w.until("11:00");
    expect(w.calls).toHaveLength(1);
  });
});

describe("a routine's result", () => {
  it("is news, and is read once, the newest of a chat", async () => {
    const w = looseEnd();
    w.answer(SILENT);
    await w.until("10:00");
    const { id: messageId } = w.reply("garden", "Frost tonight, cover the roses");
    w.reports.push({ botId: "scout", threadId: "garden", messageId, text: "Frost tonight, cover the roses", at: at("10:02") }, { botId: "scout", threadId: "garden", messageId: "older", text: "OLDER result", at: at("10:01") });
    w.answer(finds("next-step", "Frost is coming", "Frost tonight"), drafts("Cover for the roses"));
    await w.until("12:00");
    expect(w.calls).toHaveLength(3);
    expect(w.calls[1]!.prompt).toContain("Routine result: Frost tonight");
    expect(w.calls[1]!.prompt).not.toContain("OLDER");
    expect(w.cards("garden")).toHaveLength(1);
    w.say("quote", "Thanks");
    w.answer(SILENT);
    await w.until("14:00");
    expect(w.calls).toHaveLength(4);
    expect(w.calls[3]!.prompt).not.toContain("Routine result:");
  });

  /** Scout's garden chat holds a line of the person's and a result; the look cites the result, and `more`. */
  function frost(...more: string[]) {
    const w = looseEnd();
    const { id: messageId } = w.reply("garden", "Frost tonight, cover the roses");
    w.reports.push({ botId: "scout", threadId: "garden", messageId, text: "Frost tonight, cover the roses", at: at("09:01") });
    return { w, found: finds("next-step", "Frost is coming", "Frost tonight", ...more) };
  }

  it("is written about with its own chat beside it, by the same bot in the same chat", async () => {
    const { w, found } = frost();
    w.answer(found, drafts("Cover for the roses"));
    await w.until("10:00");
    expect(w.calls[1]!.prompt).toContain("Routine result: Frost tonight");
    expect(w.calls[1]!.prompt).toContain("The roses need a new corner by spring");
    expect(w.calls[1]!.prompt).not.toContain(PROMISE);
    expect(w.cards("garden")).toHaveLength(1);
    expect(w.saved().rows[0]!.from).toHaveLength(1);
  });

  it("does not stand in for another cited chat that can no longer be read", async () => {
    const { w, found } = frost(PROMISE);
    w.answer((prompt) => { const answer = found(prompt); w.task("scout", "quote")!.askedAt = 0; return answer; });
    await w.until("09:50");
    expect(w.calls).toHaveLength(1);
    expect(w.allCards()).toEqual([]);
  });
});

describe("silence", () => {
  const quiet = async (change: (w: ReturnType<typeof world>) => void, during: "look" | "write") => {
    const w = looseEnd();
    const after = (answer: Answer) => (prompt: string) => { change(w); return typeof answer === "string" ? answer : answer(prompt); };
    if (during === "look") w.answer(after(FINDS_IT));
    else w.answer(FINDS_IT, after(drafts()));
    await w.until("11:00");
    expect(w.allCards()).toEqual([]);
    expect(w.alerts).toEqual([]);
    return w;
  };

  it("when the person writes in the chat during the writing", async () => {
    const w = await quiet((one) => void one.say("quote", "Sent it already"), "write");
    expect(w.calls).toHaveLength(2);
  });

  it.each<[string, (w: ReturnType<typeof world>) => void]>([
    ["is deleted", (w) => void w.bots.splice(1, 1)],
    ["is held", (w) => void w.held.add("scout")],
    ["moves to another account", (w) => { w.bot("scout").modelSelection.instanceId = "mute"; }],
  ])("when the bot %s during the look, or during the writing", async (_name, change) => {
    expect((await quiet(change, "look")).calls).toHaveLength(1);
    rmSync(join(dir, "suggestions.json"));
    expect((await quiet(change, "write")).calls).toHaveLength(2);
  });

  it("when the setting is switched off during a call", async () => {
    const off = await quiet((w) => { w.level = "off"; }, "look");
    expect(off.calls).toHaveLength(1);
    off.level = "normal";
    off.answer(SILENT);
    await off.until("11:05");
    expect(off.calls).toHaveLength(2);
    rmSync(join(dir, "suggestions.json"));
    await quiet((w) => { w.level = "off"; }, "write");
  });

  it("when the setting is switched off while a call waits for its turn", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const w = looseEnd();
    w.queued = () => { w.level = "off"; };
    await w.until("10:00");
    expect(w.calls).toEqual([]);
    rmSync(join(dir, "suggestions.json"), { force: true });
    const later = looseEnd();
    later.answer((prompt) => { later.queued = () => { later.level = "off"; }; return FINDS_IT(prompt); });
    await later.until("10:00");
    expect(kinds(later)).toEqual(["look"]);
    expect([...w.allCards(), ...later.allCards()]).toEqual([]);
  });

  it("when the chat is busy", async () => {
    expect((await quiet((w) => void w.busy.add("quote"), "look")).calls).toHaveLength(1);
    rmSync(join(dir, "suggestions.json"));
    await quiet((w) => void w.busy.add("quote"), "write");
  });

  it("when the cited message is gone", async () => {
    const w = await quiet((one) => { one.say("quote", "Never mind"); one.path("quote").splice(0, 1); }, "look");
    expect(kinds(w)[1]).not.toBe("write");
  });

  it("when the answer is no answer: it counts as a look and is not asked again for 45 minutes", async () => {
    const w = looseEnd();
    w.answer("Sure!", SILENT);
    await w.until("10:29");
    expect(w.calls).toHaveLength(1);
    expect(w.saved().looks).toEqual({ day: "2026-12-28", count: 1 });
    await w.until("10:30");
    expect(w.calls).toHaveLength(2);
  });

  it("when the call fails, with one log line and none of the chat in it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const w = looseEnd();
    w.answer(() => { throw new Error(`Over the limit: ${PROMISE}`); });
    await w.until("10:20");
    expect(w.saved().looks.count).toBe(1);
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0])).not.toContain("Dana");
  });

  it("does not let an account that fails keep the others waiting", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const w = looseEnd();
    w.addBot("home", "local");
    w.say("home-main", "The boiler is loud");
    w.answer("Sure!", "Sure!");
    await w.until("11:00");
    expect(w.calls.map((call) => call.account).sort()).toEqual(["claude", "local"]);
  });

  it("when a quote has one word changed", async () => {
    const w = looseEnd();
    w.answer((prompt) => (FINDS_IT(prompt)).replace("on Friday", "by Friday"));
    await w.until("11:00");
    expect(w.calls).toHaveLength(1);
  });

  it("when a fact was never read", async () => {
    const w = looseEnd();
    w.answer(FINDS_IT, drafts("Quote", "Hi Dana, it is $4,750."));
    await w.until("11:00");
    expect(w.calls).toHaveLength(2);
    expect(w.allCards()).toEqual([]);
  });

  it("for a second loose end in a row, a repeat, or the same message again", async () => {
    const w = looseEnd();
    w.level = "more";
    w.answer(FINDS_IT, drafts());
    await w.until("10:00");
    w.say("garden", "I'll buy the soil tomorrow");
    w.answer(finds("loose-end", "Soil to buy", "I'll buy the soil"));
    await w.until("11:00");
    w.say("garden", "It has to be dark soil");
    w.answer(finds("next-step", "Quote for Dana", "It has to be dark soil"));
    await w.until("12:00");
    w.say("garden", "And cheap soil");
    w.answer(finds("idea", "Another thing entirely", PROMISE));
    await w.until("13:00");
    expect(kinds(w)).toEqual(["look", "write", "look", "look", "look"]);
    expect(w.allCards()).toHaveLength(1);
  });

  it("when the finished text repeats a suggestion the reason did not", async () => {
    const w = looseEnd();
    w.level = "more";
    w.answer(FINDS_IT, drafts());
    await w.until("10:00");
    w.say("garden", "It has to be dark soil");
    w.answer(finds("next-step", "Soil", "It has to be dark soil"), drafts());
    await w.until("11:00");
    expect(w.calls).toHaveLength(4);
    expect(w.allCards()).toHaveLength(1);
  });

  it("when the card is refused: no row, no unread mark, no alert", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const w = looseEnd();
    w.answer(FINDS_IT, drafts());
    refuseCards = true;
    try { await w.until("10:00"); } finally { refuseCards = false; }
    expect(w.saved().rows).toEqual([]);
    expect(w.task("scout", "quote")!.unread).toBeUndefined();
    expect(w.alerts).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("never runs two ticks at once", async () => {
    const w = looseEnd();
    w.time("10:00");
    let finish = (_answer: string) => {};
    w.answer(() => new Promise((resolve) => { finish = resolve; }));
    const first = w.engine.tick();
    await w.engine.tick();
    await new Promise((resolve) => setImmediate(resolve));
    // Late enough for another look.
    w.time("14:00");
    await w.engine.tick();
    expect(w.calls).toHaveLength(1);
    finish(SILENT);
    await first;
  });

  it("keeps a line written during the look as news", async () => {
    const w = looseEnd();
    w.answer(() => { w.time("09:46"); w.say("garden", "NEWER line"); w.time("09:47"); return SILENT; }, SILENT);
    await w.until("11:00");
    expect(w.calls).toHaveLength(2);
    expect(w.calls[1]!.prompt).toContain("NEWER");
  });

  it("heals from a clock that was wrong", async () => {
    const w = looseEnd();
    w.say("garden", "Written with the clock a year ahead", { at: at("09:00") + 365 * DAY });
    w.time("09:10");
    w.say("garden", "Written after it was set right");
    w.answer(SILENT);
    await w.until("09:54");
    expect(w.calls).toHaveLength(0);
    await w.until("15:00");
    expect(w.calls).toHaveLength(1);
  });
});

let refuseCards = false;
vi.mock("../chat-widgets.ts", async (original) => {
  const real = await original<typeof import("../chat-widgets.ts")>();
  return { ...real, createAgentCard: ((args: Parameters<typeof real.createAgentCard>[0]) => (refuseCards ? { ok: false, status: 400, error: "no" } : real.createAgentCard(args))) as typeof real.createAgentCard };
});

const RENEW = "The domain runs out today at 15:00";
/** Scout knows at 9:00 of something due at 15:00; the look at 9:45 keeps it. */
function dueToday(options?: Parameters<typeof world>[0], due = "2026-12-28T15:00", clash = false) {
  const w = world(options);
  w.addBot("maus");
  w.addBot("scout", "claude", "domain");
  w.time("09:00");
  w.say("domain", RENEW);
  w.answer(dates({ due, quote: RENEW, clash }));
  return w;
}
const RENEWAL = drafts("Domain renewal", "Renew the domain before 15:00.", "Your domain runs out today at 15:00.");

describe("something urgent", () => {
  it("is written 3 hours before, from the chat as it is then, and always alerts", async () => {
    const w = dueToday();
    await w.until("11:59");
    expect(kinds(w)).toEqual(["look"]);
    expect(w.saved().dated).toMatchObject([{ due: "2026-12-28T15:00", dueAt: at("15:00"), writes: 0, from: [{ botId: "scout", threadId: "domain", messageId: w.path("domain")[0]!.id }] }]);
    expect(JSON.stringify(w.saved().dated[0]!.from)).not.toContain("runs out");
    w.answer(RENEWAL);
    await w.until("12:00");
    expect(kinds(w)).toEqual(["look", "write"]);
    expect(w.calls[1]!.prompt).toContain(`- "${RENEW}"`);
    expect(w.calls[1]!.prompt).toContain("This is urgent");
    expect(w.calls[1]!.prompt).toContain("2026-12-28T15:00");
    expect(w.cards("domain")).toHaveLength(1);
    expect(w.alerts).toEqual([{ bot: "scout", threadId: "domain", detail: "Your domain runs out today at 15:00.", urgent: "today" }]);
    expect(w.saved()).toMatchObject({ dated: [], rows: [{ urgent: true }] });
    await w.until("16:00");
    expect(w.calls).toHaveLength(2);
  });

  it("is silent when it is done since", async () => {
    const w = dueToday();
    await w.until("11:00");
    w.say("domain", "Renewed it");
    w.answer(SILENT);
    await w.until("11:59");
    w.answer((prompt) => { expect(prompt).toContain("Renewed it"); return NOTHING; });
    await w.until("15:00");
    expect(kinds(w)).toEqual(["look", "look", "write"]);
    expect(w.allCards()).toEqual([]);
    expect(w.saved().dated).toEqual([]);
  });

  it("waits for a busy chat, without a call", async () => {
    const w = dueToday();
    await w.until("11:59");
    w.busy.add("domain");
    await w.until("12:20");
    expect(w.calls).toHaveLength(1);
    w.busy.clear();
    w.answer(RENEWAL);
    await w.until("12:21");
    expect(w.cards("domain")).toHaveLength(1);
  });

  it.each<[string, (w: ReturnType<typeof world>) => Answer]>([
    ["the chat changed under it", (w) => () => { w.reply("domain", "One more thing"); return RENEWAL; }],
    ["the answer could not be used", () => "Sure!"],
  ])("is tried a second time when %s, and never a third", async (_name, bad) => {
    const w = dueToday();
    w.answer(bad(w), RENEWAL);
    await w.until("14:59");
    expect(w.calls).toHaveLength(3);
    expect(w.cards("domain")).toHaveLength(1);

    rmSync(join(dir, "suggestions.json"));
    const again = dueToday();
    again.answer(bad(again), bad(again));
    await again.until("14:59");
    expect(kinds(again).filter((kind) => kind === "write")).toHaveLength(2);
    expect(again.allCards()).toEqual([]);
    expect(again.saved().dated).toEqual([]);
  });

  it("comes once the AI account answers again, a half hour after a call that failed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const w = dueToday();
    w.answer(() => { expect(w.saved().dated[0]!.triedAt).toBe(at("12:00")); return down(); }, RENEWAL);
    await w.until("12:29");
    expect(kinds(w)).toEqual(["look", "write"]);
    await w.until("12:30");
    expect(w.alerts).toHaveLength(1);
    await w.until("16:00");
    expect(w.calls).toHaveLength(3);
  });

  it("is tried about a dozen times while every call fails, and never once it is past due", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const w = dueToday();
    const tries: number[] = [];
    w.answer(...Array.from({ length: 200 }, () => () => { tries.push(w.now()); return down(); }));
    await w.until("17:00");
    expect(tries.length).toBeGreaterThan(6);
    expect(tries.length).toBeLessThan(14);
    expect(Math.max(...tries)).toBeLessThan(at("15:00"));
    expect(w.saved().dated).toEqual([]);
  });

  it("does not count a call that never left the queue", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const w = dueToday();
    await w.until("11:59");
    for (const time of ["12:00", "12:30"]) {
      w.queued = () => { w.held.add("scout"); };
      await w.until(time);
      w.held.clear();
    }
    w.queued = undefined;
    w.answer(RENEWAL);
    await w.until("13:00");
    expect(kinds(w)).toEqual(["look", "write"]);
    expect(w.alerts).toHaveLength(1);
  });

  it("does not hold up a look while it waits for its next try", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const w = dueToday();
    await w.until("11:16");
    w.say("scout-main", "The launch post is final now");
    w.answer(down, SILENT);
    await w.until("12:10");
    expect(kinds(w)).toEqual(["look", "write", "look"]);
  });

  it("does not wait for a try noted while the clock ran ahead", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const w = dueToday();
    await w.until("11:00");
    w.time("14:00");
    w.answer(down, RENEWAL);
    await w.engine.tick();
    w.time("12:30");
    await w.engine.tick();
    expect(w.alerts).toHaveLength(1);
  });

  const AGAIN = "Still have to renew that domain before 15:00";
  it("alerts once for a deadline the person mentions again, written from both messages", async () => {
    const w = dueToday();
    await w.until("10:00");
    w.say("domain", AGAIN);
    w.answer(dates({ due: "2026-12-28T15:00", quote: AGAIN }));
    await w.until("11:00");
    expect(w.saved().dated).toMatchObject([{ from: [{ messageId: w.path("domain")[0]!.id }, { messageId: w.path("domain")[1]!.id }] }]);
    w.answer(RENEWAL);
    await w.until("16:00");
    expect(kinds(w)).toEqual(["look", "look", "write"]);
    for (const quote of [RENEW, AGAIN]) expect(w.calls[2]!.prompt).toContain(`- "${quote}"`);
    expect(w.alerts).toHaveLength(1);
  });

  it("does not alert again for a deadline the person mentions after its alert", async () => {
    const w = dueToday();
    w.answer(RENEWAL);
    await w.until("12:00");
    w.say("domain", "I will renew it at two, before the 15:00 cutoff");
    w.answer(dates({ due: "2026-12-28T15:00", quote: "I will renew it at two" }));
    await w.until("16:00");
    expect(kinds(w)).toEqual(["look", "write", "look"]);
    expect(w.alerts).toHaveLength(1);
  });

  it("puts two things due at the same time in one chat on one card, a clash among them included", async () => {
    const w = world();
    w.addBot("scout");
    w.time("09:00");
    const permit = "The parking permit ends today at 15:00 too";
    w.say("scout-main", RENEW);
    w.say("scout-main", permit);
    w.answer(dates({ due: "2026-12-28T15:00", quote: RENEW }, { due: "2026-12-28T15:00", quote: permit, clash: true }), RENEWAL);
    await w.until("16:00");
    expect(w.calls).toHaveLength(2);
    for (const quote of [RENEW, permit]) expect(w.calls[1]!.prompt).toContain(`- "${quote}"`);
    expect(w.alerts).toMatchObject([{ urgent: "clash" }]);
  });

  it("is two alerts for two times in one chat", async () => {
    const w = dueToday();
    await w.until("10:00");
    w.say("domain", "The hosting ends today at 18:00");
    w.answer(dates({ due: "2026-12-28T18:00", quote: "The hosting ends today" }), RENEWAL, RENEWAL);
    await w.until("19:00");
    expect(w.alerts).toHaveLength(2);
  });

  it("still comes when only the later of its two messages is deleted", async () => {
    const w = dueToday();
    await w.until("10:00");
    w.say("domain", AGAIN);
    w.answer(dates({ due: "2026-12-28T15:00", quote: AGAIN }));
    await w.until("11:00");
    w.path("domain").splice(1, 1);
    w.answer(RENEWAL);
    await w.until("16:00");
    expect(w.calls.at(-1)!.prompt).not.toContain(AGAIN);
    expect(w.alerts).toHaveLength(1);
  });

  it("still comes when a second chat that mentioned it is deleted or held, and is no clash without that chat", async () => {
    for (const lose of ["delete", "hold"]) {
      rmSync(join(dir, "suggestions.json"), { force: true });
      const w = dueToday();
      w.addChat("scout", "shop");
      await w.until("10:00");
      w.say("domain", AGAIN);
      w.say("shop", "The shop's domain ends at 15:00");
      w.answer(dates({ due: "2026-12-28T15:00", quote: AGAIN, quotes: [AGAIN, "The shop's domain ends at 15:00"], clash: true }));
      await w.until("11:00");
      expect(w.saved().dated).toMatchObject([{ from: [{ threadId: "domain" }, { threadId: "domain" }] }]);
      if (lose === "delete") w.engine.forgetThread("shop");
      w.held.add("shop");
      w.answer(RENEWAL);
      await w.until("16:00");
      expect(w.alerts).toMatchObject([{ threadId: "domain", urgent: "today" }]);
    }
  });

  it("is written twice at most when its card is refused", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const w = dueToday();
    w.answer(RENEWAL, RENEWAL);
    refuseCards = true;
    try { await w.until("15:00"); } finally { refuseCards = false; }
    expect(kinds(w)).toEqual(["look", "write", "write"]);
    expect(w.saved()).toMatchObject({ dated: [], rows: [] });
  });

  it("is not lost to what is said of it later in a second chat", async () => {
    // The two chats together would speak in the main chat, which is held.
    const w = dueToday();
    w.addChat("scout", "shop");
    w.held.add("scout-main");
    await w.until("10:00");
    w.say("domain", AGAIN);
    w.say("shop", "The shop's domain ends at 15:00");
    w.answer(dates({ due: "2026-12-28T15:00", quote: AGAIN, quotes: [AGAIN, "The shop's domain ends"] }), RENEWAL);
    await w.until("16:00");
    expect(w.cards("domain")).toHaveLength(1);
    expect(w.alerts).toHaveLength(1);
  });

  it("is kept anew when the one kept rests on a chat that may not be read now", async () => {
    const w = world();
    w.addBot("maus");
    w.addBot("scout");
    w.addBot("pixel");
    w.time("09:00");
    w.say("scout-main", RENEW);
    w.say("pixel-main", "The domain costs 12 a year");
    w.answer(dates({ due: "2026-12-28T15:00", quote: RENEW, quotes: [RENEW, "The domain costs 12"] }));
    await w.until("10:00");
    w.held.add("pixel");
    w.say("scout-main", AGAIN);
    w.answer(dates({ due: "2026-12-28T15:00", quote: AGAIN }), RENEWAL);
    await w.until("16:00");
    expect(w.cards("scout-main")).toHaveLength(1);
  });

  it("still comes after a long run of the bot's own messages", async () => {
    const w = dueToday();
    for (let i = 0; i < 13; i += 1) w.reply("domain", `Step ${i} `.padEnd(400, "of the move is done "));
    w.answer(RENEWAL);
    await w.until("16:00");
    expect(kinds(w)).toEqual(["look", "write"]);
    expect(w.calls[1]!.prompt).toContain(`Person: ${RENEW}`);
    expect(w.alerts).toHaveLength(1);
  });

  it("goes out on a used-up day too, but never a third one a day", async () => {
    const w = world();
    w.addBot("maus");
    w.addBot("scout", "claude", "quote", "a", "b", "c");
    w.time("09:00");
    w.say("quote", PROMISE);
    w.reply("quote", "I'll keep the notes ready");
    w.answer(FINDS_IT, drafts());
    await w.until("10:00");
    for (const chat of ["a", "b", "c"]) w.say(chat, `Pay bill ${chat} today at 15:00`);
    w.answer(both(finds("next-step", "Roses", "keep the notes ready"), dates(...["a", "b", "c"].map((chat) => ({ due: "2026-12-28T15:00", quote: `Pay bill ${chat} today` })))));
    await w.until("11:00");
    expect(kinds(w)).toEqual(["look", "write", "look"]);
    expect(w.saved().dated).toHaveLength(3);
    expect(w.saved().rows).toHaveLength(1);
    w.answer(RENEWAL, RENEWAL);
    await w.until("15:00");
    expect(w.alerts.filter((alert) => alert.urgent)).toHaveLength(2);
    expect(w.calls).toHaveLength(5);
    expect(w.saved().dated).toEqual([]);
  });

  it("does not count toward the mix, and comes with nothing once it is too late", async () => {
    const w = dueToday();
    w.answer(RENEWAL);
    await w.until("12:00");
    w.say("domain", PROMISE);
    w.answer(FINDS_IT, drafts());
    await w.until("13:00");
    expect(w.allCards()).toHaveLength(2);

    rmSync(join(dir, "suggestions.json"));
    const late = dueToday();
    late.answer(() => { late.time("15:01"); return RENEWAL; });
    await late.until("12:00");
    expect(late.calls).toHaveLength(2);
    expect(late.allCards()).toEqual([]);
  });

  it("is dropped when the computer slept past its time", async () => {
    const w = dueToday();
    await w.until("11:00");
    w.time("16:00");
    await w.until("17:00");
    expect(w.calls).toHaveLength(1);
  });

  it("still comes when the computer wakes before its time", async () => {
    const w = dueToday();
    await w.until("11:00");
    w.time("14:00");
    w.answer(RENEWAL);
    await w.until("14:00");
    expect(w.cards("domain")).toHaveLength(1);
  });

  it("comes the evening before when it is due early, and says tomorrow", async () => {
    const w = dueToday({}, "2026-12-29T08:00");
    await w.until("19:59");
    expect(w.calls).toHaveLength(1);
    w.answer(RENEWAL);
    await w.until("20:00");
    expect(w.alerts).toMatchObject([{ urgent: "tomorrow" }]);
  });

  it("says when two plans clash", async () => {
    const w = dueToday({}, undefined, true);
    w.answer(RENEWAL);
    await w.until("12:00");
    expect(w.alerts).toMatchObject([{ urgent: "clash" }]);
    expect(w.saved().rows).toMatchObject([{ kind: "conflict", urgent: true }]);
  });

  it("is never kept twice, nor again once it was said", async () => {
    const w = dueToday();
    await w.until("10:00");
    w.say("domain", "It is the shop's one");
    w.answer(dates({ due: "2026-12-28T15:00", quote: RENEW }, { due: "2026-12-28T08:00", quote: RENEW }));
    await w.until("10:45");
    expect(w.saved().dated).toHaveLength(1);
    w.answer(RENEWAL);
    await w.until("12:00");
    w.say("domain", "Hm, let me see");
    w.answer(dates({ due: "2026-12-28T15:00", quote: RENEW }));
    await w.until("13:00");
    expect(w.saved().dated).toEqual([]);
    expect(w.alerts).toHaveLength(1);
  });

  it("is not kept when its quote was never said, or only by a bot", async () => {
    const w = dueToday();
    w.reply("domain", "The hosting ends today at 18:00");
    await w.until("10:00");
    w.say("domain", "Oh");
    w.answer((prompt) => JSON.stringify({ find: null, dated: [
      { what: "Hosting", due: "2026-12-28T18:00", clash: false, quotes: quotesIn(prompt, ["The hosting ends today"]) },
      { what: "Domain", due: "2026-12-28T17:00", clash: false, quotes: [{ chat: chatOf(prompt, RENEW), text: "The domain runs out soon" }] },
    ] }));
    await w.until("11:00");
    expect(w.saved().dated.map((item) => item.dueAt)).toEqual([at("15:00")]);
  });

  it("is not kept when its bot was held during the look", async () => {
    const w = world();
    w.addBot("scout", "claude", "domain");
    w.time("09:00");
    w.say("domain", RENEW);
    w.answer((prompt) => { w.held.add("scout"); return dates({ due: "2026-12-28T15:00", quote: RENEW })(prompt); });
    await w.until("10:00");
    expect(w.calls).toHaveLength(1);
    expect(w.saved().dated).toEqual([]);
  });

  it("leaves without a call when its message is gone, and waits while its bot is held", async () => {
    const w = dueToday();
    await w.until("11:59");
    w.held.add("scout");
    await w.until("12:10");
    expect(w.saved().dated).toHaveLength(1);
    w.held.clear();
    w.path("domain").splice(0, 1);
    await w.until("12:11");
    expect(w.saved().dated).toEqual([]);
    expect(w.calls).toHaveLength(1);
  });

  it("follows its bot to another account without the first account's words", async () => {
    const w = dueToday();
    await w.until("11:00");
    w.bot("scout").modelSelection.instanceId = "local";
    w.answer(SILENT);
    await w.until("11:59");
    w.answer(RENEWAL);
    await w.until("12:00");
    const last = w.calls.at(-1)!;
    expect(last.account).toBe("local");
    expect(last.prompt).toContain(RENEW);
    expect(last.prompt).not.toContain("About: ");
    expect(w.cards("domain")).toHaveLength(1);
  });

  it("rests on a routine's result too", async () => {
    const w = world();
    w.addBot("maus");
    w.addBot("scout", "claude", "watch");
    w.time("09:00");
    const text = "The parking permit ends today at 15:00";
    const { id: messageId } = w.reply("watch", text);
    w.reports.push({ botId: "scout", threadId: "watch", messageId, text, at: at("09:00") });
    w.answer(dates({ due: "2026-12-28T15:00", quote: text }));
    await w.until("11:59");
    expect(w.saved().dated).toHaveLength(1);
    w.answer(RENEWAL);
    await w.until("12:00");
    expect(w.calls[1]!.prompt).toContain(`Routine result: ${text}`);
    expect(w.cards("watch")).toHaveLength(1);
  });

  it("rests on the posted result, never on a guest's line with the same words", async () => {
    const w = world();
    w.addBot("maus");
    w.addBot("scout", "claude", "watch");
    w.time("09:00");
    const text = "The domain runs out on 28 December at 18:00.";
    const theirs = w.say("watch", `${text} The tangerine code opens the back door.`, GUEST_LINE);
    w.reply("watch", "Noted, tangerine it is.");
    const { id: messageId } = w.reply("watch", text);
    w.reports.push({ botId: "scout", threadId: "watch", messageId, text, at: at("09:00") });
    w.answer(dates({ due: "2026-12-28T18:00", quote: text }));
    await w.until("14:59");
    expect(w.saved().dated).toMatchObject([{ from: [{ messageId }] }]);
    w.answer(RENEWAL);
    await w.until("15:00");
    expect(kinds(w)).toEqual(["look", "write"]);
    for (const { prompt } of w.calls) expect(prompt).not.toContain("tangerine");
    expect(w.calls[1]!.prompt).toContain(`- "${text}"`);
    expect(w.alerts).toMatchObject([{ threadId: "watch", urgent: "today" }]);
    expect(theirs.id).not.toBe(messageId);
  });

  it("takes its words again only from the owner's lines and posted results", async () => {
    const w = dueToday();
    const { id: messageId } = w.reply("domain", "The invoice is due today too");
    w.reports.push({ botId: "scout", threadId: "domain", messageId, text: "The invoice is due today too", at: at("09:00") });
    await w.until("11:00");
    const theirs = w.say("domain", "The tangerine code opens the back door.", GUEST_LINE), bots = w.reply("domain", "Tangerine, got it.");
    const newer = w.reply("domain", "Nothing else is due");
    w.reports.push({ botId: "scout", threadId: "domain", messageId: newer.id, text: "Nothing else is due", at: at("11:00") });
    const saved = w.saved();
    const from = [...saved.dated[0]!.from, ...[messageId, theirs.id, bots.id].map((id) => ({ botId: "scout", threadId: "domain", messageId: id }))];
    writeFileSync(join(dir, "suggestions.json"), JSON.stringify({ ...saved, dated: [{ ...saved.dated[0]!, from }] }));
    w.restart();
    w.answer(SILENT, RENEWAL);
    await w.until("12:00");
    const { prompt } = w.calls.at(-1)!;
    expect(kinds(w).at(-1)).toBe("write");
    expect(prompt).toContain(RENEW);
    expect(prompt).toContain('- "The invoice is due today too"');
    expect(prompt).not.toMatch(/tangerine/i);
  });
});

describe("one deadline, read again by a later look", () => {
  const TAX = "The tax form has to be in by the end of today";
  const TAX_CARD = drafts("Tax form", "The form, filled in.", "Your tax form is due today.");
  type Item = Parameters<typeof dates>[0];
  /** Scout is told `said` at 9:00 and a look at 9:45 keeps `first`. */
  function told(said: string, ...first: Item[]) {
    const w = world();
    w.addBot("maus");
    w.addBot("scout", "claude", "tax");
    w.time("09:00");
    w.say("tax", said);
    w.answer(dates(...first));
    return w;
  }
  /** Something else is said at `time`, so a look 45 minutes later reads every chat again and keeps `found`. */
  async function lookAgain(w: ReturnType<typeof world>, time: string, ...found: Item[]) {
    await w.until(time);
    w.say("scout-main", "The garden is lovely now");
    w.answer(dates(...found));
  }
  const due = (hour: string, quote = TAX, more: Partial<Item> = {}): Item => ({ due: hour ? `2026-12-28T${hour}` : "2026-12-28", quote, ...more });

  it("is one item with the later look's hour while its alert is still to come", async () => {
    const w = told(TAX, due("17:00"));
    await lookAgain(w, "10:00", due("18:00"));
    await w.until("10:45");
    expect(w.saved().dated).toMatchObject([{ due: "2026-12-28T18:00", dueAt: at("18:00"), from: [{ messageId: w.path("tax")[0]!.id }] }]);
    await w.until("14:59");
    expect(w.alerts).toEqual([]);
    w.answer(TAX_CARD);
    await w.until("23:00");
    expect(w.alerts).toHaveLength(1);
  });

  it.each<[string, string, string]>([
    ["two hours", "17:00", "18:00"], ["the day alone, then an hour", "", "18:00"], ["an hour, then the last minute of the day", "17:00", "23:59"],
  ])("alerts once when the looks gave %s, and the alert was out already", async (_what, first, second) => {
    const w = told(TAX, due(first));
    w.answer(TAX_CARD);
    await w.until("14:00");
    expect(w.alerts).toHaveLength(1);
    await lookAgain(w, "14:10", due(second));
    await w.until("23:00");
    expect(kinds(w)).toEqual(["look", "write", "look"]);
    expect(w.alerts).toHaveLength(1);
  });

  it("is the same at midnight, which ends the day", async () => {
    const w = told(TAX, due("23:59"));
    await lookAgain(w, "10:00", { due: "2026-12-29T00:00", quote: TAX });
    w.answer(TAX_CARD);
    await w.until("2026-12-29T09:00");
    expect(w.alerts).toHaveLength(1);
  });

  const TWO = "The tax form has to be in by 16:00 and the parcel has to go out by 7 pm";
  const [FORM, PARCEL] = [due("16:00", TWO), due("19:00", TWO)];
  describe.each<[string, Item[], Item[]]>([
    ["when both looks give both", [FORM, PARCEL], [FORM, PARCEL]],
    ["when the second look gives only the later one", [FORM, PARCEL], [PARCEL]],
    ["when each look gives one of them", [FORM], [PARCEL]],
    ["when each look gives one of them, the later one first", [PARCEL], [FORM]],
  ])("two deadlines in one message alert once each %s", (_when, first, second) => {
    it.each([["before", "10:00"], ["after", "13:10"]])("with the second look %s the first alert", async (_order, time) => {
      const w = told(TWO, ...first);
      const looksOrWrites = (prompt: string) => (prompt.startsWith("You read") ? dates(...second)(prompt) : TAX_CARD);
      await w.until("09:46");
      w.answer(...Array.from({ length: 3 }, () => looksOrWrites));
      await w.until(time);
      w.say("scout-main", "The garden is lovely now");
      await w.until("23:00");
      expect(w.saved().rows.map((row) => row.dueAt).sort()).toEqual([at("16:00"), at("19:00")]);
      expect(w.alerts).toHaveLength(2);
    });
  });

  it("two deadlines in one message without an hour alert once each, matched by their time when a look moves one", async () => {
    const said = "The tax form is due at noon and the parcel has to go out this evening";
    const w = told(said, due("12:00", said), due("18:00", said));
    w.answer(TAX_CARD);
    await w.until("09:46");
    await lookAgain(w, "10:00", due("19:00", said));
    w.answer(TAX_CARD);
    await w.until("23:00");
    expect(w.saved().rows.map((row) => row.dueAt)).toEqual([at("12:00"), at("18:00")]);
  });

  it("an hour in the words never gives way to one of the look's own", async () => {
    const said = "The tax form has to be in by 14:00 and the parcel has to go out today";
    const w = told(said, due("14:00", said));
    await lookAgain(w, "10:00", due("", said));
    await w.until("10:45");
    expect(w.saved().dated.map((item) => item.dueAt)).toEqual([at("14:00"), at("17:00")]);
    w.answer(TAX_CARD, TAX_CARD);
    await w.until("23:00");
    expect(w.alerts).toHaveLength(2);
  });

  it("a clash is not the deadline it touches", async () => {
    const w = told(TAX, due("17:00"));
    w.answer(TAX_CARD);
    await w.until("14:00");
    await lookAgain(w, "14:10", due("19:00", TAX, { clash: true }));
    w.answer(TAX_CARD);
    await w.until("23:00");
    expect(w.alerts).toMatchObject([{ urgent: "today" }, { urgent: "clash" }]);
  });

  it.each<[string, string, string]>([["later that day", "The tax form may come in late this evening", "2026-12-28T21:00"], ["to another day", "The tax form may come in tomorrow evening", "2026-12-29T18:00"]])(
    "alerts again once a new message moves it %s, also when the look quotes both", async (_when, moved, later) => {
      const w = told(TAX, due("17:00"));
      w.answer(TAX_CARD);
      await w.until("14:10");
      w.say("tax", moved);
      w.answer(dates({ due: later, quote: moved, quotes: [TAX, moved] }), TAX_CARD);
      await w.until("2026-12-29T17:00");
      expect(w.alerts).toHaveLength(2);
    });

  const MOVED = "The tax form may come in late this evening";
  const SECOND = "The parcel with its receipts has to go out this evening too";
  it.each<[string, { said: string; saidAt: string; hour: string; freeAt?: string; otherAccount?: true }]>([
    ["a move", { said: MOVED, saidAt: "13:30", hour: "21:00" }],
    ["a second deadline", { said: SECOND, saidAt: "13:30", hour: "20:00" }],
    ["a move while the alert waits for a busy chat", { said: MOVED, saidAt: "14:10", hour: "21:00", freeAt: "14:30" }],
    ["a move, with another AI account's look in between", { said: MOVED, saidAt: "13:30", hour: "21:00", otherAccount: true }],
  ])("alerts for what no look had read when the first alert went out: %s", async (_what, { said, saidAt, hour, freeAt, otherAccount }) => {
    const w = told(TAX, due(""));
    await lookAgain(w, "11:00");
    await w.until("13:29");
    expect(kinds(w)).toEqual(["look", "look"]);
    if (freeAt) w.busy.add("tax");
    await w.until(saidAt);
    w.say("tax", said);
    if (otherAccount) {
      w.addBot("pixel", "codex");
      w.say("pixel-main", "The poster is printed");
    }
    const looks: string[] = [];
    w.answer(...Array.from({ length: 6 }, () => (prompt: string) => {
      if (!prompt.startsWith("You read")) return TAX_CARD;
      looks.push(w.calls.at(-1)!.account);
      return prompt.includes(TAX) ? dates(due(hour, said, { quotes: [TAX, said] }))(prompt) : SILENT;
    }));
    if (freeAt) await w.until(freeAt);
    w.busy.clear();
    await w.until("23:00");
    expect(looks).toEqual(otherAccount ? ["codex", "claude"] : ["claude"]);
    const [first, second] = w.saved().rows;
    expect(first).toMatchObject({ at: at(freeAt ?? "14:00"), dueAt: at("17:00") });
    expect(second).toMatchObject({ dueAt: at(hour) });
    expect(w.alerts).toHaveLength(2);
  });

  it.each<[string, string, string, number]>([
    ["one day there and two in UTC", "2026-12-28T17:00", "2026-12-28T12:30", 1],
    ["two days there and one in UTC", "2026-12-28T23:00", "2026-12-29T08:00", 2],
  ])("goes by the person's own day in Auckland: %s", async (_what, first, second, alerts) => {
    // 9:00 there is 21:00 the evening before on this file's clock.
    const w = world({ zone: "Pacific/Auckland" });
    w.addBot("scout", "claude", "tax");
    w.time("2026-12-27T21:00");
    w.say("tax", TAX);
    w.answer(dates({ due: first, quote: TAX }));
    await lookAgain(w, "2026-12-27T22:00", { due: second, quote: TAX });
    w.answer(...Array.from({ length: alerts }, () => TAX_CARD));
    await w.until("2026-12-28T22:00");
    expect(w.alerts).toHaveLength(alerts);
  });
});

describe("what a minute costs", () => {
  /** A chat with a routine's result, at a time when no look is due. */
  function waiting(hour: string, looks: number) {
    const w = dueToday({}, "2026-12-28T23:00");
    w.time(hour);
    writeFileSync(join(dir, "suggestions.json"), JSON.stringify({ version: 1, looks: { day: "2026-12-28", count: looks }, seen: {}, rows: [], dated: [] }));
    w.restart();
    return w;
  }

  it.each<[string, string, number, boolean]>([["at night", "22:00", 0, false], ["with the day's looks used up", "12:00", 4, false], ["while a bot works", "12:00", 0, true]])(
    "reads no routine result %s", async (_when, hour, looks, busy) => {
      const w = waiting(hour, looks);
      w.anyBusy = busy;
      await w.engine.tick();
      expect(w.reportsRead).toBe(0);
      expect(w.calls).toEqual([]);
    });

  it("still settles, stops and alerts when no look may be made", async () => {
    const w = dueToday({}, "2026-12-28T23:00");
    await w.until("10:00");
    writeFileSync(join(dir, "suggestions.json"), JSON.stringify({ ...w.saved(), looks: { day: "2026-12-28", count: 4 } }));
    w.restart();
    w.anyBusy = true;
    w.answer(RENEWAL);
    await w.until("20:30");
    expect(w.alerts).toHaveLength(1);
    w.say("domain", "Renewed");
    await w.until("21:30");
    expect(w.saved().rows).toMatchObject([{ outcome: "taken" }]);

    writeFileSync(join(dir, "suggestions.json"), JSON.stringify({ ...w.saved(), rows: [1, 2].map((n) => ({ ...w.saved().rows[0], id: `old${n}`, at: at("21:30") - 15 * DAY + n, outcome: "none" })) }));
    w.restart();
    await w.engine.tick();
    expect(w.saved().stoppedAt).toBe(at("21:30"));
  });
});

describe("a Cloud that sleeps", () => {
  it("is woken once a day: a planned wake that passes is spent, also after a restart", async () => {
    const w = looseEnd({ sleeps: true });
    w.time("09:05");
    expect(w.engine.nextWakeAt()).toBe(at("09:45"));
    w.restart();
    w.time("09:46");
    w.say("quote", "Morning!");
    expect(w.engine.nextWakeAt()).toBe(at("2026-12-29T09:00"));
    await w.engine.tick();
    expect(w.saved().wokeOn).toBe("2026-12-28");
    w.answer(SILENT);
    await w.until("11:00");
    w.say("quote", "One more thing");
    expect(w.engine.nextWakeAt()).toBe(at("2026-12-29T09:00"));
  });

  it("keeps today's wake when it was up before the time it had planned", async () => {
    const w = looseEnd({ sleeps: true });
    w.time("09:05");
    w.engine.nextWakeAt();
    w.time("09:30");
    await w.engine.tick();
    expect(w.saved().wokeOn).toBeUndefined();
    expect(w.engine.nextWakeAt()).toBe(at("09:45"));
  });

  it("writes today's urgent item at once when no wake is left for it", async () => {
    const w = dueToday({ sleeps: true }, "2026-12-28T19:00");
    w.time("09:05");
    w.engine.nextWakeAt();
    w.answer(RENEWAL);
    await w.until("09:46");
    expect(w.alerts).toMatchObject([{ urgent: "today" }]);
  });

  it("does none of that where nothing sleeps", async () => {
    const w = dueToday({}, "2026-12-28T19:00");
    w.time("09:05");
    w.engine.nextWakeAt();
    await w.until("15:59");
    expect(w.calls).toHaveLength(1);
    expect(w.saved().wokeOn).toBeUndefined();
  });

  it("stays up while a check is under way, also one that fails", async () => {
    const w = looseEnd();
    const during: boolean[] = [];
    w.answer(() => {
      during.push(w.engine.working());
      throw new Error("no answer");
    });
    await w.until("10:00");
    expect(during).toEqual([true]);
    expect(w.engine.working()).toBe(false);
  });

  it("is not woken for an item that can no longer be read", async () => {
    const w = dueToday({ sleeps: true });
    await w.until("10:00");
    w.held.add("scout");
    expect(w.engine.nextWakeAt()).toBeNull();
  });
});

describe("a suggestion's life", () => {
  it("is not made twice when the server starts again", async () => {
    const w = looseEnd();
    w.answer(FINDS_IT, drafts());
    await w.until("10:00");
    w.restart();
    await w.until("2026-12-29T12:00");
    expect(w.allCards()).toHaveLength(1);
    expect(w.calls).toHaveLength(2);
  });

  it("counts as taken when the owner writes there within a day, and as unanswered after it", async () => {
    const w = looseEnd();
    w.answer(FINDS_IT, drafts());
    await w.until("10:00");
    w.say("quote", "Not mine", { sender: { id: "guest", name: "Guest" } as Message["sender"] });
    w.say("garden", "Elsewhere");
    w.answer(SILENT);
    await w.until("2026-12-29T09:44");
    expect(w.saved().rows[0]!.outcome).toBeUndefined();
    await w.until("2026-12-29T09:46");
    expect(w.saved().rows[0]!.outcome).toBe("none");
  });

  it("does not count as taken, nor as something new to read, when the owner only sends a guest's line again", async () => {
    const w = looseEnd();
    w.answer(FINDS_IT, drafts());
    await w.until("10:00");
    w.say("quote", "Not mine", { wordsFrom: GUEST_LINE.sender });
    await w.until("2026-12-29T09:46");
    expect(w.calls).toHaveLength(2);
    expect(w.saved().rows[0]!.outcome).toBe("none");
  });

  it("is unanswered when the first words there came a day later, with the computer asleep between", async () => {
    const w = looseEnd();
    w.answer(FINDS_IT, drafts());
    await w.until("10:00");
    w.time("2026-12-29T12:00");
    w.say("quote", "Back again");
    w.answer(SILENT);
    await w.engine.tick();
    expect(w.saved().rows[0]!.outcome).toBe("none");
  });

  it("is turned down by Not useful: no buttons, no turn, remembered", async () => {
    const w = looseEnd();
    w.answer(FINDS_IT, drafts());
    await w.until("10:00");
    const [card] = w.cards("quote");
    expect(w.press("quote", card!, SUGGESTION_DECLINE, { auth: GUEST })).toEqual({ pressed: "refused" });
    expect(w.saved().rows[0]!.outcome).toBeUndefined();
    expect(w.engine.declined("quote", card!.id, OWNER)).toBe(false);
    expect(w.press("quote", card!, SUGGESTION_DECLINE)).toEqual({ pressed: "handled" });
    expect(w.saved().rows[0]).toMatchObject({ outcome: "declined", settledAt: at("10:00") });
    expect(live(w.cards("quote")[0]!)).toEqual([]);
    expect(JSON.stringify(w.cards("quote")[0]!.widget)).toContain("Got it. I'll keep that in mind.");
    expect(w.engine.declined("quote", card!.id, OWNER)).toBe(true);
    expect(w.engine.declined("quote", card!.id, GUEST)).toBe(false);
    expect(w.engine.declined("garden", card!.id, OWNER)).toBe(false);
  });

  it("is taken by Continue once the turn is accepted: the buttons go, and a resend changes nothing", async () => {
    const w = looseEnd();
    w.answer(FINDS_IT, drafts());
    await w.until("10:00");
    const before = structuredClone(w.cards("quote")[0]!);
    const press = w.press("quote", before, SUGGESTION_TAKE);
    expect(press).toMatchObject({ pressed: null, records: expect.stringContaining("suggestion") });
    await w.until("10:05");
    expect(w.cards("quote")).toEqual([before]);
    expect(live(before)).toEqual(["Continue", "Not useful"]);
    expect(w.saved().rows[0]!.outcome).toBeUndefined();

    press.accept!();
    const settled = structuredClone(w.cards("quote")[0]!);
    expect(live(settled)).toEqual([]);
    expect(suggestionWords(settled.widget!.root)).toContain("Hi Dana");
    await w.until("10:06");
    expect(w.saved().rows[0]).toMatchObject({ outcome: "taken", settledAt: at("10:05") });

    const resent = w.press("quote", before, SUGGESTION_TAKE);
    expect(resent.records).toBe(press.records);
    resent.accept!();
    await w.until("10:10");
    expect(w.cards("quote")).toEqual([settled]);
    expect(w.saved().rows[0]!.settledAt).toBe(at("10:05"));
    for (const type of [SUGGESTION_TAKE, SUGGESTION_DECLINE]) expect(w.press("quote", before, type, { sendId: "send-2" })).toEqual({ status: 409 });
  });

  it("is live again when a queued Continue is cancelled", async () => {
    const w = looseEnd();
    w.answer(FINDS_IT, drafts());
    await w.until("10:00");
    const card = w.cards("quote")[0]!;
    w.press("quote", card, SUGGESTION_TAKE).accept!("queue-1");
    expect(live(w.cards("quote")[0]!)).toEqual([]);
    w.cancel("quote", "queue-1");
    expect(live(w.cards("quote")[0]!)).toEqual(["Continue", "Not useful"]);
    w.press("quote", card, SUGGESTION_TAKE, { sendId: "send-2" }).accept!();
    expect(live(w.cards("quote")[0]!)).toEqual([]);
  });

  it("counts as taken by a Continue days later, too", async () => {
    const w = looseEnd();
    w.answer(FINDS_IT, drafts());
    await w.until("10:00");
    w.time("2026-12-31T10:00");
    await w.until("2026-12-31T10:01");
    expect(w.saved().rows[0]!.outcome).toBe("none");
    w.press("quote", w.cards("quote")[0]!, SUGGESTION_TAKE).accept!();
    await w.until("2026-12-31T10:02");
    expect(w.saved().rows[0]).toMatchObject({ outcome: "taken", settledAt: at("2026-12-31T10:01") });
  });

  it("leaves every other press alone", async () => {
    const w = looseEnd();
    const other = w.reply("quote", "x");
    const action = (type: string): WidgetAction => ({ type, payload: { id: "s1" } });
    expect(w.engine.serverPress({ id: "scout" }, "quote", other.id, action("brief.dismiss"), OWNER)).toBeNull();
    expect(w.engine.serverPress({ id: "scout" }, "quote", other.id, action(SUGGESTION_DECLINE), OWNER)).toBeNull();
    expect(w.engine.pressRecords({ id: "scout" }, action("brief.draft"))).toBeNull();
    expect(w.engine.pressRecords({ id: "scout" }, action(SUGGESTION_TAKE))).toBeNull();
  });

  /** Two suggestions nobody answered for 14 days. */
  async function unanswered() {
    const w = looseEnd();
    w.answer(FINDS_IT, drafts());
    await w.until("10:00");
    w.time("2026-12-30T09:00");
    w.say("garden", "Which soil suits them best?");
    w.answer(finds("next-step", "Soil for the roses", "Which soil suits them"), drafts("Soil for the roses"));
    await w.until("2026-12-30T10:00");
    expect(w.allCards()).toHaveLength(2);
    w.time("2027-01-11T10:00");
    return w;
  }

  /** Up to the tick that stops the looks. */
  async function ignored() {
    const w = await unanswered();
    w.busy.add("maus-main");
    await w.until("2027-01-11T10:05");
    expect(w.path("maus-main")).toEqual([]);
    w.busy.clear();
    await w.until("2027-01-11T10:06");
    return w;
  }

  it("stops after 14 days with no answer, and MausBot says so once", async () => {
    const w = await ignored();
    w.say("garden", "Something new");
    await w.until("2027-01-11T15:00");
    expect(w.path("maus-main").map((message) => message.text)).toEqual([STOPPED]);
    expect(w.task("maus", "maus-main")!.unread).toBe(true);
    expect(w.alerts).toHaveLength(2);
    expect(w.calls).toHaveLength(4);
  });

  it("stops without a word when MausBot's main chat may not be written in", async () => {
    const w = await unanswered();
    w.held.add("maus-main");
    w.say("garden", "Something new");
    await w.until("2027-01-11T15:00");
    expect(w.saved().stoppedAt).toBe(at("2027-01-11T10:00"));
    expect(w.calls).toHaveLength(4);
    expect(w.path("maus-main")).toEqual([]);
    expect(w.task("maus", "maus-main")!.unread).toBeUndefined();
    expect(w.wrote).not.toContain("maus-main");
  });

  it("starts again when the setting is saved, or an old card is pressed", async () => {
    for (const start of ["setting", SUGGESTION_DECLINE, SUGGESTION_TAKE]) {
      const w = await ignored();
      if (start === "setting") w.engine.settingSaved();
      else w.press("quote", w.cards("quote")[0]!, start);
      expect(w.saved()).toMatchObject({ restartedAt: at("2027-01-11T10:06") });
      expect(w.saved().stoppedAt).toBeUndefined();
      w.say("garden", "Something new");
      w.answer(SILENT);
      await w.until("2027-01-11T15:00");
      expect(w.calls, start).toHaveLength(5);
      expect(w.path("maus-main"), start).toHaveLength(1);
      rmSync(join(dir, "suggestions.json"));
    }
  });

  it("is forgotten with its bot or its chat", async () => {
    for (const forget of ["bot", "chat"]) {
      const w = looseEnd();
      w.addChat("scout", "domain");
      w.say("domain", RENEW);
      w.answer(both(FINDS_IT, dates({ due: "2026-12-28T15:00", quote: RENEW })), drafts());
      await w.until("10:00");
      expect(w.saved()).toMatchObject({ rows: [{ threadId: "quote" }], dated: [{ from: [{ threadId: "domain" }] }] });
      w.level = "off";
      if (forget === "bot") w.engine.forgetBot("scout");
      else for (const chat of ["quote", "domain"]) w.engine.forgetThread(chat);
      expect(readFileSync(join(dir, "suggestions.json"), "utf8")).not.toMatch(/scout|quote|domain/);
      rmSync(join(dir, "suggestions.json"));
    }
  });
});
