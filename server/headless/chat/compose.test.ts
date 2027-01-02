import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { chain, CTRL, KEYS, line, seat, type SeatOptions } from "../../testing/chat-seat.ts";
import { BASE_THEME, themeOn } from "../../terminal/theme.ts";

type Rec = Record<string, any>;

const NOW = Date.parse("2026-12-25T12:00:00");
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

const CLAUDE = { instanceId: "claude", model: "sonnet" };
const task = (threadId: string, title: string, extra: Rec = {}): Rec => ({ threadId, title, createdAt: 1, lastThreadOrderAt: 1, ...extra });
const SCOUT: Rec = { id: "scout", name: "Scout", title: "Research", threadId: "s1", mainThreadId: "s1", modelSelection: CLAUDE, tasks: [task("s1", "Pricing pages"), task("s2", "Trials")] };
const PLAIN: Rec = { id: "plain", name: "Plain", title: "Notes", threadId: "p1", modelSelection: { instanceId: "other", model: "x" }, tasks: [task("p1", "Main", { busy: true })] };
const LAUNCH: Rec = { id: "launch", name: "Launch", memberIds: ["scout", "plain"], threadId: "r1", tasks: [task("r1", "Main")] };
const at = (owner: string, threadId: string, room = false) => ({ owner, room, threadId });

const MORNING = chain([line({ text: "Morning." })]);
const sit = (options: Partial<SeatOptions> = {}) => seat({ bots: [SCOUT, PLAIN], rooms: [LAUNCH], threads: { s1: MORNING }, at: at("scout", "s1"), ...options });
type Sitting = Awaited<ReturnType<typeof sit>>;
const working = (extra: Rec = {}) => ({ kind: "bot", bot: { ...SCOUT, busy: true, tasks: [task("s1", "Pricing pages", { busy: true, ...extra })] }, tasksPartial: true });
const started = (turnId: string) => ({ kind: "runtime", event: { type: "turn.started", threadId: "s1", turnId } });
const asked = (chat: Sitting, path = "") => chat.calls.filter((call) => call.method !== "GET" && !call.path.endsWith("/read") && call.path.includes(path));
const bodies = (chat: Sitting, path = "/messages") => asked(chat, path).map((call) => call.body!);
/** The box, without what is around it. */
const box = (text: string): string => text.slice(text.lastIndexOf("▄▄▄▄"), text.lastIndexOf("▀▀▀▀")).split("\n").slice(1, -1).map((row) => row.slice(row.search(/\S/))).join("\n");

describe("sending a message", () => {
  it("shows it at once, and once when the server has it", async () => {
    let answer: (said: Rec) => void = () => undefined;
    const chat = await sit({ answer: (path, init) => (init.method === "POST" && path.endsWith("/messages") ? new Promise((resolve) => { answer = resolve; }) : undefined) });
    const sent = await chat.press("Which one is cheapest?", KEYS.enter);
    expect(sent.match(/Which one is cheapest\?/g)).toHaveLength(1);
    expect(box(sent)).toBe("Message Scout");
    const [body] = bodies(chat);
    expect(body).toEqual({ text: "Which one is cheapest?", threadId: "s1", sendId: expect.stringMatching(/^cli-[\w-]{16}$/), answer: "never" });
    const message = line({ role: "user", text: body!.text, sendId: body!.sendId, parentId: MORNING[0]!.id });
    expect((await chat.hear({ kind: "message", threadId: "s1", message })).match(/cheapest/g)).toHaveLength(1);
    answer({ ok: true, message });
    await chat.settled();
    expect(chat.see().match(/cheapest/g)).toHaveLength(1);
  });

  it.each([["Alt+Enter", KEYS.altEnter], ["Shift+Enter", "\u001b[13;2u"], ["Ctrl+J", "\n"], ["a \\ before Enter", "\\", KEYS.enter]])("begins a new line with %s", async (_name, ...keys) => {
    const chat = await sit();
    expect(box(await chat.press("one", ...keys, "two"))).toMatch(/^one\s*\ntwo$/);
    await chat.press(KEYS.enter);
    expect(bodies(chat)[0]!.text).toBe("one\ntwo");
  });

  it("gives the words back when they did not go through, and sends the same ones under the same id", async () => {
    let down = true;
    const chat = await sit({ answer: (path, init) => { if (down && init.method === "POST" && path.endsWith("/messages")) throw new Error("the disk is full"); return undefined; } });
    const refused = await chat.press("Compare them", KEYS.enter).then(async () => { await chat.settled(); return chat.see(); });
    expect(refused).toContain("Not sent: the disk is full");
    expect(box(refused)).toBe("Compare them");
    down = false;
    await chat.press(KEYS.enter);
    const [first, second] = bodies(chat);
    expect(second).toEqual(first);
    down = true;
    await chat.press("Then this", KEYS.enter);
    await chat.settled();
    await chat.press(" too", KEYS.enter);
    expect(bodies(chat)[3]!.sendId).not.toBe(bodies(chat)[2]!.sendId);
  });

  it("empties the box when a line that seemed lost arrives after all", async () => {
    const chat = await sit({ answer: (path, init) => { if (init.method === "POST" && path.endsWith("/messages")) throw new TypeError("fetch failed"); return undefined; } });
    await chat.press("Compare them", KEYS.enter);
    await chat.settled();
    expect(chat.see()).toContain("Not sent: cannot reach OpenMausBot");
    const { sendId } = bodies(chat)[0]!;
    expect(box(await chat.hear({ kind: "message", threadId: "s1", message: line({ role: "user", text: "Compare them", sendId }) }))).toBe("Message Scout");
  });

  it("keeps what is written in each conversation while another is open", async () => {
    const chat = await sit();
    await chat.press("half a thought", CTRL("k"), "trials", KEYS.enter, "another");
    expect(box(await chat.press(CTRL("k"), "pricing", KEYS.enter))).toBe("half a thought");
    expect(box(await chat.press(CTRL("k"), "trials", KEYS.enter))).toBe("another");
  });

  it("holds a long paste as one piece, and sends all of it", async () => {
    const chat = await sit();
    const log = Array.from({ length: 30 }, (_, index) => `\tline ${index + 1}`).join("\r");
    const held = await chat.press("Why this? ", KEYS.paste(log), "Thanks");
    expect(box(held)).toBe("Why this? [Pasted text #1, 30 lines]Thanks");
    await chat.press(KEYS.enter);
    const text = `Why this?\n\n<pasted-text index="1">\n${log.replaceAll("\r", "\n")}\n</pasted-text>\n\nThanks`;
    expect(bodies(chat)[0]!.text).toBe(text);
    await chat.hear({ kind: "message", threadId: "s1", message: line({ role: "user", text, parentId: MORNING[0]!.id }) });
    expect(box(await chat.press(CTRL("p")))).toMatch(/^Why this\?\[Pasted text #2, 30 lines\]Thanks$/);
    expect(box(await chat.press(KEYS.backspace, ...Array.from({ length: 5 }, () => KEYS.backspace), KEYS.backspace))).toBe("Why this?");
  });

  it("goes back through what was sent here, and to the draft again", async () => {
    const said = (text: string, extra: Rec = {}) => line({ role: "user", text, ...extra });
    const chat = await sit({ threads: { s1: chain([said("first"), said("second"), said("a routine", { automated: true }), said("third"), said("third")]) } });
    await chat.press("mine");
    const seen: string[] = [];
    for (const key of ["p", "p", "p", "p", "n", "n", "n", "n"]) seen.push(box(await chat.press(CTRL(key))));
    expect(seen).toEqual(["third", "second", "first", "first", "second", "third", "mine", "mine"]);
  });

  it("shows no secret, wherever it stands", async () => {
    const key = `sk-ant-${"a1B2".repeat(8)}`;
    const chat = await sit({ bots: [{ ...SCOUT, title: key, tasks: [task("s1", `Use ${key}`), task("s2", "Trials")] }], rooms: [], threads: { s1: chain([line({ role: "user", text: `my key is ${key}` })]) } });
    await chat.hear(working(), started("t1"), { kind: "runtime", event: { type: "content.delta", streamKind: "assistant_text", threadId: "s1", itemId: "i", delta: `It is ${key.slice(0, 20)}` } },
      { kind: "runtime", event: { type: "content.delta", streamKind: "assistant_text", threadId: "s1", itemId: "i", delta: `${key.slice(20)} then` } },
      { kind: "runtime", event: { type: "item.started", itemType: "tool", threadId: "s1", itemId: "c", title: "Bash", step: { activity: "command", target: `curl -H ${key}` } } },
      { kind: "bot.queued", queues: { s1: [{ queueId: "q", text: `and ${key}` }] } });
    const shown = chat.see() + await chat.press(CTRL("k"));
    expect(shown).not.toContain(key.slice(0, 14));
    expect(shown.match(/redacted/g)!.length).toBeGreaterThan(4);
  });
});

describe("a bot that is working", () => {
  it("takes a line into its turn with Enter, and after it with Tab", async () => {
    const chat = await sit();
    expect(box(await chat.hear(working()))).toBe("Scout is working. Enter sends this into the running turn");
    await chat.press("in", KEYS.enter, "after", KEYS.tab, "after too", "\u001b[13;5u");
    expect(bodies(chat).map(({ text, followUp }) => [text, followUp])).toEqual([["in", "steer"], ["after", "queue"], ["after too", "queue"]]);
  });

  it("changes the running task when its engine takes none while it works", async () => {
    const chat = await sit({ at: at("plain", "p1") });
    expect(box(chat.see())).toBe("Plain is working. Enter changes the running task");
    await chat.press("one", KEYS.enter, "two", KEYS.tab);
    expect(bodies(chat).map(({ followUp }) => followUp)).toEqual(["steer", "queue"]);
  });

  it("lists the lines that wait, gives one back to change, and sends one now", async () => {
    const chat = await sit();
    const queued = await chat.hear(working(), { kind: "bot.queued", queues: { s1: [{ queueId: "q1", text: "the docs" }, { queueId: "q2", text: "the tests" }] } });
    expect(queued).toMatch(/↳ the docs +queued/);
    expect(box(await chat.press(CTRL("p")))).toBe("the tests");
    expect(asked(chat, "/queue")).toEqual([{ method: "DELETE", path: "/api/bots/scout/queue/q2", body: { threadId: "s1" } }]);
    await chat.press(CTRL("c"), KEYS.enter, KEYS.enter);
    expect(asked(chat, "/steer")).toEqual([{ method: "POST", path: "/api/bots/scout/queue/q1/steer", body: { threadId: "s1" } }]);
  });

  it("gives a line back whole, as a message of its own, and never someone else's", async () => {
    const chat = await sit();
    const long = `<pasted-text index="1">\n${"x\n".repeat(30)}\n</pasted-text>`;
    await chat.hear(working(), { kind: "bot.queued", queues: { s1: [{ queueId: "q1", text: "from Ana", sender: { id: "ana", name: "Ana" } }, { queueId: "q2", text: `Read this\n\n${long}` }] } });
    expect(box(await chat.press(CTRL("p")))).toMatch(/^Read this ?\[Pasted text #1, 31 lines\]$/);
    await chat.press(KEYS.enter);
    expect(bodies(chat)).toEqual([expect.objectContaining({ text: `Read this\n\n${long}`, sendId: expect.stringMatching(/^cli-[\w-]{16}$/) })]);
    await chat.press(CTRL("p"));
    expect(asked(chat, "/queue").map(({ path }) => path)).toEqual(["/api/bots/scout/queue/q2"]);
  });

  it("keeps a line in the list that was on its way already", async () => {
    const chat = await sit({ answer: (path) => { if (path.includes("/queue/")) throw new Error("not in the queue"); return undefined; } });
    await chat.hear(working(), { kind: "bot.queued", queues: { s1: [{ queueId: "q1", text: "the docs" }] } });
    await chat.press(CTRL("p"));
    await chat.settled();
    expect(chat.see()).toContain("It is on its way already: not in the queue");
    expect(chat.see()).toMatch(/↳ the docs +queued/);
  });

  it("stops the turn that is on the screen when Escape is pressed twice", async () => {
    const chat = await sit();
    await chat.hear(working(), started("t1"));
    expect(await chat.press(KEYS.escape)).toContain("Esc again to stop");
    vi.advanceTimersByTime(3_000);
    await chat.press(KEYS.escape);
    expect(asked(chat)).toEqual([]);
    expect(await chat.press(KEYS.escape)).toContain("Stopping…");
    expect(asked(chat)).toEqual([{ method: "POST", path: "/api/bots/scout/interrupt", body: { threadId: "s1", turnId: "t1" } }]);
    const idle = { kind: "bot", bot: { ...SCOUT, tasks: [task("s1", "Pricing pages")] }, tasksPartial: true };
    expect(await chat.hear({ kind: "runtime", event: { type: "turn.completed", threadId: "s1", turnId: "t1" } }, idle)).not.toContain("Stopping…");
    await chat.press(KEYS.escape, KEYS.escape);
    expect(asked(chat)).toHaveLength(1);
  });

  it("gets no words while it waits for a yes or no", async () => {
    const card = line({ kind: "options", card: { requestId: "r", tool: "Bash", title: "", subtitle: "rm -rf build", options: ["Allow", "Deny"] } });
    const chat = await sit({ threads: { s1: chain([card]) } });
    await chat.hear(working({ activity: "waiting-on-you" }));
    expect(box(chat.see())).toBe("Press Tab, then y to approve or n to decline");
    expect(await chat.press("yes, go on", KEYS.enter)).toContain("Approve or decline first");
    expect(asked(chat)).toEqual([]);
  });

  it("may be told to go on without the sign-in it waits for", async () => {
    const chat = await sit({ threads: { s1: chain([line({ kind: "secret", secret: { label: "An API key" } })]) } });
    await chat.press("skip it", KEYS.enter);
    expect(bodies(chat)[0]).not.toHaveProperty("answer");
  });
});

describe("a group chat", () => {
  it("takes a line into the turn that runs once it is in the queue, and names who it is for", async () => {
    const chat = await sit({ at: at("launch", "r1", true), threads: { r1: [] }, answer: (path, init) =>
      (init.method === "POST" && path.endsWith("/messages") ? { ok: true, queued: true, queueId: "q1", threadId: "r1" } : path.endsWith("/steer") ? { ok: true, queued: true, blockedBy: "addressee" } : undefined) });
    const works = { kind: "group", group: { id: "launch", working: true, busyBotId: "scout", threadId: "r1" } };
    expect(box(await chat.hear(works))).toBe("Scout is working. Enter sends this into the running turn");
    await chat.press("@pl", KEYS.enter, "what is left?", KEYS.enter);
    await chat.settled();
    expect(asked(chat).map(({ path, body }) => [path, body])).toEqual([
      ["/api/groups/launch/messages", { text: "@Plain what is left?", threadId: "r1", sendId: expect.any(String), mentions: ["plain"] }], ["/api/groups/launch/queue/q1/steer", { threadId: "r1" }]]);
    expect(chat.see()).toMatch(/↳ @Plain what is left\? +queued/);
    expect(await chat.hear({ kind: "message", threadId: "r1", message: line({ role: "user", text: "@Plain what is left?", queueId: "q1" }) })).not.toContain("queued");
  });

  it("has nothing left in the queue of a conversation that is over, whichever one it is", async () => {
    const room = (working: boolean): Rec => ({ ...LAUNCH, working, tasks: [task("r1", "Main", { working: false }), task("r2", "Copy", { working, busyBotId: working ? "scout" : null })] });
    const chat = await sit({ rooms: [room(true)], at: at("launch", "r2", true), threads: { r2: [] }, answer: (_path, init) => (init.method === "POST" ? { ok: true, queued: true, queueId: "q1", threadId: "r2" } : undefined) });
    await chat.press("later", KEYS.tab);
    expect(chat.see()).toMatch(/↳ later +queued/);
    await chat.hear({ kind: "group", group: room(false) });
    expect(await chat.hear({ kind: "group", group: room(true) })).not.toContain("later");
  });
});

describe("a new conversation", () => {
  const opens = (path: string, init: RequestInit) => (init.method === "POST" && path === "/api/bots/scout/tasks"
    ? { bot: { ...SCOUT, tasks: [task("s9", "Compare"), ...SCOUT.tasks] }, task: task("s9", "Compare") } : undefined);

  it("begins with the first line, and changes nothing on the server before that", async () => {
    const chat = await sit({ answer: opens });
    const blank = await chat.press(CTRL("t"));
    expect(blank).toContain("New conversation");
    expect(box(blank)).toBe("Ask Scout anything");
    await chat.press(CTRL("k"), "pricing", KEYS.enter, CTRL("t"));
    expect(asked(chat)).toEqual([]);
    await chat.press("Compare them", KEYS.enter);
    await chat.settled();
    expect(asked(chat).map(({ path, body }) => [path, body])).toEqual([
      ["/api/bots/scout/tasks", { sendId: expect.any(String), select: false }], ["/api/bots/scout/messages", { text: "Compare them", threadId: "s9", sendId: expect.any(String), answer: "never" }]]);
    expect(chat.chat.place).toEqual(at("scout", "s9"));
    expect(chat.see()).not.toContain("New conversation");
  });

  it("gets a second line written before the first was through, in order", async () => {
    let open: (answer: unknown) => void = () => undefined;
    const chat = await sit({ answer: (path, init) => (path === "/api/bots/scout/tasks" ? new Promise((resolve) => { open = resolve; }) : opens(path, init)) });
    await chat.press(CTRL("t"), "one", KEYS.enter, "two", KEYS.enter, "thr");
    expect(asked(chat)).toHaveLength(1);
    open(opens("/api/bots/scout/tasks", { method: "POST" }));
    for (let turn = 0; turn < 4; turn++) await chat.settled();
    expect(bodies(chat).map(({ text, threadId }) => [text, threadId])).toEqual([["one", "s9"], ["two", "s9"]]);
    expect(box(chat.see())).toBe("thr");
  });

  it("keeps the words when it could not be opened", async () => {
    const chat = await sit({ answer: (path) => { if (path === "/api/bots/scout/tasks") throw new Error("the disk is full"); return undefined; } });
    await chat.press(CTRL("t"), "Compare them", KEYS.enter);
    await chat.settled();
    expect(chat.see()).toContain("Not sent: the disk is full");
    expect(box(chat.see())).toBe("Compare them");
  });

  it("begins with what stands after /new, which waits there when it did not go through", async () => {
    let down = true;
    const chat = await sit({ answer: (path, init) => { if (down && init.method === "POST" && path.endsWith("/tasks")) throw new Error("the disk is full"); return opens(path, init); } });
    await chat.press(CTRL("t"), "a draft", KEYS.altDown, "/new Compare them", KEYS.enter);
    await chat.settled();
    expect(box(chat.see())).toMatch(/^Compare them\s*\na draft$/);
    await chat.press(CTRL("c"));
    down = false;
    await chat.press("/new Compare them", KEYS.enter);
    for (let turn = 0; turn < 4; turn++) await chat.settled();
    expect(bodies(chat).map(({ text, threadId }) => [text, threadId])).toEqual([["Compare them", "s9"]]);
    expect(box(chat.see())).toBe("Ask Scout anything");
  });
});

describe("commands and names", () => {
  const skills = (path: string) => (path.startsWith("/api/bots/scout/skills") ? { skills: [{ name: "price-check", description: "Compare prices", enabled: true }, { name: "off", enabled: false }] } : undefined);

  it("lists commands and the bot's skills after a /, by the letters typed", async () => {
    const chat = await sit({ answer: skills, rows: 40 });
    const all = await chat.press("/");
    for (const command of ["/new", "/rename", "/quit"]) expect(all).toContain(command);
    const some = await chat.press("pr");
    expect(some).toMatch(/\/price-check +Compare prices/);
    expect(some).not.toContain("/new");
    expect(box(await chat.press(KEYS.tab, "for ten seats"))).toBe("/price-check for ten seats");
    await chat.press(KEYS.enter);
    expect(bodies(chat)[0]!.text).toBe("/price-check for ten seats");
  });

  it("closes the list with Escape, and leaves a line alone that only looks like a command", async () => {
    const chat = await sit();
    expect(await chat.press("/ne", KEYS.escape)).not.toContain("Start a new conversation");
    await chat.press(CTRL("c"), "/etc/hosts", KEYS.enter, "/newer", KEYS.enter);
    expect(bodies(chat).map(({ text }) => text)).toEqual(["/etc/hosts", "/newer"]);
  });

  it.each<[typed: string, asks: unknown[]]>([
    ["/rename  Launch   day", ["PATCH", "/api/bots/scout/tasks/s1", { title: "Launch day" }]],
    ["/archive", ["PATCH", "/api/bots/scout/tasks/s1", { archivedAt: NOW }]],
    ["/compact", ["POST", "/api/bots/scout/compact", { threadId: "s1" }]],
    ["/goal Ship the page", ["POST", "/api/bots/scout/messages", { text: "Ship the page", mode: "goal", threadId: "s1", sendId: expect.any(String), answer: "never" }]],
  ])("does what %s says", async (typed, asks) => {
    const chat = await sit();
    await chat.press(typed, " ", KEYS.enter);
    expect(asked(chat).map(({ method, path, body }) => [method, path, body])).toEqual([asks]);
  });

  it("copies the last answer, shows every key, leaves, and says what a command lacks", async () => {
    const chat = await sit();
    expect(await chat.press("/copy", KEYS.enter)).toContain("Copied the last answer");
    expect(chat.events).toEqual(["copy Morning."]);
    const everyKey = await chat.press("/help", KEYS.enter);
    expect(everyKey).toContain("draw the screen again");
    expect(everyKey).not.toContain("…");
    expect(await chat.press("x", "/goal ", KEYS.enter)).toContain("Write what to finish after /goal");
    await chat.press(CTRL("c"), "/exit", KEYS.enter);
    expect(chat.events).toEqual(["copy Morning.", "leave"]);
    expect(asked(chat)).toEqual([]);
  });

  it("sends the bot that was chosen, not another of that name", async () => {
    const twin = { ...PLAIN, id: "twin", tasks: [] };
    const chat = await sit({ bots: [SCOUT, PLAIN, twin] });
    await chat.press("ask @pla", KEYS.down, KEYS.enter, "about it", KEYS.enter);
    expect(bodies(chat)[0]).toMatchObject({ text: "ask @Plain about it", mentions: ["twin"] });
  });
});

describe("the box", () => {
  it.each([[40, 9], [70, 15], [120, 40]])("keeps the cursor in it and every row whole at %d by %d", async (columns, rows) => {
    for (const theme of [BASE_THEME, themeOn(0x101216, 0xeeeeee)]) {
      const chat = await sit({ columns, rows, theme });
      await chat.press("a long line that goes on, 日本語も, ".repeat(6), KEYS.paste("x\n".repeat(40)), "end");
      expect(chat.screen.cursorShown).toBe(true);
      const { row, column } = chat.screen.cursor;
      expect(chat.screen.text().split("\n")[row]!.slice(0, column + 4)).toContain("end");
      await chat.press(KEYS.home, KEYS.up, KEYS.up, "/", KEYS.escape, "@", CTRL("c"), "/", KEYS.escape, KEYS.escape, "\u001bOP");
      expect(chat.screen.wrapped).toBe(0);
    }
  });
});
