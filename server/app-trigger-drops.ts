// How many of an automation's events were left out today (UTC, as the connected-apps service counts its limit).
import type { BrokerInventory } from "./app-trigger-broker.ts";
import type { StoredTrigger } from "./app-trigger-file.ts";

const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

function leftOut({ skipped }: StoredTrigger, day: string): NonNullable<StoredTrigger["skipped"]> {
  return skipped?.day === day ? skipped : { day, dailyLimit: 0, queueFull: 0, expired: 0, tooMany: 0 };
}

/** The service's drop counts never reset; today's share is what grew since the UTC day began. */
export function noteDrops(trigger: StoredTrigger, dropped: BrokerInventory["triggers"][number]["dropped"] | undefined, now: number): void {
  if (!dropped) return;
  const day = utcDay(now);
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  const counts = Object.fromEntries(Object.entries(dropped).map(([reason, drop]) => [reason, drop.count]));
  const known = leftOut(trigger, day);
  const counted = { daily_limit: known.dailyLimit, queue_full: known.queueFull, expired: known.expired };
  const base = trigger.drops?.day === day ? trigger.drops.base
    : trigger.drops ? trigger.drops.last
      : Object.fromEntries(Object.entries(counted).map(([reason, already]) => {
        const drop = dropped[reason];
        return [reason, (drop && drop.lastAt < dayStart ? drop.count : 0) - already];
      }));
  trigger.drops = { day, base, last: counts };
  const today = (reason: string) => Math.max(0, (counts[reason] ?? 0) - (base[reason] ?? 0));
  trigger.skipped = { day, dailyLimit: today("daily_limit"), queueFull: today("queue_full"), expired: today("expired"), tooMany: known.tooMany };
}

/** An event that came while the automation already had its limit of waiting runs. */
export function countTooMany(trigger: StoredTrigger, now: number): void {
  const today = leftOut(trigger, utcDay(now));
  trigger.skipped = { ...today, tooMany: today.tooMany + 1 };
}

/** Its copy at the service is to be made anew. The service counts that one's drops from zero. */
export function renewCopy(trigger: StoredTrigger): void {
  trigger.remote = { state: "pending" };
  delete trigger.drops;
}
