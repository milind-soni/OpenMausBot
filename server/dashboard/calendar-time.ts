import { currentTimeZone, knownTimeZone } from "../time-zone.ts";
import { zonedInstant } from "../host/check-back-time.ts";

export function dashboardMidnight(day: string, timeZone: string): number {
  const [year, month, date] = day.split("-").map(Number);
  return zonedInstant({ year: year!, month: month!, day: date!, hour: 0, minute: 0 }, timeZone);
}

export function dashboardTimeZone(saved: unknown, device: unknown): string {
  return knownTimeZone(saved) ?? knownTimeZone(device) ?? currentTimeZone();
}
