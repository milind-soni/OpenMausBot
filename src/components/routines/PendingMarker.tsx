import type { PendingOnCalendar } from "../../../shared/bot-pending";
import { t } from "@/lib/i18n";
import { MAUS_COLORS } from "@/lib/mascot";
import { calendarTop, HOUR_HEIGHT } from "@/lib/routine-calendar";
import { niceTime } from "@/lib/schedule-label";
import type { BotApartFromTurns } from "@/state/apart-from-turns";
import { PENDING_KINDS } from "../bot-panel/Pending";

export const STACK_PX = 22;
const HALF_PILL = 9;

export function PendingMarker({ item, bot, top, onOpen }: {
  item: PendingOnCalendar;
  bot: BotApartFromTurns;
  top: number;
  onOpen: (item: PendingOnCalendar) => void;
}) {
  const kind = PENDING_KINDS[item.kind], Icon = kind.icon, color = MAUS_COLORS[bot.color];
  const label = `${item.text} · ${bot.name} · ${t(kind.line, { when: niceTime(item.at) })}`;
  return (
    <button type="button" data-calendar-pending={item.kind} aria-label={label} title={label}
      onPointerDown={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); onOpen(item); }}
      className="absolute end-1 z-[26] flex max-w-[calc(50%-4px)] items-center gap-1 rounded-full border border-dashed bg-panel px-1.5 py-0.5 text-[10px] font-medium text-ink shadow-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      style={{ top, borderColor: color }}>
      <Icon size={10} className="shrink-0" style={{ color }} aria-hidden="true" />
      <span className="truncate">{item.text}</span>
    </button>
  );
}

export function pendingTops(items: readonly PendingOnCalendar[]): Map<PendingOnCalendar, number> {
  const tops = new Map<PendingOnCalendar, number>();
  let previous = -Infinity;
  for (const item of items) {
    previous = Math.max(0, calendarTop(item.at) - HALF_PILL, previous + STACK_PX);
    tops.set(item, previous);
  }
  let lowest = 24 * HOUR_HEIGHT - 2 * HALF_PILL;
  for (const item of [...items].reverse()) {
    const top = Math.max(0, Math.min(tops.get(item)!, lowest));
    tops.set(item, top);
    lowest = top - STACK_PX;
  }
  return tops;
}

export function pendingSpans(tops: Iterable<number>) {
  return Array.from(tops, (top) => ({ top, bottom: top + STACK_PX }));
}
