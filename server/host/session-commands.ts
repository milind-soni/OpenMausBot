import type { RuntimeEvent, SessionSlashCommand } from "../../shared/runtime-events.ts";

const DEFAULT_MAX_THREADS = 500;

interface Entry {
  instanceId?: string;
  commands: SessionSlashCommand[];
}

export interface SessionCommandsTracker {
  observe(event: RuntimeEvent): void;
  get(threadId: string, instanceId: string): SessionSlashCommand[];
  clear(threadId: string): void;
}

export function createSessionCommands(maxThreads = DEFAULT_MAX_THREADS): SessionCommandsTracker {
  const entries = new Map<string, Entry>();
  return {
    observe(event) {
      if (!event.threadId) return;
      if (event.type === "session.commands") {
        if (event.commands.length === 0) {
          const entry = entries.get(event.threadId);
          if (!event.providerInstanceId || entry?.instanceId === event.providerInstanceId) {
            entries.delete(event.threadId);
          }
          return;
        }
        entries.delete(event.threadId);
        entries.set(event.threadId, {
          instanceId: event.providerInstanceId,
          commands: event.commands,
        });
        while (entries.size > maxThreads) {
          const oldest = entries.keys().next().value;
          if (oldest === undefined) break;
          entries.delete(oldest);
        }
      } else if (event.type === "session.exited") {
        const entry = entries.get(event.threadId);
        if (!event.providerInstanceId || entry?.instanceId === event.providerInstanceId) {
          entries.delete(event.threadId);
        }
      }
    },
    get(threadId, instanceId) {
      const entry = entries.get(threadId);
      if (!entry || entry.instanceId !== instanceId) return [];
      return entry.commands;
    },
    clear(threadId) {
      entries.delete(threadId);
    },
  };
}
