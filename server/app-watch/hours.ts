import { clock, withinHours } from "../bot-suggestions/pace.ts";
import { localTime } from "../bot-suggestions/prompts.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SLOTS = [9, 13, 18];
const QUIET_WORKING_DAYS = 3;

type Zone = string | undefined;

export const awake = (at: number, zone: Zone): boolean => withinHours(at, zone) === at;

/** The first roundup after `at`. */
export function nextSlot(at: number, zone: Zone): number {
  for (const hour of SLOTS) {
    const slot = clock(at, 0, hour, zone);
    if (slot > at) return slot;
  }
  return clock(at, 1, SLOTS[0]!, zone);
}

export function nextMorning(at: number, zone: Zone): number {
  const today = clock(at, 0, SLOTS[0]!, zone);
  return today > at ? today : clock(at, 1, SLOTS[0]!, zone);
}

/** When something sent at `sentAt` has had no answer for too long: 9:00 on the third working day after it. */
export function quietAt(sentAt: number, zone: Zone): number {
  const sentOn = Date.parse(localTime(zone)(sentAt).date);
  let days = 0;
  for (let working = 0; working < QUIET_WORKING_DAYS;) {
    days += 1;
    if (![0, 6].includes(new Date(sentOn + days * DAY).getUTCDay())) working += 1;
  }
  return clock(sentAt, days, SLOTS[0]!, zone);
}

/** "Monday 2026-12-28T14:07+01:00". */
export function nowText(at: number, zone: Zone): string {
  const { weekday, date, time } = localTime(zone)(at);
  const offset = Math.round((Date.parse(`${date}T${time}Z`) - at) / MINUTE);
  const [hours, minutes] = [Math.floor(Math.abs(offset) / 60), Math.abs(offset) % 60].map((part) => String(part).padStart(2, "0"));
  return `${weekday} ${date}T${time}${offset < 0 ? "-" : "+"}${hours}:${minutes}`;
}
