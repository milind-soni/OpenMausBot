// Fan-in event bus — port of upstream's ProviderService fan-in + EventNdjsonLogger tee, minus Effect.
import { open } from "node:fs/promises";
import { join } from "node:path";

import { EVENTS_DIR } from "../config.ts";
import { flushNativeLog, flushNativeLogs, nativeLogQuiet } from "../drivers/native.ts";
import { batchSaves } from "../save-batch.ts";
import { appendThreadLog, type ThreadLogAppend } from "../thread-log-rotation.ts";
import { newId, type ProviderAdapter, type ProviderInstance, type RuntimeEvent, type RuntimeEventListener } from "../contracts.ts";
import { redactRuntimeEvent } from "./event-redaction.ts";
import { LiveSteps } from "./live-steps.ts";
import { ProgressGate } from "./progress-gate.ts";
import { TextItems } from "./text-items.ts";

const INCOMPLETE_LOG_MESSAGE =
  "Canonical event history is incomplete: OpenMausBot could not write one or more events to disk. Live updates will continue.";

const DROPPED_EVENT_MESSAGE =
  "Canonical event history is incomplete: OpenMausBot dropped events because the event log queue was full; no disk write was attempted for them. Live updates will continue.";

const DELTA_MERGE_MS = 50;

/** Lines per drain batch, queued events and bytes before new deltas are dropped, and threads appended at once. */
const EVENT_LOG_DEFAULTS = { batchLines: 64, queueEvents: 4096, queueBytes: 32 * 1024 * 1024, drainThreads: 8 };
/** A cap on each setting, so a mistyped size cannot switch off delta shedding altogether. */
const EVENT_LOG_MAX = { batchLines: 4_096, queueEvents: 1_000_000, queueBytes: 1024 * 1024 * 1024, drainThreads: 64 };

export interface EventLogLimits {
  batchLines: number;
  queueEvents: number;
  queueBytes: number;
  drainThreads: number;
}

export interface EventLogDrops {
  events: number;
  bytes: number;
}

/** A zero, negative or non-numeric setting falls back to its default rather than stopping the log. */
export function eventLogLimits(env: Record<string, string | undefined> = process.env): EventLogLimits {
  const positive = (raw: string | undefined, fallback: number, max: number) => {
    const value = Number(raw);
    return Number.isInteger(value) && value > 0 ? Math.min(value, max) : fallback;
  };
  return {
    batchLines: positive(env.OMB_EVENT_LOG_BATCH_LINES, EVENT_LOG_DEFAULTS.batchLines, EVENT_LOG_MAX.batchLines),
    queueEvents: positive(env.OMB_EVENT_LOG_QUEUE_EVENTS, EVENT_LOG_DEFAULTS.queueEvents, EVENT_LOG_MAX.queueEvents),
    queueBytes: positive(env.OMB_EVENT_LOG_QUEUE_BYTES, EVENT_LOG_DEFAULTS.queueBytes, EVENT_LOG_MAX.queueBytes),
    drainThreads: positive(env.OMB_EVENT_LOG_DRAIN_THREADS, EVENT_LOG_DEFAULTS.drainThreads, EVENT_LOG_MAX.drainThreads),
  };
}

type QueuedLog = { event: RuntimeEvent; line: string; bytes: number };
type DiskBarrier = { through: number; resolve: () => void; reject: (error: unknown) => void };

type TextDelta = Extract<RuntimeEvent, { type: "content.delta" }>;

function sameStream(a: TextDelta, b: TextDelta): boolean {
  return a.provider === b.provider && a.providerInstanceId === b.providerInstanceId && a.turnId === b.turnId &&
    a.itemId === b.itemId && a.streamKind === b.streamKind && a.synthetic === b.synthetic;
}

/** What changes the chat's status line, and so makes a waiting status report stale; a heartbeat or a token count does not. */
const STATUS_LINE_EVENTS = new Set<RuntimeEvent["type"]>(["turn.started", "content.delta", "item.started", "item.completed", "request.opened"]);

function isTerminalEvent(event: RuntimeEvent): boolean {
  if (event.type === "turn.completed" || event.type === "cap.exhausted" || event.type === "session.exited") {
    return true;
  }
  return event.type === "runtime.error" && event.terminal === true;
}

export class EventBus {
  private listeners = new Set<RuntimeEventListener>();
  private unsubscribes = new Map<string, () => void>();
  private pendingLogWarnings = new Map<string, RuntimeEvent>();
  private pendingText = new Map<string, { event: TextDelta; timer: ReturnType<typeof setTimeout> }>();
  private readonly appendLog?: ThreadLogAppend;
  private readonly limits: EventLogLimits;
  private readonly dropped: EventLogDrops = { events: 0, bytes: 0 };
  private queued: QueuedLog[] = [];
  private queuedBytes = 0;
  private enqueued = 0;
  private readonly barriers: DiskBarrier[] = [];
  private readonly unsynced = new Set<string>();
  private appendFailure?: Error;
  private pumping = false;
  private kickScheduled = false;
  private readonly drainWaiters: Array<() => void> = [];
  private readonly queuedLogWarnings = new Map<string, RuntimeEvent>();
  // A status-line report is live only: delivered to listeners, never queued for the log.
  private readonly progress = new ProgressGate((event) => {
    if (this.pendingText.has(event.threadId)) this.flushThread(event.threadId);
    this.write(event);
  });
  private readonly adapters = new Map<string, ProviderAdapter>();
  private readonly steps = new LiveSteps({
    offer: (event) => this.progress.offer(event),
    botForThread: (threadId) => this.botForThread?.(threadId),
    enginePid: (event) => this.adapters.get(event.providerInstanceId ?? "")?.enginePid?.(event.threadId),
  });

  private readonly gate?: (event: RuntimeEvent) => boolean;
  private readonly botForThread?: (threadId: string) => string | undefined;
  private readonly textItems = new TextItems();

  /** `gate` sees each adapter event first; true means it took the event and publishes what it chooses. */
  constructor(
    appendLog?: ThreadLogAppend,
    gate?: (event: RuntimeEvent) => boolean,
    limits: EventLogLimits = eventLogLimits(),
    botForThread?: (threadId: string) => string | undefined,
  ) {
    this.appendLog = appendLog;
    this.gate = gate;
    this.botForThread = botForThread;
    // A batch or worker count below one would leave drain() unable to empty the queue.
    this.limits = {
      batchLines: Math.min(EVENT_LOG_MAX.batchLines, Math.max(1, Math.floor(limits.batchLines) || 1)),
      queueEvents: Math.min(EVENT_LOG_MAX.queueEvents, Math.max(1, Math.floor(limits.queueEvents) || 1)),
      queueBytes: Math.min(EVENT_LOG_MAX.queueBytes, Math.max(1, Math.floor(limits.queueBytes) || 1)),
      drainThreads: Math.min(EVENT_LOG_MAX.drainThreads, Math.max(1, Math.floor(limits.drainThreads) || 1)),
    };
  }

  /** Deltas the queue's bounds refused since this bus started, and their size. Never counted as disk failures. */
  dropStats(): EventLogDrops {
    return { ...this.dropped };
  }

  attach(instances: ProviderInstance[]) {
    for (const instance of instances) {
      this.detach(instance.instanceId);
      this.adapters.set(instance.instanceId, instance.adapter);
      const unsub = instance.adapter.onEvent((event) => {
        // An adapter may only emit events for its own driver kind.
        if (event.provider !== instance.driverKind) {
          console.error(`bus: dropped cross-driver event from ${instance.instanceId}`);
          return;
        }
        const stamped = { ...event, providerInstanceId: instance.instanceId };
        if (!this.gate?.(stamped)) this.publish(stamped);
      });
      this.unsubscribes.set(instance.instanceId, unsub);
    }
  }

  publish(unstamped: RuntimeEvent) {
    // Reply text is keyed by its message from here on: the delta merge below and every listener see the same id.
    const raw = this.textItems.stamp(unstamped);
    if (!raw) return;
    if (raw.type === "turn.progress") {
      this.progress.offer(this.steps.progress(raw));
      return;
    }
    if (raw.type === "item.output") {
      this.steps.output(raw);
      return;
    }
    const event = this.steps.observe(raw, isTerminalEvent(raw));
    if (STATUS_LINE_EVENTS.has(event.type) || isTerminalEvent(event)) this.progress.supersede(event.threadId, isTerminalEvent(event));
    const pending = this.pendingText.get(event.threadId);
    if (event.type === "content.delta") {
      if (pending && sameStream(pending.event, event)) {
        pending.event = { ...pending.event, delta: pending.event.delta + event.delta };
        return;
      }
      if (pending) this.flushThread(event.threadId);
      const timer = setTimeout(() => this.flushThread(event.threadId), DELTA_MERGE_MS);
      timer.unref?.();
      this.pendingText.set(event.threadId, { event, timer });
      return;
    }
    if (pending) this.flushThread(event.threadId);
    this.write(event);
    this.steps.announce(event);
  }

  private flushText() {
    for (const threadId of Array.from(this.pendingText.keys())) this.flushThread(threadId);
  }

  /** Sync the retained canonical logs through this call, including merged text. Report append failures since
   * the last barrier even if a subsequent write recovered, and reject while any log still cannot be written.
   * A custom log appender owns the durability of its writes. */
  flushDisk(): Promise<void> {
    this.flushText();
    return new Promise((resolve, reject) => {
      this.barriers.push({ through: this.enqueued, resolve, reject });
      this.kick();
    });
  }

  flush(): Promise<void> {
    this.flushText();
    if (!this.pumping && !this.kickScheduled && !this.queued.length) return Promise.resolve();
    return new Promise((resolve) => {
      this.drainWaiters.push(resolve);
      this.kick();
    });
  }

  /** Whether the event logs, with the native logs beside them, were all written within `ms`. */
  async flushWithin(ms: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      // Not unref'd: the caller is waiting on this answer before it exits.
      timer = setTimeout(() => resolve(false), ms);
    });
    try {
      return await Promise.race([Promise.all([this.flush(), flushNativeLogs()]).then(() => this.pendingLogWarnings.size === 0), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private flushThread(threadId: string) {
    const pending = this.pendingText.get(threadId);
    if (!pending) return;
    // Gone from the map before delivery: a listener may publish on this thread.
    this.pendingText.delete(threadId);
    clearTimeout(pending.timer);
    this.write(pending.event);
  }

  private write(raw: RuntimeEvent) {
    const event = redactRuntimeEvent(raw, this.botForThread?.(raw.threadId));
    // Queue first, then deliver: a listener publishing during delivery queues after this, so the log keeps publication order.
    if (event.type !== "turn.progress") this.enqueue(event);
    this.deliver(event);
    if (!isTerminalEvent(event)) return;
    void flushNativeLog(event.threadId);
  }

  private enqueue(event: RuntimeEvent) {
    const line = JSON.stringify(event);
    const bytes = Buffer.byteLength(line);
    const overCount = this.queued.length >= this.limits.queueEvents;
    const overBytes = this.queued.length > 0 && this.queuedBytes + bytes > this.limits.queueBytes;
    if ((overCount || overBytes) && event.type === "content.delta") {
      this.dropped.events += 1;
      this.dropped.bytes += bytes;
      if (!this.queuedLogWarnings.has(event.threadId)) {
        const warning = this.logWarning(event, DROPPED_EVENT_MESSAGE);
        this.queuedLogWarnings.set(event.threadId, warning);
        // Queued before delivery: listeners may publish synchronously.
        this.push(warning);
        console.error(`bus: canonical event log queue is full; dropped ${this.dropped.events} events so far`);
        this.deliver(warning);
      }
      return;
    }
    if (!overCount && !overBytes) this.queuedLogWarnings.delete(event.threadId);
    this.push(event, line, bytes);
  }

  private push(event: RuntimeEvent, line = JSON.stringify(event), bytes = Buffer.byteLength(line)) {
    this.enqueued += 1;
    this.queued.push({ event, line, bytes });
    this.queuedBytes += bytes;
    this.kick();
  }

  private kick() {
    if (this.pumping || this.kickScheduled) return;
    this.kickScheduled = true;
    queueMicrotask(() => {
      this.kickScheduled = false;
      if (this.queued.length === 0 && !this.barriers.length) {
        this.settleDrain();
        return;
      }
      this.pumping = true;
      void this.drain().catch((error: unknown) => {
        console.error("bus: canonical event log drain failed", error);
      }).finally(() => {
        this.pumping = false;
        if (this.queued.length || this.barriers.length) this.kick();
        else this.settleDrain();
      });
    });
  }

  /** Nothing of this conversation waits for its event log or its native log, and no append is under way. */
  logQuiet(threadId: string): boolean {
    return !this.pumping && !this.kickScheduled && !this.queued.some((item) => item.event.threadId === threadId) && nativeLogQuiet(threadId);
  }

  private async syncLogs(through: number): Promise<void> {
    let failure: unknown = this.appendFailure ?? (this.pendingLogWarnings.size ? new Error(INCOMPLETE_LOG_MESSAGE) : undefined);
    this.appendFailure = undefined;
    try {
      for (const file of this.unsynced) {
        // Retention can delete a conversation between the append and the barrier. Never recreate its log.
        const handle = await open(file, "r+").catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (handle) {
          try { await handle.sync(); } finally { await handle.close(); }
        }
      }
      // A new log or a rotation also changes its directory entry. Windows has no directory fsync.
      if (this.unsynced.size && process.platform !== "win32") {
        const directory = await open(EVENTS_DIR, "r");
        try { await directory.sync(); } finally { await directory.close(); }
      }
      this.unsynced.clear();
    } catch (error) {
      failure = error;
    }
    while (this.barriers[0]?.through === through) {
      const barrier = this.barriers.shift()!;
      if (failure) barrier.reject(failure);
      else barrier.resolve();
    }
  }

  private settleDrain() {
    if (this.queued.length > 0 || this.pumping || this.kickScheduled) return;
    const waiters = this.drainWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  private async drain(): Promise<void> {
    while (this.queued.length || this.barriers.length) {
      const written = this.enqueued - this.queued.length;
      const through = this.barriers[0]?.through ?? Infinity;
      if (written === through) {
        await this.syncLogs(through);
        continue;
      }
      const batch = this.queued.splice(0, Math.min(this.limits.batchLines, through - written));
      let bytes = 0;
      for (const item of batch) bytes += item.bytes;
      this.queuedBytes -= bytes;
      // One append per thread per batch, so its lines keep publication order; different threads append at the same time.
      const groups = new Map<string, QueuedLog[]>();
      for (const item of batch) {
        const items = groups.get(item.event.threadId);
        if (items) items.push(item);
        else groups.set(item.event.threadId, [item]);
      }
      const pending = [...groups.entries()];
      const workers = Math.min(this.limits.drainThreads, pending.length);
      await Promise.all(Array.from({ length: workers }, async () => {
        for (let group = pending.shift(); group; group = pending.shift()) {
          await this.appendGroup(group[0], group[1]);
        }
      }));
    }
  }

  private async appendGroup(threadId: string, items: QueuedLog[]): Promise<void> {
    const warning = this.pendingLogWarnings.get(threadId);
    const events = items.map((item) => item.event);
    const lines = items.map((item) => item.line);
    if (warning) lines.unshift(JSON.stringify(warning));
    const file = join(EVENTS_DIR, `${threadId}.ndjson`);
    try {
      await appendThreadLog(file, lines.join("\n") + "\n", this.appendLog);
      if (!this.appendLog) this.unsynced.add(file);
      if (warning) this.pendingLogWarnings.delete(threadId);
    } catch (error) {
      this.noteDiskFailure(events[0], error);
    } finally {
      const queuedWarning = this.queuedLogWarnings.get(threadId);
      if (queuedWarning && events.includes(queuedWarning)) this.queuedLogWarnings.delete(threadId);
    }
  }

  private logWarning(event: RuntimeEvent, message: string): RuntimeEvent {
    return {
      eventId: newId(),
      provider: event.provider,
      providerInstanceId: event.providerInstanceId,
      threadId: event.threadId,
      createdAt: new Date().toISOString(),
      turnId: event.turnId,
      type: "runtime.error",
      message,
    };
  }

  /** Never through publish(): that would retry the same failed write and recurse. */
  private noteDiskFailure(event: RuntimeEvent, error: unknown) {
    this.appendFailure ??= error instanceof Error ? error : new Error(String(error));
    if (this.pendingLogWarnings.has(event.threadId)) return;
    const warning = this.logWarning(event, INCOMPLETE_LOG_MESSAGE);
    this.pendingLogWarnings.set(event.threadId, warning);
    console.error("bus: canonical event log write failed", error);
    this.deliver(warning);
  }

  private deliver(event: RuntimeEvent) {
    batchSaves(() => {
      for (const listener of Array.from(this.listeners)) {
        try {
          listener(event);
        } catch (e) {
          console.error("bus: listener threw", e);
        }
      }
    });
  }

  subscribe(listener: RuntimeEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  detachAll() {
    for (const id of this.unsubscribes.keys()) this.detach(id);
  }

  detach(instanceId: string) {
    this.unsubscribes.get(instanceId)?.();
    this.unsubscribes.delete(instanceId);
    this.adapters.delete(instanceId);
    void this.flush();
  }
}
