import type { PendingOnCalendar } from "../../../shared/bot-pending";
import { t } from "@/lib/i18n";
import { MAUS_COLORS } from "@/lib/mascot";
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
      className="absolute end-1 z-[22] flex max-w-[calc(50%-4px)] items-center gap-1 rounded-full border border-dashed bg-panel px-1.5 py-0.5 text-[10px] font-medium text-ink shadow-sm hover:z-30 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      style={{ top, borderColor: color }}>
      <Icon size={10} className="shrink-0" style={{ color }} aria-hidden="true" />
      <span className="truncate">{item.text}</span>
    </button>
  );
}

export function pendingTops(items: readonly PendingOnCalendar[], hourHeight: number): Map<PendingOnCalendar, number> {
  const tops = new Map<PendingOnCalendar, number>();
  let previous = -Infinity;
  for (const item of items) {
    const date = new Date(item.at);
    previous = Math.max(0, ((date.getHours() * 60 + date.getMinutes()) / 60) * hourHeight - HALF_PILL, previous + STACK_PX);
    tops.set(item, previous);
  }
  let lowest = 24 * hourHeight - 2 * HALF_PILL;
  for (const item of [...items].reverse()) {
    const top = Math.max(0, Math.min(tops.get(item)!, lowest));
    tops.set(item, top);
    lowest = top - STACK_PX;
  }
  return tops;
}

/** The time each pill covers on its day, read as the same clock times the event cards are drawn at, so a pill and a
 * card that share a row also share a span on the days the clocks change. */
export function pendingSpans(tops: Iterable<number>, dayStart: number, hourHeight: number): Array<{ start: number; end: number }> {
  const at = (px: number) => new Date(dayStart).setHours(0, 0, 0, Math.round((px / hourHeight) * 3_600_000));
  return [...tops].map((top) => ({ start: at(top), end: at(top + STACK_PX) }));
}
