import { memo, useMemo, type ReactNode } from "react";
import { BellDot, Copy, Reply, Trash2 } from "lucide-react";

import { splitTranscriptCitations, withoutCutCitationMarker } from "@/lib/citations";
import { cn } from "@/lib/cn";
import { splitTranscriptAttachments } from "@/lib/composer-attachments";
import { copyText } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { plainPreviewText } from "@/lib/plain-preview";
import { formatTime, type Bot, type Message } from "@/state/store";
import type { RoomThreadSpeaker } from "../../../shared/room-threads";
import { stripLeakedSystemHarnessMessages } from "../../../shared/system-message-guard.ts";
import { BotAvatar } from "../Avatar";
import { needsStamp, type BubbleJoin } from "../chat-bubble";
import { ChatMarkdown } from "../ChatMarkdown";
import { MessageActions, ReplyAction } from "../MessageActions";
import type { FeedRowActions, FeedRowData } from "../room-feed/RoomFeedRow";
import { threadUpdatedLabel } from "../SidebarThreadRow";
import { ThreadRefText } from "../ThreadRefs";
import { TurnPresence } from "../TurnPresence";
import { botSpeaker, personSpeaker, runOpener, Said, type Voice } from "./Said";
import { TeamLine } from "./TeamLine";

const LONG_CHARS = 280;
const LONG_LINES = 4;
const ICON = { size: 16, "aria-hidden": true } as const;

export function feedVoice(speaker: RoomThreadSpeaker, viewer: string | null, bots: readonly Bot[]): Exclude<Voice, null> {
  if ("botId" in speaker) return botSpeaker(bots.find((bot) => bot.id === speaker.botId), { botId: speaker.botId, name: t("room.aBot") });
  const { id } = speaker.person, name = speaker.person.name?.trim();
  return !name || (id && id === viewer) ? "own" : personSpeaker(name, id);
}

/** What a line says, without the markers an attachment or a quote leaves in a person's text. */
function wordsOf(line: { text: string; clipped?: boolean }, bot: boolean): string {
  const text = (bot ? stripLeakedSystemHarnessMessages(line.text) : splitTranscriptAttachments(splitTranscriptCitations(line.clipped ? withoutCutCitationMarker(line.text) : line.text).display).display).trim();
  return text && line.clipped ? `${text}…` : text;
}

const placed = (voice: Exclude<Voice, null>, opens: boolean, line: ReactNode) => voice === "own" ? line : <Said who={voice} opens={opens}>{line}</Said>;

export interface FeedLine { voice: Exclude<Voice, null>; opens: boolean; stamped: boolean; join: BubbleJoin }

const hasReplies = (row: FeedRowData) => row.replies > 0 || row.working || row.mark !== null;

/** How the feed's messages stand together: whose each is, where a run starts, and which bubbles touch. A message with
 * replies under it ends its run. */
export function feedLines(rows: readonly FeedRowData[], viewer: string | null, bots: readonly Bot[]): FeedLine[] {
  const opener = runOpener();
  const lines: FeedLine[] = [];
  rows.forEach((row, at) => {
    const above = rows[at - 1], voice = feedVoice(row.speaker, viewer, bots);
    const stamped = needsStamp(above && ({ at: above.at } as Message), { at: row.at } as Message, true);
    const apart = stamped || Boolean(above && hasReplies(above));
    const opens = opener(voice, apart), join = { above: false, below: false };
    if (above && !apart && !opens && (voice === "own") === (lines[at - 1]!.voice === "own")) { join.above = true; lines[at - 1]!.join.below = true; }
    lines.push({ voice, opens, stamped, join });
  });
  return lines;
}

/** A message in a group chat's feed, the last reply to it, and how many there are. The replies open beside the feed. */
export const TeamFeedRow = memo(function TeamFeedRow({ row, voice, opens, joinAbove, joinBelow, bots, viewer, now, open, onOpen, actions, mayDelete }: {
  row: FeedRowData;
  voice: FeedLine["voice"];
  opens: boolean;
  joinAbove: boolean;
  joinBelow: boolean;
  bots: readonly Bot[];
  viewer: string | null;
  now: number;
  open: boolean;
  onOpen: (threadId: string) => void;
  actions: Pick<FeedRowActions, "onMarkUnread" | "onDelete">;
  /** The person may delete anybody's message; their own they always may. */
  mayDelete: boolean;
}) {
  const mine = voice === "own", fromBot = "botId" in row.speaker;
  const words = useMemo(() => wordsOf(row, fromBot), [row, fromBot]);
  const long = words.length > LONG_CHARS || words.split("\n").length > LONG_LINES;
  const last = row.latest?.at(-1), lastBot = Boolean(last && "botId" in last.speaker);
  const answer = last && { voice: feedVoice(last.speaker, viewer, bots), text: wordsOf(last, lastBot) };
  // Cut short, its markdown may have lost an end, so it reads as plain words.
  const formatted = lastBot && !last?.clipped;
  const saved = row.threadId !== "";
  const show = () => onOpen(row.threadId);
  const worker = row.workingBotId ? bots.find((bot) => bot.id === row.workingBotId) : undefined;
  const count = row.replies === 1 ? t("room.feed.replyOne") : t("room.feed.replyMany", { count: row.replies });
  const menu = [
    { key: "reply", icon: <Reply {...ICON} />, label: t("chat.reply"), onSelect: show },
    ...(words ? [{ key: "copy", icon: <Copy {...ICON} />, label: t("chat.copyMessage"), onSelect: () => copyText(words) }] : []),
    ...(row.mark === "unread" ? [] : [{ key: "unread", icon: <BellDot {...ICON} />, label: t("sidebar.bot.markUnread"), onSelect: () => actions.onMarkUnread(row.threadId) }]),
    ...((mine || mayDelete) && !row.working ? [{ key: "delete", icon: <Trash2 {...ICON} />, label: t("common.delete"), onSelect: () => actions.onDelete({ threadId: row.threadId }) }] : []),
  ];
  const first = (
    <TeamLine mine={mine} at={row.at} join={{ above: joinAbove, below: joinBelow }} className="chat-text"
      actions={saved ? <MessageActions side={mine ? "user" : "bot"} time={formatTime(row.at)} menu={menu}><ReplyAction onReply={show} /></MessageActions> : null}>
      <div className={cn(long && "max-h-[calc(5*var(--chat-text-line-height,22px))] overflow-hidden [mask-image:linear-gradient(to_bottom,black_60%,transparent)]")}>
        {!words ? t("room.feed.attachment") : fromBot ? <ChatMarkdown text={words} mentionPeers={bots} everyone /> : <div className="whitespace-pre-wrap"><ThreadRefText text={words} peers={bots} everyone /></div>}
      </div>
    </TeamLine>
  );
  return (
    <li data-feed-thread={row.threadId} aria-current={open ? "true" : undefined} className={cn("flex flex-col gap-3", hasReplies(row) && "mb-3 last:mb-0")}>
      {placed(voice, opens, first)}
      {answer && placed(answer.voice, true, (
        <TeamLine mine={answer.voice === "own"} at={last!.at ?? row.lastReplyAt ?? row.at} actions={null}>
          <div data-feed-answer="" className={cn(!formatted && "line-clamp-4")}>{!answer.text ? t("room.feed.attachment") : formatted ? <ChatMarkdown text={answer.text} mentionPeers={bots} everyone /> : lastBot ? plainPreviewText(answer.text) : <ThreadRefText text={answer.text} peers={bots} everyone />}</div>
        </TeamLine>
      ))}
      {row.working ? (
        <TurnPresence simple close visible avatar={<BotAvatar bot={worker ?? { color: "blue" }} label="" state="working" size={28} forward={false} lookAround={1} trackPointer={false} />} />
      ) : (row.replies > 0 || row.mark) && (
        <button type="button" data-feed-replies="" aria-expanded={open} onClick={show}
          className={cn("-mt-2 flex min-h-7 items-center gap-2 rounded-md px-3 text-[13px] leading-5 text-ink-tertiary hover:text-ink focus-visible:outline-2 focus-visible:outline-focus aria-expanded:text-ink touch:min-h-10",
            mine && (!answer || answer.voice === "own") ? "self-end" : "ms-9 self-start", row.mark && "text-ink")}>
          {row.mark && <span data-feed-mark={row.mark} role="img" aria-label={t("task.unread")} className={cn("size-2 shrink-0 rounded-full bg-accent", row.mark === "waiting" && "hidden")} />}
          {row.mark === "waiting" ? t("sidebar.preview.waiting") : row.replies > 0 ? count : t("task.unread")}
          {row.lastReplyAt !== null && row.mark !== "waiting" && <span className="text-ink-tertiary">{threadUpdatedLabel(row.lastReplyAt, now)}</span>}
        </button>
      )}
    </li>
  );
});
