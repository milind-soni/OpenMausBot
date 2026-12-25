import { redactSecretsInText } from "../../shared/redact.ts";
import type { PriceList } from "../prices.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SpendState } from "../spend.ts";
import type { UsageCapView } from "../host/usage-cap-gate.ts";
import {
  firstInTurn,
  flushUsageLedger,
  isOnPlanRow,
  parseUsageRange,
  readUsage,
  summarizeUsage,
  usageCsv,
  USAGE_GROUPINGS,
  USAGE_SPLITS,
  type UsageGroupBy,
  type UsageRow,
  type UsageSplitBy,
} from "../usage-ledger.ts";
import { insightReadRange, summarizeInsights, validTimeZone } from "../usage-insights.ts";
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

/** Estimated dollars nobody is billed. Recorded local rows are separate; older unlabelled rows use the engine's current
 * subscription state. */
export function notBilledShare(rows: readonly UsageRow[], onPlan: (instanceId: string) => boolean): { usd: number; turns: number; localUsd?: number; localTurns?: number } {
  const plan = new Map<string, boolean>(), counted = new Set<string>(), countedLocal = new Set<string>();
  let usd = 0, turns = 0, localUsd = 0, localTurns = 0;
  for (const row of rows) {
    if (typeof row.costUsd !== "number" || !(row.costUsd > 0)) continue;
    const local = row.billing === "local";
    if (!local && !isOnPlanRow(row, onPlan, plan)) continue;
    usd += row.costUsd;
    // A turn split into a row per model is one turn.
    if (firstInTurn(counted, row)) turns += 1;
    if (local) { localUsd += row.costUsd; if (firstInTurn(countedLocal, row)) localTurns += 1; }
  }
  return { usd, turns, ...(localTurns ? { localUsd, localTurns } : {}) };
}

/** The usage endpoints: trace browsing plus the grouped token and cost summary with its CSV export. */
export function createUsageRoutes(deps: UsageRouteDeps): RouteHandler {
  const traces = createTraceService({ dataDir: deps.dataDir, recorder: deps.recorder, messages: deps.messages, liveBot: deps.liveBot, heldValues: () => deps.heldValues() });
  return async ({ res, url, path, method, auth, json }) => {
    if (method === "GET" && path === "/api/usage/traces") {
      const range = parseUsageRange(url.searchParams.get("from"), url.searchParams.get("to"));
      if (!range) return json(res, 400, { error: "from and to must be YYYY-MM-DD, from no later than to, at most a year apart" });
      const offset = whole(url.searchParams.get("offset"), 0, 10_000_000);
      const limit = whole(url.searchParams.get("limit"), 50, PAGE_MAX);
      if (offset === null || !limit) return json(res, 400, { error: `offset must be a whole number and limit 1 to ${PAGE_MAX}` });
      await flushUsageLedger(deps.dataDir);
      res.setHeader("cache-control", "no-store");
      return json(res, 200, await traces.list(range, { offset, limit }, deps.canSee(auth)));
    }
    const trace = method === "GET" ? TRACE.exec(path) : null;
    if (trace) {
      let id: string;
      try { id = decodeURIComponent(trace[1]!); } catch { return json(res, 400, { error: "not a trace id" }); }
      const around = url.searchParams.get("at");
      if (around !== null && !/^\d{10,14}$/.test(around)) return json(res, 400, { error: "at must be a time in milliseconds" });
      await flushUsageLedger(deps.dataDir);
      const found = await traces.detail(id, around === null ? null : Number(around), deps.canSee(auth));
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
      await flushUsageLedger(deps.dataDir);
      const rows = readUsage(deps.dataDir, insightReadRange(from, to)).map(deps.rowFor(auth));
      res.setHeader("cache-control", "no-store");
      const prices = deps.prices();
      return json(res, 200, summarizeInsights(rows, { from, to }, timeZone, deps.onPlan,
        { customers: deps.hasTenants(), billing: prices && { prices, currency: deps.currency() } }));
    }
    if (!(method === "GET" && (path === "/api/usage" || path === "/api/usage.csv"))) return PASS;
    const range = parseUsageRange(url.searchParams.get("from"), url.searchParams.get("to"));
    if (!range) return json(res, 400, { error: "from and to must be YYYY-MM-DD, from no later than to, at most a year apart" });
    await flushUsageLedger(deps.dataDir);
    const rows = readUsage(deps.dataDir, range).map(deps.rowFor(auth));
    const prices = deps.prices();
    if (path === "/api/usage.csv") {
      const stamp = (date: Date) => date.toISOString().slice(0, 10);
      res.writeHead(200, {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="usage-${stamp(range.from)}-${stamp(range.to)}.csv"`,
        "cache-control": "no-store",
      });
      res.end(usageCsv(rows, prices));
      return;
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
    res.setHeader("cache-control", "no-store");
    return json(res, 200, {
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      groupBy,
      splitBy,
      ...summarizeUsage(rows, groupBy, prices, splitBy, deps.onPlan),
      budget: deps.budget(),
      caps: deps.caps(auth),
      notBilled: notBilledShare(rows, deps.onPlan),
      billing: prices ? { currency: deps.currency() } : null,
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
