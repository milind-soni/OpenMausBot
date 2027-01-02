import { useLayoutEffect, useMemo, useRef, useState, type HTMLAttributes, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { BellDot, Copy, Reply, Trash2 } from "lucide-react";

import { cn } from "@/lib/cn";
import { copyText } from "@/lib/copy-text";
import { activityPreview } from "@/lib/failed-turn";
import { intlLocale, t } from "@/lib/i18n";
import { memoInLocale } from "@/lib/locale-memo";
import { useOnline } from "@/lib/use-online";
import type { Bot, Message } from "@/state/store";
import { ROOM_THREAD_SPOKEN_CHARS, type RoomThreadLine, type RoomThreadSpeaker } from "../../../shared/room-threads";
import { stripLeakedSystemHarnessMessages } from "../../../shared/system-message-guard.ts";
import { BotAvatar } from "../Avatar";
import { BOT_BUBBLE_FINISH, needsStamp } from "../chat-bubble";
import { ChatMarkdown } from "../ChatMarkdown";
import { INTERACTIVE, MESSAGE_ROW, MessageActions } from "../MessageActions";
import type { FeedRowActions, FeedRowData } from "../room-feed/RoomFeedRow";
import { threadUpdatedLabel } from "../SidebarThreadRow";
import { ThreadRefText } from "../ThreadRefs";
import { useLiveAnswer } from "./live-answer";
import { postTitle, wordsOf } from "./post-title";
import { botSpeaker, personSpeaker, SpeakerFace, type Speaker, type Voice } from "./Said";

const FACES = 3;
const NOT_A_PRESS = `${INTERACTIVE}, [role=menu], video, audio`;
const ICON = { size: 16, "aria-hidden": true } as const;

export function feedVoice(speaker: RoomThreadSpeaker, viewer: string | null, bots: readonly Bot[]): Exclude<Voice, null> {
  if ("botId" in speaker) return botSpeaker(bots.find((bot) => bot.id === speaker.botId), { botId: speaker.botId, name: t("room.aBot") });
  const { id } = speaker.person, name = speaker.person.name?.trim();
  return !name || (id && id === viewer) ? "own" : personSpeaker(name, id);
}

/** What a bot left in place of an answer, in words for everybody who reads the group. */
export function excuseText({ tool, speaker }: NonNullable<FeedRowData["excuse"]>, bots: readonly Bot[]): string {
  if (!tool.setup) return activityPreview(tool, undefined);
  const botId = speaker && "botId" in speaker ? speaker.botId : null;
  return t("room.feed.aiSignedOut", { bot: bots.find((bot) => bot.id === botId)?.name ?? t("room.aBot") });
}

interface Writer { who: Speaker; name: string }

/** Whoever wrote a line, by face and name: the reader's own reads "You". */
function writerOf(speaker: RoomThreadSpeaker, viewer: string | null, bots: readonly Bot[]): Writer {
  const voice = feedVoice(speaker, viewer, bots);
  if (voice !== "own") return { who: voice, name: voice.name };
  const { id, name } = (speaker as Extract<RoomThreadSpeaker, { person: object }>).person;
  return { who: personSpeaker(name?.trim() || t("chat.you"), id), name: t("chat.you") };
}

interface Answer { writer: Writer | null; text: string; at: number; fromBot: boolean; cut: boolean; quiet?: true }

/** What stands under a post: the answer being written, what a bot left in place of one, or the last reply. An answer is
 * cut at one length while it is written and after, so it never shrinks. */
function answerOf(live: Message | null, excuse: FeedRowData["excuse"], last: RoomThreadLine | undefined, viewer: string | null, bots: readonly Bot[]): Answer | null {
  if (live) {
    const text = stripLeakedSystemHarnessMessages(live.text ?? "").trim(), cut = text.length > ROOM_THREAD_SPOKEN_CHARS;
    return { writer: live.from ? writerOf({ botId: live.from.botId }, viewer, bots) : null, text: cut ? text.slice(0, ROOM_THREAD_SPOKEN_CHARS) : text, at: live.at, fromBot: true, cut };
  }
  if (excuse) return { writer: excuse.speaker ? writerOf(excuse.speaker, viewer, bots) : null, text: excuseText(excuse, bots), at: excuse.at, fromBot: true, cut: false, quiet: true };
  if (!last) return null;
  const fromBot = "botId" in last.speaker;
  return { writer: writerOf(last.speaker, viewer, bots), text: wordsOf(last, fromBot), at: last.at, fromBot, cut: last.clipped === true };
}

/** Which rows a day or a quiet spell stands over. */
export const feedStamps = (rows: readonly FeedRowData[]): boolean[] =>
  rows.map((row, at) => needsStamp(at ? ({ at: rows[at - 1]!.at } as Message) : undefined, { at: row.at } as Message, true));

/** Up to five lines of a text, fading out where there is more: past the fifth, or left out before it got here. */
function Clamped({ cut = false, className, children, ...rest }: { cut?: boolean } & HTMLAttributes<HTMLDivElement>) {
  const box = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
  useLayoutEffect(() => {
    const outer = box.current, inner = content.current;
    if (!outer || !inner) return;
    const measure = () => setOver(outer.scrollHeight > outer.clientHeight + 1);
    measure();
    const sizes = new ResizeObserver(measure);
    sizes.observe(inner);
    return () => sizes.disconnect();
  }, []);
  return (
    <div ref={box} {...rest} dir="auto" data-cut={cut || over ? "" : undefined}
      className={cn("chat-text max-h-[calc(5*var(--chat-text-line-height,22px))] overflow-hidden [overflow-wrap:anywhere] data-cut:[mask-image:linear-gradient(to_bottom,black_60%,transparent)]", className)}>
      <div ref={content}>{children}</div>
    </div>
  );
}

function Words({ text, fromBot, bots }: { text: string; fromBot: boolean; bots: readonly Bot[] }) {
  if (!text) return t("room.feed.attachment");
  return fromBot ? <ChatMarkdown text={text} mentionPeers={bots} everyone /> : <div className="whitespace-pre-wrap"><ThreadRefText text={text} peers={bots} everyone /></div>;
}

/** Up to three of the people and bots who replied, each once; one alone already stands beside the last reply. */
function Repliers({ speakers, viewer, bots }: { speakers: readonly RoomThreadSpeaker[]; viewer: string | null; bots: readonly Bot[] }) {
  const faces = [...new Map(speakers.map((speaker) => writerOf(speaker, viewer, bots).who).map((who) => [who.key, who])).values()].slice(0, FACES);
  if (faces.length < 2) return null;
  return <span aria-hidden="true" data-feed-repliers="" className="flex shrink-0 items-center gap-0.5">{faces.map((who) => <SpeakerFace key={who.key} who={who} size={20} />)}</span>;
}

function State({ children }: { children: ReactNode }) {
  return <span data-feed-state="" className="flex min-w-0 items-center gap-1.5 text-ink-secondary">{children}</span>;
}

/** One post of a group chat: who wrote it, its title and words, the last reply, and how many there are. A press anywhere
 * on it opens it beside the feed; the reply count is that press for a keyboard and a screen reader. */
export const TeamFeedRow = memoInLocale(function TeamFeedRow({ row, bots, viewer, now, open, onOpen, actions, mayDelete }: {
  row: FeedRowData;
  bots: readonly Bot[];
  viewer: string | null;
  now: number;
  open: boolean;
  onOpen: (threadId: string) => void;
  actions: Pick<FeedRowActions, "onMarkUnread" | "onDelete">;
  /** The person may delete anybody's post; their own they always may. */
  mayDelete: boolean;
}) {
  const online = useOnline();
  const mine = feedVoice(row.speaker, viewer, bots) === "own", fromBot = "botId" in row.speaker;
  const words = useMemo(() => wordsOf(row, fromBot), [row, fromBot]);
  const last = row.latest?.at(-1), excuse = row.working ? undefined : row.excuse;
  const live = useLiveAnswer(row.threadId, { latest: row.latest, working: row.working, ended: excuse !== undefined }, bots);
  const answer = answerOf(live, excuse, last, viewer, bots);
  const saved = row.threadId !== "";
  const writer = row.unsaid ? null : writerOf(row.speaker, viewer, bots);
  const title = postTitle(row.title, row.unsaid ? "" : words);
  const worker = row.workingBotId ? bots.find((bot) => bot.id === row.workingBotId) : undefined;
  const show = () => { if (saved) onOpen(row.threadId); };
  const closesMenu = useRef(false);
  const pressStarts = (event: PointerEvent) => { closesMenu.current = Boolean(event.currentTarget.closest("ol")?.querySelector("[role=menu]")); };
  const press = (event: MouseEvent) => {
    const target = event.target as Element, own = event.currentTarget.contains(target);
    if (!own || closesMenu.current || event.defaultPrevented || target.closest(NOT_A_PRESS) || window.getSelection()?.toString()) return;
    show();
  };
  const menu = [
    { key: "reply", icon: <Reply {...ICON} />, label: t("chat.reply"), onSelect: show },
    ...(words && !row.unsaid ? [{ key: "copy", icon: <Copy {...ICON} />, label: t("chat.copyMessage"), onSelect: () => copyText(words) }] : []),
    ...(answer?.text && !live && !answer.cut && !answer.quiet ? [{ key: "copy-reply", icon: <Copy {...ICON} />, label: t("room.feed.copyReply"), onSelect: () => copyText(answer.text) }] : []),
    ...(row.mark === "unread" ? [] : [{ key: "unread", icon: <BellDot {...ICON} />, label: t("sidebar.bot.simple.markUnread"), onSelect: () => actions.onMarkUnread(row.threadId) }]),
    ...((mine || mayDelete) && !row.working ? [{ key: "delete", icon: <Trash2 {...ICON} />, label: t("common.delete"), onSelect: () => actions.onDelete({ threadId: row.threadId }) }] : []),
  ];
  return (
    <li data-feed-thread={row.threadId} data-feed-mark={row.mark ?? undefined} aria-current={open ? "true" : undefined} className="relative has-[[data-shown=true]]:z-20 has-[[role=menu]]:z-30">
      <article {...{ [MESSAGE_ROW]: "" }} data-chat-bubble="post" onPointerDownCapture={pressStarts} onClick={press}
        className={cn("relative flex flex-col rounded-[18px] bg-card px-4 pb-2 pt-3 text-[15px] leading-[22px] text-ink transition-colors duration-[120ms] motion-reduce:transition-none",
          saved && "cursor-pointer", open ? "bg-raised" : cn(BOT_BUBBLE_FINISH, saved && "hover:bg-raised"))}>
        <header className="flex min-h-7 min-w-0 items-center gap-2 pe-8">
          {writer && <><SpeakerFace who={writer.who} size={24} /><span data-feed-writer="" dir="auto" className="min-w-0 truncate text-[14px] font-medium leading-5">{writer.name}</span></>}
          <time dateTime={new Date(row.at).toISOString()} title={new Date(row.at).toLocaleString(intlLocale())} className="shrink-0 text-[13px] leading-5 tabular-nums text-ink-tertiary">{threadUpdatedLabel(row.at, now)}</time>
        </header>
        {saved && <MessageActions side="user" menu={menu} className="absolute end-2.5 top-3 pb-0 max-md:bottom-auto max-md:start-auto touch:bottom-auto touch:start-auto" />}
        {title && <h3 data-feed-title="" dir="auto" className="mt-1.5 line-clamp-2 text-[16px] font-semibold leading-[22px] [overflow-wrap:anywhere]">{title}</h3>}
        {!row.unsaid && <Clamped data-feed-words="" className={cn("mt-1", title && "text-ink-secondary")}><Words text={words} fromBot={fromBot} bots={bots} /></Clamped>}
        {answer && (
          <div data-feed-reply="" className="mt-2.5 flex min-w-0 gap-2 border-t border-ink/[0.07] pt-2.5">
            {answer.writer && <span className="mt-px flex shrink-0"><SpeakerFace who={answer.writer.who} size={20} /></span>}
            <div className="min-w-0 flex-1">
              {answer.writer && <span data-feed-writer="" dir="auto" className="block truncate text-[13px] leading-5 text-ink-secondary">{answer.writer.name}</span>}
              <Clamped data-feed-answer="" cut={answer.cut} className={answer.quiet && "text-ink-secondary first-letter:uppercase"}>
                {answer.quiet ? answer.text : <Words text={answer.text} fromBot={answer.fromBot} bots={bots} />}
              </Clamped>
            </div>
          </div>
        )}
        {saved && (
          <footer className="mt-1 flex min-h-8 min-w-0 flex-wrap items-center justify-between gap-x-3 text-[13px] leading-5 text-ink-tertiary">
            <button type="button" data-feed-replies="" aria-expanded={open} onClick={show}
              className="-ms-1.5 flex min-h-7 min-w-0 items-center gap-2 rounded-md px-1.5 hover:text-ink focus-visible:outline-2 focus-visible:outline-focus touch:min-h-10">
              <Repliers speakers={row.repliers} viewer={viewer} bots={bots} />
              <span className={cn("shrink-0", row.replies > 0 && "text-ink-secondary", row.mark === "unread" && "text-ink")}>
                {row.replies === 0 ? t("chat.reply") : row.replies === 1 ? t("room.feed.replyOne") : t("room.feed.replyMany", { count: row.replies })}
              </span>
              {row.lastReplyAt !== null && <span className="truncate">{threadUpdatedLabel(row.lastReplyAt, now)}</span>}
              {row.mark === "unread" && <span role="img" aria-label={t("task.unread")} className="size-2 shrink-0 rounded-full bg-accent" />}
            </button>
            {row.mark === "waiting" ? <State><span className="text-ink">{t("sidebar.preview.waiting")}</span></State>
              : row.working && online ? <State>
                <BotAvatar bot={worker ?? { color: "blue" }} label="" state="working" size={20} forward={false} lookAround={1} trackPointer={false} />
                <span className="truncate">{worker ? t("sidebar.preview.botWorking", { name: worker.name }) : t("sidebar.preview.working")}</span>
              </State>
              : row.workFor && <span data-feed-work-for="" className="min-w-0 truncate">{row.workFor === t("inbox.work.you") ? t("room.feed.workForYou") : t("room.feed.workFor", { name: row.workFor })}</span>}
          </footer>
        )}
      </article>
    </li>
  );
});
