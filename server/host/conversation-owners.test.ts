import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CLOUD_NOBODY_KEY, CLOUD_OUTSIDE_KEY } from "../cloud-sharing.ts";
import type { OwnerLine } from "../message-db-owner-lines.ts";
import { personKey } from "../person-key.ts";
import type { BotRecord, Message, TaskRecord } from "../store.ts";
import { closedKey, isClosedKey, ThreadStarters } from "../thread-starters.ts";
import { createTeamRoutines } from "./team-routines.ts";
import { closedConversations, RESTORE_FILE, settleConversationOwners } from "./conversation-owners.ts";

const key = (name: string) => personKey({ id: "", email: `${name}@acme.test` });
const ana = key("ana"), bob = key("bob"), gone = key("gone");
const TEAM = CLOUD_NOBODY_KEY, CLOSED = "closed";
type Line = Partial<Message>;
interface Made { lines?: Line[]; task?: Partial<TaskRecord>; bot?: Partial<BotRecord>; at?: number }

const by = (person: string, text = "hello"): Line => ({ role: "user", kind: "text", text, sender: { name: "x", id: person } });
const unnamed: Line = { role: "user", kind: "text", text: "hello" };
const said: Line = { role: "bot", kind: "text", text: "an answer" };
const automated: Line = { ...unnamed, automated: true };
const intro: Line = { ...said, helperIntro: true };

let dir = "", file = "", rows: Array<{ action: string; after?: Record<string, unknown>; target?: unknown }> = [];
let bots: BotRecord[] = [], lines = new Map<string, Message[]>(), shares: Record<string, { owner: string }> = {};
let broken: { bots?: boolean; people?: boolean; shares?: boolean; messages?: boolean; crash?: boolean } = {};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "conversation-owners-"));
  file = join(dir, "thread-starters.json");
  rows = []; bots = []; lines = new Map(); shares = {}; broken = {};
});
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

const json = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
const saved = () => JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
function chat(threadId: string, { lines: said = [], task = {}, bot = {}, at = 500 }: Made = {}): void {
  const id = bot.id ?? "scout";
  let owner = bots.find((one) => one.id === id);
  if (!owner) bots.push(owner = { id, name: id, createdAt: 100, tasks: [], ...bot } as unknown as BotRecord);
  owner.tasks!.push({ threadId, title: threadId, createdAt: at, ...task } as TaskRecord);
  lines.set(threadId, said.map((line, n) => ({ id: `${threadId}-${n}`, at: at + 1 + n, ...line }) as Message));
}
function start(): ThreadStarters {
  const starters = new ThreadStarters(file, { hold: true });
  settleConversationOwners({
    dataDir: dir, starters,
    store: { bots, botsUnreadable: broken.bots === true },
    lines: (id, limit) => { if (broken.messages) throw new Error("disk"); return (lines.get(id) ?? []).slice(0, limit).map(ownerLine); },
    shares: { get: (id) => shares[id] as never, unreadable: broken.shares ? ["conversation-shares.json"] : [] },
    people: { member: (person) => { if (broken.crash) throw new Error("unexpected"); return [ana, bob].includes(person) ? {} : undefined; }, unreadable: broken.people === true },
    routines: createTeamRoutines({ team: true, privateTo: (id) => starters.get(id) ?? null, task: (_bot, id) => bots.flatMap((bot) => bot.tasks ?? []).find((task) => task.threadId === id),
      routines: () => null, authors: null, withWriter: (_writer, work) => work(), tasks: () => [], openChat: () => undefined, threadRefusal: () => null }),
    record: (row) => { rows.push(row); },
  });
  return starters;
}
const ownerLine = (line: Message): OwnerLine => ({ at: line.at, person: line.role === "user" && !line.peerAsk && !line.automated, bot: line.role === "bot",
  ...(line.sender?.id ? { sender: line.sender.id } : {}), automated: line.automated === true, helperIntro: line.helperIntro === true });
const ownerOf = (starters: ThreadStarters, threadId: string) => (isClosedKey(starters.get(threadId)) ? CLOSED : starters.get(threadId));
const MARKER = "owners-complete";
const reported = (action: string) => rows.find((row) => row.action === action)?.after;

const first = (made: Made): Made => ({ ...made, at: 100 });
const cases: Array<[string, Made, string, (() => void)?]> = [
  ["a person's own", { lines: [by(ana), said, by(ana)] }, ana],
  ["with a second writer", { lines: [by(ana), said, by(bob)] }, CLOSED],
  ["with a line that names nobody", { lines: [by(ana), said, unnamed] }, CLOSED],
  ["of someone who left", { lines: [by(gone), said] }, CLOSED],
  ["nobody wrote in", {}, CLOSED],
  ["a bot spoke in before the person", { lines: [said, by(bob)] }, CLOSED],
  ["a report opened, in the moment the chat was made", { lines: [{ ...said, at: 500 }, by(bob)] }, CLOSED],
  ["a routine reported in before the person", { lines: [automated, said, by(bob)] }, CLOSED],
  ["a bot greeted its maker in", { lines: [{ ...said, at: 777 }, by(ana)], task: { setupRequest: { at: 777, by: ana, greeted: true } as never } }, ana],
  ["a bot handed work into later", { lines: [by(ana), said, { ...unnamed, peerAsk: { botId: "b", name: "B" } as never }] }, ana],
  ["a fork, all of it one person's", { lines: [by(ana), said, by(ana)], task: { origin: { threadId: "s", messageId: "m" } as never } }, ana],
  ["a fork somebody else continued", { lines: [by(ana), said, by(bob)], task: { origin: { threadId: "s", messageId: "m" } as never } }, CLOSED],
  ["a fork holding a side question", { lines: [by(ana), said, unnamed, said], task: { origin: { threadId: "s", messageId: "m" } as never } }, CLOSED],
  ["a bot's first, only greeted in", first({ lines: [{ ...said, at: 100 }] }), TEAM],
  ["a bot's first, of several people", first({ lines: [by(ana), said, by(bob)] }), TEAM],
  ["a bot's first, of one person", first({ lines: [by(ana), said] }), ana],
  ["a bot's first, holding only what the bot wrote", first({ lines: [{ ...said, at: 100 }, said] }), CLOSED],
  ["a former own MausBot's first, of several people", first({ lines: [intro, by(ana), by(bob)] }), CLOSED],
  ["a former own MausBot's first, only the intro", first({ lines: [intro] }), CLOSED],
  ["a former own MausBot's first, of one person", first({ lines: [intro, by(ana)] }), ana],
  ["a member's own MausBot's first", first({ lines: [intro], bot: { id: "mine", defaultBot: { person: "ana@acme.test" } } }), ana],
  ["the own MausBot's first of someone who left", first({ lines: [intro], bot: { id: "mine", defaultBot: { person: "gone@acme.test" } } }), CLOSED],
  ["a moved-in bot's first, of several people", first({ lines: [by(ana), by(bob)], bot: { id: "moved" } }), CLOSED, () => json("team-move-ins.json", { v: 1, bots: { moved: {} } })],
  ["a moved-in bot's, of its mover", { lines: [by(ana), said], bot: { id: "moved" }, at: 5 }, ana, () => json("team-move-ins.json", { v: 1, bots: { moved: {} } })],
  ["a Bot API call's", { lines: [{ ...unnamed, via: "api" }, said], task: { botApi: true } }, TEAM],
  ["a fork of a Bot API call's", { lines: [{ ...unnamed, via: "api" }, said], task: { botApi: true, origin: { threadId: "s", messageId: "m" } as never } }, CLOSED],
  ["work another bot handed over", { lines: [by(ana)], task: { openedBy: { botId: "b", name: "B", at: 1, threadId: "s" } } }, CLOSED],
  ["a routine run going on now", { task: { routineRunId: "r1" } }, CLOSED],
  ["a routine's run", { lines: [automated, said] }, CLOSED, () => json("routines.json", { routines: [], runs: [{ id: "r1", routineId: "r", threadId: "it", triggerSource: "schedule" }] })],
  ["a webhook's run", { lines: [automated, said] }, TEAM, () => json("routines.json", { routines: [], runs: [{ id: "r1", routineId: "r", threadId: "it", triggerSource: "webhook" }] })],
  ["a webhook's run in a person's chat", { lines: [by(ana), automated, said] }, CLOSED, () => json("routines.json", { routines: [], runs: [{ id: "r1", routineId: "r", threadId: "it", triggerSource: "webhook" }] })],
  ["a wait's follow-up", { lines: [automated, said] }, CLOSED, () => json("routines.json", { routines: [], runs: [{ id: "r1", routineId: "r", threadId: "it", triggerSource: "webhook", eventSource: "wait" }] })],
  ["a person's inbox", { lines: [said, by(ana)] }, ana, () => json("person-inbox.json", { version: 1, homes: { [ana]: { botId: "scout", threadId: "it" } }, items: [] })],
  ["an inbox somebody else wrote in", { lines: [said, by(bob)] }, CLOSED, () => json("person-inbox.json", { version: 1, homes: { [ana]: { botId: "scout", threadId: "it" } }, items: [] })],
  ["a shared one", { lines: [by(ana), by(bob)] }, ana, () => { shares.it = { owner: ana }; }],
  ["a shared one whose owner left", { lines: [by(gone), by(bob)] }, CLOSED, () => { shares.it = { owner: gone }; }],
];

describe("whose a conversation is once its entry is lost", () => {
  it.each(cases)("%s", (_name, made, owner, before) => {
    writeFileSync(file, "{ broken");
    chat("it", made);
    before?.();
    expect(ownerOf(start(), "it")).toBe(owner);
    expect(ownerOf(new ThreadStarters(file), "it"), "and after a restart").toBe(owner);
  });
});

describe("when the rules run", () => {
  const several = () => { chat("private", { lines: [by(ana)], at: 200 }); chat("theirs", { lines: [by(ana), by(bob)], at: 300 }); };

  it("for a broken file, once, and keeps the broken one beside it", () => {
    writeFileSync(file, "{ broken");
    several();
    expect(ownerOf(start(), "theirs")).toBe(CLOSED);
    const aside = readdirSync(dir).find((name) => name.includes(".unreadable-"))!;
    expect(readFileSync(join(dir, aside), "utf8")).toBe("{ broken");
    expect(reported("owners.close")).toEqual({ closed: 1, team: 0, givenToOnePerson: 1, routinesPaused: 0, routinesNewResults: 0 });
    expect(JSON.stringify(rows)).not.toContain("private");
    rows = [];
    chat("later", { lines: [by(ana)], at: 900 });
    expect(start().get("later"), "a new one without an entry is the team's, as ever").toBeUndefined();
    expect(rows).toEqual([]);
  });

  it("counts the routines that stop with a closed home, and those that only get a new results chat", () => {
    writeFileSync(file, "{ broken");
    chat("theirs", { lines: [by(ana), by(bob)] });
    chat("results", { lines: [said], task: { title: "Standup · Results" } });
    const schedule = { type: "daily", time: "09:00" }, routine = { botId: "scout", prompt: "p", enabled: true, schedule, createdAt: 1, updatedAt: 1 };
    json("routines.json", { routines: [{ ...routine, id: "home", name: "Home", sourceThreadId: "theirs" }, { ...routine, id: "off", name: "Off", sourceThreadId: "theirs", enabled: false },
      { ...routine, id: "standup", name: "Standup", resultsThreadId: "results" }, { ...routine, id: "plain", name: "Plain" }], runs: [] });
    start();
    expect(reported("owners.close")).toMatchObject({ closed: 2, routinesPaused: 1, routinesNewResults: 1 });
  });

  it.each([["null", "null"], ["a list", "[]"], ["an entry that is no person", JSON.stringify({ private: ana, other: 7 })]])("for a file holding %s", (_name, text) => {
    writeFileSync(file, text);
    several();
    const starters = start();
    expect(ownerOf(starters, "private")).toBe(ana);
    expect(ownerOf(starters, "theirs")).toBe(CLOSED);
  });

  it("and says nothing when only the team's own were without an entry, or only that owners came back", () => {
    chat("first", { lines: [{ ...said, at: 100 }], at: 100 });
    writeFileSync(file, "{ broken");
    expect(start().get("first")).toBe(TEAM);
    expect(rows).toEqual([]);
    chat("private", { lines: [by(ana)] });
    writeFileSync(file, "{ broken");
    start();
    expect(rows).toMatchObject([{ action: "owners.recover", target: { name: "2" }, after: { closed: 0, team: 1, givenToOnePerson: 1 } }]);
  });

  it.each(cases)("not on a Cloud whose record can be read, whatever its first conversation is: %s", (_name, made, _owner, before) => {
    json("thread-starters.json", {});
    chat("it", made);
    before?.();
    chat("later", { lines: [by(ana)], at: 900, bot: { id: made.bot?.id ?? "scout" } });
    writeFileSync(file, JSON.stringify({ later: ana }));
    const starters = start();
    expect(starters.get("it")).toBeUndefined();
    expect(Object.keys(saved())).toEqual([MARKER, "later"]);
    expect(rows).toEqual([]);
  });

  describe("for a missing file", () => {
    const first = () => chat("first", { lines: [by(ana)], at: 100 });
    const own = { lines: [by(ana)], at: 300 };
    const mausBot = () => chat("mine", { lines: [intro], at: 120, bot: { id: "mine", createdAt: 120, defaultBot: { person: "bob@acme.test" } } });
    const none: Array<[string, () => void]> = [
      ["with nothing but members' own MausBots", () => {}],
      ["with bots' first conversations only", first],
      ["with the fresh one after a bot's last was deleted", () => chat("fresh", own)],
      ["with a fresh one beside an older routine run", () => { chat("run", { lines: [automated], at: 200, task: { routineRunId: "r1" } }); chat("fresh", own); }],
      ["with a fresh one beside an older run somebody wrote in since", () => { chat("run", { lines: [automated, said, by(bob)], at: 200 }); chat("fresh", own); }],
      ["with a meeting's work", () => { first(); chat("work", { ...own, task: { creationKey: "m1:2" } }); }],
      ["with what a bot, the Bot API or a webhook opened", () => {
        first();
        chat("handed", { ...own, task: { openedBy: { botId: "b", name: "B", at: 1 } } });
        chat("api", { ...own, task: { botApi: true } });
        chat("updates", { lines: [automated, by(ana)], at: 300 });
      }],
      ["with one restored from a backup", () => { first(); chat("restored", { ...own, at: 50 }); }],
    ];
    /** Ana opens a second conversation while the first start waits for team-people.json; then that file is good again. */
    const openedInAWait = (make: () => void) => {
      make();
      mausBot();
      broken.people = true;
      const waiting = start();
      expect(waiting.waiting).toBe(true);
      chat("since", own);
      waiting.set("since", ana);
      broken.people = false;
      rows = [];
      return start();
    };

    it("not with a conversation opened while an earlier start waited, whose person is on record", () => {
      const starters = openedInAWait(first);
      expect(["first", "mine"].map((id) => starters.get(id)), "everybody still reads them").toEqual([undefined, undefined]);
      expect(saved()).toEqual({ [MARKER]: closedKey(MARKER), since: ana });
      expect(rows).toEqual([]);
    });

    it("but still with an older conversation that lost its person, whatever was opened while a start waited", () => {
      const starters = openedInAWait(() => { first(); chat("lost", { lines: [by(bob), by(ana)], at: 200 }); });
      expect(ownerOf(starters, "lost")).toBe(CLOSED);
      expect(starters.get("since")).toBe(ana);
      expect(reported("owners.close")).toBeDefined();
    });

    it.each(none)("not %s", (_name, make) => {
      make();
      mausBot();
      const starters = start();
      for (const bot of bots) for (const task of bot.tasks!) expect(starters.get(task.threadId), task.threadId).toBeUndefined();
      expect(Object.keys(saved())).toEqual([MARKER]);
      expect(rows).toEqual([]);
    });

    it("not in a workspace restored from a computer, where nobody has a MausBot of their own", () => {
      first();
      chat("own", own);
      expect(start().get("own")).toBeUndefined();
      expect(Object.keys(saved())).toEqual([MARKER]);
      expect(rows).toEqual([]);
    });

    const some: Array<[string, () => void]> = [
      ["one a person opened", () => { first(); chat("own", own); }],
      ["one opened beside an archived one", () => { chat("first", { lines: [by(bob)], at: 100, task: { archivedAt: 700 } }); chat("own", own); }],
      ["a shared one", () => { chat("own", own); shares.own = { owner: ana }; }],
      ["one moved in", () => { chat("own", { lines: [by(ana)], at: 5, bot: { id: "moved" } }); json("team-move-ins.json", { v: 1, bots: { moved: {} } }); }],
    ];
    it.each(some)("with %s, which had an entry once", (_name, make) => {
      make();
      mausBot();
      chat("theirs", { lines: [by(ana), by(bob)], at: 400 });
      const starters = start();
      expect([ownerOf(starters, "own"), ownerOf(starters, "theirs")]).toEqual([ana, CLOSED]);
    });
  });

  it("for a file an older version filled, and again after a rollback dropped the oldest entry", () => {
    const entries = Array.from({ length: 50_000 }, (_, n) => [`t${n}`, bob]);
    writeFileSync(file, JSON.stringify(Object.fromEntries(entries)));
    several();
    expect(ownerOf(start(), "private")).toBe(ana);
    const [oldest, ...rest] = Object.entries(saved());
    expect(oldest).toEqual(["owners-complete", closedKey("owners-complete")]);
    writeFileSync(file, JSON.stringify(Object.fromEntries(rest.filter(([threadId]) => threadId !== "private"))));
    expect(ownerOf(start(), "private")).toBe(ana);
  });

  it("not for a good file put back after a wait, with the broken one's copy still beside it", () => {
    writeFileSync(file, "{ broken");
    several();
    chat("fresh", { lines: [by(bob)], at: 150, bot: { id: "other" } });
    broken.people = true;
    expect(ownerOf(start(), "fresh")).toBe(CLOSED);
    expect(readdirSync(dir).filter((name) => name.includes(".unreadable-"))).toHaveLength(1);
    broken = {}; rows = [];
    writeFileSync(file, JSON.stringify({ private: ana }));
    expect(start().get("fresh")).toBeUndefined();
    expect(Object.keys(saved())).toEqual([MARKER, "private"]);
    expect(rows).toEqual([]);
  });

  it("once only", () => {
    writeFileSync(file, "{ broken");
    several();
    start();
    chat("fresh", { lines: [by(ana)], at: 500 });
    rows = [];
    expect(start().get("fresh")).toBeUndefined();
    expect(rows).toEqual([]);
  });
});

describe("with a record it cannot read", () => {
  const unread: Array<[string, () => void]> = [
    ["the team's people", () => { broken.people = true; }], ["the bots", () => { broken.bots = true; }], ["the shares", () => { broken.shares = true; }],
    ["the conversations", () => { broken.messages = true; }], ["the routines", () => writeFileSync(join(dir, "routines.json"), "{")],
    ["the inboxes", () => writeFileSync(join(dir, "person-inbox.json"), "{")], ["the move-ins", () => writeFileSync(join(dir, "team-move-ins.json"), "{")],
  ];
  it.each(unread)("%s: closes for now, writes nothing, and decides at a later start", (_name, breakIt) => {
    writeFileSync(file, "{ broken");
    chat("private", { lines: [by(ana)] });
    breakIt();
    const starters = start();
    expect(ownerOf(starters, "private")).toBe(CLOSED);
    starters.set("new", bob);
    expect(readFileSync(file, "utf8")).toBe("{ broken");
    expect(reported("owners.waiting")).toMatchObject({ closed: 1 });
    broken = {};
    for (const name of ["routines.json", "person-inbox.json", "team-move-ins.json"]) rmSync(join(dir, name), { force: true });
    expect(ownerOf(start(), "private")).toBe(ana);
  });

  it("waits when anything unexpected goes wrong, so the server still starts", () => {
    writeFileSync(file, "{ broken");
    chat("private", { lines: [by(ana)] });
    broken.crash = true;
    expect(ownerOf(start(), "private")).toBe(CLOSED);
    expect(reported("owners.waiting")).toMatchObject({ closed: 1 });
    expect(readFileSync(file, "utf8")).toBe("{ broken");
  });

  it("hands no conversation over: the leave that asked is refused and asked again", () => {
    writeFileSync(file, "{ broken");
    chat("shared", { lines: [by(ana)] });
    broken.people = true;
    const starters = start();
    expect(starters.waiting).toBe(true);
    expect(() => starters.handTo("shared", bob)).toThrow("next start");
    expect(ownerOf(starters, "shared")).toBe(CLOSED);
    broken = {};
    expect(ownerOf(start(), "shared"), "and it is still who it was").toBe(ana);
  });

  it("only notes that nothing is missing when the file is fine", () => {
    writeFileSync(file, JSON.stringify({ private: ana }));
    chat("private", { lines: [by(ana)] });
    chat("teams", { lines: [by(ana)], at: 900 });
    broken.people = true;
    const starters = start();
    expect(starters.get("teams")).toBeUndefined();
    starters.set("new", bob);
    expect(saved()).toEqual({ [MARKER]: closedKey(MARKER), private: ana, new: bob });
    expect(rows).toEqual([]);
  });

  it("does not write over a broken file it could not copy", () => {
    writeFileSync(file, "{ broken");
    for (let n = 0; n < 5; n++) writeFileSync(`${file}.unreadable-${n}`, "");
    chat("private", { lines: [by(ana)] });
    expect(ownerOf(start(), "private")).toBe(CLOSED);
    expect(readFileSync(file, "utf8")).toBe("{ broken");
  });
});

describe("a restore file", () => {
  const restoreFile = () => join(dir, RESTORE_FILE);
  function closed(): void {
    chat("teams", { lines: [automated], at: 200 });
    chat("anas", { lines: [automated], at: 210 });
    chat("left", { lines: [automated], at: 220 });
    chat("handed", { lines: [by(bob)], at: 230 });
    chat("listed", { lines: [automated], at: 240 });
    chat("after", { lines: [automated], at: 250 });
    chat("imported", { lines: [automated], at: 50, bot: { id: "restored", createdAt: 60 } });
    writeFileSync(file, "{ broken");
    start();
  }
  const copy = { anas: ana, left: gone, handed: ana, listed: CLOUD_OUTSIDE_KEY };

  it("gives closed conversations back, and changes no owner recorded since", () => {
    closed();
    json(RESTORE_FILE, { "owners-complete": closedKey("owners-complete"), ...copy });
    const starters = start();
    const owners = Object.fromEntries(["teams", "anas", "left", "handed", "listed", "after", "imported"].map((id) => [id, ownerOf(starters, id)]));
    expect(owners).toEqual({ teams: TEAM, anas: ana, left: CLOSED, handed: bob, listed: CLOUD_OUTSIDE_KEY, after: CLOSED, imported: CLOSED });
    expect(reported("owners.restore")).toEqual({ restored: 3, closed: 3 });
    expect(existsSync(restoreFile())).toBe(false);
    expect(closedConversations({ store: { bots } as never, starters: new ThreadStarters(file) })).toBe(3);
  });

  it("from an older version gives back only what it lists", () => {
    closed();
    json(RESTORE_FILE, copy);
    const starters = start();
    expect([ownerOf(starters, "anas"), ownerOf(starters, "teams")]).toEqual([ana, CLOSED]);
  });

  it("of a very big Cloud is applied too", () => {
    const ids = Array.from({ length: 130_000 }, (_, n) => `big-${n}`);
    bots.push({ id: "scout", name: "scout", createdAt: 100, tasks: ids.map((threadId) => ({ threadId, title: "t", createdAt: 500 })) } as unknown as BotRecord);
    json("thread-starters.json", { "owners-complete": closedKey("owners-complete"), ...Object.fromEntries(ids.map((id) => [id, closedKey(id)])) });
    json(RESTORE_FILE, Object.fromEntries(ids.map((id) => [id, ana])));
    start();
    expect(reported("owners.restore")).toEqual({ restored: ids.length, closed: 0 });
  });

  it("that can't be renamed after use is reported, and stops nothing", () => {
    closed();
    json(RESTORE_FILE, copy);
    vi.spyOn(Date, "now").mockReturnValue(7);
    mkdirSync(join(dir, "thread-starters.restored-7.json"));
    expect(ownerOf(start(), "anas")).toBe(ana);
    expect(reported("owners.restore")).toMatchObject({ restored: 2, fileKept: true });
  });

  it("that is broken changes nothing and says so", () => {
    closed();
    writeFileSync(restoreFile(), "{ broken");
    expect(ownerOf(start(), "anas")).toBe(CLOSED);
    expect(reported("owners.restore-unreadable")).toEqual({});
    expect(existsSync(restoreFile())).toBe(true);
  });
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("saves an entry again after a save failed", async () => {
  json("thread-starters.json", {});
  const starters = start();
  chmodSync(dir, 0o500);
  starters.set("new", ana);
  chmodSync(dir, 0o700);
  expect(saved().new).toBeUndefined();
  await expect.poll(() => saved().new, { timeout: 8_000 }).toBe(ana);
}, 10_000);
