// Which members' live streams a change to one bot's sharing ends. Security invariant: a stream stays open only when
// what its person may see and do is proven the same just after the write as just before it. That rests on the changed
// bot and its rooms, asked for each person, and on what is the same for everybody: every other bot's sharing, every
// other room, and whose each conversation of the bot and its rooms is. A difference in the latter, a reading that
// failed, or one used outside the write's own synchronous call ends every member's stream. A write that fails after it
// took effect in memory ends the streams it changed something for too. The readings only pick which streams end: what
// anyone may read is never taken from them.
import { memberBot, readingEachListOnce, type StreamSeen, type Viewer, type VisibleSet } from "../bot-visibility.ts";
import type { BotRecord, GroupRecord, Store } from "../store.ts";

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

export function createSharingChange<Stream extends MemberStream>(deps: SharingChangeDeps<Stream>) {
  function read(botId: string): Reading<Stream> {
    deps.forgetVisibility();
    const { bots, groups } = deps.store();
    const bot = bots.find((one) => one.id === botId);
    if (!bot) throw new Error("no such bot");
    const rooms = groups.filter((group) => group.memberIds.includes(botId));
    const sharing = sharingOf(bot);

    let everybody: string | null = null;
    const people: Reading<Stream>["people"] = new Map();
    for (const stream of deps.streams) {
      if (stream.viewer.kind !== "member") continue;
      const visible = deps.visibleTo(stream.viewer);
      everybody ??= JSON.stringify([
        bots.filter((one) => one !== bot).map(sharingOf),
        groups.filter((group) => !rooms.includes(group)).map(audienceOfRoom),
        rooms.map((room) => [room.id, room.memberIds]),
        [bot, ...rooms].flatMap(threadIdsOf).map((threadId) => [threadId, visible.threadBasis(threadId)]),
      ]);
      const person = personOf(stream.viewer);
      const seesBot = visible.bot(botId);
      const seesRooms = rooms.map((room) => visible.group(room.id));
      let own = people.get(person);
      if (!own) people.set(person, own = { streams: [], answers: JSON.stringify([visible.everything, seesBot && memberBot(sharing, visible), seesRooms]) });
      own.streams.push(stream);
      if (stream.seen.bots.has(botId) !== seesBot || rooms.some((room, index) => stream.seen.groups.has(room.id) !== seesRooms[index])) own.answers = null;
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

  const attempt = <T>(work: () => T): T | null => {
    try { return work(); } catch (error) {
      console.warn(`sharing change: every open app reloads: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };

  /** Called right before the write; what it returns is called right after, in the same synchronous call. When it never
   * is, because the write failed, a change of the bot's visibility that took effect in memory still ends streams. */
  return function sharingChange(botId: string): () => void {
    let before = attempt(() => readingEachListOnce(() => read(botId)));
    const visibilityOf = () => JSON.stringify(deps.store().bots.find((bot) => bot.id === botId)?.visibility ?? "everyone");
    const visibility = visibilityOf();
    let settled = false;
    const toKeep = () => {
      const was = before;
      before = null;
      settled = true;
      return (was && attempt(() => unchanged(was, readingEachListOnce(() => read(botId))))) ?? undefined;
    };
    queueMicrotask(() => {
      if (settled) return;
      if (visibilityOf() !== visibility) attempt(() => deps.audienceChanged(toKeep()));
      before = null;
    });
    return () => deps.audienceChanged(toKeep());
  };
}
