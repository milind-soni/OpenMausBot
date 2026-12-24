// The conversations each bot and room has pinned, gathered at the top of the Inbox so the person reaches them
// without leaving it: the last-activity label and open-row mark the finished list uses, plus an unpin button that
// dispatches the official action. Nothing here is stored; `task.pinned` is upstream's own field.
import { Pin, PinOff } from "lucide-react";
import type { Bot, Group } from "@/state/store";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import {
  AttentionFace, attentionOwnerName, attentionRowStatus, crossBotPinnedThreads, isOpenThread, openThreadRow,
  type AttentionThread, type BotFace, type OpenThread,
} from "../SidebarBotActivity";
import { localizedTaskTitle } from "@/lib/task-title";
import { MENU_ICON } from "../menu-recipe";
import { formatUpdatedAt, threadRecency, threadUpdatedLabel } from "../SidebarThreadRow";
import { ThreadRenameField } from "../room-feed/ThreadRenameField";
import { attentionThreadKey, useAttentionThreadRename } from "../thread-rename";
import { renameMenuItem, useThreadRenameMenu } from "../ThreadContextMenu";

/** Pinned conversations from every bot and room, most recently active first, so the label beside a row and the
 * order rows sit in agree. Upstream's cross-bot list orders by sidebar position instead. */
export function pinnedThreadRows(bots: readonly Bot[], groups: readonly Group[], queued: Record<string, unknown[]>): AttentionThread[] {
  return crossBotPinnedThreads([...bots], [...groups], queued)
    .sort((a, b) => threadRecency(b.task) - threadRecency(a.task));
}

export function PinnedThreads({ rows, faces, now, current, onOpen, onUnpin, className = "border-b border-hairline/40 px-1.5 py-1.5" }: {
  rows: readonly AttentionThread[];
  /** The bots' pictures, from botFaces: each row leads with its own. */
  faces: readonly BotFace[];
  /** The clock each row's last-activity label is relative to. */
  now: number;
  /** The conversation the chat window has open, marked like a selected sidebar row. */
  current?: OpenThread;
  onOpen(row: AttentionThread): void;
  onUnpin(row: AttentionThread): void;
  className?: string;
}) {
  const rename = useAttentionThreadRename();
  const list = useThreadRenameMenu(rows, {
    keyOf: attentionThreadKey,
    titleOf: (row) => localizedTaskTitle(row.task.title),
    canRename: (row) => Boolean(rename?.canRename(row)),
    itemsFor: (row, renamable, startRename) => [
      ...(renamable ? [renameMenuItem(startRename)] : []),
      { key: "unpin", label: t("sidebar.bot.unpin"), icon: <PinOff size={16} aria-hidden="true" className={MENU_ICON} />, onSelect: () => onUnpin(row) },
    ],
  });
  if (!rows.length) return null;
  return (
    <section data-inbox-pinned aria-label={t("sidebar.pinnedThreads.title")} className={className}>
      <div className="flex items-center gap-1.5 px-2 py-0.5">
        <Pin size={12} aria-hidden="true" className="shrink-0 text-ink-secondary" />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink-secondary">{t("sidebar.pinnedThreads.title")}</span>
      </div>
      {rows.map((row) => {
        const key = attentionThreadKey(row);
        const name = attentionOwnerName(row);
        const { Icon, colorClass, label: status, active } = attentionRowStatus(row.task);
        const at = threadRecency(row.task);
        const when = threadUpdatedLabel(at, now);
        const meta = active ? `${name} · ${status}` : name;
        const title = localizedTaskTitle(row.task.title);
        const label = t("sidebar.pinnedThreads.item", { title, name: when ? `${meta} · ${when}` : meta });
        const open = isOpenThread(row, current);
        if (list.renamingKey === key && rename) {
          return (
            <div key={key} className={cn("flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px] text-ink", open && openThreadRow)}>
              <AttentionFace entry={row} faces={faces} Icon={active ? Icon : Pin} iconClass={active ? colorClass : "text-ink-tertiary"} />
              <ThreadRenameField title={row.task.title} className="flex-1"
                onDone={(next, refocus) => list.finishRename(row, next, refocus, (title) => rename.onRename(row, title))} />
            </div>
          );
        }
        return (
          <div key={key} className="group/pinned flex w-full items-center">
            <button {...list.rowProps(row)} type="button" aria-label={label} title={label} data-pinned-row
              aria-current={open ? "page" : undefined} data-open-thread={open || undefined} onClick={() => onOpen(row)}
              className={cn("flex min-w-0 flex-1 items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px] text-ink hover:bg-menu-hover", open && openThreadRow)}>
              <AttentionFace entry={row} faces={faces} Icon={active ? Icon : Pin} iconClass={active ? colorClass : "text-ink-tertiary"} />
              <span className="min-w-0 flex-1">
                <span className="block truncate" data-pinned-title>{title}</span>
                <span className="block truncate text-[12px] leading-4 text-ink-secondary">
                  {meta}{when && <> · <time data-pinned-when dateTime={new Date(at).toISOString()} title={formatUpdatedAt(at)}>{when}</time></>}
                </span>
              </span>
            </button>
            <button type="button" data-inbox-unpin aria-label={t("sidebar.bot.unpin")} title={t("sidebar.bot.unpin")}
              onClick={() => onUnpin(row)}
              className="mr-1 flex size-6 shrink-0 items-center justify-center rounded text-ink-secondary opacity-0 hover:bg-raised hover:text-ink focus-visible:opacity-100 group-hover/pinned:opacity-100 max-md:opacity-70 touch:opacity-70">
              <PinOff size={13} aria-hidden="true" />
            </button>
          </div>
        );
      })}
      {list.menu}
    </section>
  );
}
