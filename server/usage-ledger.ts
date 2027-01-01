// Append-only usage rows under <data>/usage/ (0600): bookkeeping never fails the turn, and rows never carry message text.
import { personOf } from "./usage-attribution.ts";
import type { Stats } from "node:fs";
import { appendFile, mkdir, open, readdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as afterOtherWork } from "node:timers/promises";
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
  compactions?: number;
  rebuilt?: true;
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

/** Estimated dollars nobody is billed: work on a subscription or a local model, and the part a local model did. */
export interface NotBilled {
  usd: number;
  turns: number;
  localUsd?: number;
  localTurns?: number;
}

export interface UsageSummary {
  groups: UsageGroup[];
  total: UsageGroup;
  /** Only when the summary was told which engines are on a subscription. */
  notBilled?: NotBilled;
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
  await appendFile(usageFileFor(dataDir, new Date(record.at)), JSON.stringify(record) + "\n", { mode: 0o600 });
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

/** A month file's rows as far as it was read. The ledger only grows, so a longer file with the same bytes (`tail`) just
 * before `offset` is read on from there; any other change has it read whole again. */
interface Month {
  stamp: string;
  ino: number;
  size: number;
  offset: number;
  tail: Buffer;
  rows: UsageRow[];
  /** When each of `rows` was booked. */
  at: number[];
}

const NEWLINE = 10;
const TAIL_BYTES = 64;
const CHUNK_BYTES = 256 * 1024;
const BATCH_ROWS = 1_000;
/** Rows kept between reads, some 130 MB; the month read last stays whatever its size. */
const KEPT_ROWS = 200_000;
const months = new Map<string, Month>();
const reading = new Map<string, Promise<Month>>();

const unread = (): Month => ({ stamp: "", ino: 0, size: 0, offset: 0, tail: Buffer.alloc(0), rows: [], at: [] });
const stampOf = (stat: Stats): string => `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;

async function bytesBefore(handle: FileHandle, offset: number): Promise<Buffer> {
  const from = Math.max(0, offset - TAIL_BYTES);
  const { buffer, bytesRead } = await handle.read(Buffer.alloc(offset - from), 0, offset - from, from);
  return buffer.subarray(0, bytesRead);
}

/** Whether `line` was whole JSON; one that isn't may still be mid-append. */
function addLine(month: Month, line: string): boolean {
  if (!line) return true;
  let value: unknown;
  try { value = JSON.parse(line); } catch { return false; }
  if (isUsageRow(value)) {
    month.rows.push(value);
    month.at.push(Date.parse(value.at));
  }
  return true;
}

async function readOn(handle: FileHandle, month: Month, stat: Stats): Promise<Month> {
  let rest: Buffer = Buffer.alloc(0);
  if (stat.size > month.offset) {
    for await (const chunk of handle.createReadStream({ start: month.offset, end: stat.size - 1, autoClose: false, highWaterMark: CHUNK_BYTES })) {
      const bytes = Buffer.concat([rest, chunk as Buffer]);
      const end = bytes.lastIndexOf(NEWLINE) + 1;
      for (const line of bytes.toString("utf8", 0, end).split("\n")) addLine(month, line);
      rest = bytes.subarray(end);
    }
  }
  const offset = addLine(month, rest.toString("utf8")) ? stat.size : stat.size - rest.length;
  return Object.assign(month, { stamp: stampOf(stat), ino: stat.ino, size: stat.size, offset, tail: await bytesBefore(handle, offset) });
}

async function readMonth(file: string): Promise<Month> {
  const known = months.get(file);
  months.delete(file);
  let handle: FileHandle;
  try {
    handle = await open(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return unread();
    throw error;
  }
  try {
    const stat = await handle.stat();
    // Windows opens a folder too, and says it is empty.
    if (!stat.isFile()) throw new Error(`${file} is not a file`);
    const grew = known && known.ino === stat.ino && stat.size > known.size && known.tail.equals(await bytesBefore(handle, known.offset));
    const month = known?.stamp === stampOf(stat) ? known : await readOn(handle, grew ? known : unread(), stat);
    months.set(file, month);
    let kept = 0;
    for (const { rows } of months.values()) kept += rows.length;
    for (const [oldest, { rows }] of months) {
      if (kept <= KEPT_ROWS || oldest === file) break;
      months.delete(oldest);
      kept -= rows.length;
    }
    return month;
  } finally {
    await handle.close();
  }
}

/** One read per file at a time: a second one beside it would read the month whole again. A read that is already under
 * way may miss rows booked since, so whoever finds one waits for it and shares the next. */
async function monthOf(file: string): Promise<Month> {
  await reading.get(file)?.catch(() => {});
  const read = reading.get(file) ?? readMonth(file).finally(() => reading.delete(file));
  reading.set(file, read);
  return read;
}

/** The rows booked in `range`, in the order they were written, a batch at a time: the server gets on with other work in
 * between. Callers share the row objects and must not change them. Throws once `gone` has fired. */
export async function* usageRows(dataDir: string, range: { from: Date; to: Date }, { requireReadable = false, gone }: { requireReadable?: boolean; gone?: AbortSignal } = {}): AsyncGenerator<UsageRow[]> {
  const from = range.from.getTime();
  const to = range.to.getTime();
  for (const key of monthsBetween(range.from, range.to)) {
    gone?.throwIfAborted();
    const { rows, at } = await monthOf(join(dataDir, DIR, `${key}.jsonl`)).catch((error: unknown) => {
      if (requireReadable) throw error;
      return unread();
    });
    for (let start = 0, end = rows.length; start < end; start += BATCH_ROWS) {
      const batch: UsageRow[] = [];
      for (let index = start; index < Math.min(end, start + BATCH_ROWS); index += 1) {
        if (at[index]! >= from && at[index]! <= to) batch.push(rows[index]!);
      }
      if (batch.length) yield batch;
      await afterOtherWork();
      gone?.throwIfAborted();
    }
  }
}

export async function readUsage(dataDir: string, range: { from: Date; to: Date }, options: { requireReadable?: boolean } = {}): Promise<UsageRow[]> {
  const rows: UsageRow[] = [];
  for await (const batch of usageRows(dataDir, range, options)) rows.push(...batch);
  return rows;
}

/** The newest row that `matches`; months before `since` are not read. */
export async function readLatestUsage(dataDir: string, { since, now }: { since: Date; now: Date }, matches: (row: UsageRow) => boolean): Promise<UsageRow | undefined> {
  const oldest = `${monthKey(since)}.jsonl`;
  const current = `${monthKey(now)}.jsonl`;
  const before = now.getTime();
  const files = await readdir(join(dataDir, DIR)).catch(() => []);
  for (const file of files.filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name) && name >= oldest && name <= current).sort().reverse()) {
    const { rows, at } = await monthOf(join(dataDir, DIR, file)).catch(unread);
    let latestAt = -Infinity;
    let latest: UsageRow | undefined;
    for (let index = 0; index < rows.length; index += 1) {
      if (at[index]! <= before && at[index]! >= latestAt && matches(rows[index]!)) {
        latestAt = at[index]!;
        latest = rows[index];
      }
    }
    if (latest) return latest;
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
 * (billed as that engine is), and OpenCode runs another free model when a saved free one is gone and reports it. */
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

/** The model a session says each turn runs on, by thread; OpenCode runs another free model when a saved free one is gone. */
export function createSessionTurnModels() {
  const models = new Map<string, SessionTurnModel>();
  return {
    note(threadId: string, model: SessionTurnModel): void { models.set(threadId, model); },
    of(threadId: string, turnId: string): SessionTurnModel | undefined {
      const said = models.get(threadId);
      return said?.turnId === turnId ? said : undefined;
    },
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

/** The turn a row belongs to: one split into a row per model has several, and a row that names no turn is one of its own. */
const turnOf = (row: Pick<UsageRow, "threadId" | "turnId">): string | null => row.turnId ? `${row.threadId}\0${row.turnId}` : null;

/** True for a turn's first row not yet in `seen`. */
export const firstInTurn = (seen: Set<string>, row: Pick<UsageRow, "threadId" | "turnId">): boolean => {
  const turn = turnOf(row);
  return turn === null || seen.size < seen.add(turn).size;
};

/** Anything that counts turns: a group, a period, or a count of its own. */
export interface TurnCount { turns: number }
/** Counts a row's turn in `count` unless an earlier row of that turn was; true when it was the first. */
export type CountTurn = (count: TurnCount) => boolean;

/** Counts a turn once in each place, however many rows it has. */
export function createTurnCounter(): (row: Pick<UsageRow, "threadId" | "turnId">) => CountTurn {
  const counted = new Map<string, TurnCount[]>();
  return (row) => {
    const turn = turnOf(row);
    const places = (turn === null ? undefined : counted.get(turn)) ?? [];
    if (turn !== null && !places.length) counted.set(turn, places);
    return (count) => {
      if (places.includes(count)) return false;
      places.push(count);
      count.turns += 1;
      return true;
    };
  };
}

/** What the server's own prices charge for a row: null when none covers its model, and when the AI didn't say what the
 * turn used, since charging that at 0 would make an invoice too low without a word. */
export function billableOf(row: UsageRow, prices: PriceList): number | null {
  const unknownUse = !clean(row.input) && !clean(row.output) && row.costUsd !== 0;
  return unknownUse ? null : billableFor(row, prices);
}

/** A group being added up. */
interface Tally {
  group: UsageGroup;
  unpriced: TurnCount;
  unbillable: TurnCount;
  pieces: Map<string, Tally>;
}

const createTally = (key: string, label: string): Tally =>
  ({ group: emptyGroup(key, label), unpriced: { turns: 0 }, unbillable: { turns: 0 }, pieces: new Map() });

function tallyIn(tallies: Map<string, Tally>, { key, label }: { key: string; label: string }): Tally {
  const known = tallies.get(key);
  if (known) return known;
  const tally = createTally(key, label);
  tallies.set(key, tally);
  return tally;
}

/** The tokens a bar shows: the row-by-row sum when the ledger has it, or the old aggregate for older callers. */
function barTokensOf(group: UsageGroup): number {
  return group.barTokens ?? Math.max(0, group.input - Math.min(group.cachedInput, group.input)) + group.output;
}

const groupOf = ({ group, unpriced, unbillable, pieces }: Tally): UsageGroup => ({
  ...group,
  unpriced: unpriced.turns,
  ...(unbillable.turns ? { unbillable: unbillable.turns } : {}),
  ...(pieces.size ? { segments: [...pieces.values()].map(groupOf).sort((a, b) => barTokensOf(b) - barTokensOf(a)) } : {}),
});

/** Adds up the ledger rows it is given by `groupBy`; when `splitBy` differs, each group also carries its pieces, largest
 * first. With `onPlan`, which says whether an engine is on a subscription now, it also says what of the cost nobody is billed for. */
export function createUsageSummary(
  groupBy: UsageGroupBy,
  prices: PriceList | null = null,
  splitBy: UsageSplitBy | null = null,
  onPlan?: (instanceId: string) => boolean,
) {
  const groups = new Map<string, Tally>();
  const total = createTally("total", "total");
  const split = splitBy && splitBy !== groupBy ? splitBy : null;
  const counterOf = createTurnCounter();
  const planCache = new Map<string, boolean>();
  const unbilled: TurnCount = { turns: 0 }, onLocalModel: TurnCount = { turns: 0 };
  let localUsd = 0;
  return {
    add(row: UsageRow): void {
      const countTurn = counterOf(row);
      const input = clean(row.input);
      const output = clean(row.output);
      const cachedInput = clean(row.cachedInput);
      const barTokens = Math.max(0, input - Math.min(cachedInput, input)) + output;
      const cost = finiteOrNull(row.costUsd);
      const estimated = costSourceOf(row) === "estimated";
      const local = row.billing === "local";
      const notBilled = onPlan !== undefined && (local || isOnPlanRow(row, onPlan, planCache));
      const billable = prices ? billableOf(row, prices) : null;
      const book = ({ group, unpriced, unbillable }: Tally): void => {
        countTurn(group);
        group.input += input;
        group.output += output;
        group.cachedInput += cachedInput;
        group.barTokens = (group.barTokens ?? 0) + barTokens;
        if (cost === null) countTurn(unpriced);
        else {
          group.costUsd = (group.costUsd ?? 0) + cost;
          if (estimated) group.estimatedUsd = (group.estimatedUsd ?? 0) + cost;
          if (notBilled) group.notBilledUsd = (group.notBilledUsd ?? 0) + cost;
        }
        if (billable !== null) group.billableUsd = (group.billableUsd ?? 0) + billable;
        else if (prices) countTurn(unbillable);
      };
      const group = tallyIn(groups, usageGroupOf(row, groupBy));
      book(group);
      book(total);
      if (split) book(tallyIn(group.pieces, usageGroupOf(row, split)));
      if (!notBilled || !cost) return;
      countTurn(unbilled);
      if (local) { localUsd += cost; countTurn(onLocalModel); }
    },
    result(): UsageSummary {
      const ordered = [...groups.values()].map(groupOf);
      if (groupBy === "day") ordered.sort((a, b) => a.key.localeCompare(b.key));
      else {
        ordered.sort((a, b) => {
          const costA = a.costUsd ?? Number.NEGATIVE_INFINITY;
          const costB = b.costUsd ?? Number.NEGATIVE_INFINITY;
          return costB - costA || b.input + b.output - (a.input + a.output);
        });
      }
      const all = groupOf(total);
      const notBilled: NotBilled = { usd: all.notBilledUsd ?? 0, turns: unbilled.turns, ...(onLocalModel.turns ? { localUsd, localTurns: onLocalModel.turns } : {}) };
      return { groups: ordered, total: all, ...(onPlan ? { notBilled } : {}) };
    },
  };
}

export function summarizeUsage(rows: Iterable<UsageRow>, ...by: Parameters<typeof createUsageSummary>): UsageSummary {
  const summary = createUsageSummary(...by);
  for (const row of rows) summary.add(row);
  return summary.result();
}

export function csvCell(value: string | number | null): string {
  if (value === null) return "";
  const text = String(value);
  // A leading formula character is neutralised, so a spreadsheet never executes a bot name or an email.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export const usageCsvLines = (rows: UsageRow[], prices: PriceList | null, currency: string): string => rows.map((row) => [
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
  ...(prices ? [currency] : []),
].map(csvCell).join(",") + "\n").join("");

/** People import this file: `billable_usd` keeps its name whatever the sell prices are in, and `billable_currency` says which. */
export function usageCsv(rows: UsageRow[], prices: PriceList | null = null, currency = "USD"): string {
  const header = ["time", "bot", "model", "engine", "triggered_by", "input_tokens", "output_tokens", "cached_input_tokens", "cost_usd", "cost_source", ...(prices ? ["billable_usd"] : []), "thread", "department", "person", "customer", ...(prices ? ["billable_currency"] : [])];
  return header.join(",") + "\n" + usageCsvLines(rows, prices, currency);
}
