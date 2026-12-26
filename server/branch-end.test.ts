import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { BranchEnd } from "./branch-end.ts";
import { DATA_DIR } from "./config.ts";
import { createPersonRooms, createRoomReads, threadReadKey } from "./host/room-reads.ts";
import { closeMessageDb } from "./message-db.ts";
import { personKey } from "./person-key.ts";
import type { RequestAuth } from "./request-auth.ts";
import { Store, type Message } from "./store.ts";
import { ThreadCache } from "./thread-cache.ts";

const session = { id: "s-ada", email: "ada@acme.test" }, ada = personKey(session), auth = { kind: "session", session } as unknown as RequestAuth;
const everything = { bot: () => true, group: () => true, thread: () => true };
const HOUR = 3_600_000;
/** Lines that are nothing to read: a question of the person's own and the work on it. */
const TRAIL: Partial<Message>[] = [{ role: "user", kind: "text", text: "And now?" }, { role: "bot", kind: "activity" }, { role: "bot", kind: "activity" }];

beforeEach(() => { closeMessageDb(); rmSync(DATA_DIR, { recursive: true, force: true }); });
afterEach(() => { vi.restoreAllMocks(); });

/** Ada's view of a bot's shared conversation of `length` messages from an hour ago, a question and a reply in turn, the
 * last a reply, and of `later` from now on; none of it loaded. */
function chat(length: number, later: Partial<Message>[] = []) {
  const saved = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const bot = saved.createBot({ name: "Atlas" }, { seedMessages: false }), start = Date.now() - HOUR;
  const { threadId } = bot;
  const said = Array.from({ length }, (_, index) => ({ at: start + index, kind: "text", text: `Line ${index}`, role: (length - index) % 2 ? "bot" : "user" }));
  const lines = [...said, ...later.map((line) => ({ at: start + HOUR, ...line }))].map((line, index) => ({ id: `m${index}`, parentId: index ? `m${index - 1}` : null, ...line }) as Message);
  saved.importTranscript(threadId, lines, lines.at(-1)!.id);
  saved.patchTask(bot.id, threadId, { unread: true });
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" })), reads = createRoomReads(DATA_DIR);
  const joined: { at?: number } = {};
  const rooms = createPersonRooms({ reads, store: () => store, shared: () => true, joinedAt: () => joined.at, wireBot: () => null, broadcast: () => {}, newestMessageId: () => undefined, publicGroupState: (room) => room as never });
  const parse = vi.spyOn(JSON, "parse"), load = vi.spyOn(ThreadCache.prototype, "load");
  return {
    store, threadId, rooms, load, joined,
    readTo: (index: number) => reads.read(threadReadKey(threadId), ada, `m${index}`),
    markedAt: (index: number) => reads.read(`held:${threadId}`, ada, `m${index}`),
    unread: () => rooms.taskForPerson(store.taskByThread(bot.id, threadId)!, ada).unread,
    /** The messages read from messages.db since. */
    read: () => { const rows = parse.mock.calls.filter(([text]) => typeof text === "string" && text.includes('"parentId"')).length; parse.mockClear(); return rows; },
  };
}

it("reads no message of a conversation said before the person joined, or read to its end or to a line that is gone", () => {
  const { joined, readTo, unread, read, load } = chat(500);
  joined.at = Date.now();
  read();
  expect(unread()).toBe(false);
  for (const line of [499, 1_000]) {
    readTo(line);
    expect(unread()).toBe(false);
  }
  expect(read()).toBe(0);
  expect(load).not.toHaveBeenCalled();
});

it("reads back only to the first reply the person has not seen, and not again until the conversation changes", () => {
  const { store, threadId, readTo, unread, read, load } = chat(500);
  readTo(10);
  read();
  expect(unread()).toBe(true);
  expect(read()).toBe(1);
  readTo(498);
  expect(unread()).toBe(true);
  expect(unread()).toBe(true);
  expect(read()).toBe(0);
  expect(load).not.toHaveBeenCalled();

  const asked = store.appendMessage(threadId, { role: "user", kind: "text", text: "And now?" });
  expect(unread(), "the reply before it").toBe(true);
  store.patchMessage(threadId, asked.id, { parentId: "m498" });
  expect(unread(), "the reply is off the branch").toBe(false);
});

it("asks what it needs to know of the whole conversation once, however many read it", () => {
  const rows = { leaf: null, row: () => undefined, find: vi.fn((id: string) => id === "m1" ? { at: 5, written: 5 } : undefined), since: vi.fn((at: number) => at + 1), writtenAfter: vi.fn((written: number) => written + 2) };
  const end = new BranchEnd(rows), empty = end.bytes;
  const ask = () => [end.find("m1"), end.find("m2"), end.since(5), end.writtenAfter(5), end.since(6)];
  expect([ask(), ask()]).toEqual(Array(2).fill([{ at: 5, written: 5 }, undefined, 6, 7, 7]));
  expect([rows.find.mock.calls, rows.since.mock.calls, rows.writtenAfter.mock.calls]).toEqual([[["m1"], ["m2"]], [[5], [6]], [[5]]]);
  expect(end.bytes).toBeGreaterThan(empty);
});

it("reads one message of a conversation marked unread with nothing written since", () => {
  const { readTo, markedAt, unread, read } = chat(500);
  readTo(499);
  markedAt(499);
  read();
  expect(unread()).toBe(true);
  expect(read()).toBe(1);
});

it("goes back no further than what was written since the person joined", () => {
  const { joined, unread, read } = chat(500, TRAIL);
  joined.at = Date.now() - HOUR / 2;
  read();
  expect(unread()).toBe(false);
  expect(read()).toBe(3);
});

it("goes back no further than the message a mark by hand holds from", () => {
  const { readTo, markedAt, unread, read } = chat(500, TRAIL);
  readTo(498);
  markedAt(499);
  read();
  expect(unread()).toBe(true);
  expect(read()).toBe(4);
});

it("reads nothing ahead of what the person does not see", () => {
  const { store, rooms, readTo, read } = chat(500);
  const room = store.createGroup("Launch", store.bots.map((bot) => bot.id));
  store.appendMessage(room.threadId, { role: "bot", kind: "text", text: "Launched" });
  closeMessageDb();
  readTo(10);
  read();
  const judged = (sees: Partial<typeof everything>) => [...rooms.marksOf!(auth, { ...everything, ...sees })].length;
  expect([judged({ bot: () => false, group: () => false }), judged({ thread: () => false, group: () => false }), read()]).toEqual([0, 0, 0]);
  expect([judged({ group: () => false }), read()]).toEqual([1, 1]);
  expect([...rooms.marksOf!({ kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth, everything)], "the server's own person").toEqual([]);
});

it("goes through a long conversation a share at a time ahead of a list, and answers from memory then", () => {
  const { store, threadId, unread, read, rooms } = chat(201);
  // A line off the branch with nothing newer after it: whether it is on it only its first message can say.
  store.importTranscript(threadId, [{ id: "elsewhere", at: Date.now(), parentId: "m0", role: "bot", kind: "text", text: "Another answer" } as Message], "m200", []);
  rooms.reads!.read(threadReadKey(threadId), ada, "elsewhere");
  read();
  const shares: number[] = [];
  for (const _judged of rooms.marksOf!(auth, everything)) shares.push(read());
  expect(shares).toEqual([50, 50, 50, 50, 1]);
  expect(unread()).toBe(false);
  expect(read()).toBe(0);
});
