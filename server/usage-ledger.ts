// Append-only usage rows under <data>/usage/ (0600): bookkeeping never fails the turn, and rows never carry message text.
import { personOf } from "./usage-attribution.ts";
import { closeSync, fstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { OPENCODE_GO_MODEL_PREFIX, typedOpenCodeModel } from "../shared/opencode-model-id.ts";
import type { TraceParent, TraceStatus, TraceUsageStatus } from "../shared/usage-trace.ts";
import type { ResolvedSender } from "../shared/wire.ts";
import type { CostSource } from "./model-prices.ts";
import { billableFor, type PriceList } from "./prices.ts";
import type { RequestAuth } from "./request-auth.ts";

export type UsageBilling = "subscription" | "metered" | "local";

/** `helper`: a job the helper model wrote for `botId`, kept apart from `bot` so its cost reads on its own. */
/** `email` on an owner, routine, bot or helper row: the person it was spent for (`usage-attribution.ts`), such as the
 * person whose turn delegated to it. */
export type UsageTrigger =
  | { kind: "user"; email?: string; label?: string }
  | { kind: "owner"; email?: string }
  | { kind: "routine"; routineId?: string; label?: string; runId?: string; email?: string }
  | { kind: "bot"; botId?: string; email?: string }
  | { kind: "helper"; botId?: string; job?: string; email?: string };

export interface UsageRow {
  at: string;
  botId: string;
  botName: string;
  threadId: string;
  instanceId: string;
  driverKind: string;
  model: string;
  input: number;
  output: number;
  cachedInput?: number;
  promptBytes?: { stable: number; volatile: number };
  costUsd: number | null;
  costSource?: CostSource;
  /** Whether this turn ran under a flat subscription, metered billing or a local model when booked. */
  billing?: UsageBilling;
  trigger: UsageTrigger;
  /** The bot's department when the row was booked. */
  section?: string;
  /** The SDK tenant the work was for when its turn started; absent on work for no tenant and on rows from before this field. */
  tenant?: string;
  /** Trace fields, on rows booked since traces were recorded: older rows have none and show as untimed. */
  turnId?: string;
  startedAt?: string;
  endedAt?: string;
  /** The turn that delegated, handed off or resumed into this one. */
  parent?: TraceParent;
  outcome?: { status: TraceStatus; reason?: string };
  steps?: number;
  tools?: number;
  toolErrors?: number;
  cacheWrite?: number;
  reasoning?: number;
  contextTokens?: number;
  contextWindow?: number;
  usageStatus?: TraceUsageStatus;
}

export type UsageGroupBy = "bot" | "model" | "user" | "day" | "engine" | "routine" | "department" | "customer";
export const USAGE_GROUPINGS: readonly UsageGroupBy[] = ["bot", "model", "user", "day", "engine", "routine", "department", "customer"];

/** The dimensions a group can be broken down by inside one bar; each has few enough values to stack. */
export type UsageSplitBy = "model";
export const USAGE_SPLITS: readonly UsageSplitBy[] = ["model"];

export interface UsageGroup {
  key: string;
  label: string;
  turns: number;
  input: number;
  output: number;
  cachedInput: number;
  costUsd: number | null;
  estimatedUsd: number | null;
  unpriced: number;
  billableUsd: number | null;
  /** Turns the operator's own prices do not cover, or whose AI reported no use, which `billableUsd` leaves out; absent when there are none. */
  unbillable?: number;
  /** The part of `costUsd` nobody is billed for: work on a subscription or a local model; absent when there is none. */
  notBilledUsd?: number;
  /** The additive tokens the bar shows: fresh input plus output, summed row by row. */
  barTokens?: number;
  /** The group broken down by the requested split, largest first. */
  segments?: UsageGroup[];
}

export interface UsageSummary {
  groups: UsageGroup[];
  total: UsageGroup;
}

const DIR = "usage";
const MAX_RANGE_DAYS = 366;
const DAY_MS = 24 * 60 * 60_000;
const writeQueues = new Map<string, Promise<void>>();

const clean = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
const finiteOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

const promptBytesOf = (value: unknown): { stable: number; volatile: number } | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as { stable?: unknown; volatile?: unknown };
  return typeof record.stable === "number" && typeof record.volatile === "number"
    ? { stable: clean(record.stable), volatile: clean(record.volatile) }
    : null;
};

export function monthKey(at: Date): string {
  return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function usageFileFor(dataDir: string, at: Date): string {
  return join(dataDir, DIR, `${monthKey(at)}.jsonl`);
}

export function usageRowKey(row: Pick<UsageRow, "at" | "threadId" | "botId" | "model">): string {
  return `${row.at}|${row.threadId}|${row.botId}|${row.model}`;
}

/** The row as the ledger writes it: counts cleaned, an unusable cost dropped with its source, an unknown billing dropped.
 * Anything that reports on a turn's usage reads this, so it never disagrees with the row on disk. */
export function usageRecordOf(row: Omit<UsageRow, "at"> & { at?: string }): UsageRow {
  const { promptBytes: rawPromptBytes, ...rest } = row;
  const promptBytes = promptBytesOf(rawPromptBytes);
  const record: UsageRow = {
    ...rest,
    at: row.at ?? new Date().toISOString(),
    input: clean(row.input),
    output: clean(row.output),
    ...(typeof row.cachedInput === "number" ? { cachedInput: clean(row.cachedInput) } : {}),
    ...(promptBytes ? { promptBytes } : {}),
    costUsd: finiteOrNull(row.costUsd),
  };
  if (record.costUsd === null) delete record.costSource;
  else record.costSource = row.costSource === "estimated" ? "estimated" : "reported";
  if (row.billing === "subscription" || row.billing === "metered" || row.billing === "local") record.billing = row.billing;
  else delete record.billing;
  return record;
}

export function appendUsage(dataDir: string, row: Omit<UsageRow, "at"> & { at?: string }): Promise<boolean> {
  const record = usageRecordOf(row);
  const previous = writeQueues.get(dataDir) ?? Promise.resolve();
  const attempt = previous.then(() => write(dataDir, record));
  const queued = attempt.then(
    () => undefined,
    () => {
    },
  );
  writeQueues.set(dataDir, queued);
  void queued.finally(() => {
    if (writeQueues.get(dataDir) === queued) writeQueues.delete(dataDir);
  });
  return attempt.then(() => true, () => false);
}

async function write(dataDir: string, record: UsageRow): Promise<void> {
  await mkdir(join(dataDir, DIR), { recursive: true, mode: 0o700 });
  const file = usageFileFor(dataDir, new Date(record.at));
  try {
    await appendFile(file, JSON.stringify(record) + "\n", { mode: 0o600 });
  } finally {
    parsedFiles.delete(file);
  }
}

export async function flushUsageLedger(dataDir: string): Promise<void> {
  await writeQueues.get(dataDir);
}

const isTrigger = (value: unknown): value is UsageTrigger =>
  typeof value === "object" && value !== null && typeof (value as UsageTrigger).kind === "string";

export const isUsageRow = (value: unknown): value is UsageRow =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as UsageRow).at === "string" &&
  typeof (value as UsageRow).botId === "string" &&
  typeof (value as UsageRow).model === "string" &&
  typeof (value as UsageRow).input === "number" &&
  typeof (value as UsageRow).output === "number" &&
  isTrigger((value as UsageRow).trigger);

export function monthsBetween(from: Date, to: Date): string[] {
  const keys: string[] = [];
  const cursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1));
  while (cursor.getTime() <= to.getTime()) {
    keys.push(monthKey(cursor));
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return keys;
}

interface ParsedFile { stamp: string; rows: Array<{ at: number; row: UsageRow }> }
/** A month file's rows as last parsed, kept while the file's stamp stays the same. A year of months for two data folders. */
const parsedFiles = new Map<string, ParsedFile>();
const PARSED_FILES_KEPT = 26;
let parses = 0;
/** How many times a month file has been parsed in this process. */
export const usageLedgerParses = (): number => parses;

function parseMonth(text: string): ParsedFile["rows"] {
  const rows: ParsedFile["rows"] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (isUsageRow(value)) rows.push({ at: Date.parse(value.at), row: value });
    } catch {
    }
  }
  return rows;
}

/** The file's valid rows in file order, parsed again only when its size, times or identity changed. Callers share the
 * row objects and must not change them. */
function monthRows(file: string, requireReadable: boolean): ParsedFile["rows"] {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (error) {
    parsedFiles.delete(file);
    if (requireReadable && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
  try {
    const stat = fstatSync(fd);
    const stamp = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
    const held = parsedFiles.get(file);
    if (held?.stamp === stamp) return held.rows;
    const rows = parseMonth(readFileSync(fd, "utf8"));
    parses += 1;
    parsedFiles.delete(file);
    parsedFiles.set(file, { stamp, rows });
    if (parsedFiles.size > PARSED_FILES_KEPT) parsedFiles.delete(parsedFiles.keys().next().value!);
    return rows;
  } catch (error) {
    parsedFiles.delete(file);
    if (requireReadable) throw error;
    return [];
  } finally {
    closeSync(fd);
  }
}

export function readUsage(dataDir: string, range: { from: Date; to: Date }, { requireReadable = false } = {}): UsageRow[] {
  const rows: UsageRow[] = [];
  const from = range.from.getTime();
  const to = range.to.getTime();
  for (const key of monthsBetween(range.from, range.to)) {
    for (const { at, row } of monthRows(join(dataDir, DIR, `${key}.jsonl`), requireReadable)) {
      if (at >= from && at <= to) rows.push(row);
    }
  }
  return rows;
}

export function readLatestUsage(dataDir: string, now: Date, matches: (row: UsageRow) => boolean): UsageRow | undefined {
  const directory = join(dataDir, DIR);
  const current = `${monthKey(now)}.jsonl`;
  const before = now.getTime();
  const latestIn = (file: string) => {
    let latestAt = -Infinity;
    let latest: UsageRow | undefined;
    for (const { at, row } of monthRows(join(directory, file), false)) {
      if (at <= before && at >= latestAt && matches(row)) {
        latestAt = at;
        latest = row;
      }
    }
    return latest;
  };
  const latest = latestIn(current);
  if (latest) return latest;
  let files: string[];
  try { files = readdirSync(directory); } catch { return undefined; }
  for (const file of files.filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name) && name < current).sort().reverse()) {
    const row = latestIn(file);
    if (row) return row;
  }
}

export function parseUsageRange(from: string | null | undefined, to: string | null | undefined, now = new Date()): { from: Date; to: Date } | null {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/;
  const parse = (value: string, endOfDay: boolean): Date | null => {
    const match = day.exec(value);
    if (!match) return null;
    const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0, endOfDay ? 999 : 0));
    // Reject 2026-02-31 style rollovers.
    return date.getUTCMonth() === Number(match[2]) - 1 && date.getUTCDate() === Number(match[3]) ? date : null;
  };
  const start = from ? parse(from, false) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = to ? parse(to, true) : now;
  if (!start || !end || start.getTime() > end.getTime()) return null;
  if (end.getTime() - start.getTime() > MAX_RANGE_DAYS * DAY_MS) return null;
  return { from: start, to: end };
}

export function usageTriggerFor(auth: RequestAuth): UsageTrigger {
  return auth.kind === "session"
    ? { kind: "user", ...(auth.session.email ? { email: auth.session.email } : {}), label: auth.session.label }
    : { kind: "owner" };
}

export function queuedTurnTrigger(item: { trigger?: UsageTrigger; sender?: ResolvedSender; peerAsk?: unknown }): UsageTrigger | undefined {
  if (item.trigger) return item.trigger;
  if (item.peerAsk) return undefined;
  return item.sender ? { kind: "user", label: item.sender.name } : { kind: "owner" };
}

/** On a Team Cloud, every routine in someone else's private chat as anyone else reads it (host/private-records.ts): one
 * line with no name and no id. */
export const PRIVATE_ROUTINE = { routineId: "private", label: "Private routine" } as const;

export function triggerKey(trigger: UsageTrigger): string {
  switch (trigger.kind) {
    case "user":
      return `user:${(trigger.email ?? trigger.label ?? "").toLowerCase() || "unknown"}`;
    case "owner":
      return "owner";
    case "routine":
      return `routine:${trigger.routineId ?? trigger.label ?? "unknown"}`;
    case "helper":
      return "helper";
    default:
      return "bot";
  }
}

export function triggerLabel(trigger: UsageTrigger): string {
  switch (trigger.kind) {
    case "user":
      return trigger.email ?? trigger.label ?? "Signed-in user";
    case "owner":
      return "This computer";
    case "routine":
      return trigger.routineId === PRIVATE_ROUTINE.routineId ? PRIVATE_ROUTINE.label : `Routine: ${trigger.label ?? trigger.routineId ?? "unknown"}`;
    case "helper":
      return "Helper model";
    default:
      return "Bot to bot";
  }
}

export function usageGroupOf(row: UsageRow, groupBy: UsageGroupBy): { key: string; label: string } {
  switch (groupBy) {
    case "bot":
      return { key: `bot:${row.botId}`, label: row.botName || row.botId };
    case "model":
      return { key: `model:${row.driverKind}/${row.model}`, label: row.model };
    case "user": {
      // A routine's or a teammate's work for a known person counts as theirs.
      const email = personOf(row.trigger);
      return email ? { key: `user:${email.toLowerCase()}`, label: email } : { key: triggerKey(row.trigger), label: triggerLabel(row.trigger) };
    }
    case "day":
      return { key: `day:${row.at.slice(0, 10)}`, label: row.at.slice(0, 10) };
    case "routine":
      return row.trigger.kind === "routine"
        ? { key: triggerKey(row.trigger), label: row.trigger.label ?? row.trigger.routineId ?? "unknown" }
        : { key: "manual", label: "Not from a routine" };
    case "department":
      return { key: `department:${row.section ?? ""}`, label: row.section ?? "" };
    case "customer":
      return { key: `customer:${row.tenant ?? ""}`, label: row.tenant ?? "" };

    default:
      return { key: `engine:${row.driverKind}`, label: row.driverKind };
  }
}

/** An empty group before any ledger row is booked into it. */
function emptyGroup(key: string, label: string): UsageGroup {
  return { key, label, turns: 0, input: 0, output: 0, cachedInput: 0, costUsd: null, estimatedUsd: null, unpriced: 0, billableUsd: null, barTokens: 0 };
}

export function costSourceOf(row: Pick<UsageRow, "costUsd" | "costSource">): CostSource | null {
  if (finiteOrNull(row.costUsd) === null) return null;
  return row.costSource === "estimated" ? "estimated" : "reported";
}

/** Whether a row ran under a subscription rather than metered or local billing; recorded row billing wins over live state. */
export function isOnPlanRow(
  row: Pick<UsageRow, "instanceId" | "billing">,
  onPlan: (instanceId: string) => boolean,
  cache?: Map<string, boolean>,
): boolean {
  if (row.billing === "subscription") return true;
  if (row.billing === "metered" || row.billing === "local") return false;
  if (!cache) return onPlan(row.instanceId);
  if (!cache.has(row.instanceId)) cache.set(row.instanceId, onPlan(row.instanceId));
  return cache.get(row.instanceId)!;
}

/** OpenCode runs Go subscription models and pay-per-use ones (Zen, provider keys) on one sign-in, so its turns take
 * their billing from the model rather than from the engine. */
export function openCodeBilling(row: Pick<UsageRow, "driverKind" | "model">): UsageBilling | undefined {
  if (row.driverKind !== "opencodeGo") return undefined;
  const model = typedOpenCodeModel(row.model) ?? row.model;
  if (!model.includes("/")) return undefined;
  return model.startsWith(OPENCODE_GO_MODEL_PREFIX) ? "subscription" : "metered";
}

/** Billing for a turn whose chosen engine is OpenCode, from what actually ran: an image turn can run on another engine
 * (billed as that engine is), and OpenCode runs an offered default when the saved model is gone and reports it. */
export function openCodeTurnBilling(
  chosen: Pick<UsageRow, "driverKind" | "instanceId" | "model">,
  ran: { instanceId: string; turnId?: string; billing?: UsageBilling },
  reported?: { instanceId?: string; turnId?: string; model: string },
): { model?: string; billing?: UsageBilling } {
  if (chosen.driverKind !== "opencodeGo") return {};
  if (ran.instanceId !== chosen.instanceId) return { billing: ran.billing ?? "metered" };
  const model = reported && reported.instanceId === ran.instanceId && reported.turnId === ran.turnId ? reported.model : chosen.model;
  const billing = openCodeBilling({ driverKind: chosen.driverKind, model });
  return { ...(model !== chosen.model && { model }), ...(billing && { billing }) };
}

/** What a session said a turn runs on. */
export interface SessionTurnModel { instanceId?: string; turnId?: string; model: string }
/** What a completed turn's rows share: every field but the model, the tokens and the cost. */
export type CompletedTurnShare = Omit<UsageRow, "at" | "costSource" | "model" | "input" | "output" | "costUsd">;
/** The model override and billing to spread into a completed turn's row for `model`; `session`: the row is the turn's own model, which the session may have reported. */
export type TurnBilled = (model: string, session?: boolean) => ReturnType<typeof openCodeTurnBilling>;

/** The model a session says each turn runs on, by thread; OpenCode runs an offered default when the saved model is gone. */
export function createSessionTurnModels() {
  const models = new Map<string, SessionTurnModel>();
  return {
    note(threadId: string, model: SessionTurnModel): void { models.set(threadId, model); },
    /**
     * Takes what the session said for the completed turn's thread (it is forgotten), and answers the billing of each
     * of the turn's rows (openCodeTurnBilling). `ran`: the engine and turn that completed; `snapshotBilling`: that
     * engine's billing as last listed, asked once for every row.
     */
    billed(chosen: CompletedTurnShare, ran: { instanceId: string; turnId?: string }, snapshotBilling: (instanceId: string) => UsageBilling | undefined): TurnBilled {
      const reported = models.get(chosen.threadId);
      models.delete(chosen.threadId);
      return (model, session = false) => {
        return openCodeTurnBilling({ ...chosen, model }, { ...ran, billing: snapshotBilling(ran.instanceId) }, session ? reported : undefined);
      };
    },
  };
}

/**
 * The usage rows of a completed turn, one at a time: a row for each model the engine reported a share for, or with no
 * such report (an empty one gives no row) a single row for `fallbackModel` with the turn's tokens and cost.
 */
export function* completedTurnRows(
  booked: CompletedTurnShare,
  fallbackModel: string,
  tokens: { input?: number; output?: number; cachedInput?: number } | undefined,
  turn: { modelUsage?: Record<string, { input: number; output: number; cachedInput?: number; costUsd: number | null }>; cost?: number | null },
  billed: TurnBilled,
): Generator<Omit<UsageRow, "at" | "costSource">> {
  if (turn.modelUsage) {
    for (const [model, share] of Object.entries(turn.modelUsage)) {
      yield { ...booked, model, ...billed(model), input: share.input, output: share.output, cachedInput: share.cachedInput, costUsd: share.costUsd };
    }
    return;
  }
  yield { ...booked, model: fallbackModel, ...billed(fallbackModel, true), input: tokens?.input ?? 0, output: tokens?.output ?? 0, ...(typeof tokens?.cachedInput === "number" ? { cachedInput: tokens.cachedInput } : {}), costUsd: turn.cost ?? null };
}

/** A turn split into a row per model counts once: true for its first row seen, and for any row without a turnId. `among`
 * names a count of only some rows, such as those without a known cost. */
export const firstInTurn = (seen: Set<string>, row: Pick<UsageRow, "threadId" | "turnId">, among = ""): boolean => {
  if (!row.turnId) return true;
  const id = `${among}\0${row.threadId}\0${row.turnId}`;
  if (seen.has(id)) return false;
  seen.add(id);
  return true;
};

/** What the server's own prices charge for a row: null when none covers its model, and when the AI didn't say what the
 * turn used, since charging that at 0 would make an invoice too low without a word. */
export function billableOf(row: UsageRow, prices: PriceList): number | null {
  const unknownUse = !clean(row.input) && !clean(row.output) && row.costUsd !== 0;
  return unknownUse ? null : billableFor(row, prices);
}

/** Books one row into a group, keeping its raw aggregates and its additive bar total. */
function add(group: UsageGroup, seen: Set<string>, row: UsageRow, prices: PriceList | null, notBilled: boolean): void {
  const input = clean(row.input);
  const output = clean(row.output);
  const cachedInput = clean(row.cachedInput);
  if (firstInTurn(seen, row)) group.turns += 1;
  group.input += input;
  group.output += output;
  group.cachedInput += cachedInput;
  group.barTokens = (group.barTokens ?? 0) + Math.max(0, input - Math.min(cachedInput, input)) + output;
  const cost = finiteOrNull(row.costUsd);
  if (cost === null) {
    if (firstInTurn(seen, row, "unpriced")) group.unpriced += 1;
  } else {
    group.costUsd = (group.costUsd ?? 0) + cost;
    if (costSourceOf(row) === "estimated") group.estimatedUsd = (group.estimatedUsd ?? 0) + cost;
    if (notBilled) group.notBilledUsd = (group.notBilledUsd ?? 0) + cost;
  }
  const billable = prices ? billableOf(row, prices) : null;
  if (billable !== null) group.billableUsd = (group.billableUsd ?? 0) + billable;
  else if (prices && firstInTurn(seen, row, "unbillable")) group.unbillable = (group.unbillable ?? 0) + 1;
}

/** The tokens a bar shows: the row-by-row sum when the ledger has it, or the old aggregate for older callers. */
function barTokensOf(group: UsageGroup): number {
  return group.barTokens ?? Math.max(0, group.input - Math.min(group.cachedInput, group.input)) + group.output;
}

/** Groups ledger rows by `groupBy`; when `splitBy` differs, each group also carries its pieces, largest first. With
 * `onPlan`, which says whether an engine is on a subscription now, each group also says what of its cost nobody is billed for. */
export function summarizeUsage(
  rows: UsageRow[],
  groupBy: UsageGroupBy,
  prices: PriceList | null = null,
  splitBy: UsageSplitBy | null = null,
  onPlan?: (instanceId: string) => boolean,
): UsageSummary {
  const groups = new Map<string, UsageGroup>();
  const groupSeen = new Map<string, Set<string>>();
  const total = emptyGroup("total", "total");
  const totalSeen = new Set<string>();
  const splits = new Map<string, Map<string, UsageGroup>>();
  const pieceSeen = new Map<string, Map<string, Set<string>>>();
  const split = splitBy && splitBy !== groupBy ? splitBy : null;
  const planCache = new Map<string, boolean>();
  for (const row of rows) {
    const notBilled = onPlan !== undefined && (row.billing === "local" || isOnPlanRow(row, onPlan, planCache));
    const { key, label } = usageGroupOf(row, groupBy);
    let group = groups.get(key);
    if (!group) {
      group = emptyGroup(key, label);
      groups.set(key, group);
      groupSeen.set(key, new Set());
    }
    add(group, groupSeen.get(key)!, row, prices, notBilled);
    add(total, totalSeen, row, prices, notBilled);
    if (!split) continue;
    let inside = splits.get(key);
    if (!inside) {
      inside = new Map();
      splits.set(key, inside);
      pieceSeen.set(key, new Map());
    }
    const pieceOf = usageGroupOf(row, split);
    let piece = inside.get(pieceOf.key);
    if (!piece) {
      piece = emptyGroup(pieceOf.key, pieceOf.label);
      inside.set(pieceOf.key, piece);
      pieceSeen.get(key)!.set(pieceOf.key, new Set());
    }
    add(piece, pieceSeen.get(key)!.get(pieceOf.key)!, row, prices, notBilled);
  }
  for (const [key, inside] of splits) {
    groups.get(key)!.segments = [...inside.values()].sort((a, b) => barTokensOf(b) - barTokensOf(a));
  }
  const ordered = [...groups.values()];
  if (groupBy === "day") ordered.sort((a, b) => a.key.localeCompare(b.key));
  else {
    ordered.sort((a, b) => {
      const costA = a.costUsd ?? Number.NEGATIVE_INFINITY;
      const costB = b.costUsd ?? Number.NEGATIVE_INFINITY;
      return costB - costA || b.input + b.output - (a.input + a.output);
    });
  }
  return { groups: ordered, total };
}

export function csvCell(value: string | number | null): string {
  if (value === null) return "";
  const text = String(value);
  // A leading formula character is neutralised, so a spreadsheet never executes a bot name or an email.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function usageCsv(rows: UsageRow[], prices: PriceList | null = null): string {
  const header = ["time", "bot", "model", "engine", "triggered_by", "input_tokens", "output_tokens", "cached_input_tokens", "cost_usd", "cost_source", ...(prices ? ["billable_usd"] : []), "thread", "department", "person", "customer"];
  const lines = [header.join(",")];
  for (const row of rows) {
    lines.push([
      row.at,
      row.botName || row.botId,
      row.model,
      row.driverKind,
      triggerLabel(row.trigger),
      clean(row.input),
      clean(row.output),
      clean(row.cachedInput),
      finiteOrNull(row.costUsd),
      costSourceOf(row),
      ...(prices ? [billableOf(row, prices)] : []),
      row.threadId,
      row.section ?? "",
      personOf(row.trigger) ?? "",
      row.tenant ?? "",
    ].map(csvCell).join(","));
  }
  return lines.join("\n") + "\n";
}
