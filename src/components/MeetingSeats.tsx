import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { MausState } from "@/lib/mascot";
import { seatState, type MeetingNow, type SeatState } from "@/lib/meeting-seats";
import type { Bot } from "@/state/store";
import { BotAvatar } from "./Avatar";

export const seatFace: Record<SeatState, MausState> = {
  speaking: "sending",
  asking: "thinking",
  working: "working",
  next: "idle",
  "has-something": "idle",
  away: "sleeping",
  present: "idle",
};

const SAYS = {
  speaking: "call.group.seat.speaking",
  asking: "call.group.seat.asking",
  working: "call.group.seat.working",
  next: "call.group.seat.next",
  "has-something": "call.group.seat.hasSomething",
  away: "call.group.seat.away",
} as const satisfies Record<Exclude<SeatState, "present">, string>;

export const seatLabel = (state: SeatState) => state === "present" ? "" : t(SAYS[state]);

/** More members than this take two rows that scroll sideways, so the bar's controls stay in reach. */
const ONE_BLOCK = 6;

/** Everyone in a room meeting, each with what it is doing now. The line under a name keeps its height while it is
 * empty, so a member starting to speak moves nothing. */
export function MeetingSeats({ members, now }: { members: Bot[]; now: MeetingNow }) {
  if (members.length < 2) return null;
  const rows = members.length > ONE_BLOCK;
  return (
    <ul
      data-meeting-seats
      aria-label={t("call.group.people")}
      className={cn("w-full gap-1", rows ? "grid grid-rows-2 overflow-x-auto pb-1" : "flex flex-wrap")}
      style={rows ? { gridTemplateColumns: `repeat(${Math.ceil(members.length / 2)}, 6rem)` } : undefined}
    >
      {members.map((member) => {
        const state = seatState(member.id, now);
        const says = seatLabel(state);
        return (
          <li
            key={member.id}
            data-seat={state}
            className={cn(
              "flex w-24 flex-col items-center gap-0.5 rounded-lg px-1.5 py-1.5 text-center transition-colors duration-[120ms] motion-reduce:transition-none",
              state === "speaking" && "bg-raised",
              state === "away" && "opacity-50",
            )}
          >
            <BotAvatar bot={member} state={seatFace[state]} size={40} />
            <span className="w-full truncate text-[13px] leading-[18px] font-medium text-ink" title={member.name}>
              <bdi>{member.name}</bdi>
            </span>
            <span className="h-4 w-full truncate text-[12px] leading-4 text-ink-secondary" title={says || undefined}>
              {says}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
