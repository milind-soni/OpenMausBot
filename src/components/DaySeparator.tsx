// The day and time line between a conversation's days (ChatView.tsx).
import { cn } from "@/lib/cn";
import { memoInLocale } from "@/lib/locale-memo";
import { dayLabel } from "@/lib/transcript-derivations";
import { formatTime } from "@/state/store";

export const DaySeparator = memoInLocale(function DaySeparator({ at, today, simple = false }: { at: number; today: number; simple?: boolean }) {
  return (
    <div data-day-line="" className={cn("select-none text-center text-[12px] font-medium leading-4 text-ink-secondary", simple ? "pt-5 pb-1" : "py-3")}>
      {dayLabel(at, today)} {formatTime(at)}
    </div>
  );
});
