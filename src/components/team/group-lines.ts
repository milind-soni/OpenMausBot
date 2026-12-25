import type { ActivityTranscriptItem } from "@/lib/activity-runs";
import { isLiveReply } from "@/state/live-reply";
import type { Bot, Message } from "@/state/store";
import { serverPrompt } from "../../../shared/room-threads";
import { needsStamp, type BubbleJoin } from "../chat-bubble";
import { botSpeaker, runOpener, voiceOf, type Voice } from "./Said";

export interface GroupLine {
  voice: Voice;
  /** The first of its speaker's run, under their name. */
  opens: boolean;
  /** A day or a long pause stands above it. */
  stamped: boolean;
  join: BubbleJoin;
}

const rowsOf = (item: ActivityTranscriptItem) => (item.kind === "run" ? item.messages : [item.message]);
const isBubble = (item: ActivityTranscriptItem) => item.kind === "message" && item.message.kind === "text" && !item.message.publishedPage && !item.message.template;
const says = (message: Message) => Boolean(message.text?.trim() || message.attachments?.length || isLiveReply(message));

/** How a group chat's rows stand together: whose each is, where a run starts, and which bubbles touch. `showsSteps`:
 * runs of tool steps are drawn. */
export function groupLines(items: readonly ActivityTranscriptItem[], { viewer, bots, showsSteps, unreadIds }: {
  viewer: string | null; bots: readonly Bot[]; showsSteps: boolean; unreadIds: ReadonlySet<string> | null;
}): GroupLine[] {
  const opener = runOpener();
  const divider = unreadIds ? items.findIndex((item) => rowsOf(item).some((row) => unreadIds.has(row.id))) : -1;
  const lines: GroupLine[] = [];
  let above = -1, apart = false;
  items.forEach((item, at) => {
    const first = rowsOf(item)[0]!, previous = items[at - 1];
    const stamped = needsStamp(previous && rowsOf(previous).at(-1), first, true);
    if (item.kind === "message" && serverPrompt(first)) { lines.push({ voice: "own", opens: false, stamped: false, join: { above: false, below: false } }); return; }
    const voice = item.kind === "run" ? first.from ? botSpeaker(bots.find((bot) => bot.id === first.from!.botId), first.from) : null : voiceOf(first, { viewer, bots });
    const line: GroupLine = { voice, opens: false, stamped, join: { above: false, below: false } };
    lines.push(line);
    apart ||= stamped || at === divider;
    if (item.kind === "run" ? !showsSteps : first.kind === "digest" ? !showsSteps : first.kind === "text" && isBubble(item) && !says(first)) return;
    line.opens = opener(voice, apart);
    const touches = above >= 0 && !apart && !line.opens && voice !== null && isBubble(item) && isBubble(items[above]!) && (voice === "own") === (lines[above]!.voice === "own");
    if (touches) { line.join.above = true; lines[above]!.join.below = true; }
    above = at;
    apart = false;
  });
  return lines;
}
