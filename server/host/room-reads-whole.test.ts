// What a person has unread is judged from a conversation's newest message back, only as far as it takes (branch-end.ts).
// Here the same rules read every conversation whole, straight from messages.db, and after each of many random steps of a
// team's use both are asked about everything, for everyone.
import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { serverPrompt } from "../../shared/room-threads.ts";
import type { WireGroup } from "../../shared/wire.ts";
import { DATA_DIR } from "../config.ts";
import { isReply } from "../held-unread.ts";
import { closeMessageDb, prepared } from "../message-db.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import { flushLaterSaves } from "../save-batch.ts";
import { Store, type BotRecord, type GroupRecord, type Message, type TaskRecord } from "../store.ts";
import { createPersonRooms, createRoomReads, roomUnreadFor, threadReadKey, type RoomReads } from "./room-reads.ts";

const MINUTE = 60_000, DAY = 86_400_000;
const PEOPLE = ["ada", "ben", "chloe", "dev"].map((name) => {
  const session = { id: name, email: `${name}@acme.test` };
  return { name, key: personKey(session), auth: { kind: "session", session } as unknown as RequestAuth };
});

beforeEach(() => { closeMessageDb(); rmSync(DATA_DIR, { recursive: true, force: true }); vi.useFakeTimers({ toFake: ["Date"] }); });
afterEach(() => { flushLaterSaves(); vi.useRealTimers(); });

/** A conversation read whole: its visible branch, and all its messages in the order they were written. */
interface Whole { path: Message[]; written: Message[] }
function whole(threadId: string, loaded?: { messages: Message[]; activeLeafId: string | null }): Whole {
  const written = loaded?.messages ?? (prepared("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid").all(threadId) as { json: string }[]).map(({ json }) => JSON.parse(json) as Message);
  if (!loaded) written.forEach((message, index) => { if (message.parentId === undefined) message.parentId = written[index - 1]?.id ?? null; });
  const byId = new Map(written.map((message) => [message.id, message])), path: Message[] = [];
  const leaf = loaded ? loaded.activeLeafId : (prepared("SELECT active_leaf_id AS id FROM thread_state WHERE thread_id = ?").get(threadId) as { id: string | null } | undefined)?.id || written.at(-1)?.id;
  for (let message = byId.get(leaf ?? ""); message; message = byId.get(message.parentId ?? "")) path.unshift(message);
  return { path, written };
}

const personSaid = (message: Message) => message.role === "user" && message.kind === "text" && !message.peerAsk && !message.aside && !message.reaction && !serverPrompt(message);
const botSaid = (message: Message) => message.role === "bot" && message.kind === "text" && (message.turnTerminal === true || !message.turnId);

/** The rules, over whole conversations. */
function wholeRooms({ reads, shared, joinedAt, conversation }: { reads: RoomReads; shared(threadId: string): boolean; joinedAt(person: string): number | undefined; conversation(threadId: string): Whole }) {
  /** `room`: somebody else's words are news. `away`: a line no longer on the branch reads as read. */
  function unread(threadId: string, readUpTo: string | undefined, mark: boolean, person: string, { room = false, away = false } = {}): boolean {
    const { path, written } = conversation(threadId), joined = joinedAt(person);
    const news = (message: Message) => isReply(message) || (room && personSaid(message) && Boolean(message.sender?.id) && message.sender!.id !== person);
    if (readUpTo === undefined) return mark && (joined === undefined || path.some((message) => message.at >= joined && news(message)));
    let from = path.findIndex((message) => message.id === readUpTo) + 1;
    if (from === 0) {
      const line = away ? undefined : written.find((message) => message.id === readUpTo);
      if (!line) return false;
      from = path.findLastIndex((message) => message.at <= line.at) + 1;
    }
    return path.slice(from).some(news);
  }
  function held(threadId: string, person: string): string | undefined {
    const { path, written } = conversation(threadId), from = reads.readUpTo(`held:${threadId}`, person);
    if (from === undefined || (from !== "" && !path.some((message) => message.id === from))) return undefined;
    const later = new Set(written.slice(written.findIndex((message) => message.id === from) + 1).map((message) => message.id));
    return path.some((message) => isReply(message) && later.has(message.id)) ? undefined : from;
  }
  function said(group: WireGroup) {
    let newest: Message | undefined;
    for (const task of group.tasks ?? []) {
      const last = task.archivedAt === undefined ? conversation(task.threadId).path.findLast((message) => (personSaid(message) || botSaid(message)) && Boolean(message.text?.trim() || message.attachments?.length)) : undefined;
      if (last && last.at >= (newest?.at ?? 0)) newest = last;
    }
    const speaker = newest?.role === "bot" ? { botId: newest.from?.botId, name: newest.from?.name } : { id: newest?.sender?.id, name: newest?.sender?.name };
    return newest && { text: [...(newest.text ?? "")].slice(0, 200).join(""), at: newest.at, ...speaker };
  }
  return {
    held: (threadId: string, person: string) => (shared(threadId) ? held(threadId, person) !== undefined : null),
    away: (threadId: string, person: string) => unread(threadId, reads.readUpTo(threadReadKey(threadId), person), true, person, { away: true }),
    task(task: TaskRecord, person: string): TaskRecord {
      if (!shared(task.threadId)) return task;
      const lastReadMessageId = reads.readUpTo(threadReadKey(task.threadId), person), heldUnread = held(task.threadId, person);
      return { ...task, unread: heldUnread !== undefined || unread(task.threadId, lastReadMessageId, task.unread === true, person), lastReadMessageId, heldUnread };
    },
    group(group: WireGroup, person: string): WireGroup {
      const roomLine = reads.readUpTo(group.id, person);
      const lastReadMessageId = reads.readUpTo(group.id, person, group.threadId) ?? (conversation(group.threadId).path.some((message) => message.id === roomLine) ? roomLine : undefined);
      const tasks = group.tasks?.map((task) => {
        const manualUnread = reads.readUpTo(group.id, person, `held:${task.threadId}`) !== undefined || undefined;
        const readUpTo = task.threadId === group.threadId ? lastReadMessageId : reads.readUpTo(group.id, person, task.threadId);
        return { ...task, unread: manualUnread || unread(task.threadId, readUpTo, task.unread ?? false, person, { room: true }), manualUnread };
      });
      return { ...group, tasks, unread: tasks ? tasks.some((task) => task.unread) : unread(group.threadId, lastReadMessageId, group.unread, person, { room: true }), lastReadMessageId, said: group.dm ? undefined : said(group) };
    },
  };
}

/** A repeatable random source (mulberry32). */
function dice(seed: number) {
  let state = seed;
  const roll = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296; };
  const below = (n: number) => Math.floor(roll() * n);
  return { roll, below, pick: <T>(items: readonly T[]): T => items[below(items.length)]! };
}
type Dice = ReturnType<typeof dice>;

/** A line of any kind a conversation holds: replies, working trail, cards, inbox rows, people's words and what the server
 * or a bot put in their place. */
function anyLine({ roll, below, pick }: Dice, bot: BotRecord): Message {
  const from = { botId: bot.id, name: bot.name, color: "blue" }, person = pick(PEOPLE), sender = { id: person.key, name: person.name };
  const text = roll() < 0.1 ? "  " : `${pick(["Here is the list", "Noted", "😀".repeat(180)])} ${below(1_000)}${roll() < 0.1 ? " and more".repeat(40) : ""}`;
  return pick<() => object>([
    () => ({ role: "bot", kind: "text", text, from, ...(roll() < 0.6 ? { turnId: `turn-${below(5)}` } : {}), ...(roll() < 0.5 ? { turnTerminal: true } : {}) }),
    () => ({ role: "bot", kind: "text", text, from, ...(roll() < 0.3 ? { attachments: [{ name: "list.pdf", path: "/list.pdf" }] } : {}) }),
    () => ({ role: "bot", kind: "text", text, from, inbox: { from: { botId: bot.id, name: bot.name }, threadId: "elsewhere" } }),
    () => ({ role: "bot", kind: "activity", from, turnId: "turn-1", tool: { name: "Bash", ok: true } }),
    () => ({ role: "bot", kind: pick(["activity", "digest", "compaction", "screen"]), from, ...(roll() < 0.5 ? { png: "data:," } : {}) }),
    () => ({ role: "bot", kind: "options", from, card: { title: "Which list?", subtitle: "", options: ["A", "B"], requestId: `q${below(1_000)}` } }),
    () => ({ role: "user", kind: "text", text, sender }),
    () => ({ role: "user", kind: "text", text, sender, ...(roll() < 0.5 ? { attachments: [{ name: "photo.png", path: "/photo.png" }] } : {}) }),
    () => ({ role: "user", kind: "text", text }),
    () => ({ role: "user", kind: "text", text, ...pick<object>([{ peerAsk: { botId: bot.id, name: bot.name } }, { aside: true }, { reaction: { emoji: "👍" } }, { origin: "routine" }]), ...(roll() < 0.5 ? { sender } : {}) }),
    () => ({ role: "user", kind: "text", text, sender: { name: pick(["Task board", "Sam"]) }, ...pick<object>([{}, { via: "api" }, { relayed: true }]) }),
  ])() as Message;
}

/** Rows as an import or an older version left them: with branches and clocks that go back, some without a parent, some
 * whose parent is missing or was written after them. */
function anyTranscript(random: Dice, bot: BotRecord): Message[] {
  const { roll, below } = random, length = 1 + below(40), id = `import-${below(1e9)}`, legacy = roll() < 0.3 ? below(length + 1) : 0;
  const rows = Array.from({ length }, (_, index): Message => ({
    ...anyLine(random, bot), id: `${id}-${index}`, at: Date.now() - Math.floor((length - index) * 10 * DAY / length) + below(2) * DAY,
    ...(index < legacy ? {} : { parentId: index === 0 ? null : `${id}-${roll() < 0.1 ? below(index) : index - 1}` }),
  }));
  if (length > 4 && roll() < 0.3) { const at = 1 + below(length - 3); rows[at]!.parentId = rows.at(-1)!.id; rows.at(-1)!.parentId = rows[at - 1]!.id; }
  if (length > 1 && roll() < 0.1) rows.splice(below(length), 1);
  return rows;
}

const tally = { loaded: 0, notLoaded: 0, unread: 0, read: 0, held: 0, said: 0 };

function useATeam(seed: number, steps: number): void {
  const random = dice(seed), { roll, below, pick } = random;
  vi.setSystemTime(Date.UTC(2026, 0, 5) + seed * DAY);
  /** One whose joining is unknown, one long there, one who came lately and one who is still to come. */
  const joined = new Map<string, number | undefined>([undefined, -30, -2, 1].map((days, index) => [PEOPLE[index]!.key, days && Date.now() + days * DAY]));
  const priv = new Set<string>(), shared = (threadId: string) => !priv.has(threadId), joinedAt = (person: string) => joined.get(person);
  const wire = (room: GroupRecord) => ({ ...room, ...(room.dm ? {} : { tasks: store.groupTasks(room.id).map((task) => ({ ...task })) }) }) as WireGroup;
  // As the store has it when it is loaded, and else straight from messages.db; read once for each step.
  const known = new Map<string, Whole>(), conversation = (threadId: string): Whole => known.get(threadId) ?? known.set(threadId, whole(threadId, store["threads"].peek(threadId))).get(threadId)!;
  const open = () => {
    flushLaterSaves();
    closeMessageDb();
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" })), reads = createRoomReads(DATA_DIR);
    const rooms = createPersonRooms({ reads, store: () => store, shared, joinedAt, publicGroupState: wire, broadcast: () => {}, wireBot: () => null, newestMessageId: (threadId) => store.activePath(threadId).at(-1)?.id });
    store.onChange((change) => { rooms.forgetDeleted(change); rooms.personWrote(change); });
    return { store, reads, rooms, plain: wholeRooms({ reads, shared, joinedAt, conversation }) };
  };
  let { store, reads, rooms, plain } = open();
  const bots = ["Atlas", "Pepper"].map((name) => store.createBot({ name }, { seedMessages: roll() < 0.5 }).id);
  for (const name of ["Launch", "Support", "Atlas and Pepper"]) store.createGroup(name, bots, name === "Atlas and Pepper");

  interface Place { threadId: string; bot: BotRecord; room?: GroupRecord; person: typeof PEOPLE[number]; line?: Message }
  const conversations = () => [...store.bots.flatMap((bot) => bot.tasks!.map(({ threadId }) => ({ threadId, bot }))),
    ...store.groups.flatMap((room) => (room.tasks ?? [room]).map(({ threadId }) => ({ threadId, bot: pick(store.bots), room })))];
  const teamMark = ({ threadId, bot, room }: Place) => { if (room) store.markGroupThreadUnread(room.id, threadId, roll() < 0.9, undefined, roll() < 0.2); else store.patchTask(bot.id, threadId, { unread: roll() < 0.9 }); };
  const personMarks = ({ threadId, room, person }: Place, unread: boolean) => { if (room) rooms.personMarkRoom!(person.auth, room, unread, threadId); else rooms.personMarkThread!(person.auth, threadId, unread); };
  const deeds: Array<[weight: number, deed: (place: Place) => unknown]> = [
    [34, (place) => { store.appendMessage(place.threadId, { ...anyLine(random, place.bot), ...(roll() < 0.15 ? { at: Date.now() - below(2 * DAY) } : {}) }); if (roll() < 0.7) teamMark(place); }],
    [5, ({ threadId, bot, line }) => store.insertMessageAfter(threadId, line?.id, anyLine(random, bot))],
    [6, ({ threadId, bot, line }) => line && store.patchMessage(threadId, line.id, anyLine(random, bot))],
    [5, ({ threadId, person, line }) => line && store.branchMessage(threadId, line.id, "Again, please", undefined, roll() < 0.5 ? { id: person.key, name: person.name } : undefined)],
    [4, ({ threadId, line }) => line && store.setActiveLeaf(threadId, line.id)],
    // An import into an empty conversation, or one that adds to it and moves one of its messages to another parent.
    [5, ({ threadId, bot, line }) => {
      const rows = anyTranscript(random, bot), first = conversation(threadId).written[0]?.id;
      if (!line) return store.importTranscript(threadId, rows, roll() < 0.4 ? pick(rows).id : null);
      rows.forEach((row, index) => { row.parentId ??= index ? rows[index - 1]!.id : line.id; });
      return store.importTranscript(threadId, rows, roll() < 0.7 ? rows.at(-1)!.id : line.id, line.id === first || roll() < 0.5 ? [] : [{ id: line.id, parentId: roll() < 0.3 ? null : first! }]);
    }],
    [4, ({ bot, room }) => { if (!room) { const task = store.createTask(bot.id, "Work", roll() < 0.5)!; if (roll() < 0.4) priv.add(task.threadId); } else if (!room.dm) store.createGroupTask(room.id, "Side thread", roll() < 0.4); }],
    [2, ({ threadId, bot, room }) => room ? store.deleteGroupTasks(room.id, [threadId]) : store.deleteTasks(bot.id, [threadId])],
    [2, ({ threadId, room }) => room && !room.dm && store.patchGroupTask(room.id, threadId, { archivedAt: roll() < 0.6 ? Date.now() : null })],
    [9, (place) => personMarks(place, false)],
    [6, (place) => personMarks(place, true)],
    // A line anywhere in the conversation, one that is gone, and one from before rooms had a line for each conversation.
    [6, ({ threadId, room, person, line }) => reads.read(room?.id ?? pick([threadReadKey(threadId), `held:${threadId}`]), person.key, roll() < 0.1 || !line ? "gone" : line.id, room && roll() < 0.7 ? threadId : undefined)],
    [2, ({ threadId }) => priv.delete(threadId) || priv.add(threadId)],
    [2, teamMark],
    // Removed from the team and added again.
    [2, ({ person }) => { reads.forgetPerson(person.key); joined.set(person.key, Date.now()); }],
    [4, () => { ({ store, reads, rooms, plain } = open()); }],
    [4, () => vi.setSystemTime(Date.now() + 11 * MINUTE)],
  ];
  const doable = deeds.flatMap(([weight, deed]) => Array<typeof deed>(weight).fill(deed));

  for (let step = 1; step <= steps; step++) {
    // Often in the same minute as what came before.
    if (roll() < 0.7) vi.setSystemTime(Date.now() + below(4 * 60) * MINUTE);
    const place = pick(conversations()), { written } = conversation(place.threadId), person = pick(PEOPLE);
    pick(doable)({ ...place, person, ...(written.length ? { line: pick(written) } : {}) });
    if (roll() < 0.1) for (const _judged of rooms.marksOf!(person.auth, { bot: () => true, group: () => true, thread: () => true }));
    const tasks = store.bots.flatMap((bot) => bot.tasks!), groups = store.groups.map(wire);
    // What idled goes now, not between two of the questions below.
    store.message("none", "none");
    known.clear();
    for (const { threadId } of conversations()) tally[store["threads"].peek(threadId) ? "loaded" : "notLoaded"]++;
    for (const { key, auth, name } of PEOPLE) {
      const where = `seed ${seed}, step ${step}, ${name}`, marked = (task: TaskRecord) => ({ ...task, unread: task.unread === true });
      for (const task of tasks) {
        const own = rooms.taskForPerson(task, key);
        expect(marked(own), where).toEqual(marked(plain.task(task, key)));
        expect(rooms.personHeldUnread!(auth, task.threadId), where).toBe(plain.held(task.threadId, key));
        expect(roomUnreadFor(store.branchEnd(task.threadId), reads.readUpTo(threadReadKey(task.threadId), key), true, { joinedAt: joinedAt(key) }), `${where}, away`).toBe(plain.away(task.threadId, key));
        tally[own.unread ? "unread" : "read"]++;
        if (own.heldUnread !== undefined) tally.held++;
      }
      for (const group of groups) {
        const own = rooms.groupForPerson(group, key);
        expect(own, where).toEqual(plain.group(group, key));
        tally[own.unread ? "unread" : "read"]++;
        if (own.said) tally.said++;
      }
    }
  }
}

it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])("answers for everyone as whole conversations do, whatever team %i does", (seed) => useATeam(seed, 60));

it("was asked in every state, for every answer", () => {
  for (const [what, count] of Object.entries(tally)) expect(count, what).toBeGreaterThan(200);
});
