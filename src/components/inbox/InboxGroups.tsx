import type { InboxRow } from "../../../shared/inbox";
import type { InboxGroup } from "../../../shared/inbox-reason";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { InboxRowItem } from "./InboxRow";
import type { QuickAction } from "./inbox-view";

const GROUP_TITLE: Record<InboxGroup, LocaleKey> = { "for-you": "inbox.group.forYou", activity: "inbox.group.activity" };

/** The card around what waits on the person, and the tint that breathes behind its rows: only the tint's opacity
 * moves, it rests while the card is pointed at or focused, and it holds still with reduced motion. */
export const NEEDS_YOU_CARD = "group/needs relative isolate rounded-2xl bg-danger/[0.03] p-1";
export const needsYouPulse = (
  <span aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 rounded-2xl bg-danger/[0.08] animate-computer-glow motion-reduce:animate-none group-focus-within/needs:[animation-play-state:paused] group-hover/needs:[animation-play-state:paused]" />
);

/** The inbox's lines in two groups: For you (what waits on the person or names them), then Activity. For you shows calm
 * when it is empty and nothing else is for the person; Activity only when there is some. */
export function InboxGroups({ groups, now, current, onOpen, onAction, moreForYou = false, className = "mb-2" }: {
  groups: Record<InboxGroup, InboxRow[]>;
  now: number;
  current: string | null;
  onOpen(row: InboxRow): void;
  onAction(row: InboxRow, action: QuickAction): void;
  /** Something for the person is listed further down (a fix on a team), or the panel's headline already says all is
   * clear, so For you does not say "all caught up". */
  moreForYou?: boolean;
  className?: string;
}) {
  return (
    <>
      {(["for-you", "activity"] as const).map((group) => {
        const rows = groups[group];
        if (!rows.length && (group === "activity" || moreForYou)) return null;
        const heading = `inbox-group-${group}`;
        return (
          <section key={group} data-inbox-group={group} data-inbox-pulse={group === "for-you" && rows.length ? "" : undefined} aria-labelledby={heading}
            className={cn(className, rows.length > 0 && (group === "for-you" ? NEEDS_YOU_CARD : "rounded-2xl bg-success/[0.07] p-1"))}>
            {group === "for-you" && rows.length > 0 && needsYouPulse}
            <h3 id={heading} className="sr-only">{t(GROUP_TITLE[group])}</h3>
            {rows.length ? (
              <div role="list" aria-labelledby={heading} className="space-y-0.5">
                {rows.map((row) => <InboxRowItem key={row.id} row={row} now={now} current={row.id === current} onOpen={onOpen} onAction={onAction} />)}
              </div>
            ) : <p data-inbox-caught-up className="px-2.5 text-[13px] text-ink-tertiary">{t("inbox.forYou.empty")}</p>}
          </section>
        );
      })}
    </>
  );
}
