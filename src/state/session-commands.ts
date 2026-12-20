import { useSyncExternalStore } from "react";
import type { RuntimeEvent, SessionSlashCommand } from "../../shared/runtime-events";

interface SessionCommandsEntry {
  instanceId?: string;
  commands: readonly SessionSlashCommand[];
  live: boolean;
}

const EMPTY: readonly SessionSlashCommand[] = [];
const entries = new Map<string, SessionCommandsEntry>();
const listeners = new Map<string, Set<() => void>>();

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
    if (current && current.live && current.instanceId === event.providerInstanceId && sameCommands(current.commands, nextCommands)) {
      return;
    }
    entries.set(event.threadId, {
      instanceId: event.providerInstanceId,
      commands: nextCommands,
      live: true,
    });
    notify(event.threadId);
  } else if (event.type === "session.exited") {
    if (entries.delete(event.threadId)) notify(event.threadId);
  }
}

export function hydrateSessionCommands(
  threadId: string,
  instanceId: string | undefined,
  commands: readonly SessionSlashCommand[],
): void {
  if (!threadId || !instanceId) return;
  const current = entries.get(threadId);
  if (current?.live && current.instanceId === instanceId) return;
  const nextCommands = commands.length ? commands : EMPTY;
  if (current && !current.live && current.instanceId === instanceId && sameCommands(current.commands, nextCommands)) {
    return;
  }
  entries.set(threadId, {
    instanceId,
    commands: nextCommands,
    live: false,
  });
  notify(threadId);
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
  listeners.clear();
}
