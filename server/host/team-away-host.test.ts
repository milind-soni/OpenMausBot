import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Notification } from "../../shared/notification.ts";
import { BranchEnd, loadedRows, type PathMessage } from "../branch-end.ts";
import type { CloudHomeConfig } from "../cloud-home.ts";
import { personKey } from "../person-key.ts";
import type { GroupRecord } from "../store.ts";
import { createPersonRooms, createRoomReads } from "./room-reads.ts";
import { AWAY_WINDOW_MS, type AwayRequest } from "./team-away.ts";
import { createTeamAwayHost } from "./team-away-host.ts";

const MAYA = "maya@acme.test", maya = personKey({ id: "", email: MAYA });
const signedIn = { kind: "session", session: { id: "s1", email: MAYA } } as never;
const LAUNCH = { id: "launch", name: "Q3 launch", threadId: "launch-main", unread: true, tasks: [{ threadId: "launch-main" }, { threadId: "launch-budget" }] };
const bySam = { id: "p_samsamsamsamsamsamsams", name: "Sam" }, byMaya = { id: maya, name: "Maya" };
const conversations: Record<string, readonly PathMessage[]> = {
  "launch-main": [{ id: "main-ask", role: "user", at: 10, sender: byMaya }, { id: "main-reply", role: "bot", kind: "text", at: 20 }],
  "launch-budget": [{ id: "budget-hello", role: "user", at: 11, sender: bySam }, { id: "budget-ask", role: "user", at: 12, sender: byMaya }, { id: "budget-reply", role: "bot", kind: "text", at: 21 }],
  "scout-main": [{ id: "scout-ask", role: "user", at: 13, sender: byMaya }, { id: "scout-reply", role: "bot", kind: "text", at: 22 }],
};
/** Replies another answer to the same question took the place of: no longer on their conversation's branch. */
const replaced: Record<string, readonly PathMessage[]> = {
  "launch-main": [{ id: "main-earlier", role: "bot", kind: "text", at: 15, parentId: "main-ask" }],
};

let dataDir: string;
let emails: AwayRequest["notices"];

/** The away emails of a team whose people read group chats and bots' shared chats through the marks the lists show. */
function world() {
  const branchEnd = (threadId: string) => {
    const path = conversations[threadId] ?? [];
    return new BranchEnd(loadedRows({ messages: [...replaced[threadId] ?? [], ...path.map((message, index) => ({ ...message, parentId: path[index - 1]?.id ?? null }))], activeLeafId: path.at(-1)?.id ?? null }));
  };
  const store = {
    bots: [], groups: [], branchEnd,
    activePath: (threadId: string) => conversations[threadId] ?? [], messagesFor: (threadId: string) => conversations[threadId] ?? [],
    bot: (id: string) => ({ id, name: "Scout" }), botByThread: () => ({ id: "scout" }),
    groupByThread: (threadId: string) => (LAUNCH.tasks.some((task) => task.threadId === threadId) ? LAUNCH : undefined),
    markGroupThreadUnread: () => null,
  };
  const rooms = createPersonRooms({
    reads: createRoomReads(dataDir), store: () => store as never, shared: () => true, wireBot: (id) => ({ id }),
    newestMessageId: (threadId) => conversations[threadId]?.at(-1)?.id, publicGroupState: (room) => room as never, broadcast: () => {},
  });
  const away = createTeamAwayHost({
    cloudHome: { role: "team", team: { id: "acme", name: "Acme" }, machineId: "cm-acme", adminOrigin: "https://admin.example.test", bootstrapSecret: "s".repeat(43) } as CloudHomeConfig,
    dataDir, here: () => false, people: () => [{ email: MAYA }], joinedAt: () => 1, language: () => undefined,
    audienceOf: (threadId) => (store.groupByThread(threadId) ? "room:launch" : "team"), store: store as never, unseen: () => [],
    readUpTo: (key, person) => rooms.reads!.readUpTo(key, person), session: () => null,
  });
  const finished = (threadId: string, groupId?: string) => {
    const done = { kind: "done", botId: "scout", botName: "Scout", threadId, ...(groupId ? { groupId } : {}), title: "Scout", body: "Done." } as Notification;
    away.notified(done, done);
  };
  const reads = (threadId: string) => rooms.personMarkRoom!(signedIn, LAUNCH as unknown as GroupRecord, false, threadId);
  return { finished, reads, rooms };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "omb-team-away-host-"));
  emails = [];
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const { notices } = JSON.parse(String(init.body)) as AwayRequest;
    emails.push(...notices);
    return Response.json({ v: 1, results: notices.map(({ id }) => ({ id, state: "sent" })) });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rmSync(dataDir, { recursive: true, force: true });
});

it("sends no email for a group chat its person has read since the bot finished", async () => {
  const { finished, reads } = world();
  finished("launch-main", LAUNCH.id);
  reads("launch-main");
  await vi.advanceTimersByTimeAsync(AWAY_WINDOW_MS);
  expect(emails).toEqual([]);
});

it("still sends one for a group chat not read since, and for another conversation of a group than the one read", async () => {
  const { finished, reads } = world();
  finished("launch-main", LAUNCH.id);
  finished("launch-budget", LAUNCH.id);
  reads("launch-main");
  await vi.advanceTimersByTimeAsync(AWAY_WINDOW_MS);
  expect(emails.map(({ to, items }) => [to, items.map(({ kind, who, place }) => [kind, who, place])])).toEqual([[MAYA, [["finished", "Scout", "Q3 launch"]]]]);
});

it("sends one when the reply its person read was replaced by a later one, as the group chat shows it unread again", async () => {
  const { finished, rooms } = world();
  rooms.reads!.read(LAUNCH.id, maya, "main-earlier", "launch-main");
  finished("launch-main", LAUNCH.id);
  await vi.advanceTimersByTimeAsync(AWAY_WINDOW_MS);
  expect(emails.map(({ items }) => items.map(({ kind }) => kind))).toEqual([["finished"]]);
});

it("sends none for a bot's shared chat read since, and one for a shared chat not read", async () => {
  const read = world();
  read.finished("scout-main");
  read.rooms.personMarkThread!(signedIn, "scout-main", false);
  await vi.advanceTimersByTimeAsync(AWAY_WINDOW_MS);
  expect(emails).toEqual([]);
  read.rooms.reads!.forgetPerson(maya);
  world().finished("scout-main");
  await vi.advanceTimersByTimeAsync(AWAY_WINDOW_MS);
  expect(emails).toHaveLength(1);
});
