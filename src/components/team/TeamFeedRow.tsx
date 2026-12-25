import { useMemo, type ReactNode } from "react";
import { BellDot, Copy, Reply, Trash2 } from "lucide-react";

import { splitTranscriptCitations, withoutCutCitationMarker } from "@/lib/citations";
import { cn } from "@/lib/cn";
import { splitTranscriptAttachments } from "@/lib/composer-attachments";
import { copyText } from "@/lib/copy-text";
import { activityPreview } from "@/lib/failed-turn";
import { t } from "@/lib/i18n";
import { memoInLocale } from "@/lib/locale-memo";
import { useOnline } from "@/lib/use-online";
import { formatTime, type Bot, type Message } from "@/state/store";
import { ROOM_THREAD_SPOKEN_CHARS, type RoomThreadLine, type RoomThreadSpeaker } from "../../../shared/room-threads";
import { stripLeakedSystemHarnessMessages } from "../../../shared/system-message-guard.ts";
import { BotAvatar } from "../Avatar";
import { needsStamp, type BubbleJoin } from "../chat-bubble";
import { ChatMarkdown } from "../ChatMarkdown";
import { MessageActions, ReplyAction } from "../MessageActions";
import type { FeedRowActions, FeedRowData } from "../room-feed/RoomFeedRow";
import { threadUpdatedLabel } from "../SidebarThreadRow";
import { ThreadRefText } from "../ThreadRefs";
import { TurnPresence } from "../TurnPresence";
import { useLiveAnswer } from "./live-answer";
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

/** What a bot left in place of an answer, in words for everybody who reads the group. */
export function excuseText({ tool, speaker }: NonNullable<FeedRowData["excuse"]>, bots: readonly Bot[]): string {
  if (!tool.setup) return activityPreview(tool, undefined);
  const botId = speaker && "botId" in speaker ? speaker.botId : null;
  return t("room.feed.aiSignedOut", { bot: bots.find((bot) => bot.id === botId)?.name ?? t("room.aBot") });
}

interface Answer { voice: Voice; text: string; at: number; fromBot: boolean; cut: boolean; quiet?: true }

/** What stands under a message: the answer being written, what a bot left in place of one, or the last reply. An answer is
 * cut at one length while it is written and after, so it never shrinks. */
function answerOf(live: Message | null, excuse: FeedRowData["excuse"], last: RoomThreadLine | undefined, viewer: string | null, bots: readonly Bot[]): Answer | null {
  if (live) {
    const text = stripLeakedSystemHarnessMessages(live.text ?? "").trim(), cut = text.length > ROOM_THREAD_SPOKEN_CHARS;
    return { voice: live.from ? feedVoice({ botId: live.from.botId }, viewer, bots) : null, text: cut ? text.slice(0, ROOM_THREAD_SPOKEN_CHARS) : text, at: live.at, fromBot: true, cut };
  }
  if (excuse) return { voice: excuse.speaker ? feedVoice(excuse.speaker, viewer, bots) : null, text: excuseText(excuse, bots), at: excuse.at, fromBot: true, cut: false, quiet: true };
  if (!last) return null;
  const fromBot = "botId" in last.speaker;
  return { voice: feedVoice(last.speaker, viewer, bots), text: wordsOf(last, fromBot), at: last.at, fromBot, cut: last.clipped === true };
}

const placed = (voice: Voice, opens: boolean, line: ReactNode) => voice === "own" || voice === null ? line : <Said who={voice} opens={opens}>{line}</Said>;

export interface FeedLine { voice: Exclude<Voice, null>; opens: boolean; stamped: boolean; join: BubbleJoin }

const hasReplies = (row: FeedRowData) => row.replies > 0 || row.working || row.mark === "waiting" || row.held === true || row.excuse !== undefined || row.workFor !== undefined;

/** Whether something in the row's thread is not in the feed itself: more than the one reply it draws, the rest of that
 * reply, or something that waits. */
const showsCount = (row: FeedRowData, last: RoomThreadLine | undefined) =>
  row.mark === "waiting" || (row.held === true && row.mark === "unread") || row.replies > 1 || (row.replies === 1 && (!last || last.clipped === true || last.attached === true || row.excuse !== undefined));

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

function Working({ bot }: { bot: Bot | undefined }) {
  return <TurnPresence simple close reserve visible={useOnline()} avatar={<BotAvatar bot={bot ?? { color: "blue" }} label="" state="working" size={28} forward={false} lookAround={1} trackPointer={false} />} />;
}

const FADE = "[mask-image:linear-gradient(to_bottom,black_calc(100%-48px),transparent)]";

export const TeamFeedRow = memoInLocale(function TeamFeedRow({ row, voice, opens, joinAbove, joinBelow, bots, viewer, now, open, onOpen, actions, mayDelete }: {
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
  const last = row.latest?.at(-1), excuse = row.working ? undefined : row.excuse;
  const live = useLiveAnswer(row.threadId, { latest: row.latest, working: row.working, ended: excuse !== undefined }, bots);
  const answer = answerOf(live, excuse, last, viewer, bots);
  const saved = row.threadId !== "";
  const show = () => onOpen(row.threadId);
  const worker = row.workingBotId ? bots.find((bot) => bot.id === row.workingBotId) : undefined;
  const count = row.replies === 1 ? t("room.feed.replyOne") : t("room.feed.replyMany", { count: row.replies });
  const menu = [
    { key: "reply", icon: <Reply {...ICON} />, label: t("chat.reply"), onSelect: show },
    ...(words ? [{ key: "copy", icon: <Copy {...ICON} />, label: t("chat.copyMessage"), onSelect: () => copyText(words) }] : []),
    ...(row.mark === "unread" ? [] : [{ key: "unread", icon: <BellDot {...ICON} />, label: t("sidebar.bot.simple.markUnread"), onSelect: () => actions.onMarkUnread(row.threadId) }]),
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
    <li data-feed-thread={row.threadId} data-feed-mark={row.mark ?? undefined} aria-current={open ? "true" : undefined} className={cn("flex flex-col gap-3", hasReplies(row) && "mb-3 last:mb-0")}>
      {!row.unsaid && placed(voice, opens, first)}
      {row.workFor && !row.unsaid && <p data-feed-work-for="" className={cn("-mt-2 px-3 text-[13px] leading-5 text-ink-tertiary", mine ? "self-end" : "ms-9 self-start")}>
        {row.workFor === t("inbox.work.you") ? t("room.feed.workForYou") : t("room.feed.workFor", { name: row.workFor })}
      </p>}
      {answer && placed(answer.voice, true, (
        <TeamLine mine={answer.voice === "own"} at={answer.at} className={cn("chat-text", answer.quiet && "text-ink-secondary")}
          actions={live ? null : <MessageActions side={answer.voice === "own" ? "user" : "bot"} time={formatTime(answer.at)}
            menu={[{ key: "reply", icon: <Reply {...ICON} />, label: t("chat.reply"), onSelect: show }, { key: "copy", icon: <Copy {...ICON} />, label: t("chat.copyMessage"), onSelect: () => copyText(answer.text) }]}><ReplyAction onReply={show} /></MessageActions>}>
          <div data-feed-answer="" className={cn(answer.cut && FADE, answer.quiet && "first-letter:uppercase")}>{!answer.text ? t("room.feed.attachment") : answer.quiet ? answer.text
            : answer.fromBot ? <ChatMarkdown text={answer.text} mentionPeers={bots} everyone /> : <div className="whitespace-pre-wrap"><ThreadRefText text={answer.text} peers={bots} everyone /></div>}</div>
        </TeamLine>
      ))}
      {row.working && row.mark !== "waiting" ? <Working bot={worker} /> : showsCount(row, last) && (
        <button type="button" data-feed-replies="" aria-expanded={open} onClick={show}
          className={cn("-mt-2 flex min-h-7 items-center gap-2 rounded-md px-3 text-[13px] leading-5 text-ink-tertiary hover:text-ink focus-visible:outline-2 focus-visible:outline-focus aria-expanded:text-ink touch:min-h-10",
            mine && (!answer || answer.voice === "own") ? "self-end" : "ms-9 self-start", row.mark && "text-ink")}>
          {row.mark === "waiting" ? t("sidebar.preview.waiting") : row.replies > 0 ? count : t("task.unread")}
          {row.lastReplyAt !== null && row.mark !== "waiting" && <span className="text-ink-tertiary">{threadUpdatedLabel(row.lastReplyAt, now)}</span>}
          {row.mark === "unread" && <span role="img" aria-label={t("task.unread")} className="size-2 shrink-0 rounded-full bg-accent" />}
        </button>
      )}
    </li>
  );
});
