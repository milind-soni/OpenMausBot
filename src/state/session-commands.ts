import { useSyncExternalStore } from "react";
import type { RuntimeEvent, SessionSlashCommand } from "../../shared/runtime-events";

interface SessionCommandsEntry {
  instanceId?: string;
  commands: readonly SessionSlashCommand[];
}

const MAX_THREADS = 500;
const EMPTY: readonly SessionSlashCommand[] = [];
const entries = new Map<string, SessionCommandsEntry>();
const epochs = new Map<string, number>();
const listeners = new Map<string, Set<() => void>>();
let nextEpoch = 0;
let forgetFloor = 0;

function trimMap<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function setEntry(threadId: string, entry: SessionCommandsEntry): void {
  entries.delete(threadId);
  entries.set(threadId, entry);
  trimMap(entries, MAX_THREADS);
}

function bumpEpoch(threadId: string): number {
  nextEpoch += 1;
  epochs.delete(threadId);
  epochs.set(threadId, nextEpoch);
  while (epochs.size > MAX_THREADS) {
    const oldest = epochs.entries().next().value;
    if (!oldest) break;
    epochs.delete(oldest[0]);
    forgetFloor = Math.max(forgetFloor, oldest[1]);
  }
  return nextEpoch;
}

export function sessionCommandsEpoch(threadId: string): number {
  if (!threadId) return forgetFloor;
  return Math.max(forgetFloor, epochs.get(threadId) ?? 0);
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

function notify(threadId: string): void {
  const set = listeners.get(threadId);
  if (!set) return;
  for (const listener of set) listener();
}

export function noteSessionCommandsEvent(event: RuntimeEvent): void {
  if (!event.threadId) return;
  if (event.type === "session.commands") {
    const nextCommands = event.commands.length ? event.commands : EMPTY;
    const current = entries.get(event.threadId);
    if (nextCommands.length === 0) {
      if (current && event.providerInstanceId && current.instanceId !== event.providerInstanceId) {
        return;
      }
      bumpEpoch(event.threadId);
      if (entries.delete(event.threadId)) notify(event.threadId);
      return;
    }
    bumpEpoch(event.threadId);
    if (current && current.instanceId === event.providerInstanceId && sameCommands(current.commands, nextCommands)) {
      return;
    }
    setEntry(event.threadId, {
      instanceId: event.providerInstanceId,
      commands: nextCommands,
    });
    notify(event.threadId);
  } else if (event.type === "session.exited") {
    const current = entries.get(event.threadId);
    if (current && event.providerInstanceId && current.instanceId !== event.providerInstanceId) {
      return;
    }
    bumpEpoch(event.threadId);
    if (entries.delete(event.threadId)) notify(event.threadId);
  }
}

export function hydrateSessionCommands(
  threadId: string,
  instanceId: string | undefined,
  commands: readonly SessionSlashCommand[],
  expectedEpoch: number,
): void {
  if (!threadId || !instanceId) return;
  if (expectedEpoch !== sessionCommandsEpoch(threadId)) return;
  const current = entries.get(threadId);
  const nextCommands = commands.length ? commands : EMPTY;
  if (nextCommands.length === 0) {
    if (current && current.instanceId === instanceId) {
      entries.delete(threadId);
      notify(threadId);
    }
    return;
  }
  if (current && current.instanceId === instanceId && sameCommands(current.commands, nextCommands)) {
    return;
  }
  setEntry(threadId, {
    instanceId,
    commands: nextCommands,
  });
  notify(threadId);
}

export function forgetSessionCommands(): void {
  nextEpoch += 1;
  forgetFloor = nextEpoch;
  epochs.clear();
  if (entries.size === 0) return;
  const affected = Array.from(entries.keys());
  entries.clear();
  for (const threadId of affected) notify(threadId);
}

export function sessionCommandsFor(
  threadId: string | null | undefined,
  instanceId: string | null | undefined,
): readonly SessionSlashCommand[] {
  if (!threadId || !instanceId) return EMPTY;
  const entry = entries.get(threadId);
  if (!entry || entry.instanceId !== instanceId) return EMPTY;
  return entry.commands;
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

/** Tests only. */
export function resetSessionCommands(): void {
  entries.clear();
  epochs.clear();
  listeners.clear();
  nextEpoch = 0;
  forgetFloor = 0;
}
