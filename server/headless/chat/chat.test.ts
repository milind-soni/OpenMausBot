import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { chain, CTRL, KEYS, line, lines, seat, type SeatOptions } from "../../testing/chat-seat.ts";
import { person, workspaceCalls } from "../../testing/headless-workspace.ts";
import { BASE_THEME, themeOn } from "../../terminal/theme.ts";
import { runHeadless } from "../main.ts";

type Rec = Record<string, any>;

const NOW = Date.parse("2026-12-25T12:00:00");
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

const task = (threadId: string, title: string, extra: Rec = {}): Rec => ({ threadId, title, createdAt: 1, lastThreadOrderAt: 1, ...extra });
const SCOUT: Rec = { id: "scout", name: "Scout", title: "Research", section: "Growth", color: "blue", threadId: "s1", mainThreadId: "s0", modelSelection: { instanceId: "claude", model: "sonnet" },
  tasks: [task("s0", "Main"), task("s1", "Pricing pages", { lastThreadOrderAt: 50 }), task("s2", "Old trials", { lastThreadOrderAt: 20, unread: true })], unread: true };
const MOCHI: Rec = { id: "mochi", name: "Mochi", title: "Writing", section: "Growth", threadId: "k1", tasks: [task("k1", "Launch post", { lastThreadOrderAt: 60 })] };
const NIB: Rec = { id: "nib", name: "Nib", title: "Notes", color: "yellow", threadId: "n1", tasks: [task("n1", "Main")] };
const LAUNCH: Rec = { id: "launch", name: "Launch", memberIds: ["scout", "mochi"], section: "Growth", threadId: "r1", tasks: [task("r1", "Main")] };
const PRICES = chain([line({ role: "user", text: "Which one is cheapest?" }), line({ kind: "activity", tool: { name: "WebFetch", ok: true }, turnId: "t" }), line({ text: "**Acme**, by a wide margin.", turnId: "t", turnTerminal: true })]);

const at = (owner: string, threadId: string, room = false) => ({ owner, room, threadId });
const sit = (options: Partial<SeatOptions> = {}) => seat({ bots: [SCOUT, MOCHI, NIB], rooms: [LAUNCH], sections: ["Growth"], threads: { s1: PRICES, k1: [], r1: [] }, at: at("scout", "s1"), ...options });
const long = (count: number): Rec[] => chain(lines(Array.from({ length: count }, (_, index) => `Line ${index + 1}`)));
const shownLines = (text: string): string[] => text.match(/Line \d+/g) ?? [];

describe("the chat a person sees", () => {
  it("has the bots at the side, the conversation, and what the keys do", async () => {
    const { see } = await sit();
    expect(see()).toMatchInlineSnapshot(`
      "
       Studio                   ▐••▌ Scout  Pricing pages                                      Sonnet 5.6
                               ───────────────────────────────────────────────────────────────────────────
       ▐••▌ Nib

       Growth
       ▐••▌ Scout            ●
            Main
            Pricing pages
            Old trials       ●
       ▐••▌ Mochi
       ▐••▌ Launch                                             Today 10:00

                                                                                  Which one is cheapest?

                                     ▸ Worked for 2s

                                ▐••▌ Acme, by a wide margin.


                               ▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄
                                 Message Scout
                               ▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀
                                / commands   Ctrl+K go to   Ctrl+T new   Ctrl+O show steps   F1 all keys"
    `);
  });

  it.each([[40, 10], [60, 16], [100, 30], [220, 60]])("fits its rows at %d by %d, whatever is open", async (columns, rows) => {
    for (const theme of [BASE_THEME, themeOn(0xffffff, 0x111111)]) {
      const chat = await sit({ columns, rows, theme, threads: { s1: chain([line({ role: "user", text: "日本語 ".repeat(60) }), line({ text: `| a | b |\n| - | - |\n| ${"wide ".repeat(80)} | 👩‍👩‍👧 |` }), ...long(80)]), k1: [], r1: [] } });
      for (const press of [CTRL("k"), "o", KEYS.escape, KEYS.altUp, KEYS.altDown, KEYS.pageUp, CTRL("o"), CTRL("\\"), CTRL("c")]) await chat.press(press);
      chat.resize({ columns: columns - 7, rows: rows - 2 });
      expect(chat.screen.wrapped).toBe(0);
    }
  });

  it("says who a bot is before anything was said, and that there are no bots yet", async () => {
    expect((await sit({ at: at("mochi", "k1") })).see()).toMatch(/Mochi\n[^\n]*Writing/);
    const empty = await seat({ bots: [] });
    expect(empty.see()).toContain("No bots yet");
    expect(await empty.hear({ kind: "bot", bot: { ...NIB } })).toContain("Notes");
  });

  it("says why a conversation could not be read, and reads it again when asked", async () => {
    let broken = true;
    const chat = await sit({ answer: (path) => { if (broken && path.includes("/s1/")) throw new Error("the disk is full"); return undefined; } });
    expect(chat.see()).toContain("the disk is full");
    broken = false;
    expect(await chat.press(CTRL("r"))).toContain("Acme, by a wide margin.");
  });
});

describe("what happens while it is open", () => {
  const delta = (text: string, extra: Rec = {}) => ({ kind: "runtime", event: { type: "content.delta", streamKind: "assistant_text", threadId: "s1", turnId: "u", itemId: "i1", delta: text, ...extra } });

  it("writes a reply out as it comes, once, and says what the bot does until then", async () => {
    const chat = await sit();
    await chat.hear({ kind: "bot", bot: { ...SCOUT, busy: true, tasks: [task("s1", "Pricing pages", { busy: true, turnStartedAt: NOW - 12_000 })] }, tasksPartial: true });
    expect(await chat.hear({ kind: "runtime", event: { type: "item.started", itemType: "tool", threadId: "s1", itemId: "c", title: "Read", step: { activity: "read", target: "notes.md" } } })).toContain("Reading notes.md  12s");
    expect(await chat.hear(delta("Cedar is "), delta("**dearer**."))).toContain("Cedar is dearer.");
    const saved = line({ text: "Cedar is **dearer**.", itemId: "i1", turnId: "u", parentId: PRICES.at(-1)!.id });
    const after = await chat.hear({ kind: "message", threadId: "s1", message: saved });
    expect(after.match(/Cedar is dearer\./g)).toHaveLength(1);
  });

  it("loses nothing said while the conversation was being read", async () => {
    let answer: (page: unknown) => void = () => undefined;
    const chat = await sit({ answer: (path) => (path.includes("/s1/") ? new Promise((resolve) => { answer = resolve; }) : undefined) });
    const next = line({ text: "One more thing.", parentId: PRICES.at(-1)!.id });
    expect(chat.see()).toContain("Message Scout");
    await chat.hear({ kind: "message", threadId: "s1", message: next }, { kind: "message.patch", threadId: "s1", message: { ...PRICES[0]!, text: "Which one is the cheapest?" } });
    answer({ messages: PRICES, hasMore: false, activeLeafId: PRICES.at(-1)!.id });
    await chat.settled();
    expect(chat.see()).toMatch(/Which one is the cheapest\?[^]*One more thing\./);
  });

  it("shows the branch that is open", async () => {
    const chat = await sit();
    const other = line({ role: "user", text: "Which has a trial?", parentId: null });
    const text = await chat.hear({ kind: "message", threadId: "s1", message: other }, { kind: "thread", threadId: "s1", activeLeafId: other.id });
    expect(text).toContain("Which has a trial?");
    expect(text).not.toContain("cheapest");
  });

  it("reads everything again after a gap, and says so while the server is away", async () => {
    const chat = await sit();
    chat.chat.dropped();
    expect(chat.see()).toContain("Reconnecting…");
    chat.calls.length = 0;
    expect(await chat.hear({ kind: "hello", resumed: false })).not.toContain("Reconnecting…");
    expect(chat.calls.map((call) => call.path)).toEqual(["/api/threads/s1/messages?limit=60"]);
  });

  it("goes somewhere else when the open bot is deleted", async () => {
    const chat = await sit();
    await chat.hear({ kind: "bot.deleted", botId: "scout" });
    expect(chat.chat.place).toEqual(at("mochi", "k1"));
  });
});

describe("going through a long conversation", () => {
  it("stays where it is while lines come at the end, and follows again from there", async () => {
    const history = long(50);
    const chat = await sit({ threads: { s1: history } });
    expect(shownLines(chat.see()).at(-1)).toBe("Line 50");
    const held = shownLines(await chat.press(KEYS.pageUp));
    const newest = line({ text: "The newest", parentId: history.at(-1)!.id });
    const said = await chat.hear({ kind: "message", threadId: "s1", message: newest });
    expect(shownLines(said)).toEqual(held);
    expect(said).toContain("New messages");
    expect(await chat.press(KEYS.end)).toContain("The newest");
    expect(await chat.hear({ kind: "message", threadId: "s1", message: line({ text: "Newer still", parentId: newest.id }) })).toContain("Newer still");
  });

  it("fetches what came before without moving what is read", async () => {
    const chat = await sit({ threads: { s1: long(200) } });
    let seen = shownLines(chat.see());
    for (let step = 0; step < 60 && seen[0] !== "Line 1"; step++) {
      const next = shownLines(await chat.press(KEYS.pageUp));
      // Two pages always share a line, so nothing was jumped over.
      expect(next.some((one) => seen.includes(one)), `${seen[0]} then ${next.at(-1)}`).toBe(true);
      seen = next;
    }
    expect(seen[0]).toBe("Line 1");
    expect(new Set(chat.calls.filter((call) => call.path.includes("before")).map((call) => call.path)).size).toBe(3);
  });

  it("keeps each conversation where it was left", async () => {
    const chat = await sit({ threads: { s1: long(50), k1: [] } });
    const left = shownLines(await chat.press(KEYS.pageUp));
    await chat.press(CTRL("k"), "mochi", KEYS.enter);
    expect(chat.chat.place).toEqual(at("mochi", "k1"));
    expect(shownLines(await chat.press(CTRL("k"), "pricing", KEYS.enter))).toEqual(left);
  });
});

describe("going from one conversation to another", () => {
  it("finds a bot, a group chat or a conversation by a few letters", async () => {
    const chat = await sit();
    const listed = await chat.press(CTRL("k"));
    expect(listed).toContain("Go to a bot, a group chat or a conversation");
    expect(listed.indexOf("Launch post")).toBeLessThan(listed.indexOf("Old trials"));
    expect(await chat.press("xyz")).toContain("Nothing by that name");
    await chat.press(CTRL("u"), "launch", KEYS.enter);
    expect(chat.chat.place).toEqual(at("launch", "r1", true));
    await chat.press(CTRL("k"), "launch", KEYS.down, KEYS.enter);
    expect(chat.chat.place).toEqual(at("mochi", "k1"));
    await chat.press(CTRL("k"), "nib", KEYS.escape);
    expect(chat.chat.place).toEqual(at("mochi", "k1"));

    const alone = await sit({ bots: [NIB], rooms: [], threads: { n1: [] }, at: at("nib", "n1") });
    expect(await alone.press(CTRL("k"))).toContain("No other conversations yet");
    expect(await alone.press("xyz")).toContain("Nothing by that name");
  });

  it("steps through the list at the side, and comes back to a bot where it was left", async () => {
    const chat = await sit();
    const places: string[] = [];
    for (let step = 0; step < 6; step++) {
      await chat.press(KEYS.altDown);
      places.push(chat.chat.place!.threadId);
    }
    expect(places).toEqual(["s2", "k1", "r1", "n1", "s2", "k1"]);
    await chat.press(KEYS.altUp, KEYS.altUp, KEYS.altUp);
    expect(chat.chat.place!.threadId).toBe("s0");
  });

  it("reads one that stayed open for a moment, and changes nothing else on the server", async () => {
    const chat = await sit();
    await chat.press(KEYS.altDown);
    vi.advanceTimersByTime(300);
    await chat.press(KEYS.altDown);
    vi.advanceTimersByTime(5_000);
    const posts = () => chat.calls.filter((call) => call.method !== "GET");
    expect(posts()).toEqual([]);
    await chat.press(KEYS.altUp);
    vi.advanceTimersByTime(5_000);
    expect(posts()).toEqual([{ method: "POST", path: "/api/bots/scout/read", body: { threadId: "s2", reason: "seen" } }]);
  });

  it("does not read what comes in while the person is in another window", async () => {
    const chat = await sit({ at: at("mochi", "k1") });
    const unread = { kind: "bot", bot: { ...MOCHI, unread: true, tasks: [task("k1", "Launch post", { unread: true })] } };
    await chat.press("\u001b[O");
    await chat.hear(unread);
    vi.advanceTimersByTime(5_000);
    expect(chat.calls.some((call) => call.method === "POST")).toBe(false);
    await chat.press("\u001b[I");
    vi.advanceTimersByTime(5_000);
    expect(chat.calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual(["/api/bots/mochi/read"]);
  });
});

describe("leaving", () => {
  it("asks for Ctrl-C twice, within a moment", async () => {
    const chat = await sit();
    expect(await chat.press(CTRL("c"))).toContain("Ctrl+C again to leave");
    vi.advanceTimersByTime(3_000);
    expect(chat.see()).not.toContain("again to leave");
    await chat.press(CTRL("c"));
    expect(chat.events).toEqual([]);
    await chat.press(CTRL("c"));
    expect(chat.events).toEqual(["leave"]);
  });

  it("does not open without a terminal, in a bot's shell or for a script", async () => {
    const said: string[] = [];
    const io = { out: (text: string) => said.push(text), err: (text: string) => said.push(text), readStdin: async () => "" };
    const env = { OPENMAUSBOT_URL: "http://127.0.0.1:19999" };
    expect(await runHeadless(["chat", "Scout"], { io, env })).toBe(2);
    expect(await runHeadless(["chat", "--json"], { io, env })).toBe(2);
    expect(await runHeadless(["chat"], { io: { ...io, ...person().io }, env: { ...env, OMB_BOT_ID: "scout" } })).toBe(5);
    expect(said.join("\n")).toContain("chat needs a terminal to draw in");
  });

  it("gives the terminal back and says so in words when it runs into an error of its own", async () => {
    vi.useRealTimers();
    const { screen, terminal, io } = person(80, 20);
    const said: string[] = [];
    const keyboard = Object.assign(new EventEmitter(), { setEncoding: () => undefined, resume: () => undefined, pause: () => undefined });
    const broken = { ...terminal, columns: () => { if (screen.modes.has(1049)) throw new Error("no such column"); return 80; } };
    const code = await runHeadless(["chat", "Scout"], { io: { ...io, err: (text) => said.push(text), screen: { out: broken, err: terminal }, keyboard: keyboard as any }, env: { OPENMAUSBOT_URL: "http://127.0.0.1:19999" }, ...workspaceCalls() });
    expect([code, [...screen.modes]]).toEqual([1, []]);
    expect(said.join("\n")).toContain("The chat closed on an error of its own: no such column");
  });
});
