import { expect } from "vitest";
import type { RuntimeEvent } from "../contracts.ts";
import type { AcpTurnObserverEvent } from "../drivers/acp/turn-observer.ts";
import { createSubagentMessages } from "../host/subagent-messages.ts";
import type { Message } from "../store.ts";

export const CHILD_A = "11111111-2222-4333-8444-555555555555";
export const CHILD_B = "22222222-3333-4444-8555-666666666666";
export const CHILD_C = "33333333-4444-4555-8666-777777777777";

export function isFixtureChildCall(id: string | undefined) {
  return [CHILD_A, CHILD_B, CHILD_C].some((child) => id?.startsWith(`${child}:`));
}

export interface AgyUpdate {
  update: { sessionUpdate: string; toolCallId: string; [key: string]: unknown };
  _meta?: { antigravity: Record<string, unknown> };
}

const launches = [
  { toolCallId: "invoke-a", Role: "Alpha", Model: "flash", conversationId: CHILD_A },
  { toolCallId: "invoke-b", Role: "Beta", Model: "pro", conversationId: CHILD_B },
  { toolCallId: "invoke-c", Role: "Gamma", Model: "flash", conversationId: CHILD_C },
];

export const agy16 = {
  pending: launches.map(({ toolCallId }) => ({
    update: { sessionUpdate: "tool_call", toolCallId, kind: "other", title: "Running invoke_subagent", status: "pending" },
  })),
  inputs: launches.map(({ toolCallId, Role, Model }) => ({
    _meta: { antigravity: {} },
    update: {
      sessionUpdate: "tool_call_update", toolCallId, status: "in_progress",
      rawInput: { TypeName: "research", Role, Prompt: `Inspect ${Role}`, Model },
    },
  })),
  children: launches.map(({ Role, conversationId }) => ({
    update: { sessionUpdate: "tool_call", toolCallId: `${conversationId}:read-${Role}`, title: `Read ${Role}`, status: "completed" },
  })),
  bindings: launches.map(({ toolCallId, conversationId }) => ({
    update: { sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput: { conversationId } },
  })),
};

type ProjectionEvent = RuntimeEvent | AcpTurnObserverEvent | { type: "turn.completed"; ok: boolean; stopReason: string | null };

export function expectSubagentOutcomes(events: readonly ProjectionEvent[], expected: Record<string, "done" | "failed">) {
  const messages: Message[] = [];
  const projection = createSubagentMessages({
    messagesFor: () => messages,
    appendMessage: (_threadId, msg) => {
      const next = { ...msg, id: `m-${messages.length}`, at: messages.length };
      messages.push(next);
      return next;
    },
    patchMessage: (_threadId, id, patch) => {
      const message = messages.find((row) => row.id === id);
      return message ? Object.assign(message, patch) : null;
    },
  });
  const started = new Set<string>();
  const completed = new Map<string, "done" | "failed">();
  let settled = false;
  for (const [index, event] of events.entries()) {
    if (event.type === "item.started") {
      expect(isFixtureChildCall(event.itemId), event.itemId).toBe(false);
      continue;
    }
    if (event.type === "turn.completed") {
      expect(settled).toBe(false);
      expect(completed.size).toBe(started.size);
      expect(messages.some((row) => row.subagent?.status === "running")).toBe(false);
      settled = true;
    } else if (event.type === "subagent.started") {
      expect(settled).toBe(false);
      expect(started.has(event.agentId), event.agentId).toBe(false);
      started.add(event.agentId);
    } else if (event.type === "subagent.updated" || event.type === "subagent.completed") {
      expect(started.has(event.agentId), event.agentId).toBe(true);
      expect(completed.has(event.agentId), event.agentId).toBe(false);
      if (event.type === "subagent.completed") completed.set(event.agentId, event.status);
    } else continue;
    projection.onEvent("eventId" in event ? event : {
      eventId: `e-${index}`, provider: "antigravityAgent", threadId: "thread", turnId: "turn",
      createdAt: new Date(index).toISOString(), ...event,
    });
  }
  expect(settled).toBe(true);
  expect(Object.fromEntries(completed)).toEqual(expected);
  const records = messages.map((message) => message.subagent!);
  expect(records.filter((record) => record.status === "running")).toHaveLength(0);
  expect(records.filter((record) => record.status === "done" || record.status === "failed")).toHaveLength(started.size);
  expect(Object.fromEntries(records.map(({ agentId, status }) => [agentId, status]))).toEqual(expected);
  return records;
}
