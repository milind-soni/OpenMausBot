import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import type { RoomSaid } from "../../shared/room-threads.ts";
import type { WireGroup } from "../../shared/wire.ts";
import { writeFileAtomic } from "../atomic.ts";
import { personSaid, type BranchEnd, type BranchLine, type PathMessage } from "../branch-end.ts";
import { isReply } from "../held-unread.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { GroupRecord } from "../store.ts";

export class RoomReadsUnavailable extends Error {}

const ROOM_READS_FILE = "room-reads.json";
/** The lines of a long conversation read back in one go ahead of a list. */
const READ_STEP = 50;
const fileSchema = z.object({ version: z.literal(1), epoch: z.string().optional(), reads: z.record(z.string(), z.record(z.string(), z.string())) });

/** The newest thing a person or a bot said on any of these branches. */
export function newestSaid(branches: readonly Pick<BranchEnd, "said">[]): RoomSaid | null {
  let newest: RoomSaid | null = null;
  for (const branch of branches) {
    const last = branch.said();
    if (last && last.at >= (newest?.at ?? 0)) newest = last;
  }
  return newest;
}

interface UnreadView {
  /** In a room: the person, to whom somebody else's words are news. */
  person?: string;
  /** When they joined the team: what was said before is no news to them. */
  joinedAt?: number;
  /** A message's time, for a read line no longer on the path. */
  atOf?(id: string): number | undefined;
}

/** Unread for a person: a bot replied after where they read up to, or in a room somebody else wrote; with no line yet, the
 * room's own mark, if something was said since they joined. A line no longer on the path (an edit or a retry moved it)
 * reads up to the last message at or before it. Goes back from the newest message, and no further than the answer needs. */
export function roomUnreadFor(branch: BranchEnd, readUpTo: string | undefined, roomUnread: boolean, { person, joinedAt, atOf }: UnreadView = {}): boolean {
  const news = (line: BranchLine) => line.reply || (person !== undefined && line.by !== undefined && line.by !== person);
  if (readUpTo === undefined) {
    if (!roomUnread || joinedAt === undefined) return roomUnread;
    let later = branch.since(joinedAt);
    if (!later) return false;
    for (const line of branch) {
      if (line.at < joinedAt) continue;
      if (news(line)) return true;
      // Everything further back is from before they joined.
      if (!--later) return false;
    }
    return false;
  }
  if (readUpTo === branch.leafId) return false;
  const readAt = atOf?.(readUpTo);
  if (atOf && readAt === undefined) return false;
  let unread = false, newer = readAt !== undefined;
  for (const line of branch) {
    if (line.id === readUpTo) return unread;
    if (readAt !== undefined && line.at <= readAt) newer = false;
    unread ||= news(line);
    // Every line so far is newer than theirs: unread whether theirs is further back or no longer on the path. News from
    // here back counts only when theirs is found.
    if (unread && newer) return true;
  }
  return false;
}

/** The message a mark holds from: of those on the path, the one written last, whatever its clock says; "" for an empty
 * conversation. `written` is the conversation's messages in the order they were written. */
export function heldFrom(path: readonly PathMessage[], written: readonly PathMessage[] = path): string {
  const onPath = new Set(path.map((message) => message.id));
  return written.findLast((message) => onPath.has(message.id))?.id ?? "";
}

/** A conversation marked unread with `held` from {@link heldFrom} stays held until a reply written after it reaches the
 * path, at any place on it and with any clock. A message no longer on the path (an edit or a retry moved it) ends the mark. */
export function stillHeldUnread(branch: BranchEnd, held: string | undefined): boolean {
  const from = held ? branch.find(held)?.written : -1;
  if (held === undefined || from === undefined) return false;
  let onPath = held === "", later = branch.writtenAfter(from);
  for (const line of branch) {
    if (line.written > from) {
      if (line.reply) return false;
      later--;
    }
    onPath ||= line.id === held;
    // Everything further back was written before it.
    if (onPath && !later) return true;
  }
  return onPath;
}

/** `alsoForget`: a person's other marks of their own (their bots' order, their notification reads), which go with
 * their read lines when they leave the team. */
export function createRoomReads(dataDir: string, alsoForget?: (person: string) => void) {
  const file = join(dataDir, ROOM_READS_FILE);
  let reads: Record<string, Record<string, string>> = {};
  let epoch = "empty";
  let unavailable = false;
  try {
    const parsed = fileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    reads = parsed.reads;
    // Older writers preserve the read buckets but drop the epoch, so their manual marks invalidate pending reads.
    if (parsed.epoch) epoch = parsed.epoch;
    else {
      const { ino, mtimeNs } = statSync(file, { bigint: true });
      epoch = `legacy:${ino}:${mtimeNs}`;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      unavailable = true;
      console.warn(`room reads: ${file} is unreadable; writes disabled`);
    }
  }
  const requireLoaded = () => {
    if (unavailable) throw new RoomReadsUnavailable("Room reads could not be loaded");
  };
  const write = (next: typeof reads) => {
    requireLoaded();
    writeFileAtomic(file, `${JSON.stringify({ version: 1, epoch, reads: next })}\n`, { mode: 0o600 });
  };
  const save = () => {
    try {
      write(reads);
    } catch (error) {
      console.warn(`room reads: could not save ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const key = (groupId: string, threadId?: string) => threadId ? roomReadKey(groupId, threadId) : groupId;
  const revisionKey = (groupId: string | undefined, threadId: string) => groupId === undefined
    ? threadRevisionKey(threadId) : key(groupId, threadRevisionKey(threadId));
  return {
    readUpTo: (groupId: string, person: string, threadId?: string): string | undefined => reads[key(groupId, threadId)]?.[person],
    read(groupId: string, person: string, messageId: string, threadId?: string): void {
      const bucket = key(groupId, threadId);
      if (reads[bucket]?.[person] === messageId) return;
      (reads[bucket] ??= {})[person] = messageId;
      save();
    },
    /** A person read these bots' conversations, each up to the message named, in one save; their marks on them end. */
    readThreads(person: string, newest: ReadonlyMap<string, string | undefined>): void {
      let changed = false;
      for (const [threadId, messageId] of newest) {
        const held = reads[threadHoldKey(threadId)], line = threadReadKey(threadId);
        if (held?.[person] !== undefined) {
          delete held[person];
          changed = true;
        }
        if (messageId && reads[line]?.[person] !== messageId) {
          (reads[line] ??= {})[person] = messageId;
          changed = true;
        }
      }
      if (changed) save();
    },
    unreadRevision(groupId: string | undefined, person: string, threadId: string): string | undefined {
      requireLoaded();
      return JSON.stringify([epoch, reads[revisionKey(groupId, threadId)]?.[person]]);
    },
    markUnread(groupId: string | undefined, person: string, threadId: string, from?: string, previous?: string): void {
      const revision = revisionKey(groupId, threadId);
      const next = { ...reads, [revision]: { ...reads[revision], [person]: randomUUID() } };
      const set = (bucket: string, value?: string) => {
        const entries = { ...reads[bucket] };
        if (value === undefined) delete entries[person];
        else entries[person] = value;
        next[bucket] = entries;
      };
      if (groupId === undefined) {
        set(threadReadKey(threadId), previous);
        set(threadHoldKey(threadId), from);
      } else if (from === undefined) {
        set(key(groupId, threadId));
        set(groupId);
      } else set(key(groupId, threadHoldKey(threadId)), from);
      write(next);
      reads = next;
    },
    markRead(groupId: string | undefined, person: string, threadId: string, newest?: string): void {
      const hold = groupId === undefined ? threadHoldKey(threadId) : key(groupId, threadHoldKey(threadId));
      const line = groupId === undefined ? threadReadKey(threadId) : key(groupId, threadId);
      const next = { ...reads, [hold]: { ...reads[hold] } };
      delete next[hold]![person];
      if (newest) next[line] = { ...reads[line], [person]: newest };
      write(next);
      reads = next;
    },
    forgetRoom(groupId: string): void {
      const buckets = Object.keys(reads).filter((bucket) => bucket === groupId || bucket.startsWith(`${groupId}/`));
      if (!buckets.length) return;
      for (const bucket of buckets) delete reads[bucket];
      save();
    },
    forgetPerson(person: string): void {
      alsoForget?.(person);
      const rooms = Object.values(reads).filter((room) => room[person] !== undefined);
      if (!rooms.length) return;
      for (const room of rooms) delete room[person];
      save();
    },
  };
}

export type RoomReads = ReturnType<typeof createRoomReads>;

/** The key in `room-reads.json` of one of a room's conversations: each is read on its own. */
export const roomReadKey = (groupId: string, threadId: string) => `${groupId}/${threadId}`;
/** A bot's shared conversation's key in `room-reads.json`, apart from every room's id. */
export const threadReadKey = (threadId: string) => `thread:${threadId}`;
/** A person's "marked unread with it open" on a shared conversation, scoped to the room for a room thread. */
const threadRevisionKey = (threadId: string) => `unread-revision:${threadId}`;
const threadHoldKey = (threadId: string) => `held:${threadId}`;

/** One stream frame's `group` payload as a person's own room, built once per person for that frame; null: theirs is the
 * room as it is. */
export type OwnGroupFrames = Map<string, Record<string, unknown> | null>;

export interface PersonRoomsDeps {
  /** Each person's own read line in each room, on a Team Cloud; null anywhere else, where a room reads the same for all. */
  reads: RoomReads | null;
  store(): { activePath(threadId: string): readonly PathMessage[]; messagesFor(threadId: string): readonly PathMessage[]; branchEnd(threadId: string): BranchEnd;
    readonly bots: readonly { id: string; tasks?: ReadonlyArray<{ threadId: string; unread?: boolean }> }[]; readonly groups: readonly GroupRecord[];
    botByThread(threadId: string): { id: string } | null | undefined; groupByThread(threadId: string): Pick<GroupRecord, "id" | "dm"> | null | undefined;
    markGroupThreadUnread(groupId: string, threadId: string, unread: boolean): unknown };
  /** A bot's conversation more than one person reads (the team's, not someone's private chat). */
  shared(threadId: string): boolean;
  /** A bot as its `bot` frame carries it. */
  wireBot(botId: string): object | null;
  /** The newest message on a conversation's path, the line a room is read up to. */
  newestMessageId(threadId: string): string | undefined;
  publicGroupState(room: GroupRecord): WireGroup;
  /** Whether this person made the group and may manage it. */
  managedBy?(person: string, group: WireGroup): boolean;
  /** When this person joined the team. */
  joinedAt?(person: string): number | undefined;
  broadcast(payload: Record<string, unknown>, options: { person: string }): void;
}

/** Each person's view of a room (server/index.ts): its unread mark and read line as they read it, on a Team Cloud. */
export function createPersonRooms(deps: PersonRoomsDeps) {
  const { reads } = deps;
  const atOf = (branch: BranchEnd) => (id: string) => branch.find(id)?.at;
  /** A room as this person has it on a Team Cloud: its unread mark, its read line and whether it is theirs to manage; the
   * room as it is anywhere else. */
  function groupForPerson(group: WireGroup, person: string | null): WireGroup {
    if (!reads || !person) return group;
    const read = groupAsRead(reads, group, person), said = group.dm ? null : newestSaid((group.tasks ?? [group]).flatMap((task) => "archivedAt" in task && task.archivedAt !== undefined ? [] : [deps.store().branchEnd(task.threadId)]));
    const manages = deps.managedBy?.(person, group) === true;
    return manages || said ? { ...read, ...(manages ? { youManage: true } : {}), ...(said ? { said } : {}) } : read;
  }
  function groupAsRead(reads: RoomReads, group: WireGroup, person: string): WireGroup {
    const joinedAt = deps.joinedAt?.(person), current = deps.store().branchEnd(group.threadId);
    const legacyRead = reads.readUpTo(group.id, person);
    const currentRead = reads.readUpTo(group.id, person, group.threadId)
      ?? (legacyRead && current.holds(legacyRead) ? legacyRead : undefined);
    const tasks = group.tasks?.map((task) => {
      const branch = deps.store().branchEnd(task.threadId);
      const readUpTo = task.threadId === group.threadId ? currentRead : reads.readUpTo(group.id, person, task.threadId);
      const marked = reads.readUpTo(group.id, person, threadHoldKey(task.threadId)) !== undefined;
      const unread = marked || roomUnreadFor(branch, readUpTo, task.unread ?? false, { person, joinedAt, atOf: atOf(branch) });
      const { manualUnread: _shared, ...rest } = task;
      return { ...rest, unread, ...(marked ? { manualUnread: true } : {}) };
    });
    const unread = tasks ? tasks.some((task) => task.unread) : roomUnreadFor(current, currentRead, group.unread, { person, joinedAt, atOf: atOf(current) });
    if (unread === group.unread && currentRead === group.lastReadMessageId &&
      (!tasks || tasks.every((task, index) => task.unread === group.tasks?.[index]?.unread && task.manualUnread === group.tasks?.[index]?.manualUnread))) return group;
    const { lastReadMessageId: _shared, ...rest } = group;
    return { ...rest, tasks, unread, ...(currentRead ? { lastReadMessageId: currentRead } : {}) };
  }
  /** A bot's shared conversation's unread mark and read line as this person read it, on a Team Cloud; the task as it is
   * anywhere else and for a private chat. Nobody's read line but their own goes out. */
  function taskForPerson<T extends { threadId: string; unread?: boolean; lastReadMessageId?: string; heldUnread?: string }>(task: T, person: string): T {
    if (!reads || !deps.shared(task.threadId)) return task;
    const branch = deps.store().branchEnd(task.threadId), readUpTo = reads.readUpTo(threadReadKey(task.threadId), person);
    const held = reads.readUpTo(threadHoldKey(task.threadId), person), heldUnread = stillHeldUnread(branch, held) ? held : undefined;
    const unread = heldUnread !== undefined || roomUnreadFor(branch, readUpTo, task.unread === true, { joinedAt: deps.joinedAt?.(person), atOf: atOf(branch) });
    if (unread === (task.unread === true) && readUpTo === task.lastReadMessageId && heldUnread === task.heldUnread) return task;
    const { lastReadMessageId: _shared, heldUnread: _held, ...rest } = task;
    return { ...rest, unread, ...(readUpTo ? { lastReadMessageId: readUpTo } : {}), ...(heldUnread !== undefined ? { heldUnread } : {}) } as T;
  }
  function broadcastRead(person: string, threadId: string, room?: GroupRecord) {
    if (room) {
      deps.broadcast({ kind: "group", group: deps.publicGroupState(room) }, { person });
      return;
    }
    const bot = deps.store().botByThread(threadId), frame = bot ? deps.wireBot(bot.id) : null;
    if (frame) deps.broadcast({ kind: "bot", bot: frame }, { person });
  }
  function personReadThreads(auth: RequestAuth, threadIds: readonly string[]): readonly string[] {
    if (!reads || auth.kind !== "session") return threadIds;
    const newest = new Map<string, string | undefined>(), left: string[] = [];
    for (const threadId of threadIds) {
      if (deps.shared(threadId)) newest.set(threadId, deps.newestMessageId(threadId));
      else left.push(threadId);
    }
    const [first] = newest.keys();
    if (first === undefined) return left;
    const person = personKey(auth.session);
    reads.readThreads(person, newest);
    broadcastRead(person, first);
    return left;
  }
  return {
    broadcastRead,
    /** Reads conversations of one bot for the person signed in, with one save and one frame to their streams alone.
     * Returns those it leaves: private chats, which keep their one mark, and all of them anywhere but a Team Cloud. */
    personReadThreads,
    reads,
    groupForPerson,
    taskForPerson,
    /** Judges a person's marks on everything they see, a conversation or READ_STEP of its lines at a time: what that reads
     * stays in memory (branch-end.ts) for a list of it all (read-ahead.ts). Absent anywhere but a Team Cloud. */
    ...(reads ? { *marksOf(auth: RequestAuth, sees: { bot(id: string): boolean; group(id: string): boolean; thread(id: string): boolean }): Generator<undefined> {
      if (auth.kind !== "session") return;
      const person = personKey(auth.session);
      const judged = function* (threadId: string, judge: () => unknown): Generator<undefined> {
        while (!deps.store().branchEnd(threadId).within(READ_STEP, judge)) yield;
        yield;
      };
      for (const bot of deps.store().bots.filter((bot) => sees.bot(bot.id))) {
        for (const task of bot.tasks ?? []) if (sees.thread(task.threadId) && deps.shared(task.threadId)) yield* judged(task.threadId, () => taskForPerson(task, person));
      }
      for (const room of deps.store().groups.filter((room) => sees.group(room.id))) {
        const group = deps.publicGroupState(room);
        // The conversation it shows comes first: a line from before each had its own is looked for there whichever is judged.
        yield* judged(group.threadId, () => groupForPerson(group.tasks ? { ...group, tasks: [] } : group, person));
        for (const task of group.tasks ?? []) yield* judged(task.threadId, () => groupForPerson({ ...group, tasks: [task] }, person));
      }
    } } : {}),
    /** What a person writes in a room is news to everyone but them, at once: the shared mark goes up, and they have read
     * up to their own words. */
    personWrote(change: { type: string; threadId?: string; message?: PathMessage }): void {
      const { threadId, message } = change;
      if (!reads || change.type !== "message" || !threadId || !message?.sender?.id || !personSaid(message)) return;
      const room = deps.store().groupByThread(threadId);
      if (!room || room.dm) return;
      reads.read(room.id, message.sender.id, message.id, threadId);
      deps.store().markGroupThreadUnread(room.id, threadId, true);
    },
    /** A deleted room's or conversation's read lines go with it. */
    forgetDeleted(change: { type: string; groupId?: string; threadId?: string }): void {
      if (change.type === "group.deleted" && change.groupId) reads?.forgetRoom(change.groupId);
      else if (change.type === "thread.deleted" && change.threadId) for (const key of [threadReadKey, threadHoldKey, threadRevisionKey]) reads?.forgetRoom(key(change.threadId));
    },
    groupForAuth: (auth: RequestAuth, group: WireGroup): WireGroup => groupForPerson(group, auth.kind === "session" ? personKey(auth.session) : null),
    ownGroupPayload(ownGroups: OwnGroupFrames, person: string, payload: Record<string, unknown>) {
      if (!reads || payload.kind !== "group") return null;
      if (!ownGroups.has(person)) {
        const group = payload.group as WireGroup;
        const own = groupForPerson(group, person);
        ownGroups.set(person, own === group ? null : { ...payload, group: own });
      }
      return ownGroups.get(person) ?? null;
    },
    /** Marks a room read or unread for the person signed in (server/routes/channels.ts `personMarkRoom`), told to their
     * streams alone; absent anywhere but a Team Cloud. */
    ...(reads ? { personMarkRoom: (auth: RequestAuth, room: GroupRecord, unread: boolean, threadId = room.threadId, source?: "archive"): WireGroup | null => {
      if (auth.kind !== "session") return null;
      const person = personKey(auth.session);
      const newest = deps.newestMessageId(threadId);
      const hold = threadHoldKey(threadId);
      if (unread) {
        reads.markUnread(room.id, person, threadId, room.dm ? undefined : newest ?? "");
      } else if (source === "archive" || (!room.dm && reads.readUpTo(room.id, person, hold) !== undefined)) {
        reads.markRead(room.id, person, threadId, newest);
      } else if (newest) reads.read(room.id, person, newest, threadId);
      const group = deps.publicGroupState(room);
      deps.broadcast({ kind: "group", group }, { person });
      return groupForPerson(group, person);
    },
    /** Marks a bot's shared conversation read or unread for the person signed in, told to their streams alone; false for
     * a private chat, which keeps its one mark. Unread reads up to just before the conversation's newest reply. */
    personMarkThread: (auth: RequestAuth, threadId: string, unread: boolean, source?: "archive"): boolean => {
      if (auth.kind !== "session" || !deps.shared(threadId)) return false;
      if (!unread && source !== "archive") return personReadThreads(auth, [threadId]).length === 0;
      const person = personKey(auth.session), newest = deps.newestMessageId(threadId);
      if (unread) {
        const path = deps.store().activePath(threadId), reply = path.findLastIndex(isReply);
        reads.markUnread(undefined, person, threadId, heldFrom(path, deps.store().messagesFor(threadId)), reply > 0 ? path[reply - 1]!.id : undefined);
      } else reads.markRead(undefined, person, threadId, newest);
      broadcastRead(person, threadId);
      return true;
    },
    /** Whether this person's mark on a bot's shared conversation still holds; null for a private chat, which keeps the
     * conversation's own mark. */
    personHeldUnread: (auth: RequestAuth, threadId: string): boolean | null => {
      if (auth.kind !== "session" || !deps.shared(threadId)) return null;
      return stillHeldUnread(deps.store().branchEnd(threadId), reads.readUpTo(threadHoldKey(threadId), personKey(auth.session)));
    } } : {}),
  };
}
