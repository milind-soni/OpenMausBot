import { type ServerText } from "../shared/server-text.ts";
// A conversation whose engine hit its usage limit, or was signed out, continues on the configured backup, and goes back to
// its own engine once that limit has reset or it is signed in again.
import { readFileSync } from "node:fs";

import { otherSignInOfSameSubscription, SAME_MODEL_POOL_DRIVERS } from "../shared/limit-backup.ts";
export { SAME_MODEL_POOL_DRIVERS };
import { sameModelSelection } from "../shared/thread-model.ts";
import type { ModelSelection } from "../shared/wire.ts";
import { writeFileAtomic } from "./atomic.ts";
import { MAX_FAILOVER_HOPS, selectionKey, type FailoverContext, type InstanceConfig, type SelectionKey } from "./contracts.ts";
import { hostTimeZone } from "./turn-clock.ts";

/** An engine instance with one of these keys bills each use instead of drawing on a subscription's limit. */
const PAY_PER_USE_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY", "XAI_API_KEY"];
/** Engines this app signs in only with a subscription account: no key in their environment makes one bill each use. */
const ACCOUNT_ONLY_DRIVERS: ReadonlySet<string> = new Set(["antigravityAgent"]);

type Engine = { instanceId: string; driverKind: string };

/** Whether `to` may take over a turn `from`'s usage limit refused. Never the same engine, and never another sign-in to
 * the same subscription engine: rotating accounts to get past a provider's usage limit breaks its terms and can get the
 * accounts closed. Drivers in `SAME_MODEL_POOL_DRIVERS` (such as `antigravityAgent`), another engine, or a pay-per-use
 * key on either side of the same one, is fine. */
export function limitBackupAllowed(from: Engine, to: Engine, toConfig?: Pick<InstanceConfig, "environment" | "access">,
  fromConfig?: Pick<InstanceConfig, "environment" | "access">): boolean {
  if (to.instanceId === from.instanceId) return false;
  if (SAME_MODEL_POOL_DRIVERS.has(to.driverKind) && from.driverKind === to.driverKind) return true;
  if (!otherSignInOfSameSubscription(from, to)) return true;
  return !ACCOUNT_ONLY_DRIVERS.has(to.driverKind) && (billsEachUse(toConfig) || billsEachUse(fromConfig));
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

export function backLine(engine: string, why?: LimitFailover["why"]): string {
  return why === "signed-out" ? `${engine} is signed in again, so this conversation is back on ${engine}.`
    : `${engine}'s limit has reset, so this conversation is back on ${engine}.`;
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
  /** When `from`'s limit resets; unknown means its usage decides, after UNKNOWN_RESET_WAIT_MS. */
  resetsAt: number | null;
  at: number;
  /** `from` was signed out, not limited: the conversation goes back once it is signed in again. */
  why?: "signed-out";
  /** Only the usage meter held `from`, not a refusal: the conversation goes back once the meter no longer holds it. */
  meter?: true;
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
  /** The thread's model now, or null when the thread is gone. */
  threadModel: (botId: string, threadId: string) => ModelSelection | null;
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
    // A second failover keeps the engine the conversation started on, so it still goes back there.
    const from = earlier && sameModelSelection(earlier.to, failover.from) ? earlier.from : failover.from;
    // A reset already past when the limit refused names no time: the engine's own hold decides when it goes back.
    const resetsAt = failover.resetsAt !== null && failover.resetsAt > failover.at ? failover.resetsAt : null;
    this.rows = [...this.rows.filter((row) => row.threadId !== failover.threadId), { ...failover, from, resetsAt }].slice(-500);
    this.save();
  }

  /** Before a turn: a thread on a backup goes back to its own engine once that engine's limit has reset (its reset time
   * passed, or its usage read since the move shows room, as after a reset used early), or it is signed in again, with one
   * line saying so. A thread someone moved to another model since is left alone. */
  restore(botId: string, threadId: string): boolean {
    const row = this.rows.find((candidate) => candidate.threadId === threadId && candidate.botId === botId);
    if (!row) return false;
    const now = this.deps.now?.() ?? Date.now();
    const current = this.deps.threadModel(botId, threadId);
    if (!current || !sameModelSelection(current, row.to)) return this.forget(threadId);
    const blocked = this.deps.blockedUntil(row.from.instanceId, row.from.model) !== null;
    const waiting = waitUntil(row) > now && !(row.why !== "signed-out" && this.deps.roomSince?.(row.from.instanceId, row.from.model, row.at));
    if (waiting || blocked) {
      if (row.why !== "signed-out") this.deps.recheck?.();
      return false;
    }
    if (row.why === "signed-out" && this.deps.signedOut?.(row.from.instanceId)) return false;
    if (!this.deps.switchBack(row)) return false;
    this.forget(threadId);
    this.deps.note(threadId, backLine(this.deps.engineName(row.from.instanceId), row.why), row.why === "signed-out" ? { key: "chat.notice.failoverSignedInAgain", params: { engine: this.deps.engineName(row.from.instanceId) } } : undefined);
    return true;
  }

  /** `engine`'s hold ended before the reset it named (fresh usage showed room, a turn on it worked, Try again now): the
   * conversations waiting on that same reset, or on the hour a refusal naming none holds it, go back at their next turn
   * instead. Returns how many rows were shortened. */
  recoverHold(engine: string, heldUntil: number): number {
    const now = this.deps.now?.() ?? Date.now();
    let changed = 0;
    this.rows = this.rows.map((row) => {
      if (row.from.instanceId !== engine || row.why === "signed-out" || row.meter) return row;
      if (Math.abs(waitUntil(row) - heldUntil) > HOLD_MATCH_MS || waitUntil(row) <= now) return row;
      changed++;
      return { ...row, resetsAt: now };
    });
    if (changed) this.save();
    return changed;
  }

  forget(threadId: string): false {
    const kept = this.rows.filter((row) => row.threadId !== threadId);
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

export const POOL_FAILOVER_MIN_DELAY_MS = 30_000;
export const POOL_FAILOVER_MAX_DELAY_MS = 120_000;
const MAX_POOL_FAILOVER_OVERRIDE_MS = 10 * 60_000;

/** Randomized human-paced delay (30s–120s by default) when failing over between different instances of the same
 * `SAME_MODEL_POOL_DRIVERS` driver (e.g., `antigravityAgent`), simulating manual backup account switching. */
export function poolFailoverDelayMs(
  from: Engine,
  to: Engine,
  random: () => number = Math.random,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (from.instanceId === to.instanceId) return 0;
  if (from.driverKind !== to.driverKind || !SAME_MODEL_POOL_DRIVERS.has(to.driverKind)) return 0;
  const raw = env.OMB_POOL_FAILOVER_DELAY_MS?.trim();
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.min(parsed, MAX_POOL_FAILOVER_OVERRIDE_MS) : 0;
  }
  const t = Math.min(1, Math.max(0, random()));
  return Math.round(POOL_FAILOVER_MIN_DELAY_MS + t * (POOL_FAILOVER_MAX_DELAY_MS - POOL_FAILOVER_MIN_DELAY_MS));
}

/** Waits `ms` in 1s slices (or until `cancelled()` becomes true) so Stop or a replacement turn aborts promptly. */
export async function waitPoolFailoverDelay(
  ms: number,
  cancelled: () => boolean,
  sleep: (chunkMs: number) => Promise<void> = (chunkMs) => new Promise((resolve) => {
    const timer = setTimeout(resolve, chunkMs);
    timer.unref?.();
  }),
): Promise<boolean> {
  if (ms <= 0) return !cancelled();
  let remaining = ms;
  while (remaining > 0) {
    if (cancelled()) return false;
    const step = Math.min(remaining, 1_000);
    await sleep(step);
    remaining -= step;
  }
  return !cancelled();
}

/** Pauses before switching accounts within a same-driver pool so automated failover mirrors human pacing. */
export async function pauseBeforePoolSwitch(params: {
  from: Engine;
  to: Engine & { displayName?: string };
  delayMs?: number;
  cancelled: () => boolean;
  onWait?: (waitSec: number, toName: string) => void;
  sleep?: (chunkMs: number) => Promise<void>;
}): Promise<boolean> {
  const delayMs = params.delayMs ?? poolFailoverDelayMs(params.from, params.to);
  if (delayMs <= 0) return !params.cancelled();
  const waitSec = Math.max(1, Math.round(delayMs / 1000));
  params.onWait?.(waitSec, params.to.displayName || params.to.driverKind);
  return waitPoolFailoverDelay(delayMs, params.cancelled, params.sleep);
}

/** Tracks attempted selections and remaining hop budget across multi-hop turn-start failovers. */
export function prepareFailoverAttempt(currentSel: ModelSelection, prevCtx?: FailoverContext) {
  const attempted = new Set<SelectionKey>(prevCtx?.attemptedKeys ?? []);
  attempted.add(selectionKey(currentSel));
  const hopCount = prevCtx?.hopCount ?? 0;
  const maxHops = prevCtx?.maxHops ?? MAX_FAILOVER_HOPS;
  return {
    attempted,
    canHop: hopCount < maxHops,
    nextContext: (recoveryUserMessageId?: string): FailoverContext => ({
      originSelection: prevCtx?.originSelection ?? currentSel,
      attemptedKeys: [...attempted],
      hopCount: hopCount + 1,
      maxHops,
      recoveryUserMessageId,
    }),
  };
}
