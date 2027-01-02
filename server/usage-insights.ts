import type { InsightBucket, InsightEntry, InsightTokens, InsightTotals, UsageInsights } from "../shared/usage-insights.ts";
import type { PriceList } from "./prices.ts";
import { billableOf, costSourceOf, createTurnCounter, isOnPlanRow, usageGroupOf, type CountTurn, type TurnCount, type UsageRow } from "./usage-ledger.ts";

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

/** Every time zone's offset and clock change falls on a quarter of an hour, so within one the local hour never changes. */
const QUARTER_HOUR_MS = 15 * 60_000;

function localClock(timeZone: string): (at: number) => LocalTime {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23", weekday: "short",
  });
  const known = new Map<number, LocalTime>();
  return (at) => {
    const quarter = Math.floor(at / QUARTER_HOUR_MS);
    let local = known.get(quarter);
    if (!local) {
      const parts: Record<string, string> = {};
      for (const part of format.formatToParts(at)) parts[part.type] = part.value;
      local = { day: `${parts.year}-${parts.month}-${parts.day}`, weekday: WEEKDAYS[parts.weekday!] ?? 0, hour: Number(parts.hour) % 24 };
      known.set(quarter, local);
    }
    return local;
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

/** What one row adds to every view that counts it. */
interface Counted extends InsightTokens {
  row: UsageRow;
  countTurn: CountTurn;
  local: LocalTime;
  cost: number | null;
  payer: "local" | "plan" | "billed";
  failed: boolean;
  durationMs: number | null;
}

type Amounts = InsightTokens & Pick<InsightEntry, "costUsd" | "billedCostUsd" | "planCostUsd" | "localCostUsd">;
type Turns = Pick<InsightEntry, "errors" | "durationMs" | "timedTurns">;

const noAmounts = () => ({ input: 0, cachedInput: 0, output: 0, reasoning: 0, costUsd: null, billedCostUsd: null, planCostUsd: 0, localCostUsd: 0 });

function addAmounts(into: Amounts, { input, cachedInput, output, reasoning, cost, payer }: Counted): void {
  into.input += input;
  into.cachedInput += cachedInput;
  into.output += output;
  into.reasoning += reasoning;
  if (cost === null) return;
  into.costUsd = (into.costUsd ?? 0) + cost;
  into.billedCostUsd ??= 0;
  if (payer === "local") into.localCostUsd = (into.localCostUsd ?? 0) + cost;
  else if (payer === "plan") into.planCostUsd = (into.planCostUsd ?? 0) + cost;
  else into.billedCostUsd += cost;
}

/** What a turn adds beside its amounts, from its first row. */
function addTurn(into: Turns, { failed, durationMs }: Counted): void {
  if (failed) into.errors += 1;
  if (durationMs !== null) { into.durationMs += durationMs; into.timedTurns += 1; }
}

function createTotals(days: number) {
  const totals: InsightTotals = { ...noAmounts(), turns: 0, unpriced: 0, errors: 0, tools: 0, durationMs: 0, timedTurns: 0, activeDays: 0, days };
  let inputWithoutCacheCount = 0;
  const active = new Set<string>(), unpriced: TurnCount = { turns: 0 };
  return {
    add(counted: Counted): void {
      addAmounts(totals, counted);
      if (counted.row.cachedInput === undefined) inputWithoutCacheCount += counted.input;
      if (counted.cost === null) counted.countTurn(unpriced);
      if (counted.countTurn(totals)) {
        addTurn(totals, counted);
        totals.tools += count(counted.row.tools);
      }
      active.add(counted.local.day);
    },
    result: (): InsightTotals => ({ ...totals, inputWithoutCacheCount, unpriced: unpriced.turns, activeDays: active.size }),
  };
}

function createEntries(keyOf: (row: UsageRow) => { key: string; label: string; driverKind?: string }, prices: PriceList | null = null) {
  const found = new Map<string, { entry: InsightEntry; unpriced: TurnCount; unbillable: TurnCount }>();
  const weight = (entry: InsightEntry) => entry.input + entry.output;
  return {
    add(counted: Counted): void {
      const { row, countTurn, cost, payer } = counted;
      const { key, label, driverKind } = keyOf(row);
      let known = found.get(key);
      if (!known) {
        known = { entry: { key, label, ...noAmounts(), turns: 0, errors: 0, durationMs: 0, timedTurns: 0, ...(driverKind ? { driverKind } : {}) }, unpriced: { turns: 0 }, unbillable: { turns: 0 } };
        found.set(key, known);
      }
      const { entry, unpriced, unbillable } = known;
      addAmounts(entry, counted);
      if (cost === null) countTurn(unpriced);
      else if (payer === "billed" && costSourceOf(row) === "estimated") entry.estimatedCostUsd = (entry.estimatedCostUsd ?? 0) + cost;
      if (prices) {
        const billable = billableOf(row, prices);
        if (billable === null) countTurn(unbillable);
        else entry.billable = (entry.billable ?? 0) + billable;
      }
      if (countTurn(entry)) addTurn(entry, counted);
    },
    result: (): InsightEntry[] => [...found.values()]
      .map(({ entry, unpriced, unbillable }) => ({ ...entry, ...(unpriced.turns ? { unpriced: unpriced.turns } : {}), ...(unbillable.turns ? { unbillable: unbillable.turns } : {}) }))
      .sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || weight(b) - weight(a)),
  };
}

export interface CustomerInsights {
  /** Whether the server has tenants now; rows that name one are shown by customer either way. */
  customers?: boolean;
  /** The server's own prices and their currency. */
  billing?: { prices: PriceList; currency: string } | null;
}

/** Reads the ledger rows it is given back as one period's charts, in the viewer's time zone. */
export function createInsights(
  range: { from: string; to: string },
  timeZone: string,
  onPlan: (instanceId: string) => boolean = () => false,
  { customers = false, billing = null }: CustomerInsights = {},
) {
  const planCache = new Map<string, boolean>();
  const clock = localClock(timeZone);
  const dayList = daysBetween(range.from, range.to);
  const previousFrom = shiftDay(range.from, -dayList.length);
  const previousTo = shiftDay(range.from, -1);
  const counterOf = createTurnCounter();
  const totals = createTotals(dayList.length), previous = createTotals(dayList.length);
  const views = {
    models: createEntries((row) => ({ ...usageGroupOf(row, "model"), driverKind: row.driverKind })),
    bots: createEntries((row) => usageGroupOf(row, "bot")),
    engines: createEntries((row) => usageGroupOf(row, "engine")),
    people: createEntries((row) => usageGroupOf(row, "user")),
    routines: createEntries((row) => usageGroupOf(row, "routine")),
    departments: createEntries((row) => usageGroupOf(row, "department")),
  };
  const byCustomer = createEntries((row) => usageGroupOf(row, "customer"), billing?.prices);
  let namesCustomers = customers;

  const unit = dayList.length === 1 ? "hour" : "day";
  const starts = unit === "hour" ? Array.from({ length: 24 }, (_, hour) => `${range.from}T${String(hour).padStart(2, "0")}`) : dayList;
  const buckets = new Map(starts.map((start) => [start, {
    ...noAmounts(), start, turns: 0, costUsd: 0, billedCostUsd: 0, unpriced: 0, errors: 0, durationMs: 0, timedTurns: 0, models: {}, modelCosts: {},
  } as InsightBucket]));
  const hours = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  const inBuckets: TurnCount = { turns: 0 }, unpricedInBuckets: TurnCount = { turns: 0 };
  const addToBucket = (counted: Counted): void => {
    const { row, countTurn, local, cost } = counted;
    const bucket = buckets.get(unit === "hour" ? `${local.day}T${String(local.hour).padStart(2, "0")}` : local.day)!;
    addAmounts(bucket, counted);
    if (cost === null && countTurn(unpricedInBuckets)) bucket.unpriced += 1;
    if (countTurn(inBuckets)) {
      bucket.turns += 1;
      addTurn(bucket, counted);
      hours[local.weekday]![local.hour]! += 1;
    }
    const model = usageGroupOf(row, "model").key;
    bucket.models[model] = (bucket.models[model] ?? 0) + counted.input + counted.output;
    bucket.modelCosts[model] = (bucket.modelCosts[model] ?? 0) + (cost ?? 0);
  };

  return {
    add(row: UsageRow): void {
      const bookedAt = Date.parse(row.at);
      if (!Number.isFinite(bookedAt)) return;
      const startedAt = row.startedAt ? Date.parse(row.startedAt) : NaN;
      const local = clock(Number.isFinite(startedAt) ? startedAt : bookedAt);
      const now = local.day >= range.from && local.day <= range.to;
      if (!now && !(local.day >= previousFrom && local.day <= previousTo)) return;
      const span = row.endedAt ? Date.parse(row.endedAt) - startedAt : NaN;
      const cachedInput = Math.min(count(row.cachedInput), count(row.input));
      const counted: Counted = {
        row, local, countTurn: counterOf(row),
        input: count(row.input) - cachedInput, cachedInput, output: count(row.output), reasoning: count(row.reasoning),
        cost: price(row.costUsd), payer: row.billing === "local" ? "local" : isOnPlanRow(row, onPlan, planCache) ? "plan" : "billed",
        failed: row.outcome?.status === "error", durationMs: span >= 0 ? span : null,
      };
      if (!now) return previous.add(counted);
      totals.add(counted);
      addToBucket(counted);
      for (const view of Object.values(views)) view.add(counted);
      byCustomer.add(counted);
      namesCustomers ||= row.tenant !== undefined;
    },
    result: (): UsageInsights => ({
      from: range.from,
      to: range.to,
      timeZone,
      totals: totals.result(),
      previous: previous.result(),
      unit,
      buckets: [...buckets.values()],
      hours,
      models: views.models.result(),
      bots: views.bots.result(),
      engines: views.engines.result(),
      people: views.people.result(),
      routines: views.routines.result(),
      departments: views.departments.result(),
      ...(namesCustomers ? { customers: byCustomer.result(), ...(billing ? { currency: billing.currency } : {}) } : {}),
    }),
  };
}

export function summarizeInsights(rows: Iterable<UsageRow>, ...of: Parameters<typeof createInsights>): UsageInsights {
  const insights = createInsights(...of);
  for (const row of rows) insights.add(row);
  return insights.result();
}
