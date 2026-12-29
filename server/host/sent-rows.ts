import { hash } from "node:crypto";
import { takesThreadsAlone, type BotFrameForm } from "./bot-frames.ts";
import type { ReplayFrame } from "./sse-replay.ts";

interface Row { threadId: string }
interface Sent { rows: Map<string, string>; counts: string }

/** An app puts conversations it does not know in front of those it has, and keeps the rest in place. */
const onlyNewOnesInFront = (before: readonly string[], now: readonly string[]): boolean => {
  const added = now.length - before.length, had = new Set(before);
  return added >= 0 && now.every((threadId, index) => (index < added ? !had.has(threadId) : threadId === before[index - added]));
};

/** What each open stream was last sent of each bot's conversations, for streams narrowed to what one person may see:
 * their copy of a bot is worked out from the whole bot, and then goes without the conversations that stream already has. */
export function createSentRows() {
  const streams = new WeakMap<object, Map<string, Sent>>();
  let event: ReplayFrame | undefined, digests = new WeakMap<object, string>();
  /** Every stream of one event is sent mostly the same rows. */
  const digest = (row: object): string => {
    let known = digests.get(row);
    if (known === undefined) digests.set(row, known = hash("sha1", JSON.stringify(row), "base64"));
    return known;
  };

  return {
    /** `view`: a live frame as this stream's person sees it, about to be sent. Returns it with only the conversations that
     * changed (`tasksPartial`), or null when it goes as it is: another kind, a stream that does not take such frames, the
     * first of this bot on this stream, a change sent whole to everyone, and one that takes a conversation away or moves it. */
    trim(stream: { frames: BotFrameForm }, frame: ReplayFrame, view: Record<string, unknown>): Record<string, unknown> | null {
      if (!takesThreadsAlone(stream.frames, false)) return null;
      if (view.kind === "bot.deleted") streams.get(stream)?.delete(String(view.botId));
      if (view.kind !== "bot") return null;
      if (event !== frame) {
        event = frame;
        digests = new WeakMap();
      }
      const bot = view.bot as { id: string; tasks?: readonly Row[]; threadCounts?: unknown };
      let bots = streams.get(stream);
      if (!bots) streams.set(stream, bots = new Map());
      const before = bots.get(bot.id);
      if (!bot.tasks) {
        bots.delete(bot.id);
        return null;
      }
      const now: Sent = { rows: new Map(bot.tasks.map((row) => [row.threadId, digest(row)])), counts: JSON.stringify(bot.threadCounts) ?? "" };
      bots.set(bot.id, now);
      if (!before || !frame.whole || before.counts !== now.counts) return null;
      if (!onlyNewOnesInFront([...before.rows.keys()], [...now.rows.keys()])) return null;
      // What the event names goes along though it is as it was sent: an answer read in between may have said otherwise.
      const named = new Set((frame.payload?.bot as { tasks?: readonly Row[] } | undefined)?.tasks?.map((row) => row.threadId));
      const tasks = bot.tasks.filter((row) => named.has(row.threadId) || before.rows.get(row.threadId) !== now.rows.get(row.threadId));
      return { ...view, bot: { ...bot, tasks }, tasksPartial: true };
    },
  };
}
