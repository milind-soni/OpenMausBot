import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { overtakenQuestions, restingOnPerson } from "../shared/person-wait.ts";
import type { OptionCardData } from "../shared/wire.ts";
import { DATA_DIR } from "./config.ts";
import { createPersonWaits, restingRoutineAsk } from "./host/person-waits.ts";
import { createPlaceInbox } from "./host/place-inbox.ts";
import * as mdb from "./message-db.ts";
import { cardRowsSince, openCardPath, SIGN_IN_ROWS_SQL, signInCardsSince } from "./open-card-path.ts";
import type { RequestAuth } from "./request-auth.ts";
import { Store, type Message } from "./store.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { THREAD_IDLE_MS, ThreadCache } from "./thread-cache.ts";
import { needsYouNow, type TodayViewer } from "./today.ts";

const open = () => new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
const question = (requestId: string): OptionCardData => ({ title: "Which list?", subtitle: "", options: ["A", "B"], requestType: "question", requestId });
const ADMIN: TodayViewer = { admin: true, thread: () => true, routine: () => true };

/** The rows of messages.db JSON.parse was given since. */
function countRows() {
  const parse = vi.spyOn(JSON, "parse");
  return () => parse.mock.calls.filter(([text]) => typeof text === "string" && text.includes('"parentId"')).length;
}

beforeEach(() => { mdb.closeMessageDb(); rmSync(DATA_DIR, { recursive: true, force: true }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); mdb.closeMessageDb(); });

/** `length` messages with a question `fromEnd` rows before the last, in a new bot's thread. */
function chat(store: Store, length: number, fromEnd: number, line: (index: number) => Partial<Message> = () => ({})) {
  const bot = store.createBot({ name: "Atlas" }, { seedMessages: false });
  const threadId = store.createTask(bot.id, "Work", false)!.threadId;
  const start = Date.now() - 60_000;
  const rows = Array.from({ length }, (_, index): Message => ({
    id: `${threadId}-${index}`, at: start + index, parentId: index ? `${threadId}-${index - 1}` : null, role: "bot", text: `Line ${index}`,
    ...(index === length - 1 - fromEnd ? { kind: "options", card: question(`q-${threadId}`) } : { kind: "text" }), ...line(index),
  }));
  store.importTranscript(threadId, rows, rows.at(-1)!.id);
  return { bot, threadId, rows, cardId: rows[length - 1 - fromEnd]!.id };
}

function surfaces(store: Store) {
  const personWaits = createPersonWaits({ store, notify: () => {}, cardsSince: cardRowsSince });
  const inbox = createPlaceInbox({
    dataDir: DATA_DIR, store, openCards: mdb.openCardRows, live: () => false, viewer: () => ({ kind: "owner" }), sees: () => true, mayAnswer: () => true,
    guestOf: () => null, guestName: () => undefined, handedBy: () => null, send: () => {}, waiting: () => personWaits.waiting(),
  });
  return {
    personWaits,
    listed: () => inbox.view({} as RequestAuth).rows.map((row) => row.id),
    needed: () => needsYouNow({ bots: store.bots, groups: store.groups, routines: null, engines: [], parked: [], activePathBackTo: (threadId, ids) => store.activePathBackTo(threadId, ids) }, ADMIN).map((item) => item.id),
  };
}

describe("reading a conversation back to its open cards", () => {
  it("judges a recent card at start, in the inbox and on Today from the newest rows, once", () => {
    const { cardId } = chat(open(), 1_000, 5);
    const store = open();
    const wholeReads = vi.spyOn(ThreadCache.prototype, "load");
    const parsed = countRows();
    const { personWaits, listed, needed } = surfaces(store);
    personWaits.boot();
    expect(personWaits.waiting().map((wait) => wait.messageId)).toEqual([cardId]);
    expect(listed()).toEqual([cardId]);
    expect(needed()).toEqual([cardId]);
    expect(wholeReads).not.toHaveBeenCalled();
    const first = parsed();
    expect(first).toBeLessThan(50);
    listed();
    needed();
    expect(parsed()).toBe(first);
  });

  it("reads no conversation at start whose cards are all settled", () => {
    chat(open(), 300, 5, (index) => index === 294 ? { kind: "secret", card: undefined, secret: { label: "Key", provided: true } as Message["secret"] } : {});
    const store = open();
    const { personWaits } = surfaces(store);
    const paths = vi.spyOn(store, "activePath");
    const parsed = countRows();
    personWaits.boot();
    expect(personWaits.waiting()).toEqual([]);
    expect(paths).not.toHaveBeenCalled();
    expect(parsed()).toBe(1);
  });

  it("does not read an old question's conversation again until it changes, however long nobody opened it", () => {
    const { threadId, cardId } = chat(open(), 600, 590, (index) => index === 300 ? { role: "user" } : {});
    const store = open();
    const { listed } = surfaces(store);
    expect(listed()).toEqual([]);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60 * 60_000);
    const parsed = countRows();
    expect(listed()).toEqual([]);
    expect(parsed()).toBe(0);
    store.setActiveLeaf(threadId, store.branchMessage(threadId, `${threadId}-299`, "Another way")!.id);
    expect(listed()).toEqual([]);
    store.patchMessage(threadId, store.activeLeaf(threadId)!, { peerAsk: { botId: "b", name: "B" } });
    expect(listed()).toEqual([cardId]);
    clock.mockRestore();
  });

  it("sees messages another place merged into a conversation it had kept", () => {
    const { threadId, rows, cardId } = chat(open(), 400, 5);
    const store = open();
    const { listed } = surfaces(store);
    expect(listed()).toEqual([cardId]);
    const said: Message = { id: "merged", at: Date.now(), parentId: rows.at(-1)!.id, role: "user", kind: "text", text: "List A" };
    store.importTranscript(threadId, [said], said.id, []);
    expect(listed()).toEqual([]);
  });

  it("keeps no more than its share of the transcripts' memory, and gives room up only when it is idle", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const cache = new ThreadCache(() => new Set(), 160_000);
    const path = (id: string) => ({ whole: true, rows: [{ id, at: 1, role: "user" as const, kind: "text" as const, text: "x" }], bytes: 4_000 });
    for (const id of ["a", "b"]) expect(cache.keepPath(id, path(id))).toBe(true);
    expect(cache.keepPath("c", path("c"))).toBe(false);
    expect(cache.keepPath("b", path("b")), "its own room counts as free").toBe(true);
    vi.setSystemTime(Date.now() + THREAD_IDLE_MS);
    expect(cache.keptPath("a")).toBeDefined();
    expect(cache.keepPath("c", path("c"))).toBe(true);
    expect(["a", "b", "c"].filter((id) => cache.keptPath(id))).toEqual(["a", "c"]);
  });

  it("gives up on a branch too large to keep within a page and keeps the whole conversation loaded instead", () => {
    const { threadId, cardId } = chat(open(), 3_000, 2_900);
    const { threadId: small, cardId: smallCard } = chat(open(), 60, 5);
    const store = open();
    const loads = vi.spyOn(ThreadCache.prototype, "load");
    vi.spyOn(ThreadCache.prototype, "roomForPath").mockReturnValue(5_000);
    store.activePathBackTo(small, [smallCard]);
    const parsed = countRows();
    expect(store.activePathBackTo(threadId, [cardId]).at(-1)!.id).toBe(`${threadId}-2999`);
    expect(loads).toHaveBeenCalledTimes(1);
    const afterFirst = parsed();
    expect(afterFirst).toBeGreaterThanOrEqual(3_000);
    expect(afterFirst).toBeLessThan(3_200);
    store.activePathBackTo(small, [smallCard]);
    store.activePathBackTo(threadId, [cardId]);
    expect(loads).toHaveBeenCalledTimes(1);
    expect(parsed()).toBe(afterFirst);
  });

  it("reads several branches that do not fit together once, not at every look at all of them", () => {
    const chats = Array.from({ length: 4 }, () => chat(open(), 60, 50));
    const threads = new ThreadCache(() => new Set(), 16 * 20_000);
    const look = () => chats.map(({ threadId, cardId }) => {
      const kept = openCardPath(threads, threadId, [cardId]);
      if (!kept && !threads.get(threadId)) threads.load(threadId, mdb.readThread(threadId, ""));
      return kept !== null;
    });
    const parsed = countRows();
    const first = look();
    expect(new Set(first)).toEqual(new Set([true, false]));
    const afterFirst = parsed();
    expect(look()).toEqual(first);
    expect(parsed()).toBe(afterFirst);
  });
});

/** A repeatable random source (mulberry32). */
function dice(seed: number) {
  let state = seed;
  const roll = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296; };
  return { roll, below: (n: number) => Math.floor(roll() * n) };
}

function randomChat(seed: number, now: number): { rows: Message[]; leaf: string | null } {
  const { roll, below } = dice(seed);
  const legacy = roll() < 0.15, relinked = roll() < 0.15, missing = roll() < 0.05, branching = roll() < 0.6 ? 0.05 : 0;
  const rows: Message[] = [];
  const length = 1 + below(140);
  for (let index = 0; index < length; index++) {
    const from = { botId: `bot-${below(3)}`, name: ["Atlas", "Pepper", "Mira"][below(3)]!, color: "blue" } as Message["from"];
    const parentId = index === 0 ? null : roll() < branching ? rows[below(index)]!.id : rows[index - 1]!.id;
    const base = { id: `m${index}`, at: now - Math.floor((length - index) * 14 * 86_400_000 / length) + below(3) * 86_400_000, parentId, from };
    const pick = roll();
    const automation = { routineId: `r${below(2)}`, runId: `run-${index}`, name: "Check", needsYou: roll() < 0.6 || undefined, copyOf: roll() < 0.2 ? "x" : undefined } as unknown as Message["automation"];
    const settled = roll() < 0.4;
    rows.push({ ...base, ...(pick < 0.08 ? { role: "user", kind: "text", text: roll() < 0.4 ? "@Atlas go on" : "Go on", replyToId: roll() < 0.4 ? `m${below(length)}` : undefined, via: roll() < 0.2 ? "api" : undefined, relayed: roll() < 0.1 || undefined }
      : pick < 0.14 ? { role: "bot", kind: "options", card: { ...question(`q${index}`), ...(settled ? { answered: "A" } : {}), ...(roll() < 0.3 ? { tool: "Bash" } : {}) } }
      : pick < 0.18 ? { role: "bot", kind: "secret", secret: { label: "Key", ...(settled ? { dismissed: true } : {}) } }
      : pick < 0.24 ? { role: "bot", kind: "text", text: "Checked.\n\nWhich one?", automation }
      : pick < 0.3 ? { role: "bot", kind: "digest", turnSucceeded: roll() < 0.7, digest: { botId: from!.botId } }
      : pick < 0.6 ? { role: "bot", kind: "text", text: "Working" }
      : { role: "bot", kind: "activity", tool: { name: "Bash", ok: true } }) } as Message);
  }
  if (legacy) for (const row of rows.slice(0, below(length + 1))) delete row.parentId;
  if (relinked && length > 4) { const at = 1 + below(length - 3); rows[at]!.parentId = rows.at(-1)!.id; rows.at(-1)!.parentId = rows[at - 1]!.id; }
  if (missing) rows.splice(below(length), 1);
  return { rows, leaf: rows.length && roll() < 0.3 ? rows[below(rows.length)]!.id : rows.at(-1)?.id ?? null };
}

it("lists every sign-in card, however old, of the conversations with a card asked lately, and no other conversation", () => {
  const store = open(), since = Date.now() - 60 * 60_000;
  const signIn = { url: "https://example.com", site: "example.com", place: "browser" } as const;
  const old = (index: number) => ({ at: since - 1_000 + index, ...(index < 2 ? { kind: "signin", signIn } : {}) }) as Partial<Message>;
  const quiet = chat(store, 6, 0, (index) => ({ ...old(index), ...(index === 5 ? { kind: "text", card: undefined } : {}) }));
  const lately = chat(store, 6, 0, (index) => index < 4 ? old(index) : {});
  expect([...signInCardsSince(since)].map(([threadId, cards]) => [threadId, cards.map((card) => card.id)])).toEqual([[lately.threadId, [lately.rows[0]!.id, lately.rows[1]!.id]]]);
  expect(signInCardsSince(since - 60_000).get(quiet.threadId)?.map((card) => card.id)).toEqual([quiet.rows[0]!.id, quiet.rows[1]!.id]);
  // Most starts: no card was asked lately, and the old ones are not even read.
  mdb.closeMessageDb();
  const asked = vi.spyOn(DatabaseSync.prototype, "prepare");
  expect(signInCardsSince(Date.now() + 60_000).size).toBe(0);
  expect(asked.mock.calls.map(([sql]) => sql)).not.toContain(SIGN_IN_ROWS_SQL);
});

it("answers as the whole conversation does, whatever its branches, room, age and legacy rows", () => {
  const now = Date.now(), since = now - 7 * 86_400_000;
  const writer = open(), threads: string[] = [];
  for (let seed = 1; seed <= 400; seed++) {
    const { rows, leaf } = randomChat(seed, now);
    if (!rows.length) continue;
    mdb.importThread(`thread-${seed}`, rows, leaf);
    threads.push(`thread-${seed}`);
  }
  const cards = mdb.openCardRows(), atStart = cardRowsSince(since);
  expect([...atStart.keys()]).toEqual(mdb.threadsWithCardsSince(since));
  let judged = 0, bounded = 0;
  for (const threadId of threads) {
    const whole = writer.activePath(threadId);
    const reader = open();
    for (const room of [false, true]) {
      const ids = cards.filter((row) => row.threadId === threadId).map((row) => row.id);
      const passed = overtakenQuestions(whole, room);
      if (ids.length) {
        const mine = overtakenQuestions(reader.activePathBackTo(threadId, ids), room);
        expect(ids.filter((id) => mine.has(id)), threadId).toEqual(ids.filter((id) => passed.has(id)));
        judged++;
      }
      const recent = (atStart.get(threadId) ?? []).map((row) => row.id);
      const path = reader.activePathBackTo(threadId, recent);
      if (path.length < whole.length) bounded++;
      const inWindow = (wait: ReturnType<typeof restingOnPerson>) => wait && wait.at >= since ? wait : undefined;
      expect(inWindow(restingOnPerson(path, room)), threadId).toEqual(inWindow(restingOnPerson(whole, room)));
      expect(restingRoutineAsk(path, since), threadId).toEqual(restingRoutineAsk(whole, since));
    }
  }
  expect(judged).toBeGreaterThan(300);
  expect(bounded).toBeGreaterThan(100);
}, hostTimeout(60_000));
