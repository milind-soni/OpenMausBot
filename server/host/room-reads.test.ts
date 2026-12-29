import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, renameSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import type { WireGroup } from "../../shared/wire.ts";
import { writeFileAtomic } from "../atomic.ts";
import { BranchEnd, loadedRows, type PathMessage } from "../branch-end.ts";
import { personKey } from "../person-key.ts";
import { createPersonRooms, createRoomReads, newestSaid, roomUnreadFor, stillHeldUnread } from "./room-reads.ts";

vi.mock("../atomic.ts", async (original) => {
  const real = await original<typeof import("../atomic.ts")>();
  return { ...real, writeFileAtomic: vi.fn(real.writeFileAtomic) };
});

/** A conversation whose visible branch is `path`, oldest first, and whose messages were written in the order of `written`. */
const branch = (path: readonly PathMessage[], written: readonly PathMessage[] = path) => new BranchEnd(loadedRows({
  messages: written.map((message) => ({ ...message, parentId: path[path.indexOf(message) - 1]?.id ?? null })), activeLeafId: path.at(-1)?.id ?? null,
}));
const noRoom = { bots: [], groups: [], groupByThread: () => null, markGroupThreadUnread: () => null };
const path = [{ id: "m1", role: "user" }, { id: "m2", role: "bot" }, { id: "m3", role: "user" }];

it("is unread for a person only while a bot's line follows where they read up to", () => {
  expect(roomUnreadFor(branch(path), "m2", true)).toBe(false);
  expect(roomUnreadFor(branch(path), "m1", false)).toBe(true);
  expect(roomUnreadFor(branch(path), undefined, true), "never opened: the room's own mark").toBe(true);
});

it("has nothing unread for someone new in what was said before they joined", () => {
  const said = [{ id: "m1", role: "bot", at: 10 }, { id: "m2", role: "user", at: 20, sender: { id: "ben", name: "Ben" } }];
  const seen = (joinedAt: number, person?: string) => roomUnreadFor(branch(said), undefined, true, { joinedAt, person });
  expect([seen(21, "ada"), seen(15, "ada"), seen(15, "ben"), seen(15), seen(5)]).toEqual([false, true, false, false, true]);
  expect(roomUnreadFor(branch(said), undefined, false, { joinedAt: 5 }), "the room's own mark still decides").toBe(false);
});

it("counts only a bot's replies, not its tool or status lines", () => {
  const working = [{ id: "m1", role: "user", kind: "text" }, { id: "m2", role: "bot", kind: "activity" }, { id: "m3", role: "bot", kind: "screen" }];
  expect(roomUnreadFor(branch(working), "m1", true)).toBe(false);
  expect(roomUnreadFor(branch([...working, { id: "m4", role: "bot", kind: "text" }]), "m1", false)).toBe(true);
});

it("holds a conversation marked unread with it open until a reply follows the message newest then", () => {
  expect(stillHeldUnread(branch(path), "m3")).toBe(true);
  expect(stillHeldUnread(branch([...path, { id: "m4", role: "bot", kind: "activity" }]), "m3"), "a tool line is no reply").toBe(true);
  expect(stillHeldUnread(branch([...path, { id: "m4", role: "bot" }]), "m3")).toBe(false);
  expect(stillHeldUnread(branch(path), undefined), "never marked").toBe(false);
  expect(stillHeldUnread(branch(path), "edited away"), "its message left the path").toBe(false);
  expect(stillHeldUnread(branch([]), ""), "marked with no message yet").toBe(true);
  expect(stillHeldUnread(branch(path), ""), "a reply came after an empty conversation was marked").toBe(false);
});

it("reads a line no longer on the path as read up to the last message at or before it", () => {
  const timed = [{ id: "m1", role: "user", at: 1 }, { id: "m2", role: "bot", at: 2 }, { id: "m4", role: "bot", at: 4 }];
  expect(roomUnreadFor(branch(timed), "edited", true, { atOf: () => 3 }), "only the reply after it is unread").toBe(true);
  expect(roomUnreadFor(branch(timed), "edited", true, { atOf: () => 4 }), "a reply at the same moment is not after it").toBe(false);
  expect(roomUnreadFor(branch(timed), "edited", true, { atOf: () => 5 })).toBe(false);
  expect(roomUnreadFor(branch(timed), "gone", true, { atOf: () => undefined }), "a line gone from the room reads as read").toBe(false);
});

it("keeps each person's line apart and across a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "room-reads-"));
  const reads = createRoomReads(dir);
  reads.read("room", "p_ada", "m2");
  reads.read("room", "p_ada", "fork-reply", "fork");
  expect(reads.readUpTo("room", "p_ada")).toBe("m2");
  expect(reads.readUpTo("room", "p_ben")).toBeUndefined();
  expect(createRoomReads(dir).readUpTo("room", "p_ada")).toBe("m2");
  expect(createRoomReads(dir).readUpTo("room", "p_ada", "fork")).toBe("fork-reply");
  reads.forgetRoom("room");
  expect(createRoomReads(dir).readUpTo("room", "p_ada")).toBeUndefined();
  expect(createRoomReads(dir).readUpTo("room", "p_ada", "fork")).toBeUndefined();
});

it("forgets a person's lines in every room, and nobody else's", () => {
  const dir = mkdtempSync(join(tmpdir(), "room-reads-"));
  const reads = createRoomReads(dir);
  reads.read("a", "p_ada", "m1");
  reads.read("b", "p_ada", "m2");
  reads.read("b", "p_ben", "m3");
  reads.forgetPerson("p_ada");
  const reloaded = createRoomReads(dir);
  expect([reloaded.readUpTo("a", "p_ada"), reloaded.readUpTo("b", "p_ada"), reloaded.readUpTo("b", "p_ben")]).toEqual([undefined, undefined, "m3"]);
});

it("keeps a person's background fork unread after they read the room's main conversation", () => {
  const dir = mkdtempSync(join(tmpdir(), "room-fork-reads-"));
  const reads = createRoomReads(dir);
  const paths = new Map([
    ["main", [{ id: "main-user", role: "user" }, { id: "main-reply", role: "bot" }]],
    ["fork", [{ id: "fork-user", role: "user" }, { id: "fork-reply", role: "bot" }]],
  ]);
  const group = { id: "room", threadId: "main", unread: true, tasks: [
    { threadId: "main", unread: true }, { threadId: "fork", unread: true },
  ] } as WireGroup;
  const rooms = createPersonRooms({ reads, store: () => ({
    activePath: (threadId) => paths.get(threadId) ?? [], messagesFor: (threadId) => paths.get(threadId) ?? [], branchEnd: (threadId) => branch(paths.get(threadId) ?? []), botByThread: () => null, ...noRoom,
  }), newestMessageId: (threadId) => paths.get(threadId)?.at(-1)?.id,
  shared: () => false, wireBot: () => null, publicGroupState: () => group, broadcast: () => {},
  });
  reads.read("room", "ada", "main-reply", "main");
  expect(rooms.groupForPerson(group, "ada")).toMatchObject({ unread: true, tasks: [
    { threadId: "main", unread: false }, { threadId: "fork", unread: true },
  ] });
  reads.read("room", "ada", "fork-reply", "fork");
  expect(rooms.groupForPerson(group, "ada").unread).toBe(false);
  expect(rooms.groupForPerson(group, "ben").unread).toBe(true);
});

it("publishes a room mark and its read line only after they save together", () => {
  const dir = mkdtempSync(join(tmpdir(), "room-reads-"));
  const file = join(dir, "room-reads.json");
  const reads = createRoomReads(dir);
  const frames: unknown[] = [];
  const rooms = createPersonRooms({
    reads, store: () => ({ activePath: () => path, messagesFor: () => path, branchEnd: () => branch(path), botByThread: () => null, ...noRoom }),
    shared: () => false, wireBot: () => null, newestMessageId: () => "m3",
    publicGroupState: (room) => room as never, broadcast: (frame) => frames.push(frame),
  });
  const auth = { kind: "session", session: { id: "s1", email: "ada@acme.test" } } as never;
  const room = { id: "g", threadId: "t", tasks: [{ threadId: "t" }], unread: false } as never;
  const current = () => rooms.groupForAuth(auth, room);
  mkdirSync(file);
  expect(() => rooms.personMarkRoom!(auth, room, true)).toThrow();
  expect(current().unread).toBe(false);
  expect(frames).toHaveLength(0);
  rmdirSync(file);
  expect(rooms.personMarkRoom!(auth, room, true)?.unread).toBe(true);
  renameSync(file, join(dir, "saved"));
  mkdirSync(file);
  expect(() => rooms.personMarkRoom!(auth, room, false)).toThrow();
  expect(current().unread).toBe(true);
  expect(current().lastReadMessageId).toBeUndefined();
  expect(frames).toHaveLength(1);
});

it("reads a bot's shared chat per person, leaves a private chat's one mark alone, and marks unread before the newest reply", () => {
  const dir = mkdtempSync(join(tmpdir(), "room-reads-"));
  const thread = [{ id: "m1", role: "user" }, { id: "m2", role: "bot" }, { id: "m3", role: "user" }, { id: "m4", role: "bot" }];
  const frames: Array<{ person: string }> = [];
  const rooms = createPersonRooms({
    reads: createRoomReads(dir),
    store: () => ({ activePath: () => thread, messagesFor: () => thread, branchEnd: () => branch(thread), botByThread: () => ({ id: "scout" }), ...noRoom }),
    shared: (threadId) => threadId === "main",
    wireBot: (id) => ({ id }),
    newestMessageId: () => "m4",
    publicGroupState: (room) => room as never,
    broadcast: (_payload, options) => frames.push(options),
  });
  const ada = { kind: "session", session: { id: "s1", email: "ada@acme.test" } } as never;
  const adaKey = personKey({ id: "", email: "ada@acme.test" }), cleoKey = personKey({ id: "", email: "cleo@acme.test" });
  const main = { threadId: "main", unread: true, lastReadMessageId: "m2" };
  expect(rooms.taskForPerson(main, cleoKey), "never read: the chat's own mark, without anyone's read line").toEqual({ threadId: "main", unread: true });
  expect(rooms.personMarkThread!(ada, "main", false)).toBe(true);
  expect(rooms.taskForPerson(main, adaKey)).toEqual({ threadId: "main", unread: false, lastReadMessageId: "m4" });
  expect(rooms.taskForPerson(main, cleoKey).unread).toBe(true);
  expect(frames, "told to Ada's streams alone").toEqual([{ person: adaKey }]);
  expect(rooms.personMarkThread!(ada, "main", true)).toBe(true);
  expect(rooms.taskForPerson(main, adaKey)).toEqual({ threadId: "main", unread: true, lastReadMessageId: "m3", heldUnread: "m4" });
  expect(rooms.personHeldUnread!(ada, "main"), "held for Ada while nothing newer came").toBe(true);
  expect(rooms.taskForPerson(main, cleoKey), "Cleo's copy carries no mark of Ada's").not.toHaveProperty("heldUnread");
  thread.push({ id: "m5", role: "bot" });
  expect(rooms.personHeldUnread!(ada, "main"), "a newer reply ends it").toBe(false);
  expect(rooms.taskForPerson(main, adaKey)).not.toHaveProperty("heldUnread");
  thread.pop();
  expect(rooms.personMarkThread!(ada, "main", false)).toBe(true);
  expect(rooms.personHeldUnread!(ada, "main"), "reading it ends it").toBe(false);
  expect(rooms.personHeldUnread!(ada, "mine"), "a private chat keeps the conversation's own mark").toBeNull();
  const own = { threadId: "mine", unread: true, lastReadMessageId: "m2" };
  expect(rooms.personMarkThread!(ada, "mine", false), "a private chat keeps its one mark").toBe(false);
  expect(rooms.taskForPerson(own, adaKey)).toBe(own);
});

it("reads a list of a bot's conversations for one person with one save and one frame, and leaves the private chats to the caller", () => {
  const dir = mkdtempSync(join(tmpdir(), "room-reads-"));
  const file = join(dir, "room-reads.json");
  const thread = [{ id: "m1", role: "user" }, { id: "m2", role: "bot" }];
  const frames: Array<{ person: string }> = [];
  const rooms = createPersonRooms({
    reads: createRoomReads(dir),
    store: () => ({ activePath: () => thread, messagesFor: () => thread, branchEnd: () => branch(thread), botByThread: () => ({ id: "scout" }), ...noRoom }),
    shared: (threadId) => threadId !== "mine",
    wireBot: (id) => ({ id }),
    newestMessageId: () => thread.at(-1)!.id,
    publicGroupState: (room) => room as never,
    broadcast: (_payload, options) => frames.push(options),
  });
  const session = (email: string) => ({ kind: "session", session: { id: "s1", email } }) as never;
  const ada = session("ada@acme.test"), adaKey = personKey({ id: "", email: "ada@acme.test" }), cleoKey = personKey({ id: "", email: "cleo@acme.test" });
  const unread = (person: string) => ["a", "b", "c"].map((threadId) => rooms.taskForPerson({ threadId, unread: true }, person).unread);
  rooms.personMarkThread!(ada, "b", true);
  rooms.personMarkThread!(session("cleo@acme.test"), "c", true);
  const saves = vi.mocked(writeFileAtomic);
  saves.mockClear();
  frames.length = 0;
  expect(rooms.personReadThreads(ada, ["a", "mine", "b", "c"])).toEqual(["mine"]);
  expect(saves, "one save").toHaveBeenCalledTimes(1);
  expect(frames, "one frame, to Ada alone").toEqual([{ person: adaKey }]);
  expect(unread(adaKey)).toEqual([false, false, false]);
  expect(rooms.personHeldUnread!(ada, "b")).toBe(false);
  expect(unread(cleoKey)).toEqual([true, true, true]);
  expect(createRoomReads(dir).readUpTo("thread:c", adaKey), "saved").toBe("m2");
  expect(rooms.personReadThreads(ada, ["mine"])).toEqual(["mine"]);
  expect(frames).toHaveLength(1);

  renameSync(file, join(dir, "saved"));
  mkdirSync(file);
  thread.push({ id: "m3", role: "bot" });
  saves.mockClear();
  expect(rooms.personReadThreads(ada, ["a", "mine"]), "a save that fails never leaves a shared one to the mark everyone reads").toEqual(["mine"]);
  expect(saves.mock.results.map((result) => result.type), "it was tried, and failed").toEqual(["throw"]);
});

it("forgets a person's other marks of their own with their read lines", () => {
  const forgotten: string[] = [];
  const reads = createRoomReads(mkdtempSync(join(tmpdir(), "room-reads-")), (person) => forgotten.push(person));
  reads.forgetPerson("p_ada");
  expect(forgotten, "even with no read line of theirs").toEqual(["p_ada"]);
});

it("shows a person's mark on a shared chat with no reply before its newest one as unread, until a reply follows", () => {
  const dir = mkdtempSync(join(tmpdir(), "room-reads-"));
  const thread: Array<{ id: string; role: string }> = [];
  const rooms = createPersonRooms({
    reads: createRoomReads(dir),
    store: () => ({ activePath: () => thread, messagesFor: () => thread, branchEnd: () => branch(thread), botByThread: () => ({ id: "scout" }), ...noRoom }),
    shared: (threadId) => threadId === "main",
    wireBot: (id) => ({ id }),
    newestMessageId: () => thread.at(-1)?.id,
    publicGroupState: (room) => room as never,
    broadcast: () => {},
  });
  const ada = { kind: "session", session: { id: "s1", email: "ada@acme.test" } } as never;
  const adaKey = personKey({ id: "", email: "ada@acme.test" }), cleoKey = personKey({ id: "", email: "cleo@acme.test" });
  const main = { threadId: "main", unread: false };
  rooms.personMarkThread!(ada, "main", true);
  expect(rooms.taskForPerson(main, adaKey), "an empty chat").toEqual({ threadId: "main", unread: true, heldUnread: "" });
  expect(rooms.taskForPerson(main, cleoKey).unread, "nobody else's").toBe(false);
  thread.push({ id: "m1", role: "bot" });
  expect(rooms.taskForPerson(main, adaKey), "its first reply ends the mark, and with nothing read yet the chat's own mark shows")
    .toEqual({ threadId: "main", unread: false });
  rooms.personMarkThread!(ada, "main", true);
  expect(rooms.taskForPerson(main, adaKey), "marked with only that first reply in it").toEqual({ threadId: "main", unread: true, heldUnread: "m1" });
});

type Line = { id: string; role: string; kind?: string; at: number };
/** A shared chat whose path order (`path`) and write order (`written`) can differ, as an inserted reply makes them. */
function sharedChat(path: Line[], written: Line[] = [...path]) {
  const rooms = createPersonRooms({
    reads: createRoomReads(mkdtempSync(join(tmpdir(), "room-reads-"))),
    store: () => ({ activePath: () => path, messagesFor: () => written, branchEnd: () => branch(path, written), botByThread: () => ({ id: "scout" }), ...noRoom }),
    shared: (threadId) => threadId === "main",
    wireBot: (id) => ({ id }),
    newestMessageId: () => path.at(-1)?.id,
    publicGroupState: (room) => room as never,
    broadcast: () => {},
  });
  const insert = (index: number, line: Line) => { path.splice(index, 0, line); written.push(line); };
  return { rooms, insert };
}
const session = (email: string) => ({ kind: "session", session: { id: email, email } }) as never;

it("ends each person's mark on a shared chat when a reply is inserted before the message they marked, keeping their lines apart", () => {
  const { rooms, insert } = sharedChat([{ id: "m1", role: "user", at: 1 }, { id: "m2", role: "bot", at: 2 }, { id: "m3", role: "user", at: 3 }, { id: "m4", role: "bot", at: 4 }]);
  const ada = session("ada@acme.test"), ben = session("ben@acme.test"), cleo = session("cleo@acme.test");
  const key = (email: string) => personKey({ id: "", email });
  const main = { threadId: "main", unread: false };
  rooms.personMarkThread!(ada, "main", true);
  rooms.personMarkThread!(ben, "main", true);
  rooms.personMarkThread!(cleo, "main", false);
  insert(2, { id: "late", role: "bot", at: 5 });
  expect(rooms.personHeldUnread!(ada, "main"), "a reply written after the mark, placed before the marked message").toBe(false);
  expect(rooms.personHeldUnread!(ben, "main")).toBe(false);
  expect(rooms.taskForPerson(main, key("ada@acme.test")), "still unread, read up to where Ada was")
    .toEqual({ threadId: "main", unread: true, lastReadMessageId: "m3" });
  expect(rooms.taskForPerson(main, key("cleo@acme.test")), "Cleo's line is her own").toEqual({ threadId: "main", unread: false, lastReadMessageId: "m4" });
  rooms.personMarkThread!(ada, "main", true);
  expect(rooms.personHeldUnread!(ada, "main"), "marking again right after it holds").toBe(true);
  expect(rooms.personHeldUnread!(ben, "main"), "without bringing back Ben's").toBe(false);
  insert(3, { id: "trail", role: "bot", kind: "activity", at: 6 });
  expect(rooms.personHeldUnread!(ada, "main"), "an inserted working line is no reply").toBe(true);
});

it("ends a mark on a shared chat by when a reply was written, not by its clock", () => {
  const ada = session("ada@acme.test");
  const sameTime = sharedChat([{ id: "a", role: "bot", at: 10 }, { id: "b", role: "bot", at: 20 }]);
  sameTime.rooms.personMarkThread!(ada, "main", true);
  sameTime.insert(1, { id: "c", role: "bot", at: 20 });
  expect(sameTime.rooms.personHeldUnread!(ada, "main"), "inserted mid-history in the marked message's millisecond").toBe(false);
  const clockBack = sharedChat([{ id: "a", role: "bot", at: 10 }, { id: "b", role: "bot", at: 20 }]);
  clockBack.rooms.personMarkThread!(ada, "main", true);
  clockBack.insert(2, { id: "c", role: "bot", at: -80 });
  expect(clockBack.rooms.personHeldUnread!(ada, "main"), "added at the end after the clock went back").toBe(false);
  const untimed = sharedChat([{ id: "a", role: "bot", at: 10 }, { id: "b", role: "user", at: 20 }]);
  untimed.rooms.personMarkThread!(ada, "main", true);
  untimed.insert(0, { id: "old", role: "bot", at: 0 });
  expect(untimed.rooms.personHeldUnread!(ada, "main"), "any reply written after the mark, even one dated long before").toBe(false);
});

it("counts a colleague's words as news to everybody but their writer", () => {
  const dir = mkdtempSync(join(tmpdir(), "room-reads-"));
  const lines = [{ id: "m1", role: "user", kind: "text", text: "Dates are fixed", sender: { id: "ada", name: "Ada" }, at: 1 }];
  const room = { id: "room", threadId: "t", unread: false, tasks: [{ threadId: "t", unread: false }] } as unknown as WireGroup;
  const reads = createRoomReads(dir);
  const rooms = createPersonRooms({
    reads, shared: () => false, wireBot: () => null, newestMessageId: () => lines.at(-1)?.id, publicGroupState: () => room, broadcast: () => {},
    store: () => ({ activePath: () => lines, messagesFor: () => lines, branchEnd: () => branch(lines), bots: [], groups: [], botByThread: () => null, groupByThread: () => ({ id: "room" }),
      markGroupThreadUnread: () => { room.tasks![0]!.unread = true; } }),
  });
  const unread = (person: string) => rooms.groupForPerson(room, person).unread;
  const wrote = (line: (typeof lines)[number]) => rooms.personWrote({ type: "message", threadId: "t", message: line });
  wrote(lines[0]!);
  expect([unread("ada"), unread("bob")]).toEqual([false, true]);
  reads.read("room", "bob", "m1", "t");
  lines.push({ id: "m2", role: "user", kind: "text", text: "Good", sender: { id: "bob", name: "Bob" }, at: 2 });
  wrote(lines[1]!);
  expect([unread("ada"), unread("bob")]).toEqual([true, false]);
  expect(rooms.groupForPerson(room, "bob").said).toEqual({ text: "Good", at: 2, id: "bob", name: "Bob" });
});

it("finds the newest thing said in any of a room's conversations, past what the server and a tool wrote", () => {
  const from = { botId: "scout", name: "Scout", color: "blue" };
  expect(newestSaid([
    [{ id: "a", role: "user", kind: "text", text: "Older", at: 1, sender: { id: "ada", name: "Ada" } }],
    [{ id: "b", role: "bot", kind: "text", text: "Here it is", at: 3, from },
      { id: "c", role: "user", kind: "text", text: "[brief] Give a clear result", at: 4, sender: { name: "Handoff" } },
      { id: "d", role: "bot", kind: "activity", at: 5, from },
      { id: "e", role: "bot", kind: "text", text: "thinking", turnId: "t1", at: 6, from }],
  ].map((path) => branch(path)))).toEqual({ text: "Here it is", at: 3, botId: "scout", name: "Scout" });
  expect(newestSaid([branch([])])).toBeNull();
});

it.each(["room", "bot"])("keeps the previous %s read state when an archive read cannot save", (kind) => {
  const dir = mkdtempSync(join(tmpdir(), "archive-reads-"));
  const file = join(dir, "room-reads.json");
  const reads = createRoomReads(dir);
  const frames: unknown[] = [];
  const rooms = createPersonRooms({
    reads, store: () => ({ activePath: () => path, messagesFor: () => path, branchEnd: () => branch(path), botByThread: () => null, ...noRoom }),
    shared: () => true, wireBot: () => null, newestMessageId: () => "m3",
    publicGroupState: (room) => room as never, broadcast: (frame) => frames.push(frame),
  });
  const session = { id: "s1", email: "reader@example.test" } as never;
  const auth = { kind: "session", session, via: "bearer", scopes: [] } as const;
  const person = personKey(session);
  const room = { id: "g", threadId: "t", tasks: [{ threadId: "t" }], unread: true } as never;
  const mark = () => kind === "room" ? rooms.personMarkRoom!(auth, room, false, "t", "archive")
    : rooms.personMarkThread!(auth, "t", false, "archive");
  const cursor = (source: typeof reads) => kind === "room" ? source.readUpTo("g", person, "t") : source.readUpTo("thread:t", person);
  if (kind === "bot") {
    reads.read("held:t", person, "m2");
    renameSync(file, join(dir, "saved"));
  }
  mkdirSync(file);
  expect(mark).toThrow();
  expect(cursor(reads)).toBeUndefined();
  if (kind === "bot") expect(reads.readUpTo("held:t", person)).toBe("m2");
  expect(frames).toHaveLength(0);
  rmdirSync(file);
  mark();
  const restarted = createRoomReads(dir);
  expect(cursor(restarted)).toBe("m3");
  expect(restarted.readUpTo("held:t", person)).toBeUndefined();
});

it.each(["room", "bot", "dm"])("distinguishes repeated manual unread on the same %s message after restart", (kind) => {
  const dir = mkdtempSync(join(tmpdir(), "archive-reads-"));
  const reads = createRoomReads(dir);
  const rooms = createPersonRooms({
    reads, store: () => ({ activePath: () => path, messagesFor: () => path, branchEnd: () => branch(path), botByThread: () => null, ...noRoom }),
    shared: () => true, wireBot: () => null, newestMessageId: () => "m3",
    publicGroupState: (room) => room as never, broadcast: () => {},
  });
  const session = { id: "s1", email: "reader@example.test" } as never;
  const auth = { kind: "session", session, via: "bearer", scopes: [] } as const;
  const room = { id: "g", dm: kind === "dm", threadId: "t", tasks: [{ threadId: "t" }], unread: true } as never;
  const mark = () => kind === "bot" ? rooms.personMarkThread!(auth, "t", true) : rooms.personMarkRoom!(auth, room, true);
  const revision = () => createRoomReads(dir).unreadRevision(kind === "bot" ? undefined : "g", personKey(session), "t");
  mark();
  const first = revision();
  expect(first).toBeTruthy();
  mark();
  expect(revision()).not.toBe(first);
});

it.each(["{", '{"version":2,"reads":{}}'])("preserves an unreadable cursor file during archive replay: %s", (contents) => {
  const dir = mkdtempSync(join(tmpdir(), "archive-reads-"));
  const file = join(dir, "room-reads.json");
  writeFileSync(file, contents);
  const reads = createRoomReads(dir);
  expect(() => reads.markRead("g", "ada", "t", "m3")).toThrow();
  expect(readFileSync(file, "utf8")).toBe(contents);
});

it("invalidates pending reads when an older writer updates a hold without advancing its revision", () => {
  const dir = mkdtempSync(join(tmpdir(), "archive-reads-"));
  const file = join(dir, "room-reads.json");
  const reads = createRoomReads(dir);
  reads.markUnread("g", "ada", "t", "m1");
  const revision = reads.unreadRevision("g", "ada", "t");
  reads.read("g", "bob", "m2", "t");
  expect(createRoomReads(dir).unreadRevision("g", "ada", "t")).toBe(revision);
  const legacy = JSON.parse(readFileSync(file, "utf8"));
  legacy.reads["g/held:t"].ada = "m3";
  writeFileSync(file, JSON.stringify({ version: 1, reads: legacy.reads }));
  expect(createRoomReads(dir).unreadRevision("g", "ada", "t")).not.toBe(revision);
});
