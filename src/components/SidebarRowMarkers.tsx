import { Star } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { MAIN_THREAD_TITLE } from "../../shared/wire";

/** The colour behind a Simple row, which the status dot on its avatar is ring-cut against. */
export function rowSurface(selected: boolean): string {
  return selected
    ? "[--row:var(--color-raised)]"
    : "[--row:var(--color-panel)] max-md:[--row:var(--color-app)] hover:[--row:color-mix(in_srgb,var(--color-ink)_6%,var(--color-panel))]";
}

/** The conversation the chat window has open: the same plain fill as a selected row. */
export const rowSelectedSurface = "bg-raised";

export type RowActivity = "working" | "failed" | "teammate" | "queued";

const ACTIVITY = {
  working: { tone: "bg-success", label: () => t("chat.activity.working"), testId: "working-dot" },
  failed: { tone: "bg-danger", label: () => t("sidebar.preview.failed"), testId: "failed-dot" },
  teammate: { tone: "bg-accent", label: () => t("sidebar.preview.waitingOnTeammate"), testId: "teammate-wait-dot" },
  queued: { tone: "bg-ink-secondary", label: () => t("task.queued"), testId: "queued-dot" },
} as const satisfies Record<RowActivity, { tone: string; label: () => string; testId: string }>;

/** Waiting on a teammate or queued: a small dot on the avatar's corner. Working and failed sit there on a phone alone:
 * on a computer the row's end dot says them. */
export function AvatarActivityDot({ activity }: { activity: RowActivity | null }) {
  if (!activity) return null;
  const { tone, label, testId } = ACTIVITY[activity];
  return <span aria-hidden="true" data-testid={testId} title={label()} className={cn("absolute bottom-0.5 right-0.5 size-2 rounded-full ring-2 ring-[var(--row)]", tone, (activity === "working" || activity === "failed") && "md:hidden")} />;
}

/** The same marker on a full row's avatar: a larger dot on its bottom-right corner, cut against the panel. */
export function AvatarCornerDot({ activity, large }: { activity: Exclude<RowActivity, "working"> | null; large: boolean }) {
  if (!activity) return null;
  const { tone, label, testId } = ACTIVITY[activity];
  return <span data-testid={testId} role="status" aria-label={label()} title={label()}
    className={cn("absolute -right-0.5 -bottom-0.5 rounded-full border-2 border-panel", tone, large ? "size-3" : "size-2.5")} />;
}

/** Working, on a full row's avatar or a room's mark. No live region: turns come and go. */
export function AvatarWorkingDot({ large }: { large: boolean }) {
  return <span data-testid="working-dot" className={cn("absolute -right-0.5 -bottom-0.5 rounded-full border-2 border-panel", ACTIVITY.working.tone, large ? "size-3" : "size-2.5")} />;
}

/** The unread dot on a collapsed row, kept off the corners the Live call badge and the Chief's crown hold. Physical
 * sides, like those badges, which do not mirror right to left. */
export function IconsUnreadDot({ onLiveCall = false, chief = false }: { onLiveCall?: boolean; chief?: boolean }) {
  return <span className={cn("pointer-events-none absolute size-2 rounded-full border border-panel bg-accent", !onLiveCall ? "right-1 top-1" : chief ? "left-1 top-1/2 -translate-y-1/2" : "left-1 top-1")} />;
}

export type RowDotState = "waiting" | "working" | "failed" | "unread";

/** `phone`: the states a phone's row says here too; it keeps working and failed on the avatar, and waiting amber. */
const ROW_DOT = {
  waiting: { tone: "text-warning", label: () => t("sidebar.preview.waiting"), testId: "waiting-dot", phone: true },
  working: { tone: "bg-success", label: () => t("chat.activity.working"), testId: "row-working-dot", phone: false },
  failed: { tone: "bg-danger", label: () => t("sidebar.preview.failed"), testId: "row-failed-dot", phone: false },
  unread: { tone: "bg-accent", label: () => t("task.unread"), testId: "unread-dot", phone: true },
} as const satisfies Record<RowDotState, { tone: string; label: () => string; testId: string; phone: boolean }>;

/** A waiting mark is the "!" itself, pulsing a touch so it reads at a glance; the rest are dots. */
export function rowMarkClass(state: RowDotState): string {
  return state === "waiting"
    ? "inline-flex size-4 shrink-0 origin-center items-center justify-center text-[13px] font-semibold leading-none text-warning animate-waiting-pulse motion-reduce:animate-none"
    : cn("size-2 shrink-0 rounded-full", ROW_DOT[state].tone);
}

/** The row's one state: one mark at its end, in the spot its ⋯ takes on hover or focus. A touch screen always shows the
 * ⋯, so there the mark sits just before it, at the end of the name line. */
export function RowDot({ state = "unread" }: { state?: RowDotState }) {
  const { label, testId, phone } = ROW_DOT[state];
  const mark = rowMarkClass(state);
  return (
    <>
      <span aria-hidden="true" data-row-dot="" className="pointer-events-none absolute right-[3px] top-1/2 flex size-6 -translate-y-1/2 items-center justify-center transition-opacity group-hover:opacity-0 group-has-[:focus-visible]:opacity-0 touch:opacity-0 max-md:hidden">
        <span data-testid={testId} title={label()} className={mark}>{state === "waiting" ? "!" : null}</span>
      </span>
      <span aria-hidden="true" title={label()} className={cn(mark, "self-center", phone ? "max-md:flex touch:flex" : "md:touch:flex", "hidden")}>{state === "waiting" ? "!" : null}</span>
    </>
  );
}

/** A Simple row's role, smaller and right after its name. */
export function RowInlineRole({ role }: { role: string }) {
  return <span data-bot-role="" title={role} className="min-w-0 truncate text-[12px] leading-4 text-ink-secondary">{role}</span>;
}

/** What the row's markers show, said once for a screen reader. */
export function RowStatusText({ waiting = false, working = false, failed = false, unread }: { waiting?: boolean; working?: boolean; failed?: boolean; unread: boolean }) {
  const text = [waiting ? t("sidebar.preview.waiting") : "", working ? t("chat.activity.working") : "", failed ? t("sidebar.preview.failed") : "", unread ? t("task.unread") : ""].filter(Boolean).join(", ");
  return text ? <span className="sr-only">{text}</span> : null;
}

export function titleSaysMain(title: string): boolean {
  const said = title.trim().toLocaleLowerCase();
  return [MAIN_THREAD_TITLE, t("task.mainThread"), t("sidebar.threads.main")].some((word) => word.toLocaleLowerCase() === said);
}

/** The bot's main thread ("Set as main thread"): one mark for every list of its threads. It never shrinks, so a long
 * title is cut short before it. Beside a title that already says Main it keeps only the star. */
export function MainThreadMark({ className, threadTitle }: { className?: string; threadTitle?: string }) {
  const bare = threadTitle !== undefined && titleSaysMain(threadTitle);
  const label = t("sidebar.bot.simple.mainThread");
  return <span role="img" data-main-thread-mark="" aria-label={label} title={label}
    className={cn("flex shrink-0 items-center gap-1 text-[12px] font-medium leading-4 text-ink-secondary", className)}>
    <Star size={14} aria-hidden="true" className="fill-current" />{!bare && t("sidebar.threads.main")}
  </span>;
}
