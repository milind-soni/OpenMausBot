// The one Inbox row at the top of the sidebar, on every plan and with no account: shaped like a bot's row, with what is
// for the person as its count, its name bold while there is activity they haven't read, and a dot while any bot is at
// work. It stays when nothing waits, with no count.
import { Inbox } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { closeInbox, openInbox, useInboxPanel, useInboxSupport, useInboxView } from "@/state/inbox";
import { useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { activityUnread, forYouCount, inboxFixes } from "./inbox/inbox-view";
import { ELEVATED_OPEN } from "./elevated";
import { inboxAttentionEntries, unreadConversations } from "./inbox/InboxActive";
import { SIMPLE_DESK_BUTTON } from "./SidebarSimpleTop";

export function SidebarInboxRow({ icons, large, running, round = false, onOpened }: {
  icons: boolean;
  /** Simple's round button beside Search and New on a computer, in place of the row. */
  round?: boolean;
  /** Simple's row, sized as its bots' rows are. */
  large: boolean;
  running: boolean;
  onOpened?: () => void;
}) {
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
  const dot = running && <span data-inbox-running="" aria-hidden="true" className={cn("absolute -bottom-0.5 -right-0.5 rounded-full border-2 border-panel bg-success", icons ? "size-3" : "size-2.5")} />;
  if (icons || round) {
    return (
      <button type="button" data-sidebar-inbox={count} data-inbox-activity={activity ? "" : undefined} aria-label={label} title={label} aria-pressed={open} onClick={toggle}
        className={round ? cn("relative", SIMPLE_DESK_BUTTON, open && ELEVATED_OPEN) : cn("relative mx-auto mb-1 flex size-[46px] shrink-0 items-center justify-center rounded-xl text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus", open && "bg-raised text-ink")}>
        <Inbox size={round ? 16 : 20} aria-hidden="true" />
        {count > 0 && <span aria-hidden="true" data-inbox-count className="absolute -right-0.5 -top-0.5 flex min-w-4 items-center justify-center rounded-full bg-warning px-0.5 text-[10px] font-semibold leading-4 text-panel">{shown}</span>}
        {activity && <span aria-hidden="true" className={cn("absolute size-2 rounded-full bg-accent", round ? "end-0 top-0" : "right-1 top-1")} />}
        {dot}
      </button>
    );
  }
  return (
    <div className="px-3 pb-1">
      <button type="button" data-sidebar-inbox={count} data-inbox-activity={activity ? "" : undefined} aria-label={label} title={label} aria-pressed={open} onClick={toggle}
        className={cn("flex w-full min-w-0 items-center gap-2.5 rounded-xl p-2 text-start outline-none hover:bg-ink/[0.06] focus-visible:ring-2 focus-visible:ring-accent/60")}>
        <span className={cn("relative grid shrink-0 place-items-center rounded-full", open ? "bg-ink/[0.16] text-ink" : "bg-raised text-ink-secondary", large ? "size-9" : "size-8")}>
          <Inbox size={16} aria-hidden="true" />
          {dot}
        </span>
        <span className={cn("min-w-0 flex-1 truncate text-[14px] leading-5 text-ink", activity ? "font-semibold" : "font-medium")}>{t("inbox.panel.title")}</span>
        {count > 0 && <span aria-hidden="true" data-inbox-count className="shrink-0 rounded-full bg-warning px-1.5 text-[11px] font-semibold tabular-nums text-panel">{shown}</span>}
      </button>
    </div>
  );
}
