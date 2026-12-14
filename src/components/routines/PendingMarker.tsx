import type { PendingOnCalendar } from "../../../shared/bot-pending";
import { t } from "@/lib/i18n";
import { MAUS_COLORS } from "@/lib/mascot";
import { niceTime } from "@/lib/schedule-label";
import type { BotApartFromTurns } from "@/state/apart-from-turns";
import { PENDING_KINDS } from "../bot-panel/Pending";

const STACK_PX = 22, HALF_PILL = 9;

/** A bot's check-back or wait on the calendar at its time: a small read-only pill that opens the conversation it is in.
 * `top` comes from pendingTops, so ones close together don't cover each other. */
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
      className="absolute right-1 z-[22] flex max-w-[calc(100%-8px)] items-center gap-1 rounded-full border border-dashed bg-panel px-1.5 py-0.5 text-[10px] font-medium text-ink shadow-sm hover:z-30 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      style={{ top, borderColor: color }}>
      <Icon size={10} className="shrink-0" style={{ color }} aria-hidden="true" />
      <span className="truncate">{item.text}</span>
    </button>
  );
}

/** Where each pill of one day (soonest first, as the server sends them) goes: centred on its time, but at least one pill
 * below the one before so they don't cover each other, and never above the day's top. */
export function pendingTops(items: readonly PendingOnCalendar[], hourHeight: number): Map<PendingOnCalendar, number> {
  const tops = new Map<PendingOnCalendar, number>();
  let previous = -Infinity;
  for (const item of items) {
    const date = new Date(item.at);
    previous = Math.max(0, ((date.getHours() * 60 + date.getMinutes()) / 60) * hourHeight - HALF_PILL, previous + STACK_PX);
    tops.set(item, previous);
  }
  return tops;
}
