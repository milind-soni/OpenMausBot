import type { RuntimeEvent, SessionSlashCommand } from "../../shared/runtime-events.ts";

const DEFAULT_MAX_THREADS = 500;

interface Entry {
  threadId: string;
  instanceId: string;
  commands: SessionSlashCommand[];
}

function scopeKey(threadId: string, instanceId: string): string {
  return `${threadId.length}:${threadId}:${instanceId}`;
}

export interface SessionCommandsTracker {
  observe(event: RuntimeEvent): void;
  get(threadId: string, instanceId: string): SessionSlashCommand[];
  clear(threadId: string): void;
}

export function createSessionCommands(maxThreads = DEFAULT_MAX_THREADS): SessionCommandsTracker {
  const entries = new Map<string, Entry>();
  const deleteThreadEntries = (threadId: string) => {
    for (const [key, entry] of entries) {
      if (entry.threadId === threadId) entries.delete(key);
    }
  };
  return {
    observe(event) {
      if (!event.threadId) return;
      if (event.type === "session.commands") {
        if (event.commands.length === 0) {
          if (event.providerInstanceId) entries.delete(scopeKey(event.threadId, event.providerInstanceId));
          else deleteThreadEntries(event.threadId);
          return;
        }
        if (!event.providerInstanceId) return;
        const key = scopeKey(event.threadId, event.providerInstanceId);
        entries.delete(key);
        entries.set(key, {
          threadId: event.threadId,
          instanceId: event.providerInstanceId,
          commands: event.commands,
        });
        while (entries.size > maxThreads) {
          const oldest = entries.keys().next().value;
          if (oldest === undefined) break;
          entries.delete(oldest);
        }
      } else if (event.type === "session.exited") {
        if (event.providerInstanceId) entries.delete(scopeKey(event.threadId, event.providerInstanceId));
        else deleteThreadEntries(event.threadId);
      }
    },
    get(threadId, instanceId) {
      return entries.get(scopeKey(threadId, instanceId))?.commands ?? [];
    },
    clear(threadId) {
      deleteThreadEntries(threadId);
    },
  };
}
