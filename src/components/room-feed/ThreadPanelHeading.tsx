import { ThreadPresenceFaces } from "../TeamPresence";
import { openInboxWork } from "@/state/inbox";
import { groupDisplayName } from "@/lib/group-name";
import { useMemo, useRef, useState } from "react";
import { Check, Copy, Download, MoreHorizontal, Search, Timer, UserCheck } from "lucide-react";
import { requestChatFind } from "@/lib/chat-find";
import { copyTranscriptToClipboard, downloadMarkdownTranscript, formatTranscriptMarkdown, slugifyTranscriptFilename } from "@/lib/export-transcript";
import { t } from "@/lib/i18n";
import { localizedTaskTitle } from "@/lib/task-title";
import { threadRowCloser } from "@/lib/room-thread-close";
import { useThreadOwnerChoices } from "@/lib/room-thread-owner";
import { WORK_INK, type WorkStatus } from "@/lib/room-work";
import type { Group, GroupTask, Message } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useTeamPeople } from "@/state/team-people";
import { useTeamShell } from "@/lib/team-shell";
import { PRESET_TURN_LIMITS, useConversationTurnLimit } from "../ConversationTurnLimit";
import { roomThreadRowActions } from "../SidebarGroupThreadList";
import { RoomAudienceMark } from "../TeamPrivateChatsLine";
import { THREAD_MENU_WIDTH, threadMenuAt, threadUpdatedLabel, useRelativeNow, useThreadRowMenu, type ThreadMenuAt } from "../SidebarThreadRow";
import { PinnedMessagesMenu, pinnedPreview } from "../PinnedMessagesMenu";
import { ThreadRenameField } from "./ThreadRenameField";

const ITEM = "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-ink hover:bg-menu-hover disabled:opacity-40";

/** The title of a room thread open beside its feed, and its menu: what the feed row's menu offers, and what the room's
 * header and menu offered for its one thread before the feed: find, the export (its lines are loaded here) and its
 * time per turn. Under the title, where its piece of work stands when a bot split it off as one. */
export function ThreadPanelHeading({ group, task, messages, working, work, onClose, roomShown = true }: { group: Group; task: GroupTask; messages: readonly Message[]; working: boolean; work?: WorkStatus | null; onClose: () => void;
  /** The room's own header, which says who reads it, is on screen beside the thread. */
  roomShown?: boolean }) {
  const store = useStoreRef(), shell = useTeamShell();
  const dispatch = store.dispatch;
  const remoteClient = window.ogb?.remoteClient?.active === true;
  const pinned = pinnedPreview(messages, task.pinnedMessageId, t("room.aBot"), false);
  const [menu, setMenu] = useState<ThreadMenuAt | null>(null);
  const [renaming, setRenaming] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const title = localizedTaskTitle(task.title);
  const closer = useMemo(() => threadRowCloser(task), [task]);
  const row = useMemo(() => ({ threadId: task.threadId, title: task.title, pinned: task.pinned, archivedAt: task.archivedAt, busy: working, closedBy: closer }),
    [task.threadId, task.title, task.pinned, task.archivedAt, working, closer]);
  const now = useRelativeNow();
  const actions = useMemo(() => roomThreadRowActions(group.id, dispatch), [group.id, dispatch]);
  const teamPeople = useTeamPeople();
  const canOwn = useThreadOwnerChoices(group.id, task.threadId, menu !== null);
  const ownerChoices = useMemo(() => (canOwn ? (teamPeople?.people ?? []).filter((person) => canOwn.has(person.email.toLowerCase())) : []), [teamPeople, canOwn]);
  const markdown = () => formatTranscriptMarkdown({ title: task.title, messages, isGroup: true });
  const limit = useConversationTurnLimit({ ...group, threadId: task.threadId });
  const limits: Array<{ key: string; minutes: number | null; label: string }> = [
    { key: "default", minutes: null, label: t("room.turnLimit.default", { minutes: limit.globalMinutes }) },
    ...PRESET_TURN_LIMITS.map((minutes) => ({ key: String(minutes), minutes, label: t("room.turnLimit.minutes", { minutes }) })),
    ...(limit.saved !== null && !(PRESET_TURN_LIMITS as readonly number[]).includes(limit.saved) ? [{ key: "custom", minutes: limit.saved, label: t("room.turnLimit.minutes", { minutes: limit.saved }) }] : []),
  ];
  const menuSheet = useThreadRowMenu({
    task: row, displayTitle: title, ownerId: group.id, menu, setMenu, actionRef: moreRef,
    onStartRename: () => { setMenu(null); setRenaming(true); },
    onDelete: (thread) => { onClose(); actions.onDelete(thread); },
    onPin: actions.onPin,
    onSetClosed: actions.onSetClosed,
    onArchive: (thread, archivedAt) => { if (archivedAt !== null) onClose(); actions.onArchive(thread, archivedAt); },
    deletable: (group.tasks?.length ?? 1) > 1,
    extra: (done) => <>
      <button type="button" data-thread-find="" className={ITEM} onClick={() => { done(); requestChatFind(task.threadId); }}>
        <Search size={16} aria-hidden="true" />{t("chat.find")}
      </button>
      <button type="button" disabled={messages.length === 0} className={ITEM} onClick={() => { done(); void copyTranscriptToClipboard(markdown()); }}>
        <Copy size={16} aria-hidden="true" />{t("chat.export.copy")}
      </button>
      <button type="button" disabled={messages.length === 0} className={ITEM}
        onClick={() => { done(); downloadMarkdownTranscript(slugifyTranscriptFilename(task.title || groupDisplayName(group)), markdown()); }}>
        <Download size={16} aria-hidden="true" />{t("chat.export.download")}
      </button>
      {ownerChoices.length > 0 && <div data-thread-owner-menu="" className="px-2 pt-1">
        <span className="flex items-center gap-2 text-[12px] font-medium text-ink-secondary"><UserCheck size={16} aria-hidden="true" />{t("room.thread.ownerLabel")}</span>
        <div className="mt-0.5 flex flex-col">
          <button type="button" aria-pressed={!task.owner} className={ITEM} onClick={() => { done(); void actions.onSetOwner(task, null); }}>
            <Check size={14} aria-hidden="true" className={!task.owner ? "" : "invisible"} />{t("room.thread.noOwner")}
          </button>
          {ownerChoices.map((person) => {
            const active = task.owner?.email?.toLowerCase() === person.email.toLowerCase() || task.owner?.id === person.email;
            return <button key={person.email} type="button" aria-pressed={active} className={ITEM}
              onClick={() => { done(); void actions.onSetOwner(task, { id: person.email, name: person.name, email: person.email }); }}>
              <Check size={14} aria-hidden="true" className={active ? "" : "invisible"} /><span className="truncate">{person.name}</span>
            </button>;
          })}
        </div>
      </div>}
      <div data-thread-turn-limit="" className="px-2 pt-1">
        <span className="flex items-center gap-2 text-[12px] font-medium text-ink-secondary"><Timer size={16} aria-hidden="true" />{t("room.panel.turnLimit")}</span>
        <div className="mt-0.5 flex flex-col">
          {limits.map((option) => (
            <button key={option.key} type="button" aria-pressed={limit.saved === option.minutes} className={ITEM} onClick={() => { done(); limit.save(option.minutes); }}>
              <Check size={14} aria-hidden="true" className={limit.saved === option.minutes ? "" : "invisible"} />{option.label}
            </button>
          ))}
        </div>
      </div>
    </>,
  });
  if (shell) return <h2 data-replies-heading="" title={title} className="min-w-0 flex-1 truncate text-[15px] font-normal leading-5 text-ink">{t("room.feed.replies")}</h2>;
  return <>
    <div className="min-w-0 flex-1">
      {renaming
        ? <ThreadRenameField title={task.title} className="block h-5 w-full px-1 py-0 text-[15px] font-semibold leading-5" onDone={(next) => { setRenaming(false); if (next) actions.onRename(task, next); }} />
        : <div className="flex min-w-0 items-center gap-1.5"><h2 dir="auto" title={title} className="truncate text-[15px] font-semibold leading-5 text-ink">{title}</h2>{!roomShown && <RoomAudienceMark />}</div>}
      {closer
        ? <p data-thread-closed="" className="truncate text-[12px] leading-4 text-ink-tertiary">
          {t("room.thread.closedBy", { name: closer.name, when: threadUpdatedLabel(closer.at, now) })}
          {task.owner && <> · <span data-thread-owner={task.owner.id}>{t("room.thread.owner", { name: task.owner.name })}</span></>}
          {work && <> · <button type="button" data-thread-work={work.kind} title={t("home.view")} className={WORK_INK[work.kind] + " hover:underline"} onClick={() => openInboxWork({ threadId: task.threadId })}>{work.label}</button></>}
        </p>
        : <p className="truncate text-[12px] leading-4 text-ink-secondary">
          <span dir="auto">{groupDisplayName(group)}</span>
          {task.owner && <> · <span data-thread-owner={task.owner.id}>{t("room.thread.owner", { name: task.owner.name })}</span></>}
          {work && <> · <button type="button" data-thread-work={work.kind} title={t("home.view")} className={WORK_INK[work.kind] + " hover:underline"} onClick={() => openInboxWork({ threadId: task.threadId })}>{work.label}</button></>}
        </p>}
    </div>
    {teamPeople?.presence && <ThreadPresenceFaces threadId={task.threadId} />}
    {closer && <button type="button" data-thread-reopen="" className="ui-button ui-button-sm shrink-0" onClick={() => actions.onSetClosed(task, false)}>{t("task.reopenThread")}</button>}
    <PinnedMessagesMenu
      pins={pinned}
      triggerClassName="transition-colors hover:bg-ink/[0.06]"
      onJump={(messageId) => dispatch({ type: "focusMessage", threadId: task.threadId, messageId })}
      onUnpin={remoteClient ? undefined : () => dispatch({ type: "pinGroupMessage", groupId: group.id, threadId: task.threadId, messageId: "" })}
    />
    <button ref={moreRef} type="button" aria-label={t("task.actions", { title })} title={t("task.actions", { title })} aria-expanded={Boolean(menu)}
      className="ui-icon-button shrink-0"
      onClick={(event) => { if (menu) { setMenu(null); return; } const rect = event.currentTarget.getBoundingClientRect(); setMenu(threadMenuAt(rect.right - THREAD_MENU_WIDTH, rect.bottom)); }}>
      <MoreHorizontal size={16} aria-hidden="true" />
    </button>
    {menuSheet}
  </>;
}
