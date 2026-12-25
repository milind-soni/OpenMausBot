import type { ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { redactSecretsInText } from "../../shared/redact.ts";
import type { PriceList } from "../prices.ts";
import type { RequestAuth } from "../request-auth.ts";
import { responseGone } from "../shared-computers.ts";
import type { SpendState } from "../spend.ts";
import type { UsageCapView } from "../host/usage-cap-gate.ts";
import {
  createUsageSummary,
  flushUsageLedger,
  parseUsageRange,
  usageCsv,
  usageCsvLines,
  usageRows,
  USAGE_GROUPINGS,
  USAGE_SPLITS,
  type UsageGroupBy,
  type UsageRow,
  type UsageSplitBy,
} from "../usage-ledger.ts";
import { createInsights, insightReadRange, validTimeZone } from "../usage-insights.ts";
import { DETAIL_MAX, ERROR_MAX } from "../usage-trace/detail.ts";
import type { ToolReceipt, TraceRecorder } from "../usage-trace/recorder.ts";
import { createTraceService, PAGE_MAX, type TraceServiceDeps } from "../usage-trace/service.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface UsageRouteDeps {
  dataDir: string;
  prices(): PriceList | null;
  budget(): SpendState | null;
  /** The open usage caps with their use now, for the owner; null for anyone else. */
  caps(auth: RequestAuth): UsageCapView | null;
  /** Whether this engine is signed in with a subscription now: its dollars are an estimate nobody is billed. */
  onPlan(instanceId: string): boolean;
  currency(): string;
  /** Whether the server has an SDK tenant now. */
  hasTenants(): boolean;
  recorder: TraceServiceDeps["recorder"];
  messages: TraceServiceDeps["messages"];
  liveBot: TraceServiceDeps["liveBot"];
  /** The values a viewer holds, so a title masks one the sample shows only part of. */
  heldValues(): readonly string[];
  /** Which threads this viewer may read today; a trace shows only those. */
  canSee(auth: RequestAuth): (threadId: string) => boolean;
  /** A row as this viewer may read it (host/private-records.ts). */
  rowFor(auth: RequestAuth): (row: UsageRow) => UsageRow;
}

const TRACE = /^\/api\/usage\/traces\/([^/]{1,600})$/;

const whole = (raw: string | null, fallback: number, max: number): number | null => {
  if (raw === null) return fallback;
  return /^\d{1,7}$/.test(raw) && Number(raw) <= max ? Number(raw) : null;
};

const addUp = async <Result>(batches: AsyncIterable<readonly UsageRow[]>, into: { add(row: UsageRow): void; result(): Result }): Promise<Result> => {
  for await (const rows of batches) for (const row of rows) into.add(row);
  return into.result();
};

/** The usage endpoints: trace browsing plus the grouped token and cost summary with its CSV export. */
export function createUsageRoutes(deps: UsageRouteDeps): RouteHandler {
  const traces = createTraceService({ dataDir: deps.dataDir, recorder: deps.recorder, messages: deps.messages, liveBot: deps.liveBot, heldValues: () => deps.heldValues() });
  async function* rowsFor(auth: RequestAuth, range: { from: Date; to: Date }, gone?: AbortSignal): AsyncGenerator<UsageRow[]> {
    const own = deps.rowFor(auth);
    for await (const rows of usageRows(deps.dataDir, range, { gone })) yield rows.map(own);
  }
  let lastInLine: Promise<void> = Promise.resolve();
  /** One sum at a time: each holds a whole period in memory, and a few at once are more than a small server has. A sum
   * whose page has gone stops, and answers undefined. A CSV download never waits here: a slow one would hold up everyone. */
  async function inLine<Result>(res: ServerResponse, sum: (gone: AbortSignal) => Promise<Result>): Promise<Result | undefined> {
    const gone = responseGone(res);
    const summed = lastInLine.then(async () => {
      gone.throwIfAborted();
      await flushUsageLedger(deps.dataDir);
      return sum(gone);
    });
    lastInLine = summed.then(() => {}, () => {});
    try {
      return await summed;
    } catch (error) {
      if (!gone.aborted) throw error;
    }
  }
  return async ({ res, url, path, method, auth, json }) => {
    if (method === "GET" && path === "/api/usage/traces") {
      const range = parseUsageRange(url.searchParams.get("from"), url.searchParams.get("to"));
      if (!range) return json(res, 400, { error: "from and to must be YYYY-MM-DD, from no later than to, at most a year apart" });
      const offset = whole(url.searchParams.get("offset"), 0, 10_000_000);
      const limit = whole(url.searchParams.get("limit"), 50, PAGE_MAX);
      if (offset === null || !limit) return json(res, 400, { error: `offset must be a whole number and limit 1 to ${PAGE_MAX}` });
      res.setHeader("cache-control", "no-store");
      const found = await inLine(res, (gone) => traces.list(range, { offset, limit }, deps.canSee(auth), gone));
      return found && json(res, 200, found);
    }
    const trace = method === "GET" ? TRACE.exec(path) : null;
    if (trace) {
      let id: string;
      try { id = decodeURIComponent(trace[1]!); } catch { return json(res, 400, { error: "not a trace id" }); }
      const around = url.searchParams.get("at");
      if (around !== null && !/^\d{10,14}$/.test(around)) return json(res, 400, { error: "at must be a time in milliseconds" });
      const found = await inLine(res, (gone) => traces.detail(id, around === null ? null : Number(around), deps.canSee(auth), gone));
      if (found === undefined) return;
      res.setHeader("cache-control", "no-store");
      return found ? json(res, 200, found) : json(res, 404, { error: "no such trace" });
    }
    if (method === "GET" && path === "/api/usage/insights") {
      const from = url.searchParams.get("from");
      const to = url.searchParams.get("to");
      const range = parseUsageRange(from, to);
      if (!range || !from || !to) return json(res, 400, { error: "from and to must be YYYY-MM-DD, from no later than to, at most a year apart" });
      const timeZone = validTimeZone(url.searchParams.get("tz") ?? "UTC");
      if (!timeZone) return json(res, 400, { error: "tz must be an IANA time zone" });
      res.setHeader("cache-control", "no-store");
      const prices = deps.prices();
      const insights = await inLine(res, (gone) => addUp(rowsFor(auth, insightReadRange(from, to), gone), createInsights({ from, to }, timeZone, deps.onPlan,
        { customers: deps.hasTenants(), billing: prices && { prices, currency: deps.currency() } })));
      return insights && json(res, 200, insights);
    }
    if (!(method === "GET" && (path === "/api/usage" || path === "/api/usage.csv"))) return PASS;
    const range = parseUsageRange(url.searchParams.get("from"), url.searchParams.get("to"));
    if (!range) return json(res, 400, { error: "from and to must be YYYY-MM-DD, from no later than to, at most a year apart" });
    const prices = deps.prices(), currency = deps.currency();
    if (path === "/api/usage.csv") {
      await flushUsageLedger(deps.dataDir);
      const stamp = (date: Date) => date.toISOString().slice(0, 10);
      res.writeHead(200, {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="usage-${stamp(range.from)}-${stamp(range.to)}.csv"`,
        "cache-control": "no-store",
      });
      return pipeline(async function* () {
        yield usageCsv([], prices, currency);
        for await (const rows of rowsFor(auth, range)) yield usageCsvLines(rows, prices, currency);
      }, res).catch(() => {});
    }
    const requested = url.searchParams.get("groupBy") ?? "bot";
    if (!USAGE_GROUPINGS.includes(requested as UsageGroupBy)) {
      return json(res, 400, { error: `groupBy must be one of ${USAGE_GROUPINGS.join(", ")}` });
    }
    const groupBy = requested as UsageGroupBy;
    const requestedSplit = url.searchParams.get("splitBy");
    if (requestedSplit !== null && !USAGE_SPLITS.includes(requestedSplit as UsageSplitBy)) {
      return json(res, 400, { error: `splitBy must be one of ${USAGE_SPLITS.join(", ")}` });
    }
    const splitBy = requestedSplit === null || requestedSplit === groupBy ? null : requestedSplit as UsageSplitBy;
    const sums = await inLine(res, async (gone) => {
      const summary = await addUp(rowsFor(auth, range, gone), createUsageSummary(groupBy, prices, splitBy, deps.onPlan));
      const budget = deps.budget();
      const thisMonth = budget && await addUp(usageRows(deps.dataDir, parseUsageRange(null, null)!, { gone }), createUsageSummary("bot"));
      return { summary, budget: budget && { ...budget, unpriced: thisMonth!.total.unpriced } };
    });
    res.setHeader("cache-control", "no-store");
    return sums && json(res, 200, {
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      groupBy,
      splitBy,
      ...sums.summary,
      budget: sums.budget,
      caps: deps.caps(auth),
      billing: prices ? { currency } : null,
    });
  };
}

const MAX_TOOL_NAME = 128;
const MAX_TOOL_MS = 24 * 60 * 60_000;
const MAX_SKEW_MS = 24 * 60 * 60_000;

/** A receipt from the agents tools for one call this turn's capability made: OMB's own timing of the tools it serves. */
export function createToolTimingRoute(recorder: Pick<TraceRecorder, "receipt">, threadId: string): RouteHandler {
  return async ({ req, res, path, method, json, readBody }) => {
    if (!(method === "POST" && path === "/api/internal/tool-timing")) return PASS;
    let body: unknown;
    try { body = await readBody(req, 8_192); } catch { return json(res, 400, { error: "expected a small JSON body" }); }
    const value = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const { name, startedAt, endedAt, ok } = value;
    const near = (time: unknown): time is number => typeof time === "number" && Number.isFinite(time) && Math.abs(time - Date.now()) <= MAX_SKEW_MS;
    if (typeof name !== "string" || !name || name.length > MAX_TOOL_NAME || typeof ok !== "boolean" ||
        !near(startedAt) || !near(endedAt) || !(endedAt >= startedAt) || endedAt - startedAt > MAX_TOOL_MS) {
      return json(res, 400, { error: "name, startedAt, endedAt and ok are required" });
    }
    const text = (field: unknown, max: number) => typeof field === "string" && field.trim() ? redactSecretsInText(field.slice(0, max)) : undefined;
    const receipt: ToolReceipt = { name, startedAt, endedAt, ok };
    const detail = text(value.detail, DETAIL_MAX);
    const error = text(value.error, ERROR_MAX);
    if (detail) receipt.detail = detail;
    if (error) receipt.error = error;
    recorder.receipt(threadId, receipt);
    return json(res, 200, { ok: true });
  };
}
