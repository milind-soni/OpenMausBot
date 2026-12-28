import { Inbox } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { closeInbox, openInbox, useInboxPanel, useInboxSupport, useInboxView } from "@/state/inbox";
import { useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { activityUnread, forYouCount, inboxFixes } from "./inbox/inbox-view";
import { inboxAttentionEntries, unreadConversations } from "./inbox/InboxActive";

type InboxEntry = { count: number; activity: boolean; shown: string; label: string; open: boolean; toggle: () => void };

function useInboxEntry(onOpened?: () => void): InboxEntry | null {
  const support = useInboxSupport();
  const view = useInboxView();
  const team = useTeamPeople();
  const { open } = useInboxPanel();
  const count = forYouCount(view) + inboxFixes(team?.needsYou, view).length;
  const hasUnreadActivity = activityUnread(view);
  const hasUnreadConversations = useStoreSelector((state) => (
    support !== "no" && count === 0 && !hasUnreadActivity && unreadConversations(inboxAttentionEntries(state, view), view) > 0
  ));
  if (support === "no") return null;
  const activity = count === 0 && (hasUnreadActivity || hasUnreadConversations);
  const shown = count > 9 ? "9+" : String(count);
  const label = count > 0 ? t("inbox.row.count", { count }) : activity ? t("inbox.row.activity") : t("inbox.panel.title");
  const toggle = () => {
    if (open) closeInbox();
    else { openInbox(); onOpened?.(); }
  };
  return { count, activity, shown, label, open, toggle };
}

function RunningDot({ big }: { big: boolean }) {
  return <span data-inbox-running="" aria-hidden="true" className={cn("absolute -bottom-0.5 -right-0.5 rounded-full border-2 border-panel bg-success", big ? "size-3" : "size-2.5")} />;
}

function InboxIconButton({ entry, className, iconSize, running, bigDot = false }: { entry: InboxEntry; className: string; iconSize: number; running: boolean; bigDot?: boolean }) {
  const { count, activity, shown, label, open, toggle } = entry;
  return (
    <button type="button" data-sidebar-inbox={count} data-inbox-activity={activity ? "" : undefined} aria-label={label} title={label} aria-pressed={open} onClick={toggle} className={cn(className, activity && "text-ink")}>
      <Inbox size={iconSize} aria-hidden="true" />
      {count > 0 && <span aria-hidden="true" data-inbox-count className="absolute -right-0.5 -top-0.5 flex min-w-4 items-center justify-center rounded-full bg-warning px-0.5 text-[10px] font-semibold leading-4 text-panel">{shown}</span>}
      {running && <RunningDot big={bigDot} />}
    </button>
  );
}

/** Inbox as one of Simple's top icons, in the look `className` gives it: its count, full ink while there is unread activity, and its running dot. */
export function SidebarInboxButton({ className, iconSize, running }: { className: string; iconSize: number; running: boolean }) {
  const entry = useInboxEntry();
  if (!entry) return null;
  return <InboxIconButton entry={entry} className={cn("relative", className, entry.open && "bg-ink/[0.06] text-ink")} iconSize={iconSize} running={running} />;
}

export function SidebarInboxRow({ icons, large, running, onOpened }: {
  icons: boolean;
  /** Simple's row, sized as its bots' rows are. */
  large: boolean;
  running: boolean;
  onOpened?: () => void;
}) {
  const entry = useInboxEntry(onOpened);
  if (!entry) return null;
  if (icons) {
    return <InboxIconButton entry={entry} iconSize={20} running={running} bigDot
      className={cn("relative mx-auto mb-1 flex size-[46px] shrink-0 items-center justify-center rounded-xl text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus", entry.open && "bg-raised text-ink")} />;
  }
  const { count, activity, shown, label, open, toggle } = entry;
  return (
    <div className={large ? "px-3 pb-1" : "px-2 pb-1"}>
      <button type="button" data-sidebar-inbox={count} data-inbox-activity={activity ? "" : undefined} aria-label={label} title={label} aria-pressed={open} onClick={toggle}
        className={cn("flex w-full min-w-0 items-center rounded-xl text-start outline-none hover:bg-ink/[0.06] focus-visible:ring-2 focus-visible:ring-accent/60", large ? "gap-2.5 p-2" : "gap-2 ps-6 pe-3 py-1.5", !large && open && "bg-raised")}>
        <span className={cn("relative grid shrink-0 place-items-center rounded-full", open ? "bg-ink/[0.16] text-ink" : "bg-raised text-ink-secondary", large ? "size-9" : "size-8")}>
          <Inbox size={16} aria-hidden="true" />
          {running && <RunningDot big={false} />}
        </span>
        <span className={cn("min-w-0 flex-1 truncate text-[14px] leading-5 text-ink", activity ? "font-semibold" : "font-medium")}>{t("inbox.panel.title")}</span>
        {count > 0 && <span aria-hidden="true" data-inbox-count className="shrink-0 rounded-full bg-warning px-1.5 text-[11px] font-semibold tabular-nums text-panel">{shown}</span>}
      </button>
    </div>
  );
}
