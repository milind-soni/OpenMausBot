import { useSyncExternalStore } from "react";
import type { RuntimeEvent, SessionSlashCommand } from "../../shared/runtime-events";

interface SessionCommandsEntry {
  threadId: string;
  instanceId: string;
  commands: readonly SessionSlashCommand[];
}

const MAX_THREADS = 500;
const EMPTY: readonly SessionSlashCommand[] = [];
const entries = new Map<string, SessionCommandsEntry>();
const epochs = new Map<string, number>();
const threadEpochs = new Map<string, number>();
const listeners = new Map<string, Set<() => void>>();
const resetListeners = new Set<() => void>();
let nextEpoch = 0;
let forgetFloor = 0;
let evictionFloor = 0;
let resetGeneration = 0;

function scopeKey(threadId: string, instanceId: string): string {
  return `${threadId.length}:${threadId}:${instanceId}`;
}

function notify(threadId: string): void {
  const set = listeners.get(threadId);
  if (!set) return;
  for (const listener of set) listener();
}

function setEntry(entry: SessionCommandsEntry): void {
  const key = scopeKey(entry.threadId, entry.instanceId);
  entries.delete(key);
  entries.set(key, entry);
  const evictedThreads = new Set<string>();
  while (entries.size > MAX_THREADS) {
    const oldest = entries.entries().next().value;
    if (!oldest) break;
    entries.delete(oldest[0]);
    if (oldest[1].threadId !== entry.threadId) {
      evictedThreads.add(oldest[1].threadId);
    }
  }
  for (const threadId of evictedThreads) notify(threadId);
}

function bumpInMap(map: Map<string, number>, key: string): number {
  nextEpoch += 1;
  map.delete(key);
  map.set(key, nextEpoch);
  while (map.size > MAX_THREADS) {
    const oldest = map.entries().next().value;
    if (!oldest) break;
    map.delete(oldest[0]);
    evictionFloor = Math.max(evictionFloor, oldest[1]);
  }
  return nextEpoch;
}

function deleteThreadEntries(threadId: string): boolean {
  let deleted = false;
  for (const [key, entry] of entries) {
    if (entry.threadId === threadId) {
      entries.delete(key);
      deleted = true;
    }
  }
  return deleted;
}

export function sessionCommandsEpoch(threadId: string, instanceId: string | undefined): number {
  const floor = Math.max(forgetFloor, evictionFloor);
  if (!threadId) return floor;
  const threadFloor = Math.max(floor, threadEpochs.get(threadId) ?? 0);
  if (!instanceId) return threadFloor;
  return Math.max(threadFloor, epochs.get(scopeKey(threadId, instanceId)) ?? 0);
}

function sameCommands(a: readonly SessionSlashCommand[], b: readonly SessionSlashCommand[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (left.name !== right.name || left.description !== right.description || left.input?.hint !== right.input?.hint) {
      return false;
    }
  }
  return true;
}

export function noteSessionCommandsEvent(event: RuntimeEvent): void {
  if (!event.threadId) return;
  if (event.type === "session.commands") {
    const nextCommands = event.commands.length ? event.commands : EMPTY;
    if (nextCommands.length === 0) {
      if (event.providerInstanceId) {
        const key = scopeKey(event.threadId, event.providerInstanceId);
        bumpInMap(epochs, key);
        if (entries.delete(key)) notify(event.threadId);
        return;
      }
      bumpInMap(threadEpochs, event.threadId);
      if (deleteThreadEntries(event.threadId)) notify(event.threadId);
      return;
    }
    if (!event.providerInstanceId) return;
    const key = scopeKey(event.threadId, event.providerInstanceId);
    bumpInMap(epochs, key);
    const current = entries.get(key);
    if (current && sameCommands(current.commands, nextCommands)) {
      return;
    }
    setEntry({
      threadId: event.threadId,
      instanceId: event.providerInstanceId,
      commands: nextCommands,
    });
    notify(event.threadId);
  } else if (event.type === "session.exited") {
    if (event.providerInstanceId) {
      const key = scopeKey(event.threadId, event.providerInstanceId);
      bumpInMap(epochs, key);
      if (entries.delete(key)) notify(event.threadId);
      return;
    }
    bumpInMap(threadEpochs, event.threadId);
    if (deleteThreadEntries(event.threadId)) notify(event.threadId);
  }
}

export type SessionCommandsHydrationResult = "applied" | "stale" | "evicted";

export function hydrateSessionCommands(
  threadId: string,
  instanceId: string | undefined,
  commands: readonly SessionSlashCommand[],
  expectedEpoch: number,
): SessionCommandsHydrationResult {
  if (!threadId || !instanceId) return "stale";
  const key = scopeKey(threadId, instanceId);
  const currentEpoch = sessionCommandsEpoch(threadId, instanceId);
  if (expectedEpoch !== currentEpoch) {
    const localFloor = Math.max(forgetFloor, threadEpochs.get(threadId) ?? 0, epochs.get(key) ?? 0);
    return expectedEpoch >= localFloor && expectedEpoch < evictionFloor ? "evicted" : "stale";
  }
  const current = entries.get(key);
  const nextCommands = commands.length ? commands : EMPTY;
  if (nextCommands.length === 0) {
    if (entries.delete(key)) notify(threadId);
    return "applied";
  }
  if (current && sameCommands(current.commands, nextCommands)) {
    return "applied";
  }
  setEntry({
    threadId,
    instanceId,
    commands: nextCommands,
  });
  notify(threadId);
  return "applied";
}

export function forgetSessionCommands(): void {
  nextEpoch += 1;
  forgetFloor = nextEpoch;
  evictionFloor = 0;
  resetGeneration += 1;
  epochs.clear();
  threadEpochs.clear();
  if (entries.size > 0) {
    const affected = new Set<string>();
    for (const entry of entries.values()) affected.add(entry.threadId);
    entries.clear();
    for (const threadId of affected) notify(threadId);
  }
  for (const listener of resetListeners) listener();
}

export function sessionCommandsFor(
  threadId: string | null | undefined,
  instanceId: string | null | undefined,
): readonly SessionSlashCommand[] {
  if (!threadId || !instanceId) return EMPTY;
  return entries.get(scopeKey(threadId, instanceId))?.commands ?? EMPTY;
}

function subscribe(threadId: string | null | undefined, listener: () => void): () => void {
  if (!threadId) return () => {};
  let set = listeners.get(threadId);
  if (!set) listeners.set(threadId, (set = new Set()));
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(threadId);
  };
}

function subscribeReset(listener: () => void): () => void {
  resetListeners.add(listener);
  return () => {
    resetListeners.delete(listener);
  };
}

export function useSessionCommands(
  threadId: string | null | undefined,
  instanceId: string | null | undefined,
): readonly SessionSlashCommand[] {
  return useSyncExternalStore(
    (listener) => subscribe(threadId, listener),
    () => sessionCommandsFor(threadId, instanceId),
    () => sessionCommandsFor(threadId, instanceId),
  );
}

export function useSessionCommandsResetGeneration(): number {
  return useSyncExternalStore(
    subscribeReset,
    () => resetGeneration,
    () => resetGeneration,
  );
}

/** Tests only. */
export function resetSessionCommands(): void {
  entries.clear();
  epochs.clear();
  threadEpochs.clear();
  listeners.clear();
  resetListeners.clear();
  nextEpoch = 0;
  forgetFloor = 0;
  evictionFloor = 0;
  resetGeneration = 0;
}
