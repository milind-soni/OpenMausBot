// When each engine's usage limit resets, from its plan usage and from the refusals its turns meet, so a limit-reset
// automation knows when to run, the app can warn before a limit is reached, and every new turn of every bot goes
// straight to another AI while one is held. The holds are saved: a restart or a sleep the Cloud was stopped for keeps them.
import { readFileSync } from "node:fs";

import { NEAR_LIMIT_PERCENT, type EngineLimit, type EngineLimitsReport, type LimitWindowName } from "../shared/limit-reset.ts";
import { writeFileAtomic } from "./atomic.ts";
import { LIMIT_IDLE_POLL_MS, LIMIT_POLL_MS, LIMIT_RECHECK_MS, limitReadDue } from "./limit-poll.ts";
import { codexHasCreditRoom } from "./codex-credits.ts";
import { claudeHasExtraUsageRoom, loadPlanUsage, type PlanAccount, type PlanExtra, type PlanProviderRow, type PlanUsageCli, type PlanUsageReport, type PlanWindow } from "./plan-usage.ts";
import type { RuntimeEvent } from "../shared/runtime-events.ts";
import { engineFailureKind } from "./drivers/engine-errors.ts";
import { antigravityMeterMatchesFamily, antigravityQuotaFamily, type AntigravityQuotaFamily } from "../shared/antigravity-quota.ts";
import { OPENCODE_GO_MODEL_PREFIX, typedOpenCodeModel } from "../shared/opencode-model-id.ts";

/** A refusal's reset is kept a little past its time, so a run due right then still finds it. */
const REFUSAL_GRACE_MS = 10 * 60_000;
const SOON_AFTER_REFUSAL_MS = 5_000;

/** A runtime error whose words (or fixed sentence) are a usage limit, though the driver sent no `limit`: the engine is
 * held by it, so no later turn walks into the same refusal. Any other failed turn holds nothing. */
function usageLimitRefusal(event: { message: string; text?: { key: string } }): boolean {
  return engineFailureKind(event.message) === "usage_limit" || event.text?.key.startsWith("chat.notice.usageLimit") === true;
}

type Driver = EngineLimit["driver"];

/** The drivers whose plan usage gives a limit to show. */
const REPORTED_DRIVERS: ReadonlySet<string> = new Set(["claude", "codex", "opencode", "antigravity"]);
/** Shown only: Antigravity's headline windows are its tightest model group's, so a full one says nothing about the account's
 * other models. Its usage never holds the engine, ends a hold or sends a conversation back: only its runtime's refusal does. */
const SHOWN_ONLY_DRIVERS: ReadonlySet<string> = new Set(["antigravity"]);

interface UsageLine { window: LimitWindowName; used: number; resetsAt: number | null; meter?: string }

function windowLine(name: LimitWindowName, window: PlanWindow): UsageLine | null {
  if (!window.available || window.usedPercent === null) return null;
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  return { window: name, used: window.usedPercent, resetsAt: Number.isFinite(resetsAt) ? resetsAt : null, ...(window.meter ? { meter: window.meter } : {}) };
}

/** One bucket in an Antigravity model group, carrying the group's name as its meter. */
function groupWindowLine(meter: string, label: string, window: PlanExtra): UsageLine | null {
  const name: LimitWindowName | null = label === "5-hour" ? "5-hour" : label === "Weekly" ? "weekly" : null;
  if (!name) return null;
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  return { window: name, used: window.usedPercent, resetsAt: Number.isFinite(resetsAt) ? resetsAt : null, meter };
}

/** Every window the row reports. Antigravity meters each model group separately and lists every group when there is more
 * than one; each group's buckets keep their own meter instead of letting the two tightest headline windows hide the rest. */
function usageWindows(row: PlanProviderRow): UsageLine[] {
  if (row.driver === "antigravity" && row.models.length) {
    const lines: UsageLine[] = [];
    for (const group of row.models) for (const bucket of group.windows) {
      const line = groupWindowLine(group.name, bucket.label, bucket);
      if (line) lines.push(line);
    }
    if (lines.length) return lines;
  }
  return [windowLine("5-hour", row.fiveHour), windowLine("weekly", row.weekly)].filter((line): line is UsageLine => line !== null);
}

/** The allowance a window measures when it is not the whole engine's: Antigravity's model group it came from. */
const meterOf = (line: { meter?: string }) => (line.meter ? { meter: line.meter } : {});

/** Among windows at their limit, wait for the latest reset within one meter only: two meters at their limit reset on
 * their own schedules, so one meter's missing or later reset must not stand in for another's. */
function fullWindowReset(windows: UsageLine[]): { latest: UsageLine; resetsAt: number | null } {
  const byMeter = new Map<string, UsageLine[]>();
  for (const line of windows) {
    const key = line.meter ?? "";
    const group = byMeter.get(key);
    if (group) group.push(line); else byMeter.set(key, [line]);
  }
  let latest: UsageLine | null = null, resetsAt: number | null = null;
  for (const group of byMeter.values()) {
    const groupLatest = group.reduce((left, right) => (right.resetsAt ?? 0) > (left.resetsAt ?? 0) ? right : left);
    if (!latest || (groupLatest.resetsAt ?? 0) > (latest.resetsAt ?? 0)) {
      latest = groupLatest;
      resetsAt = group.some((line) => line.resetsAt === null) ? null : groupLatest.resetsAt;
    }
  }
  return { latest: latest!, resetsAt };
}

/** An engine's limit from its plan-usage row. The windows at their limit decide, and all of one allowance's must reset,
 * so the latest of their resets counts; with none at the limit, the fullest window counts. Null when the row has no usage. */
export function engineLimitFromUsage(row: PlanProviderRow): EngineLimit | null {
  if (!row.ok || !REPORTED_DRIVERS.has(row.driver)) return null;
  const windows = usageWindows(row);
  const base = { engine: row.id, name: row.name, driver: row.driver as Driver,
    windows: windows.map(({ window, used, resetsAt, meter }) => ({ window, usedPercent: used, resetsAt, ...meterOf({ meter }) })) };
  if (!windows.length) return { ...base, window: null, usedPercent: null, resetsAt: null, blocked: false };
  const full = windows.filter((line) => line.used >= 100);
  if (full.length) {
    const { latest, resetsAt } = fullWindowReset(full);
    // A full window is the meter only: the engine's own refusal still holds it.
    return { ...base, ...meterOf(latest), window: latest.window, usedPercent: 100, resetsAt, blocked: !SHOWN_ONLY_DRIVERS.has(row.driver) && !claudeHasExtraUsageRoom(row) && !codexHasCreditRoom(row) };
  }
  const fullest = [...windows].sort((left, right) => right.used - left.used || (left.resetsAt ?? Infinity) - (right.resetsAt ?? Infinity))[0]!;
  return { ...base, ...meterOf(fullest), window: fullest.window, usedPercent: fullest.used, resetsAt: fullest.resetsAt, blocked: false };
}

/** How far apart a refusal's reset and its window's own reset can be: a refusal names its minute, usage the second. */
const SAME_RESET_MS = 5 * 60_000;

/** A refusal's hold that fresh usage shows is over: no window at its limit, and none near it that resets at the hold's
 * time or names no reset, so the window that refused is gone (a plan upgrade, a reset moved early or done outside the app,
 * a window emptied early that keeps its reset time). Every new turn goes to another AI while the engine is held, so no
 * turn could end the hold. Claude too: if it still refuses on a limit these windows do not show, that refusal holds it
 * again. A guessed hold (no reset named) has no time to compare and runs out in an hour. */
function holdGone(row: PlanProviderRow, limit: EngineLimit, held: number | undefined, guessed: boolean): boolean {
  if (held === undefined || guessed || limit.blocked || limit.usedPercent === null || limit.usedPercent >= 100) return false;
  // OpenCode Go also refuses on its month, which its row carries as an extra line: a full month keeps the hold.
  if (row.driver === "opencode" && row.extra.some((line) => line.label === "Monthly" && line.usedPercent >= 100)) return false;
  const windows = [windowLine("5-hour", row.fiveHour), windowLine("weekly", row.weekly)];
  return windows.every((line) => line === null || line.used < NEAR_LIMIT_PERCENT || (line.resetsAt !== null && Math.abs(line.resetsAt - held) > SAME_RESET_MS));
}

const PRODUCT_NAMES: Record<string, string> = { claudeAgent: "Claude", codex: "Codex", grokBuild: "Grok Build", opencodeGo: "OpenCode", antigravityAgent: "Antigravity" };

/** "Claude", "Codex", or the name the person gave that engine. */
export function engineLabel(engine: string, instance?: { displayName?: string; driverKind: string }): string {
  return instance?.displayName?.trim() || (instance ? PRODUCT_NAMES[instance.driverKind] ?? instance.driverKind : engine);
}

/** A line for the turn's text when its engine is nearly out of usage, so the bot can set up its own continuation. */
export function nearLimitNote(limit: EngineLimit | undefined, name: string, timeZone: string): string {
  if (!limit || SHOWN_ONLY_DRIVERS.has(limit.driver) || limit.usedPercent === null || limit.usedPercent < NEAR_LIMIT_PERCENT) return "";
  let resets = "";
  if (limit.resetsAt !== null) {
    try { resets = `; it resets ${new Date(limit.resetsAt).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit", timeZone })} (${timeZone})`; }
    catch { resets = `; it resets ${new Date(limit.resetsAt).toISOString()}`; }
  }
  return ` ${name}'s ${limit.window === "weekly" ? "weekly" : "usage"} limit is ${Math.round(limit.usedPercent)}% used${resets}.`;
}

export interface LimitClockOptions {
  /** The signed-in subscription engines whose usage can be read. */
  accounts: () => PlanAccount[];
  /** Plan usage for those engines; the default asks each engine's own CLI, or reads OMB_TEST_PLAN_USAGE_FILE. A
   * `background` read is the clock's own, which nobody waits on: it starts no CLI that a plain read would not. */
  loadUsage?: (accounts: PlanAccount[], refresh: boolean, background: boolean) => Promise<PlanUsageReport>;
  /** Claude's and Codex's readings through their own CLIs, for the default loadUsage. */
  cli?: PlanUsageCli;
  /** Whether this engine's plan gives the model at no charge (ProviderInstance.freeOfPlanLimit): its meter never holds it. */
  freeOfPlanLimit?: (engine: string, model: string) => boolean;
  /** Something is waiting on a reset time, so usage is checked again on its own. */
  waiting?: () => boolean;
  /** The known reset times changed. */
  onChange?: () => void;
  /** This engine's refusal hold ended before its time: fresh usage showed room, a turn on it worked, or Try again now. */
  onHoldReleased?: (engine: string, heldUntil: number) => void;
  now?: () => number;
  /** Where the refusals' holds are kept across restarts; none in tests that need no file. */
  file?: string;
}

/** A test fixture's plan usage, read fresh each time so a test can move a reset. Never set outside tests. */
function fixtureUsage(path: string, now: number): PlanUsageReport {
  try {
    const report = JSON.parse(readFileSync(path, "utf8")) as PlanUsageReport;
    return { fetchedAt: new Date(now).toISOString(), providers: Array.isArray(report.providers) ? report.providers : [] };
  } catch {
    return { fetchedAt: new Date(now).toISOString(), providers: [] };
  }
}

/** With no reset time named, a usage limit holds its engine this long after its last refusal. */
export const UNNAMED_LIMIT_MS = 60 * 60_000;

export class LimitResetClock {
  private readonly options: LimitClockOptions;
  private readonly now: () => number;
  private usage = new Map<string, EngineLimit>();
  /** When each engine's usage was last read successfully. */
  private readonly readAt = new Map<string, number>();
  /** When the report each engine's reading came from was fetched: a cached read can be older than readAt. */
  private readonly fetchedAt = new Map<string, number>();
  private readonly refusals = new Map<string, number>();
  /** Engines held by a refusal that named no reset time: the hold is a guess, never shown as a reset. */
  private readonly guessed = new Set<string>();
  /** When each hold began: a usage read from before it (a cached one) says nothing about whether it is over. */
  private readonly heldAt = new Map<string, number>();
  /** The reset of each engine's last hold that a usage read ended. */
  private readonly endedByUsage = new Map<string, number>();
  /** Engines refused again for the same reset after usage ended that hold: their usage does not show this limit, so no
   * usage read ends the hold again (a turn that works, Try again now or the reset do), and a backup is not given up on
   * every message. */
  private readonly usageMisses = new Set<string>();
  private readonly turnEngines = new Map<string, string>();
  private checkedAt = 0;
  /** When a read someone waited on last finished: the clock's own reads give Claude and Codex only kept readings. */
  private askedAt = 0;
  /** The last runtime event of any turn: while turns run, usage is kept five minutes fresh (limit-poll.ts). */
  private lastTurnAt = -Infinity;
  /** Reads in a row that failed: a quiet home retries them sooner than its hourly read (limit-poll.ts). */
  private failures = 0;
  private loading: Promise<void> | null = null;
  private loadingInBackground = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private soon: ReturnType<typeof setTimeout> | null = null;

  constructor(options: LimitClockOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.loadHolds();
  }

  /** The reset a limit-reset automation for this engine waits for: a refusal's own time unless usage shows a later
   * window still at its limit; otherwise the usage's. It may have passed, which means the limit has reset. */
  resetAt(engine: string, model?: string): number | null {
    const refused = this.guessed.has(engine) ? null : this.refusal(engine);
    const usage = this.meterFor(engine, model);
    if (refused === null) return usage?.resetsAt ?? null;
    return usage?.blocked && usage.resetsAt !== null && usage.resetsAt > refused ? usage.resetsAt : refused;
  }

  /** When `model`'s own separately metered allowance resets according to the latest fresh usage reading, when at least
   * one of its windows is at its limit: Antigravity's meter is shown-only so it never holds the account on its own, yet
   * once a refusal happens without a reset timestamp this supplies that allowance's real reset instead of a 1-hour guess. */
  allowanceResetAt(engine: string, model?: string): number | null {
    if (!model) return null;
    const usage = this.reading(engine);
    if (!usage || usage.checkedAt !== undefined || usage.driver !== "antigravity" || !usage.windows?.length) return null;
    const family = antigravityQuotaFamily(model);
    const matching = (target: AntigravityQuotaFamily) =>
      usage.windows!.filter((window) => window.meter !== undefined && antigravityMeterMatchesFamily(window.meter, target));
    let windows = matching(family);
    if (!windows.length && (family === "gemini-argon" || family === "gemini-carbon")) windows = matching("gemini");
    const now = this.now();
    const fullResets = windows.filter((window) => window.usedPercent >= 100 && window.resetsAt !== null && window.resetsAt > now).map((window) => window.resetsAt!);
    return fullResets.length ? Math.max(...fullResets) : null;
  }

  /** Until when this engine refuses work, as far as is known; null when it should be working. With `model`, for that
   * model: OpenCode's usage meter is the Go subscription's, so at its limit Zen's free models still run. */
  blockedUntil(engine: string, model?: string): number | null {
    const now = this.now();
    const refused = this.refusal(engine);
    const usage = this.meterFor(engine, model);
    const until = Math.max(refused ?? 0, usage?.blocked && usage.resetsAt !== null ? usage.resetsAt : 0);
    return until > now ? until : null;
  }

  /** Whether this engine's usage, read at or after `since`, shows room for `model` now and nothing holds it: the same
   * reading the usage widget shows. A conversation moved off it at `since` may go back, whatever reset it was told. */
  roomSince(engine: string, model: string | undefined, since: number): boolean {
    if (this.blockedUntil(engine, model) !== null) return false;
    const usage = this.planReading(engine, model);
    return usage !== undefined && usage.usedPercent !== null && !usage.blocked && (this.fetchedAt.get(engine) ?? -Infinity) >= since;
  }

  /** Something would go to a backup for a limit remembered here: usage is read again soon, at most every LIMIT_RECHECK_MS. */
  recheck(): void {
    void this.ensureFresh(LIMIT_RECHECK_MS, { background: true });
  }

  /** Whether only the usage meter holds this engine now, with no refusal of its own. */
  meterOnly(engine: string, model?: string): boolean {
    return this.refusal(engine) === null && this.blockedUntil(engine, model) !== null;
  }

  /** What holds this engine for `model` now, as far as is known: `"engine"` when a refusal holds it or its usage meter
   * covers every model of the account, `"model"` when only a meter that covers some models does (OpenCode's meter is the
   * Go subscription's, so at its limit the account's other providers still run), null when nothing does. */
  holdScope(engine: string, model?: string): "engine" | "model" | null {
    const now = this.now();
    const refused = this.refusal(engine);
    const usage = this.meterFor(engine, model);
    const until = Math.max(refused ?? 0, usage?.blocked && usage.resetsAt !== null ? usage.resetsAt : 0);
    if (until <= now) return null;
    return refused === null && usage?.driver === "opencode" && model !== undefined ? "model" : "engine";
  }

  /** The engine's usage reading when its meter covers `model` (every model when none is named): OpenCode's meter is
   * the Go subscription's and never covers Zen's free models or Go's own. */
  private meterFor(engine: string, model?: string): EngineLimit | undefined {
    const usage = this.planReading(engine, model);
    return usage?.driver === "opencode" && model && this.options.freeOfPlanLimit?.(engine, typedOpenCodeModel(model) ?? model) ? undefined : usage;
  }

  /** The engine's usage reading when `model` belongs to the plan it measures, at no charge or not. */
  private planReading(engine: string, model?: string): EngineLimit | undefined {
    const usage = this.reading(engine);
    // A reading kept through a failed read (lastReading) is shown only: whether the engine is held is left to fresh ones.
    if (!usage || usage.checkedAt !== undefined || SHOWN_ONLY_DRIVERS.has(usage.driver)) return undefined;
    return usage.driver !== "opencode" || !model || (typedOpenCodeModel(model) ?? model).startsWith(OPENCODE_GO_MODEL_PREFIX) ? usage : undefined;
  }

  limit(engine: string): EngineLimit | undefined {
    return this.report().engines.find((candidate) => candidate.engine === engine);
  }

  report(): EngineLimitsReport {
    const engines = new Map([...this.usage].filter(([engine]) => this.reading(engine)));
    for (const engine of this.refusals.keys()) {
      const until = this.blockedUntil(engine);
      const reading = engines.get(engine);
      if (until === null) continue;
      const known = reading?.meter ? undefined : reading;
      const limit: EngineLimit = { ...(known ?? this.unnamed(engine)), blocked: true, usedPercent: 100, resetsAt: this.guessed.has(engine) ? known?.resetsAt ?? null : until };
      if (!known?.blocked) limit.held = true;
      engines.set(engine, limit);
    }
    return { checkedAt: this.checkedAt, engines: [...engines.values()] };
  }

  /** A usage reading counts only while its account's usage is read: one taken before its meter was turned off (or a
   * report fetched before that) says nothing now. A refusal's hold is kept apart and still counts. */
  private reading(engine: string): EngineLimit | undefined {
    const usage = this.usage.get(engine);
    return usage && !this.options.accounts().some((account) => account.id === engine && account.noUsage) ? usage : undefined;
  }

  /** Every runtime event, with the engine its turn runs on when known: a refusal holds the engine, and a turn that
   * works on it afterwards ends the hold, since the account plainly has room again (another model, plan or account). */
  noteRuntimeEvent(engine: string | undefined, event: RuntimeEvent): void {
    this.lastTurnAt = this.now();
    if (event.type === "turn.started" && engine) this.turnEngines.set(event.threadId, engine);
    else if (event.type === "runtime.error") {
      const refused = engine ?? this.turnEngines.get(event.threadId);
      // One model's own limit leaves the engine's other models working: only that model is held (host/limit-takeover).
      if (event.limit === "engine") this.noteLimit(refused, event.limitResetsAt);
      // A driver that sends no `limit` still refuses on a usage limit: its words decide, never every failed turn.
      else if (event.limit === undefined && usageLimitRefusal(event)) this.noteRefusal(refused, event.limitResetsAt);
    }
    else if (event.type === "turn.completed" || event.type === "session.exited") {
      const ran = this.turnEngines.get(event.threadId) ?? engine;
      this.turnEngines.delete(event.threadId);
      if (event.type === "turn.completed" && event.ok && ran) this.release(ran);
    }
  }

  /** The engine's own usage limit refused a turn: held until the reset it named, or for an hour after this refusal when
   * it named none (a guess, never shown as a reset time). A reset already past (a stale window, a skewed clock) names
   * none: the refusal still holds the engine, so the next turn does not go there again at once. */
  noteLimit(engine: string | undefined, resetsAt: number | undefined): void {
    if (resetsAt !== undefined && resetsAt > this.now()) return this.noteRefusal(engine, resetsAt);
    if (engine) this.holdGuessed(engine);
  }

  /** A turn on this engine was refused by its usage limit; `resetsAt` is when the engine said it resets. A refusal that
   * named no reset still holds the engine for an hour: dropping it would send every later turn into the same refusal. */
  noteRefusal(engine: string | undefined, resetsAt: number | undefined): void {
    if (!engine) return;
    if (resetsAt === undefined || !Number.isFinite(resetsAt) || resetsAt <= this.now()) return this.holdGuessed(engine);
    // Without this refresh, a usage read between two refusals would end the hold.
    if (this.refusals.get(engine) === resetsAt && !this.guessed.has(engine)) { this.heldAt.set(engine, this.now()); this.saveHolds(); return; }
    this.hold(engine, resetsAt, false);
  }

  /** A refusal that named no reset holds the engine for UNNAMED_LIMIT_MS, never shown as a reset time. A reset it named
   * later still stands: a refusal naming none never shortens a hold. */
  private holdGuessed(engine: string): void {
    if ((this.refusal(engine) ?? 0) > this.now() && !this.guessed.has(engine)) return;
    this.hold(engine, this.now() + UNNAMED_LIMIT_MS, true);
  }

  private hold(engine: string, until: number, guessed: boolean): void {
    const ended = this.endedByUsage.get(engine);
    this.endedByUsage.delete(engine);
    if (!guessed && ended !== undefined && Math.abs(ended - until) <= SAME_RESET_MS) this.usageMisses.add(engine);
    else this.usageMisses.delete(engine);
    if (guessed) this.guessed.add(engine);
    else this.guessed.delete(engine);
    this.refusals.set(engine, until);
    this.heldAt.set(engine, this.now());
    this.saveHolds();
    this.options.onChange?.();
    if (this.soon) clearTimeout(this.soon);
    this.soon = setTimeout(() => { this.soon = null; void this.refresh(true, true); }, SOON_AFTER_REFUSAL_MS);
    this.soon.unref?.();
  }

  /** `background`: the clock's own read, made of kept readings for Claude and Codex. */
  noteUsage(report: PlanUsageReport, background = false): void {
    const next = new Map<string, EngineLimit>();
    const fetchedAt = Date.parse(report.fetchedAt);
    let released = false;
    for (const row of report.providers) {
      const limit = engineLimitFromUsage(row);
      const readAt = row.fetchedAt === undefined ? undefined : Date.parse(row.fetchedAt);
      if (!limit) {
        const kept = row.ok ? undefined : this.lastReading(row.id);
        if (kept) next.set(row.id, kept);
        continue;
      }
      next.set(limit.engine, limit);
      this.readAt.set(limit.engine, readAt ?? this.now());
      this.fetchedAt.set(limit.engine, readAt ?? fetchedAt);
      if (!SHOWN_ONLY_DRIVERS.has(row.driver) && (readAt ?? fetchedAt) >= (this.heldAt.get(limit.engine) ?? 0) && !this.usageMisses.has(limit.engine) && holdGone(row, limit, this.refusals.get(limit.engine), this.guessed.has(limit.engine))) {
        const heldUntil = this.refusals.get(limit.engine);
        this.refusals.delete(limit.engine);
        this.heldAt.delete(limit.engine);
        if (heldUntil !== undefined) this.endedByUsage.set(limit.engine, heldUntil);
        released = true;
        if (heldUntil !== undefined) this.options.onHoldReleased?.(limit.engine, heldUntil);
      }
    }
    if (released) this.saveHolds();
    this.usage = next;
    this.checkedAt = this.now();
    if (!background) this.askedAt = this.checkedAt;
    this.options.onChange?.();
  }

  /** A failed read (a refused or timed-out request, a laptop just woken) leaves the engine's last reading in place, so
   * the usage shown does not vanish until the next read: for an hour at most, and only while none of its windows has
   * reset since. It carries when it was read, and is shown only: it never says the engine refuses work. */
  private lastReading(engine: string): EngineLimit | undefined {
    const usage = this.usage.get(engine), at = this.readAt.get(engine), now = this.now();
    if (!usage || at === undefined || now - at > LIMIT_IDLE_POLL_MS) return undefined;
    if ((usage.windows ?? []).some((window) => window.resetsAt !== null && window.resetsAt <= now)) return undefined;
    return { ...usage, blocked: false, checkedAt: at };
  }

  /** The person's "Try again now", or a turn on the engine that worked: the engine's hold ends at once, so the next turn
   * goes to it, and so do the conversations that moved off it. A refusal holds it again. */
  release(engine: string): boolean {
    const heldUntil = this.refusals.get(engine);
    if (heldUntil === undefined) return false;
    this.refusals.delete(engine);
    this.guessed.delete(engine);
    this.heldAt.delete(engine);
    this.usageMisses.delete(engine);
    this.saveHolds();
    this.options.onChange?.();
    this.options.onHoldReleased?.(engine, heldUntil);
    return true;
  }

  /** Reads usage again when what is known is older than `maxAgeMs`; one read at a time. `refresh` (Check again) takes a
   * CLI's reading again too, unless it is moments old. */
  async ensureFresh(maxAgeMs = LIMIT_POLL_MS, how: { background?: boolean; refresh?: boolean } = {}): Promise<void> {
    const background = how.background === true;
    if (this.now() - (background ? this.checkedAt : this.askedAt) < maxAgeMs) return;
    await this.refresh(how.refresh === true, background);
  }

  /** A read someone waits on does not settle for a background one running, whose engines may only give kept readings. */
  async refresh(force: boolean, background = false): Promise<void> {
    if (this.loading && (background || !this.loadingInBackground)) return this.loading;
    if (this.loading) {
      await this.loading;
      return this.refresh(force, background);
    }
    const accounts = this.options.accounts().filter((account) => REPORTED_DRIVERS.has(account.driver));
    this.loadingInBackground = background;
    this.loading = (async () => {
      try {
        if (!accounts.length) { this.checkedAt = this.now(); this.failures = 0; return; }
        const report = await this.load(accounts, force, background);
        // No account answered (offline, a laptop just woke): a quiet home tries again in minutes, not in an hour.
        this.failures = report.providers.length && report.providers.every((row) => !row.ok) ? this.failures + 1 : 0;
        this.noteUsage(report, background);
      } catch {
        this.checkedAt = this.now();
        if (!background) this.askedAt = this.checkedAt;
        this.failures += 1;
      }
    })().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  start(): void {
    if (this.timer) return;
    // While an engine is held its usage is read again too, so a limit that reset early ends the hold: every few minutes
    // while turns run, else just after each known reset and hourly (limit-poll.ts), so a quiet home reads nothing more. These
    // reads start no Claude or Codex CLI: those engines give their last reading, taken when someone looked.
    this.timer = setInterval(() => {
      if (!this.holding() && !this.options.waiting?.()) return;
      if (limitReadDue({ now: this.now(), checkedAt: this.checkedAt, lastTurnAt: this.lastTurnAt, resets: this.knownResets(), failures: this.failures })) void this.refresh(false, true);
    }, 60_000);
    this.timer.unref?.();
  }

  /** Every reset time known now: the holds' and each usage window's. */
  private knownResets(): number[] {
    const resets = [...this.refusals.values()];
    for (const limit of this.usage.values()) for (const window of limit.windows ?? []) if (window.resetsAt !== null) resets.push(window.resetsAt);
    return resets;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.soon) clearTimeout(this.soon);
    this.timer = this.soon = null;
  }

  private load(accounts: PlanAccount[], force: boolean, background: boolean): Promise<PlanUsageReport> {
    if (this.options.loadUsage) return this.options.loadUsage(accounts, force, background);
    const fixture = process.env.OMB_TEST_PLAN_USAGE_FILE;
    if (fixture) return Promise.resolve(fixtureUsage(fixture, this.now()));
    return loadPlanUsage({ accounts, refresh: force, background, cli: this.options.cli });
  }

  /** Whether any hold is still live; reading each one drops a hold that ran out, so polling stops with the last. */
  private holding(): boolean {
    return [...this.refusals.keys()].some((engine) => this.refusal(engine) !== null);
  }

  private refusal(engine: string): number | null {
    const at = this.refusals.get(engine);
    if (at === undefined) return null;
    if (at < this.now() - REFUSAL_GRACE_MS) {
      this.refusals.delete(engine);
      this.guessed.delete(engine);
      this.usageMisses.delete(engine);
      this.saveHolds();
      return null;
    }
    return at;
  }

  /** The holds a restart left, without the ones already past. */
  private loadHolds(): void {
    if (!this.options.file) return;
    let saved: unknown;
    try { saved = JSON.parse(readFileSync(this.options.file, "utf8")); } catch { return; }
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return;
    for (const [engine, hold] of Object.entries(saved as Record<string, { until?: unknown; guessed?: unknown; heldAt?: unknown } | null>)) {
      const until = hold?.until;
      if (typeof until !== "number" || !Number.isFinite(until) || until < this.now() - REFUSAL_GRACE_MS) continue;
      this.refusals.set(engine, until);
      if (hold?.guessed === true) this.guessed.add(engine);
      // A file from before heldAt was kept: only a usage read made after this start can end the hold.
      const heldAt = hold?.heldAt;
      this.heldAt.set(engine, typeof heldAt === "number" && Number.isFinite(heldAt) ? heldAt : this.now());
    }
  }

  private saveHolds(): void {
    if (!this.options.file) return;
    const holds = Object.fromEntries([...this.refusals].map(([engine, until]) => [engine, { until, guessed: this.guessed.has(engine), heldAt: this.heldAt.get(engine) ?? this.now() }]));
    try {
      writeFileAtomic(this.options.file, JSON.stringify(holds), { mode: 0o600 });
    } catch (error) {
      console.error(`limit holds: could not save: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private unnamed(engine: string): EngineLimit {
    const account = this.options.accounts().find((candidate) => candidate.id === engine);
    return { engine, name: account?.name ?? engine, driver: account && REPORTED_DRIVERS.has(account.driver) ? account.driver as Driver : "claude", window: null, usedPercent: null, resetsAt: null, blocked: false };
  }
}
