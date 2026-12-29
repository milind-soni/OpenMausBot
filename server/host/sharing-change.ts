// Which members' live streams a change to one bot's sharing, or to a department's people, ends. Security invariant: a
// stream stays open only when what its person may see and do is proven the same just after the write as just before it.
// That rests on the changed bot (a department's bots) and its rooms, asked for each person, and on what is the same for
// everybody: every other bot's sharing, every other room, and whose each conversation of the bot and its rooms is. A
// difference in the latter, a reading that failed, or one used outside the write's own synchronous call ends every
// member's stream. A write that fails after it took effect in memory ends the streams it changed something for too. The
// readings only pick which streams end: what anyone may read is never taken from them.
import { memberBot, readingEachListOnce, type StreamSeen, type Viewer, type VisibleSet } from "../bot-visibility.ts";
import { departmentStandings } from "../department-access.ts";
import { sectionKey, type BotRecord, type GroupRecord, type Store } from "../store.ts";

/** Whose sharing a write changes: a bot's, by id, or every bot's and room's of a department whose people change. */
export type SharingSubject = string | { department: string };

export interface MemberStream {
  viewer: Viewer;
  seen: StreamSeen;
}

export interface SharingChangeDeps<Stream extends MemberStream> {
  streams: Iterable<Stream>;
  store(): Pick<Store, "bots" | "groups">;
  visibleTo(viewer: Viewer): VisibleSet;
  forgetVisibility(): void;
  /** Ends every member's stream but the ones to keep. */
  audienceChanged(keep?: ReadonlySet<Stream>): void;
}

interface Reading<Stream> {
  everybody: string;
  /** Each person's open windows and answers; null when a window was shown something else. */
  people: Map<string, { streams: Stream[]; answers: string | null }>;
}

export function endMemberStreams<Stream extends { viewer: Viewer; close(): void }>(streams: Iterable<Stream>, keep?: ReadonlySet<Stream>): void {
  for (const stream of streams) if (stream.viewer.kind === "member" && !keep?.has(stream)) stream.close();
}

const personOf = (viewer: Viewer) => viewer.email?.trim().toLowerCase() ?? "";
const threadIdsOf = (record: BotRecord | GroupRecord) => [record.threadId, ...(record.tasks ?? []).map((task) => task.threadId)];

const sharingOf = ({ id, section, hidden, defaultBot, createdBy, reportsTo, visibility, access }: BotRecord) =>
  ({ id, section, hidden, defaultBot, createdBy, reportsTo, visibility, access });
const audienceOfRoom = ({ id, memberIds, section, peopleOnly, defaultKind, audienceFloor, crossDepartment }: GroupRecord) =>
  ({ id, memberIds, section, peopleOnly, defaultKind, audienceFloor, crossDepartment });

/** What the work gives, or null and a line in the log when it fails. */
export function attempt<T>(work: () => T): T | null {
  try { return work(); } catch (error) {
    console.warn(`sharing change: every open app reloads: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function createSharingChange<Stream extends MemberStream>(deps: SharingChangeDeps<Stream>) {
  function read(subject: SharingSubject): Reading<Stream> {
    deps.forgetVisibility();
    const { bots, groups } = deps.store();
    const department = typeof subject === "string" ? null : sectionKey(subject.department);
    const changed = bots.filter((one) => (department === null ? one.id === subject : sectionKey(one.section) === department));
    if (department === null && !changed.length) throw new Error("no such bot");
    const ids = new Set(changed.map(({ id }) => id));
    const rooms = groups.filter((group) => group.memberIds.some((id) => ids.has(id)) || (department !== null && sectionKey(group.section) === department));
    const sharing = changed.map(sharingOf);
    // Its list lets a person do more than its bots show: open its group, change its people as a Lead.
    const standings = department === null ? null : departmentStandings(department);

    let everybody: string | null = null;
    const people: Reading<Stream>["people"] = new Map();
    for (const stream of deps.streams) {
      if (stream.viewer.kind !== "member") continue;
      const visible = deps.visibleTo(stream.viewer);
      everybody ??= JSON.stringify([
        bots.filter((one) => !ids.has(one.id)).map(sharingOf),
        groups.filter((group) => !rooms.includes(group)).map(audienceOfRoom),
        rooms.map((room) => [room.id, room.memberIds]),
        [...changed, ...rooms].flatMap(threadIdsOf).map((threadId) => [threadId, visible.threadBasis(threadId)]),
      ]);
      const person = personOf(stream.viewer);
      const seesBots = sharing.map((bot) => visible.bot(bot.id));
      const seesRooms = rooms.map((room) => visible.group(room.id));
      let own = people.get(person);
      if (!own) people.set(person, own = { streams: [], answers: JSON.stringify([visible.everything, sharing.map((bot, index) => seesBots[index] && memberBot(bot, visible)), seesRooms, standings?.get(person)]) });
      own.streams.push(stream);
      if (sharing.some((bot, index) => stream.seen.bots.has(bot.id) !== seesBots[index]) || rooms.some((room, index) => stream.seen.groups.has(room.id) !== seesRooms[index])) own.answers = null;
    }
    return { everybody: everybody ?? "", people };
  }

  function unchanged(before: Reading<Stream>, after: Reading<Stream>): Set<Stream> {
    const keep = new Set<Stream>();
    if (before.everybody !== after.everybody) return keep;
    for (const [person, now] of after.people) {
      const was = before.people.get(person);
      if (!was || was.answers === null || was.answers !== now.answers) continue;
      if (now.streams.every((stream) => was.streams.includes(stream))) for (const stream of now.streams) keep.add(stream);
    }
    return keep;
  }

  /** The bot's visibility, or a department's list. */
  const visibilityOf = (subject: SharingSubject) => JSON.stringify(typeof subject === "string"
    ? deps.store().bots.find((bot) => bot.id === subject)?.visibility ?? "everyone" : [...departmentStandings(subject.department)]);

  /** Called right before the write; what it returns is called right after, in the same synchronous call. When it never
   * is, because the write failed, a change of the bot's visibility or the list that took effect in memory still ends
   * streams. */
  return function sharingChange(subject: SharingSubject): () => void {
    let before = attempt(() => readingEachListOnce(() => read(subject)));
    const visibility = visibilityOf(subject);
    let settled = false;
    const toKeep = () => {
      const was = before;
      before = null;
      settled = true;
      return (was && attempt(() => unchanged(was, readingEachListOnce(() => read(subject))))) ?? undefined;
    };
    queueMicrotask(() => {
      if (settled) return;
      if (visibilityOf(subject) !== visibility) attempt(() => deps.audienceChanged(toKeep()));
      before = null;
    });
    return () => deps.audienceChanged(toKeep());
  };
}
