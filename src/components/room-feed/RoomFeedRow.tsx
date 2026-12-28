import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { BellDot, MoreHorizontal, Pin } from "lucide-react";
import type { RoomThreadLine, RoomThreadSpeaker, RoomThreadSummary } from "../../../shared/room-threads";
import { splitTranscriptCitations, withoutCutCitationMarker } from "@/lib/citations";
import { cn } from "@/lib/cn";
import { splitTranscriptAttachments } from "@/lib/composer-attachments";
import { opensRowMenuFromKey } from "@/lib/bulk-select";
import { plainPreviewText } from "@/lib/plain-preview";
import { intlLocale, t } from "@/lib/i18n";
import { MAUS_COLOR_NAMES } from "@/lib/mascot";
import { WORK_INK, type WorkStatus } from "@/lib/room-work";
import type { Bot, RoomThreadOwner, ThreadCloser } from "@/state/store";
import { stripLeakedSystemHarnessMessages } from "../../../shared/system-message-guard.ts";
import { BotAvatar } from "../Avatar";
import { ChatMarkdown } from "../ChatMarkdown";
import { THREAD_MENU_WIDTH, threadMenuAt, threadUpdatedLabel, useThreadRowMenu, type ThreadMenuAt } from "../SidebarThreadRow";
import { contextMenuFromKey, contextMenuFromMouse, renameMenuItem, ThreadContextMenu, type ContextMenuAt } from "../ThreadContextMenu";
import { ThreadRenameField } from "./ThreadRenameField";
import { PersonFace } from "../TeamOwner";
import { ThreadRefText } from "../ThreadRefs";
import { localizedTaskTitle } from "@/lib/task-title";

export interface FeedRowData {
  threadId: string;
  speaker: RoomThreadSpeaker;
  text: string;
  clipped?: boolean;
  /** Nobody has said anything in it yet, so it has no first line to draw. */
  unsaid?: true;
  at: number;
  replies: number;
  lastReplyAt: number | null;
  repliers: RoomThreadSpeaker[];
  /** The thread's last replies, oldest first, shown under its first line. */
  latest?: RoomThreadLine[];
  /** Waiting for the person wins over unread. */
  mark: "waiting" | "unread" | null;
  /** The person marked it unread themselves. */
  held?: boolean;
  /** What stands at its end in place of an answer. */
  excuse?: RoomThreadSummary["excuse"];
  /** The bot answering in it now. */
  workingBotId: string | null;
  working: boolean;
  /** Its thread's title, which the row's menu renames; none for a line still on its way. */
  title?: string;
  /** A person named the thread, so the row shows that title above its first line. */
  named?: boolean;
  pinned?: boolean;
  archived?: boolean;
  /** Its work was marked finished; a new line opens it again. */
  closedBy?: ThreadCloser;
  /** The person currently owning this thread, if assigned. */
  owner?: RoomThreadOwner;
  /** Where its piece of work stands, when a bot split it off as one. */
  work?: WorkStatus | null;
  /** Whom that work was given to. */
  workFor?: string;
}

/** What a thread row's menu does, the same as the sidebar's room thread rows. */
export interface FeedRowActions {
  onMarkUnread: (threadId: string) => void;
  onRename: (task: { threadId: string }, title: string) => void;
  onDelete: (task: { threadId: string }) => void;
  onPin: (task: { threadId: string; title: string }, pinned: boolean) => void;
  onArchive: (task: { threadId: string }, archivedAt: number | null) => void;
  onSetClosed: (task: { threadId: string }, closed: boolean) => void;
  /** False while the room has only this thread, which it keeps. */
  deletable: boolean;
}

const FACES = 3;
const LONG_CHARS = 280;
const LONG_LINES = 4;

interface Who { key: string; name: string; bot?: Bot; personId?: string; picture?: string }

function who(speaker: RoomThreadSpeaker, bots: readonly Bot[], you: string, yourPicture?: string): Who {
  if ("botId" in speaker) {
    const bot = bots.find((candidate) => candidate.id === speaker.botId);
    return { key: `bot:${speaker.botId}`, name: bot?.name ?? t("room.aBot"), bot };
  }
  const { id } = speaker.person, named = speaker.person.name?.trim();
  const name = named || you;
  return { key: `person:${id ?? name}`, name, personId: id, picture: id || named ? undefined : yourPicture };
}

function Face({ who: speaker, size }: { who: Who; size: number }) {
  if (speaker.key.startsWith("bot:")) {
    return <BotAvatar bot={speaker.bot ?? { name: speaker.name, color: "blue" }} state="happy" size={size} motion="none" motionKey={0} animated={false} />;
  }
  return <PersonFace person={{ email: speaker.personId ?? speaker.name, name: speaker.name, role: "member", pictureUrl: speaker.picture }} size={size} />;
}

function Name({ who: speaker }: { who: Who }) {
  const color = speaker.bot?.color;
  const known = (MAUS_COLOR_NAMES as readonly string[]).includes(color ?? "");
  return <span dir="auto" data-bot-color={known ? color : undefined}
    className={cn("min-w-0 truncate text-[13px] font-semibold leading-[18px]", known ? "bot-identity" : "text-ink-secondary")}>{speaker.name}</span>;
}

/** What a line says, without the markers an attachment or a quote leaves in a person's text. */
function previewText(line: { text: string; clipped?: boolean }, bot: boolean): string {
  const text = bot ? stripLeakedSystemHarnessMessages(line.text) : splitTranscriptAttachments(splitTranscriptCitations(line.clipped ? withoutCutCitationMarker(line.text) : line.text).display).display;
  const trimmed = text.trim();
  if (!trimmed) return "";
  return line.clipped ? `${trimmed.trimEnd()}…` : trimmed;
}

/** One thread in a room's feed: its first line and who said it, its last replies, then how many replies it has, who
 * wrote them and when the last came. The whole row opens the thread beside the feed. */
export const RoomFeedRow = memo(function RoomFeedRow({ row, groupId, bots, you, yourPicture, now, open, onOpen, actions, onRename }: {
  row: FeedRowData;
  /** The room, which the menu's thread link names. */
  groupId: string;
  bots: readonly Bot[];
  /** What a person whose lines carry no name is called: the profile's name. */
  you: string;
  /** The profile's photo, drawn for the same person. */
  yourPicture?: string;
  now: number;
  open: boolean;
  onOpen: (threadId: string) => void;
  actions?: FeedRowActions;
  /** Renames the thread from a right-click when the row has no `actions` menu. */
  onRename?: (task: { threadId: string }, title: string) => void;
}) {
  const speaker = row.unsaid ? null : who(row.speaker, bots, you, yourPicture);
  const [menu, setMenu] = useState<ThreadMenuAt | null>(null);
  const [renameMenu, setRenameMenu] = useState<ContextMenuAt | null>(null);
  const [renaming, setRenaming] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const rowRef = useRef<HTMLButtonElement>(null);
  const baseTitle = row.title !== undefined && row.threadId !== "" ? row.title : undefined;
  const titled = actions ? baseTitle : undefined;
  const renamableTitle = actions || onRename ? baseTitle : undefined;
  useEffect(() => {
    if (titled !== undefined || renamableTitle === undefined) setRenameMenu(null);
    if (renamableTitle === undefined) setRenaming(false);
  }, [titled, renamableTitle]);
  const task = useMemo(() => ({ threadId: row.threadId, title: renamableTitle ?? "", pinned: row.pinned, archivedAt: row.archived ? 0 : undefined, busy: row.working, closedBy: row.closedBy }),
    [row.threadId, renamableTitle, row.pinned, row.archived, row.working, row.closedBy]);
  // A name a person gave is shown as typed everywhere, the action labels included.
  const title = row.title ?? "";
  const actionTitle = row.named ? title : localizedTaskTitle(title);
  const menuSheet = useThreadRowMenu({ task, displayTitle: actionTitle, ownerId: groupId, menu, setMenu, actionRef: moreRef,
    onStartRename: () => { setMenu(null); setRenaming(true); }, onDelete: actions?.onDelete ?? (() => {}), onPin: actions?.onPin, onArchive: actions?.onArchive, onSetClosed: actions?.onSetClosed,
    extra: actions && row.mark !== "unread" ? (close) => (
      <button type="button" onClick={() => { close(); actions.onMarkUnread(row.threadId); }}
        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-ink hover:bg-menu-hover">
        <BellDot size={16} />{t("sidebar.bot.markUnread")}
      </button>
    ) : undefined,
    deletable: actions?.deletable !== false });
  const fromBot = "botId" in row.speaker;
  const text = useMemo(() => previewText(row, fromBot), [row, fromBot]);
  // A name a person gave shows as typed; one equal to the first line as drawn would only repeat it.
  const firstLine = text.split("\n", 1)[0]!;
  const heading = !speaker ? actionTitle || t("task.untitledChat")
    : row.named && row.title && row.title.trim() !== (fromBot ? plainPreviewText(firstLine) : firstLine).trim() ? row.title : undefined;
  const long = text.length > LONG_CHARS || text.split("\n").length > LONG_LINES;
  const repliers = useMemo(() => {
    const seen = new Set<string>();
    return row.repliers.map((one) => who(one, bots, you, yourPicture)).filter((one) => !seen.has(one.key) && Boolean(seen.add(one.key))).slice(0, FACES);
  }, [row.repliers, bots, you, yourPicture]);
  const latest = useMemo(() => (row.latest ?? []).map((line) => {
    const fromBotLine = "botId" in line.speaker;
    const said = previewText(line, fromBotLine);
    return { who: who(line.speaker, bots, you, yourPicture), bot: fromBotLine, text: fromBotLine ? plainPreviewText(said) : said };
  }), [row.latest, bots, you, yourPicture]);
  const workingBot = row.workingBotId ? bots.find((bot) => bot.id === row.workingBotId) : undefined;
  const replies = row.replies === 1 ? t("room.feed.replyOne") : t("room.feed.replyMany", { count: row.replies });
  const markLabel = row.mark === "waiting" ? t("sidebar.preview.waiting") : row.mark === "unread" ? t("task.unread") : null;
  // A work status stands where "Closed" would; a bot working on it now is already said by the line under it.
  const work = row.work && !row.archived && !(row.work.kind === "working" && row.working) ? row.work : null;
  const label = [heading, speaker?.name, speaker && (text || t("room.feed.attachment")), ...latest.map((line) => `${line.who.name}, ${line.text || t("room.feed.attachment")}`), row.replies > 0 ? replies : t("room.feed.noReplies"), row.owner ? t("room.thread.owner", { name: row.owner.name }) : null, work ? work.label : row.closedBy ? t("task.closed") : null, markLabel].filter(Boolean).join(", ");
  const quiet = row.archived || Boolean(row.closedBy);
  const openMenuAt = (x: number, y: number) => setMenu(threadMenuAt(x, y));
  const onRowContextMenu = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (titled !== undefined) { event.preventDefault(); openMenuAt(event.clientX, event.clientY); return; }
    if (renamableTitle !== undefined) setRenameMenu(contextMenuFromMouse(event));
  };
  const onRowKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (titled !== undefined) {
      if (!opensRowMenuFromKey(event.key, event.shiftKey, false)) return;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      openMenuAt(rect.left, rect.bottom);
      return;
    }
    if (renamableTitle !== undefined) {
      const at = contextMenuFromKey(event);
      if (at) setRenameMenu(at);
    }
  };
  const rename = (title: string | null, refocus?: boolean) => {
    setRenaming(false);
    if (title) (actions?.onRename ?? onRename)?.(task, title);
    if (refocus) requestAnimationFrame(() => rowRef.current?.focus());
  };
  return (
    <li data-feed-thread={row.threadId} className={cn("group relative flex gap-3 rounded-xl px-3 py-2.5 transition-colors duration-[120ms] motion-reduce:transition-none",
      open || menu || renameMenu ? "bg-raised" : "hover:bg-ink/[0.06] active:bg-ink/[0.08]")}>
      {!renaming && <button ref={rowRef} type="button" aria-label={label} aria-current={open ? "true" : undefined} onClick={() => onOpen(row.threadId)}
        onContextMenu={titled !== undefined || renamableTitle !== undefined ? onRowContextMenu : undefined}
        onKeyDown={titled !== undefined || renamableTitle !== undefined ? onRowKeyDown : undefined}
        className="absolute inset-0 z-[1] rounded-xl" />}
      {speaker && <span className="mt-0.5 flex shrink-0"><Face who={speaker} size={32} /></span>}
      <div inert={!renaming} className="min-w-0 flex-1">
        <div className={cn("flex min-w-0 items-baseline gap-2", titled === undefined ? "pe-5" : "pe-8")}>
          {speaker && <Name who={speaker} />}
          <time dateTime={new Date(row.at).toISOString()} title={new Date(row.at).toLocaleString(intlLocale())}
            className="shrink-0 text-[12px] font-medium leading-4 text-ink-tertiary tabular-nums">{threadUpdatedLabel(row.at, now)}</time>
          {row.pinned && <Pin size={11} data-feed-pinned="" className="shrink-0 self-center text-ink-secondary" aria-label={t("sidebar.bot.pin")} />}
          {row.owner && <span data-feed-owner={row.owner.id} className="min-w-0 truncate text-[12px] leading-4 text-ink-secondary">{t("room.thread.owner", { name: row.owner.name })}</span>}
          {row.archived ? <span className="min-w-0 truncate text-[12px] leading-4 text-ink-tertiary">{t("task.archived")}</span>
            : work ? <span data-feed-work={work.kind} className={cn("min-w-0 truncate text-[12px] leading-4", WORK_INK[work.kind])}>{work.label}</span>
              : row.closedBy && <span data-feed-closed="" className="min-w-0 truncate text-[12px] leading-4 text-ink-tertiary">{t("task.closed")}</span>}
          {markLabel && <span aria-hidden="true" data-feed-mark={row.mark} title={markLabel}
            className={cn("size-2 shrink-0 self-center rounded-full", row.mark === "waiting" ? "bg-warning" : "bg-accent")} />}
        </div>
        {renaming && renamableTitle !== undefined ? <ThreadRenameField title={renamableTitle} onDone={rename} className="mt-1 w-full" /> : (<>
          {heading && <div dir="auto" data-feed-title="" className="mt-0.5 truncate text-[15px] font-semibold leading-[22px] text-ink">{heading}</div>}
          {speaker && <div dir="auto" className={cn("chat-text mt-0.5 text-[15px] leading-[22px] text-ink [overflow-wrap:anywhere]",
            long && "max-h-[calc(5*var(--chat-text-line-height,22px))] overflow-hidden [mask-image:linear-gradient(to_bottom,black_60%,transparent)]", !text && "text-ink-secondary", quiet && "text-ink-secondary")}>
            {!text ? t("room.feed.attachment")
              : fromBot ? <ChatMarkdown text={text} mentionPeers={bots} everyone />
                : <div className="whitespace-pre-wrap"><ThreadRefText text={text} peers={bots} everyone /></div>}
          </div>}
        </>)}
        {!renaming && latest.length > 0 && <ul data-feed-latest="" className="mt-1.5 flex flex-col gap-1 border-s-2 border-ink/[0.08] ps-2.5">
          {latest.map((line, index) => <li key={index} dir="auto" className="flex min-w-0 items-start gap-1.5 text-[13px] leading-[18px]">
            <span className="mt-px inline-flex shrink-0"><Face who={line.who} size={16} /></span>
            <span className="line-clamp-2 min-w-0 text-ink-secondary [overflow-wrap:anywhere]"><span className="font-semibold text-ink">{line.who.name}</span>{" "}
              {!line.text ? t("room.feed.attachment") : line.bot ? line.text : <ThreadRefText text={line.text} peers={bots} everyone />}</span>
          </li>)}
        </ul>}
        <div className="mt-1.5 flex min-w-0 items-center gap-2 text-[12px] leading-4">
          {row.working ? (
            <span className="flex min-w-0 items-center gap-1.5 text-ink-secondary">
              {workingBot && <BotAvatar bot={workingBot} state="working" size={16} motion="none" motionKey={0} animated={false} />}
              <span className="truncate">{workingBot ? t("sidebar.preview.botWorking", { name: workingBot.name }) : t("sidebar.preview.working")}</span>
            </span>
          ) : row.replies > 0 ? (
            <>
              <span aria-hidden="true" data-feed-repliers="" className="flex shrink-0 items-center gap-0.5">
                {repliers.map((one) => <span key={one.key} className="inline-flex"><Face who={one} size={18} /></span>)}
              </span>
              <span className="shrink-0 font-medium text-ink-secondary tabular-nums">{replies}</span>
              {row.lastReplyAt !== null && <span className="min-w-0 truncate text-ink-tertiary">{t("room.feed.lastReply", { when: threadUpdatedLabel(row.lastReplyAt, now) })}</span>}
            </>
          ) : <span className="text-ink-tertiary">{t("room.feed.noReplies")}</span>}
        </div>
      </div>
      {titled !== undefined && !renaming && <button ref={moreRef} type="button" aria-label={t("task.actions", { title: actionTitle })} aria-expanded={Boolean(menu)}
        onClick={(event) => { if (menu) { setMenu(null); return; } const rect = event.currentTarget.getBoundingClientRect(); openMenuAt(rect.right - THREAD_MENU_WIDTH, rect.bottom); }}
        className={cn("absolute end-1.5 top-1.5 z-[2] flex size-7 items-center justify-center rounded-md text-ink-secondary opacity-0 transition-opacity duration-[120ms] hover:bg-ink/[0.06] hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 max-md:opacity-70 touch:size-10 touch:opacity-70 motion-reduce:transition-none",
          menu && "opacity-100")}>
        <MoreHorizontal size={16} aria-hidden="true" />
      </button>}
      {menuSheet}
      {titled === undefined && renamableTitle !== undefined && (
        <ThreadContextMenu menu={renameMenu} label={t("task.actions", { title: actionTitle })}
          items={[renameMenuItem(() => { setRenameMenu(null); setRenaming(true); })]} onClose={() => setRenameMenu(null)} />
      )}
    </li>
  );
});
