import type { InsightBucket, InsightEntry, InsightTokens, InsightTotals, UsageInsights } from "../shared/usage-insights.ts";
import type { PriceList } from "./prices.ts";
import { billableOf, costSourceOf, firstInTurn, isOnPlanRow, usageGroupOf, type UsageRow } from "./usage-ledger.ts";

const DAY_MS = 24 * 60 * 60_000;
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

const count = (value: unknown): number => typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
const price = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

export function validTimeZone(zone: string | null): string | null {
  if (!zone || zone.length > 64) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

interface LocalTime { day: string; weekday: number; hour: number }

function localClock(timeZone: string): (at: number) => LocalTime {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23", weekday: "short",
  });
  return (at) => {
    const parts: Record<string, string> = {};
    for (const part of format.formatToParts(at)) parts[part.type] = part.value;
    return { day: `${parts.year}-${parts.month}-${parts.day}`, weekday: WEEKDAYS[parts.weekday!] ?? 0, hour: Number(parts.hour) % 24 };
  };
}

export function daysBetween(from: string, to: string): string[] {
  const days: string[] = [];
  for (let at = Date.parse(`${from}T00:00:00Z`); at <= Date.parse(`${to}T00:00:00Z`); at += DAY_MS) {
    days.push(new Date(at).toISOString().slice(0, 10));
  }
  return days;
}

const shiftDay = (day: string, by: number) => new Date(Date.parse(`${day}T00:00:00Z`) + by * DAY_MS).toISOString().slice(0, 10);

export function insightReadRange(from: string, to: string): { from: Date; to: Date } {
  const length = daysBetween(from, to).length;
  return { from: new Date(Date.parse(`${shiftDay(from, -length - 1)}T00:00:00Z`)), to: new Date(Date.parse(`${shiftDay(to, 1)}T23:59:59.999Z`)) };
}

const freshInput = (row: UsageRow) => Math.max(0, count(row.input) - Math.min(count(row.cachedInput), count(row.input)));

function addTokens(into: InsightTokens, row: UsageRow): void {
  into.input += freshInput(row);
  into.cachedInput += Math.min(count(row.cachedInput), count(row.input));
  into.output += count(row.output);
  into.reasoning += count(row.reasoning);
}

const rowDuration = (row: UsageRow): number | null => {
  if (!row.startedAt || !row.endedAt) return null;
  const span = Date.parse(row.endedAt) - Date.parse(row.startedAt);
  return Number.isFinite(span) && span >= 0 ? span : null;
};

const failed = (row: UsageRow) => row.outcome?.status === "error";

function totalsOf(
  rows: readonly { row: UsageRow; local: LocalTime }[],
  days: number,
  isPlan: (row: UsageRow) => boolean,
): InsightTotals {
  const totals: InsightTotals = { input: 0, cachedInput: 0, output: 0, reasoning: 0, turns: 0, costUsd: null, billedCostUsd: null, planCostUsd: 0, localCostUsd: 0, unpriced: 0, errors: 0, tools: 0, durationMs: 0, timedTurns: 0, activeDays: 0, days };
  const active = new Set<string>();
  const seenTurns = new Set<string>();
  for (const { row, local } of rows) {
    addTokens(totals, row);
    const cost = price(row.costUsd);
    if (cost === null) {
      if (firstInTurn(seenTurns, row, "unpriced")) totals.unpriced += 1;
    } else {
      totals.costUsd = (totals.costUsd ?? 0) + cost;
      if (row.billing === "local") {
        totals.localCostUsd = (totals.localCostUsd ?? 0) + cost;
        totals.billedCostUsd ??= 0;
      } else if (isPlan(row)) {
        totals.planCostUsd = (totals.planCostUsd ?? 0) + cost;
        totals.billedCostUsd ??= 0;
      } else {
        totals.billedCostUsd = (totals.billedCostUsd ?? 0) + cost;
      }
    }
    if (firstInTurn(seenTurns, row)) {
      totals.turns += 1;
      if (failed(row)) totals.errors += 1;
      totals.tools += count(row.tools);
      const duration = rowDuration(row);
      if (duration !== null) { totals.durationMs += duration; totals.timedTurns += 1; }
    }
    active.add(local.day);
  }
  totals.activeDays = active.size;
  return totals;
}

function entries(
  rows: readonly UsageRow[],
  keyOf: (row: UsageRow) => { key: string; label: string; driverKind?: string },
  isPlan: (row: UsageRow) => boolean,
  prices: PriceList | null = null,
): InsightEntry[] {
  const found = new Map<string, InsightEntry>();
  const seenByKey = new Map<string, Set<string>>();
  for (const row of rows) {
    const { key, label, driverKind } = keyOf(row);
    let entry = found.get(key);
    if (!entry) {
      entry = { key, label, input: 0, cachedInput: 0, output: 0, reasoning: 0, turns: 0, costUsd: null, billedCostUsd: null, planCostUsd: 0, localCostUsd: 0, errors: 0, durationMs: 0, timedTurns: 0, ...(driverKind ? { driverKind } : {}) };
      found.set(key, entry);
      seenByKey.set(key, new Set());
    }
    const seen = seenByKey.get(key)!;
    addTokens(entry, row);
    const cost = price(row.costUsd);
    if (cost === null) {
      if (firstInTurn(seen, row, "unpriced")) entry.unpriced = (entry.unpriced ?? 0) + 1;
    } else {
      entry.costUsd = (entry.costUsd ?? 0) + cost;
      if (row.billing === "local") {
        entry.localCostUsd = (entry.localCostUsd ?? 0) + cost;
        entry.billedCostUsd ??= 0;
      } else if (isPlan(row)) {
        entry.planCostUsd = (entry.planCostUsd ?? 0) + cost;
        entry.billedCostUsd ??= 0;
      } else {
        entry.billedCostUsd = (entry.billedCostUsd ?? 0) + cost;
        if (costSourceOf(row) === "estimated") entry.estimatedCostUsd = (entry.estimatedCostUsd ?? 0) + cost;
      }
    }
    if (prices) {
      const billable = billableOf(row, prices);
      if (billable !== null) entry.billable = (entry.billable ?? 0) + billable;
      else if (firstInTurn(seen, row, "unbillable")) entry.unbillable = (entry.unbillable ?? 0) + 1;
    }
    if (firstInTurn(seen, row)) {
      entry.turns += 1;
      if (failed(row)) entry.errors += 1;
      const duration = rowDuration(row);
      if (duration !== null) { entry.durationMs += duration; entry.timedTurns += 1; }
    }
  }
  const weight = (entry: InsightEntry) => entry.input + entry.output;
  return [...found.values()].sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || weight(b) - weight(a));
}

export interface CustomerInsights {
  /** Whether the server has tenants now; rows that name one are shown by customer either way. */
  customers?: boolean;
  /** The server's own prices and their currency. */
  billing?: { prices: PriceList; currency: string } | null;
}

export function summarizeInsights(
  rows: readonly UsageRow[],
  range: { from: string; to: string },
  timeZone: string,
  onPlan: (instanceId: string) => boolean = () => false,
  { customers = false, billing = null }: CustomerInsights = {},
): UsageInsights {
  const planCache = new Map<string, boolean>();
  const isPlan = (row: UsageRow) => isOnPlanRow(row, onPlan, planCache);
  const clock = localClock(timeZone);
  const dayList = daysBetween(range.from, range.to);
  const previousFrom = shiftDay(range.from, -dayList.length);
  const previousTo = shiftDay(range.from, -1);
  const current: { row: UsageRow; local: LocalTime }[] = [];
  const before: { row: UsageRow; local: LocalTime }[] = [];
  for (const row of rows) {
    const at = Date.parse(row.at);
    if (!Number.isFinite(at)) continue;
    const local = clock(row.startedAt && Number.isFinite(Date.parse(row.startedAt)) ? Date.parse(row.startedAt) : at);
    if (local.day >= range.from && local.day <= range.to) current.push({ row, local });
    else if (local.day >= previousFrom && local.day <= previousTo) before.push({ row, local });
  }

  const unit = dayList.length === 1 ? "hour" : "day";
  const starts = unit === "hour" ? Array.from({ length: 24 }, (_, hour) => `${range.from}T${String(hour).padStart(2, "0")}`) : dayList;
  const buckets = new Map<string, InsightBucket>(starts.map((start) => [start, {
    start, input: 0, cachedInput: 0, output: 0, reasoning: 0, turns: 0, costUsd: 0, billedCostUsd: 0, planCostUsd: 0, localCostUsd: 0, unpriced: 0, errors: 0, durationMs: 0, timedTurns: 0, models: {}, modelCosts: {},
  }]));
  const hours = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  const seenBucketTurns = new Set<string>();
  for (const { row, local } of current) {
    const day = buckets.get(unit === "hour" ? `${local.day}T${String(local.hour).padStart(2, "0")}` : local.day)!;
    addTokens(day, row);
    const cost = price(row.costUsd);
    if (cost === null) {
      if (firstInTurn(seenBucketTurns, row, "unpriced")) day.unpriced += 1;
    } else {
      day.costUsd += cost;
      if (row.billing === "local") {
        day.localCostUsd = (day.localCostUsd ?? 0) + cost;
        day.billedCostUsd ??= 0;
      }
      else if (isPlan(row)) day.planCostUsd = (day.planCostUsd ?? 0) + cost;
      else day.billedCostUsd = (day.billedCostUsd ?? 0) + cost;
    }
    if (firstInTurn(seenBucketTurns, row)) {
      day.turns += 1;
      if (failed(row)) day.errors += 1;
      const duration = rowDuration(row);
      if (duration !== null) { day.durationMs += duration; day.timedTurns += 1; }
      hours[local.weekday]![local.hour]! += 1;
    }
    const model = usageGroupOf(row, "model").key;
    day.models[model] = (day.models[model] ?? 0) + freshInput(row) + count(row.output);
    day.modelCosts[model] = (day.modelCosts[model] ?? 0) + (cost ?? 0);
  }

  const rowsNow = current.map((item) => item.row);
  const byCustomer = customers || rowsNow.some((row) => row.tenant !== undefined);
  return {
    from: range.from,
    to: range.to,
    timeZone,
    totals: totalsOf(current, dayList.length, isPlan),
    previous: totalsOf(before, dayList.length, isPlan),
    unit,
    buckets: [...buckets.values()],
    hours,
    models: entries(rowsNow, (row) => ({ ...usageGroupOf(row, "model"), driverKind: row.driverKind }), isPlan),
    bots: entries(rowsNow, (row) => usageGroupOf(row, "bot"), isPlan),
    engines: entries(rowsNow, (row) => usageGroupOf(row, "engine"), isPlan),
    people: entries(rowsNow, (row) => usageGroupOf(row, "user"), isPlan),
    routines: entries(rowsNow, (row) => usageGroupOf(row, "routine"), isPlan),
    departments: entries(rowsNow, (row) => usageGroupOf(row, "department"), isPlan),
    ...(byCustomer ? { customers: entries(rowsNow, (row) => usageGroupOf(row, "customer"), isPlan, billing?.prices), ...(billing ? { currency: billing.currency } : {}) } : {}),
  };
}
