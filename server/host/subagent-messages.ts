import type { RuntimeEvent } from "../contracts.ts";
import type { Message, Store } from "../store.ts";
import type { SubagentEntry, SubagentRecord, SubagentUsage } from "../../shared/subagents.ts";
import { redactSecrets } from "../redact.ts";
import { openSubagentMessages } from "../message-db.ts";

const MAX_ENTRIES = 500;

type SubagentStore = Pick<Store, "messagesFor" | "appendMessage" | "patchMessage">;

const eventTime = (value: string): number => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
};

function addUsage(before: SubagentUsage | undefined, next: SubagentUsage | undefined): SubagentUsage | undefined {
  if (!next) return before;
  return {
    input: (before?.input ?? 0) + next.input,
    output: (before?.output ?? 0) + next.output,
    ...((before?.cachedInput !== undefined || next.cachedInput !== undefined) ? { cachedInput: (before?.cachedInput ?? 0) + (next.cachedInput ?? 0) } : {}),
  };
}

function mergeEntries(record: SubagentRecord, entries: readonly SubagentEntry[]): Pick<SubagentRecord, "entries" | "omittedEntries"> {
  const merged = [...record.entries];
  for (const entry of entries) {
    if (entry.kind === "tool") {
      const index = merged.findIndex((candidate) => candidate.kind === "tool" && candidate.itemId === entry.itemId);
      if (index >= 0) {
        merged[index] = { ...merged[index], ...entry };
        continue;
      }
    }
    merged.push(entry);
  }
  const omitted = Math.max(0, merged.length - MAX_ENTRIES);
  return {
    entries: omitted ? merged.slice(omitted) : merged,
    ...(record.omittedEntries !== undefined || omitted ? { omittedEntries: (record.omittedEntries ?? 0) + omitted } : {}),
  };
}

export function createSubagentMessages(store: SubagentStore, options: { repairInterrupted?: boolean; ignore?: (event: RuntimeEvent) => boolean } = {}) {
  const find = (threadId: string, turnId: string | undefined, agentId: string): Message | undefined =>
    store.messagesFor(threadId).find((message) => message.kind === "subagent" && message.turnId === turnId && message.subagent?.agentId === agentId);

  const patch = (threadId: string, message: Message, subagent: SubagentRecord): void => {
    store.patchMessage(threadId, message.id, { subagent: redactSecrets(subagent) as SubagentRecord });
  };

  const finish = (threadId: string, turnId: string | undefined, agentId: string, status: "done" | "failed", at: number, output?: string): void => {
    const message = find(threadId, turnId, agentId);
    if (!message?.subagent || message.subagent.status !== "running") return;
    patch(threadId, message, { ...message.subagent, status, completedAt: at, ...(output === undefined ? {} : { output }) });
  };

  const api = {
    onEvent(event: RuntimeEvent): void {
      if (options.ignore?.(event)) return;
      if (event.type === "turn.completed") {
        for (const message of store.messagesFor(event.threadId)) {
          if (message.kind === "subagent" && message.turnId === event.turnId && message.subagent?.status === "running") {
            finish(event.threadId, event.turnId, message.subagent.agentId, "failed", eventTime(event.createdAt));
          }
        }
        return;
      }
      if (event.type === "subagent.started") {
        if (find(event.threadId, event.turnId, event.agentId)) return;
        store.appendMessage(event.threadId, {
          role: "bot", kind: "subagent", turnId: event.turnId,
          subagent: {
            agentId: event.agentId, parentItemId: event.parentItemId, description: event.description,
            ...(event.subagentType ? { subagentType: event.subagentType } : {}),
            ...(event.model ? { model: event.model } : {}),
            ...(event.prompt !== undefined ? { prompt: event.prompt } : {}),
            status: "running", startedAt: eventTime(event.createdAt), entries: [],
          },
        });
        return;
      }
      if (event.type === "subagent.updated") {
        const message = find(event.threadId, event.turnId, event.agentId);
        if (!message?.subagent || message.subagent.status !== "running") return;
        if (!event.entries?.length && !event.model && !event.usage) return;
        patch(event.threadId, message, {
          ...message.subagent,
          ...(event.model ? { model: event.model } : {}),
          ...mergeEntries(message.subagent, event.entries ?? []),
          ...(event.usage ? { usage: addUsage(message.subagent.usage, event.usage) } : {}),
        });
        return;
      }
      if (event.type === "subagent.completed") finish(event.threadId, event.turnId, event.agentId, event.status, eventTime(event.createdAt), event.output);
    },

    repairInterrupted(): void {
      for (const { threadId, message } of openSubagentMessages()) {
        if (!message.subagent) continue;
        patch(threadId, message, { ...message.subagent, status: "failed", completedAt: Date.now() });
      }
    },
  };
  if (options.repairInterrupted) api.repairInterrupted();
  return api;
}
