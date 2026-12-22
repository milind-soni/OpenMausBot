import type { AgentSessionSearchSync, AgentSessionSearchSyncOptions } from "./search-index.ts";
import type { AgentSessionAgent } from "./types.ts";

export interface AgentSessionIndexTarget {
  agent: AgentSessionAgent;
  home: string;
}

export const DEFAULT_STARTUP_DELAY_MS = 10_000;
export const DEFAULT_ACTIVE_INTERVAL_MS = 20_000;
export const DEFAULT_IDLE_INTERVAL_MS = 10 * 60_000;
export const DEFAULT_IDLE_AFTER_MS = 5 * 60_000;
export const DEFAULT_PASS_DEADLINE_MS = 5_000;
export const DEFAULT_DRAIN_DELAY_MS = 2_000;
export const DEFAULT_RECENT_PER_AGENT = 12;
export const DEFAULT_FULL_SWEEP_EVERY_CYCLES = 15;

export interface AgentSessionSchedulerOptions {
  targets(): readonly AgentSessionIndexTarget[];
  sync(agent: AgentSessionAgent, home: string, options: AgentSessionSearchSyncOptions): Promise<AgentSessionSearchSync>;
  shrinkMemory?(): void;
  startupDelayMs?: number;
  activeIntervalMs?: number;
  idleIntervalMs?: number;
  idleAfterMs?: number;
  passDeadlineMs?: number;
  drainDelayMs?: number;
  recentPerAgent?: number;
  fullSweepEveryCycles?: number;
  now?: () => number;
  scheduleTimer?: (callback: () => void, delayMs: number) => () => void;
}

const defaultTimer = (callback: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
};

/**
 * Two-tier chained background indexer:
 * - Active (within idleAfterMs of dialog/search use): recent-N pass every activeIntervalMs, full sweep every N cycles, bounded by passDeadlineMs.
 * - Backlog draining: resumes cooperatively every drainDelayMs until caught up.
 * - Idle: shrinks SQLite page cache and backs off to idleIntervalMs full sweeps.
 */
export class AgentSessionScheduler {
  private readonly options: AgentSessionSchedulerOptions;
  private readonly startupDelayMs: number;
  private readonly activeIntervalMs: number;
  private readonly idleIntervalMs: number;
  private readonly idleAfterMs: number;
  private readonly passDeadlineMs: number;
  private readonly drainDelayMs: number;
  private readonly recentPerAgent: number;
  private readonly fullSweepEveryCycles: number;
  private readonly now: () => number;
  private readonly scheduleTimer: (callback: () => void, delayMs: number) => () => void;

  private started = false;
  private closed = false;
  private passing = false;
  private cancelTimer: (() => void) | null = null;
  private scheduledDelayMs: number | null = null;
  private activeAbort: AbortController | null = null;
  private inFlight: Promise<void> = Promise.resolve();
  private lastActivityAt = 0;
  private cyclesSinceSweep = 0;
  private sweepNext = true;
  private drainNext = false;
  private targetCursor = 0;

  constructor(options: AgentSessionSchedulerOptions) {
    this.options = options;
    this.startupDelayMs = options.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
    this.activeIntervalMs = options.activeIntervalMs ?? DEFAULT_ACTIVE_INTERVAL_MS;
    this.idleIntervalMs = options.idleIntervalMs ?? DEFAULT_IDLE_INTERVAL_MS;
    this.idleAfterMs = options.idleAfterMs ?? DEFAULT_IDLE_AFTER_MS;
    this.passDeadlineMs = options.passDeadlineMs ?? DEFAULT_PASS_DEADLINE_MS;
    this.drainDelayMs = options.drainDelayMs ?? DEFAULT_DRAIN_DELAY_MS;
    this.recentPerAgent = options.recentPerAgent ?? DEFAULT_RECENT_PER_AGENT;
    this.fullSweepEveryCycles = Math.max(1, options.fullSweepEveryCycles ?? DEFAULT_FULL_SWEEP_EVERY_CYCLES);
    this.now = options.now ?? Date.now;
    this.scheduleTimer = options.scheduleTimer ?? defaultTimer;
  }

  start(): void {
    if (this.closed || this.started) return;
    this.started = true;
    this.sweepNext = true;
    this.arm(this.startupDelayMs);
  }

  /** Marks interactive dialog/search use; wakes an idle 10-minute timer back onto the 20s active cadence. */
  noteActivity(): void {
    if (this.closed) return;
    this.lastActivityAt = this.now();
    if (!this.started) {
      this.start();
      return;
    }
    if (!this.passing && this.scheduledDelayMs !== null && this.scheduledDelayMs > this.activeIntervalMs) {
      this.arm(this.activeIntervalMs);
    }
  }

  /** Triggers one pass immediately (returns once that pass finishes). */
  runNow(options: { full?: boolean } = {}): Promise<void> {
    if (this.closed) return this.inFlight;
    if (options.full) this.sweepNext = true;
    if (this.passing) return this.inFlight;
    this.clearTimer();
    return this.launchPass();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimer();
    this.activeAbort?.abort();
    this.activeAbort = null;
  }

  private clearTimer(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.scheduledDelayMs = null;
  }

  private arm(delayMs: number): void {
    if (this.closed) return;
    this.clearTimer();
    const bounded = Math.max(0, delayMs);
    this.scheduledDelayMs = bounded;
    this.cancelTimer = this.scheduleTimer(() => {
      this.cancelTimer = null;
      this.scheduledDelayMs = null;
      if (!this.closed) void this.launchPass();
    }, bounded);
  }

  private launchPass(): Promise<void> {
    if (this.closed || this.passing) return this.inFlight;
    this.passing = true;
    const controller = new AbortController();
    this.activeAbort = controller;
    const run = this.executePass(controller.signal)
      .catch(() => {})
      .finally(() => {
        if (this.activeAbort === controller) this.activeAbort = null;
        this.passing = false;
        if (!this.closed) this.scheduleNext();
      });
    this.inFlight = run;
    return run;
  }

  private async executePass(signal: AbortSignal): Promise<void> {
    const scheduledFull = this.sweepNext;
    const full = scheduledFull || this.drainNext;
    this.sweepNext = false;
    this.drainNext = false;

    const deduped = new Map<string, AgentSessionIndexTarget>();
    for (const target of this.options.targets()) {
      if (target.home) deduped.set(`${target.agent}\0${target.home}`, target);
    }

    const targetList = [...deduped.values()];
    const startOffset = targetList.length > 0 ? this.targetCursor % targetList.length : 0;
    const orderedTargets = startOffset > 0
      ? [...targetList.slice(startOffset), ...targetList.slice(0, startOffset)]
      : targetList;

    const startedAt = this.now();
    let anyIncomplete = false;
    let processedTargets = 0;
    for (const target of orderedTargets) {
      if (signal.aborted || this.closed) {
        anyIncomplete = true;
        break;
      }
      const elapsed = this.now() - startedAt;
      if (processedTargets > 0 && elapsed >= this.passDeadlineMs) {
        anyIncomplete = true;
        break;
      }
      const remaining = Math.max(1, this.passDeadlineMs - elapsed);
      processedTargets += 1;
      try {
        const result = await this.options.sync(target.agent, target.home, {
          ...(full ? {} : { recentLimit: this.recentPerAgent }),
          deadlineMs: remaining,
          signal,
        });
        if (result.incomplete) anyIncomplete = true;
      } catch {}
    }
    if (anyIncomplete && targetList.length > 1) {
      this.targetCursor = (startOffset + Math.max(1, processedTargets)) % targetList.length;
    } else {
      this.targetCursor = 0;
    }

    if (signal.aborted || this.closed) return;

    if (anyIncomplete) {
      this.drainNext = true;
      if (scheduledFull) this.sweepNext = true;
      return;
    }

    if (scheduledFull) {
      this.cyclesSinceSweep = 0;
    } else {
      this.cyclesSinceSweep += 1;
      if (this.cyclesSinceSweep >= this.fullSweepEveryCycles) this.sweepNext = true;
    }
  }

  private scheduleNext(): void {
    if (this.closed) return;
    if (this.drainNext) {
      this.arm(this.drainDelayMs);
      return;
    }
    const active = this.lastActivityAt > 0 && this.now() - this.lastActivityAt < this.idleAfterMs;
    if (active) {
      this.arm(this.activeIntervalMs);
      return;
    }
    this.options.shrinkMemory?.();
    this.sweepNext = true;
    this.arm(this.idleIntervalMs);
  }
}
