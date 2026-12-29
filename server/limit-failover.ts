import { type ServerText } from "../shared/server-text.ts";
// A conversation whose engine hit its usage limit, or was signed out, continues on the configured backup, and goes back to
// its own engine once that limit has reset or it is signed in again.
import { readFileSync } from "node:fs";

import { otherSignInOfSameSubscription } from "../shared/limit-backup.ts";
import { sameModelSelection } from "../shared/thread-model.ts";
import type { ModelSelection } from "../shared/wire.ts";
import { writeFileAtomic } from "./atomic.ts";
import type { InstanceConfig } from "./contracts.ts";
import { hostTimeZone } from "./turn-clock.ts";

/** An engine instance with one of these keys bills each use instead of drawing on a subscription's limit. */
const PAY_PER_USE_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY", "XAI_API_KEY"];
/** Engines this app signs in only with a subscription account: no key in their environment makes one bill each use. */
const ACCOUNT_ONLY_DRIVERS: ReadonlySet<string> = new Set(["antigravityAgent"]);

type Engine = { instanceId: string; driverKind: string };

/** Whether `to` may take over a turn `from`'s usage limit refused. Never the same engine, and never another sign-in to
 * the same subscription engine: rotating accounts to get past a provider's usage limit breaks its terms and can get the
 * accounts closed. Another engine, or a pay-per-use key on either side of the same one, is fine. */
export function limitBackupAllowed(from: Engine, to: Engine, toConfig?: Pick<InstanceConfig, "environment" | "access">,
  fromConfig?: Pick<InstanceConfig, "environment" | "access">): boolean {
  if (to.instanceId === from.instanceId) return false;
  if (!otherSignInOfSameSubscription(from, to)) return true;
  return !ACCOUNT_ONLY_DRIVERS.has(to.driverKind) && (billsEachUse(toConfig) || billsEachUse(fromConfig));
}

export type RecoveryLimit = Engine & { scope: "engine" | "model" | "credits" | "signed-out" };

export function recoveryPolicy(previous: RecoveryLimit[] = [], failed: Engine, scope: RecoveryLimit["scope"] | undefined,
  configs: Record<string, InstanceConfig | undefined>) {
  const limits = scope ? [...previous, { instanceId: failed.instanceId, driverKind: failed.driverKind, scope }] : previous;
  const allows = (target: Engine | null) => Boolean(target && limits.every(source => {
    if (source.scope === "signed-out") return source.instanceId !== target.instanceId;
    if (source.instanceId === target.instanceId) return source.scope !== "engine";
    return limitBackupAllowed(source, target, configs[target.instanceId], configs[source.instanceId]);
  }));
  return { limits, allows };
}

/** An engine instance that bills each use (a pay-per-use key, as its access or in its environment) instead of drawing on
 * a plan's limit. */
export function billsEachUse(config?: Pick<InstanceConfig, "environment" | "access">): boolean {
  return config?.access === "api" || PAY_PER_USE_KEYS.some((key) => Boolean(config?.environment?.[key]?.trim()));
}

export function resetClock(at: number, timeZone = hostTimeZone()): string {
  try {
    const sameDay = new Date(at).toDateString() === new Date().toDateString();
    return new Date(at).toLocaleString("en-US", { ...(sameDay ? {} : { weekday: "short" }), hour: "numeric", minute: "2-digit", timeZone });
  } catch {
    return new Date(at).toISOString().slice(11, 16) + " UTC";
  }
}

/** "Claude hit its limit (resets 3:40 PM), so Codex took over." */
export function failoverLine(from: string, to: string, resetsAt: number | undefined): string {
  return `${from} hit its limit${resetsAt ? ` (resets ${resetClock(resetsAt)})` : ""}, so ${to} took over.`;
}

export function backLine(engine: string, why?: LimitFailover["why"], target = engine): string {
  return why === "signed-out" ? `${engine} is signed in again, so this conversation is back on ${target}.`
    : `${engine}'s limit has reset, so this conversation is back on ${target}.`;
}

/** "Claude is signed out, so Codex took over." */
export function signedOutLine(from: string, to: string): string {
  return `${from} is signed out, so ${to} took over.`;
}

export interface LimitFailover {
  botId: string;
  threadId: string;
  from: ModelSelection;
  to: ModelSelection;
  /** A turn-specific selection that hit the limit when it differs from the thread's restore target. */
  held?: ModelSelection;
  /** When the limit resets; unknown means its usage decides, after UNKNOWN_RESET_WAIT_MS. */
  resetsAt: number | null;
  at: number;
  /** The held engine was signed out, not limited: the conversation goes back once it is signed in again. */
  why?: "signed-out";
  /** Only the usage meter held the engine, not a refusal: the conversation goes back once the meter no longer holds it. */
  meter?: true;
  /** A retry saved a thread pin. Following the bot default supersedes that retry. */
  requiresPin?: true;
}

/** With no reset time known, a conversation tries its own engine again no sooner than this. */
const UNKNOWN_RESET_WAIT_MS = 60 * 60_000;
/** How far a failover's reset and the refusal that caused it can differ and still be the same hold. */
const HOLD_MATCH_MS = 60_000;

/** When a conversation moved off its engine tries that engine again at the latest. */
const waitUntil = (row: LimitFailover): number => row.why === "signed-out" || row.meter ? row.at : row.resetsAt ?? row.at + UNKNOWN_RESET_WAIT_MS;

export interface LimitFailoverDeps {
  file: string;
  now?: () => number;
  /** Until when this engine refuses work; null when it should be working. */
  blockedUntil: (engine: string, model?: string) => number | null;
  /** Usage read at or after `since` shows this engine has room again and nothing holds it (the usage widget's reading). */
  roomSince?: (engine: string, model: string | undefined, since: number) => boolean;
  /** A conversation still waits on a remembered limit: read usage again soon (rate-limited), so a reset done early counts. */
  recheck?: () => void;
  /** This engine refused a turn because it is signed out, and has not been signed in again since. */
  signedOut?: (engine: string) => boolean;
  /** This engine's model is held by its own limit, which a later refusal can extend past the reset this move was
   * recorded with: the conversation stays on its backup while it is. */
  modelHeld?: (engine: string, model: string) => boolean;
  /** When this engine's model hold expires, so an extended hold still wakes the restore timer. */
  modelHeldUntil?: (engine: string, model: string) => number | null;
  /** The thread's model now, or null when the thread is gone. */
  threadModel: (botId: string, threadId: string, pinOnly: boolean) => ModelSelection | null;
  /** Switches the thread back; false when that is not allowed now (a busy thread, a permission change). */
  switchBack: (failover: LimitFailover) => boolean;
  /** One plain line in the conversation. */
  note: (threadId: string, line: string, text?: ServerText) => void;
  engineName: (engine: string) => string;
}

function load(file: string): LimitFailover[] {
  try {
    const rows = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return Array.isArray(rows) ? rows.filter((row): row is LimitFailover => typeof row?.botId === "string" && typeof row?.threadId === "string" &&
      typeof row?.from?.instanceId === "string" && typeof row?.to?.instanceId === "string" && (row.resetsAt === null || Number.isFinite(row.resetsAt)) &&
      (row.held === undefined || (typeof row.held?.instanceId === "string" && typeof row.held?.model === "string")) &&
      Number.isFinite(row.at) && (row.why === undefined || row.why === "signed-out") && (row.meter === undefined || row.meter === true)) : [];
  } catch {
    return [];
  }
}

export class LimitFailovers {
  private readonly deps: LimitFailoverDeps;
  private rows: LimitFailover[];

  constructor(deps: LimitFailoverDeps) {
    this.deps = deps;
    this.rows = load(deps.file);
  }

  /** A thread moved to `to` because `from`'s usage limit refused it, or `from` was signed out. */
  record(failover: LimitFailover): void {
    const earlier = this.rows.find((row) => row.threadId === failover.threadId);
    // A second failover keeps the engine the conversation started on, so it still goes back there, with the reason and
    // the reset that engine has to clear: the newest hop's say nothing about it.
    const chained = earlier !== undefined && sameModelSelection(earlier.to, failover.from);
    const from = chained ? earlier.from : failover.from;
    // A reset already past when the limit refused names no time: the engine's own hold decides when it goes back.
    const resetsAt = chained ? earlier.resetsAt
      : failover.resetsAt !== null && failover.resetsAt > failover.at ? failover.resetsAt : null;
    const kept = chained
      ? { why: earlier.why, meter: earlier.meter, at: earlier.at, held: earlier.held } : {};
    this.rows = [...this.rows.filter((row) => row.threadId !== failover.threadId), { ...failover, from, resetsAt, ...kept }].slice(-500);
    this.save();
  }

  retarget(botId: string, threadId: string, current: ModelSelection, next: ModelSelection, pinned = false): void {
    const row = this.rows.find(entry => entry.botId === botId && entry.threadId === threadId);
    if (!row || !sameModelSelection(row.to, current)) return;
    row.to = next;
    if (pinned) row.requiresPin = true;
    else delete row.requiresPin;
    this.save();
  }

  /** Before a turn (or from the reset timer / hold release): a thread on a backup goes back to its own engine once that
   * engine's limit has reset (its reset time passed, or its usage read since the move shows room, as after a reset used
   * early), or it is signed in again, with one line saying so. A thread someone moved to another model since is left alone. */
  restore(botId: string, threadId: string, options: { recheck?: boolean } = {}): boolean {
    const row = this.rows.find((candidate) => candidate.threadId === threadId && candidate.botId === botId);
    if (!row) return false;
    const now = this.deps.now?.() ?? Date.now();
    const current = this.deps.threadModel(botId, threadId, row.requiresPin === true);
    if (!current || !sameModelSelection(current, row.to)) return this.forget(threadId);
    const held = row.held ?? row.from;
    const blocked = this.deps.blockedUntil(held.instanceId, held.model) !== null;
    const waiting = waitUntil(row) > now && !(row.why !== "signed-out" && this.deps.roomSince?.(held.instanceId, held.model, row.at));
    if (waiting || blocked) {
      if (options.recheck !== false && row.why !== "signed-out") this.deps.recheck?.();
      return false;
    }
    if (row.why === "signed-out" && this.deps.signedOut?.(held.instanceId)) return false;
    if (row.why !== "signed-out" && this.deps.modelHeld?.(held.instanceId, held.model)) return false;
    if (!this.deps.switchBack(row)) return false;
    this.forget(threadId);
    const engine = this.deps.engineName(held.instanceId);
    const target = this.deps.engineName(row.from.instanceId);
    this.deps.note(threadId, backLine(engine, row.why, target), row.why === "signed-out" && held.instanceId === row.from.instanceId
      ? { key: "chat.notice.failoverSignedInAgain", params: { engine } } : undefined);
    return true;
  }

  /** Restores every idle or closed thread whose primary engine can now take it back, without triggering usage rechecks. */
  restoreReady(): number {
    let restored = 0;
    const rows = this.rows;
    for (const row of rows) {
      try {
        if (this.restore(row.botId, row.threadId, { recheck: false })) restored++;
      } catch (error) {
        console.error(`limit failover restore failed for ${row.threadId}`, error);
      }
    }
    return restored;
  }

  /** Earliest future limit reset or active hold expiry among waiting rows, or null when none wait on a timer. */
  nextResetAt(): number | null {
    const now = this.deps.now?.() ?? Date.now();
    let earliest: number | null = null;
    for (const row of this.rows) {
      if (row.why === "signed-out") continue;
      const held = row.held ?? row.from;
      let at = row.meter ? row.resetsAt : waitUntil(row);
      const heldAt = this.deps.modelHeldUntil?.(held.instanceId, held.model) ?? null;
      const blockedAt = this.deps.blockedUntil(held.instanceId, held.model);
      if (heldAt !== null && heldAt > now && (at === null || heldAt > at)) at = heldAt;
      if (blockedAt !== null && blockedAt > now && (at === null || blockedAt > at)) at = blockedAt;
      if (at !== null && at > now && (earliest === null || at < earliest)) earliest = at;
    }
    return earliest;
  }

  /** `engine`'s hold ended before the reset it named (fresh usage showed room, a turn on it worked, Try again now): the
   * conversations waiting on that same reset, or on the hour a refusal naming none holds it, go back at their next turn
   * instead. `model`, when the hold that ended names one, links each row to that hold: a conversation that moved later
   * waits on its own move time, not on the refusal, so the wait alone would not find it. Returns how many rows were
   * shortened. */
  recoverHold(engine: string, heldUntil: number, model?: string): number {
    const now = this.deps.now?.() ?? Date.now();
    let changed = 0;
    this.rows = this.rows.map((row) => {
      const held = row.held ?? row.from;
      if (held.instanceId !== engine || row.why === "signed-out" || row.meter) return row;
      const sameHold = model !== undefined ? held.model === model : Math.abs(waitUntil(row) - heldUntil) <= HOLD_MATCH_MS;
      if (!sameHold || waitUntil(row) <= now) return row;
      changed++;
      return { ...row, resetsAt: now };
    });
    if (changed) this.save();
    return changed;
  }

  forget(threadIds: string | readonly string[]): false {
    const ids = new Set(typeof threadIds === "string" ? [threadIds] : threadIds);
    const kept = this.rows.filter((row) => !ids.has(row.threadId));
    if (kept.length !== this.rows.length) {
      this.rows = kept;
      this.save();
    }
    return false;
  }

  /** Some conversation waits on a limit's reset that has not come yet: its engine's usage is worth reading meanwhile. */
  waiting(): boolean {
    const now = this.deps.now?.() ?? Date.now();
    return this.rows.some((row) => row.why !== "signed-out" && !row.meter && waitUntil(row) > now);
  }

  list(): LimitFailover[] {
    return this.rows.map((row) => ({ ...row }));
  }

  private save(): void {
    try {
      writeFileAtomic(this.deps.file, JSON.stringify(this.rows, null, 2), { mode: 0o600 });
    } catch (error) {
      console.error(`limit failovers: could not save: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

export class PendingProviderChanges extends Set<string> {
  readonly #settled: () => void;
  constructor(settled: () => void) { super(); this.#settled = settled; }

  override delete(instance: string): boolean {
    if (!super.delete(instance)) return false;
    this.#settled();
    return true;
  }
}

/** Schedules one unref'd timer to restore idle failover threads at the next known reset or hold expiry. */
export function createFailoverRestoreScheduler(deps: { restoreReady: () => number; nextResetAt: () => number | null; now?: () => number }) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = (delayMs?: number): void => {
    if (timer) { clearTimeout(timer); timer = null; }
    const next = delayMs === undefined ? deps.nextResetAt() : null;
    const wait = delayMs ?? (next === null ? null : Math.max(0, next - (deps.now?.() ?? Date.now())));
    if (wait === null) return;
    timer = setTimeout(() => { timer = null; deps.restoreReady(); schedule(); }, Math.min(wait, 2_147_483_647));
    timer.unref?.();
  };
  return schedule;
}
