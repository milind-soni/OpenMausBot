import { redactSecretsInPrefix, redactSecretsInText } from "../../../shared/redact.ts";
import type { SubagentEntry } from "../../../shared/subagents.ts";
import { toolDetailPreview } from "../../tool-summary.ts";
import type { AcpTurnObserverFactory } from "../acp/turn-observer.ts";
import { record, taskSubagentLabel, type GrokBuildSubagentUpdate } from "./acp-updates.ts";

const MAX_PENDING_DELTAS_PER_CALL = 64;
const MAX_PENDING_CALLS = 32;
const MAX_TRACKED_SUBAGENTS = 128;
const MAX_LIVE_TEXT_CHARS = 16_384;
const MAX_PENDING_TEXT_CHARS = MAX_LIVE_TEXT_CHARS * 2;

interface TrackedTask {
  agentId: string;
  state: "running" | "backgrounded" | "settled";
  rawText: string;
  truncated: boolean;
  lastText?: string;
}

type Activity = SubagentEntry | { kind: "heartbeat" };
type PendingActivity = Activity | { kind: "bounded_text"; text: string };

interface PendingQueue {
  items: PendingActivity[];
  received: number;
  rawText: string;
  truncated: boolean;
  committedChars: number;
}

function short(value: unknown, max = 200): string | undefined {
  return typeof value === "string" && value.trim() ? redactSecretsInText(value.trim()).slice(0, max) : undefined;
}

function boundedText(text: string, limit = MAX_LIVE_TEXT_CHARS): { text: string; truncated: boolean } {
  // A cut through a credential can leave too little of it to match.
  return text.length <= limit
    ? { text, truncated: false }
    : { text: redactSecretsInPrefix(text).slice(0, limit), truncated: true };
}

function activity(delta: GrokBuildSubagentUpdate): Activity | undefined {
  switch (delta.kind) {
    case "heartbeat":
      return { kind: "heartbeat" };
    case "text":
      if (typeof delta.text !== "string" || !delta.text) return;
      return { kind: "text", text: delta.text };
    case "tool_started":
    case "tool_completed": {
      if (typeof delta.callId !== "string" || !delta.callId) return;
      const tool = { kind: "tool" as const, itemId: delta.callId, name: short(delta.title) ?? "tool" };
      if (delta.kind === "tool_started") {
        const input = toolDetailPreview(delta.rawInput);
        return { ...tool, ...(input !== undefined ? { input } : {}) };
      }
      const output = toolDetailPreview(delta.rawOutput ?? undefined);
      return { ...tool, ok: delta.ok, ...(output !== undefined ? { output } : {}) };
    }
  }
}

function taskOutput(value: unknown): string | undefined {
  const result = record(value);
  const steps = result?.conversationSteps;
  if (Array.isArray(steps)) {
    for (let i = steps.length - 1; i >= 0; i--) {
      const step = record(steps[i]);
      // Cursor SDK 1.5.3 serializes Task steps as protobuf JSON, while ConversationStep uses a tagged message.
      const message = step?.type === "assistantMessage" ? step.message : step?.assistantMessage;
      const text = record(message)?.text;
      if (typeof text === "string" && text.trim()) return text;
    }
  }
  return typeof result?.resultSuffix === "string" && result.resultSuffix.trim() ? result.resultSuffix : undefined;
}

function liveText(task: TrackedTask): string {
  // Redact the entire prefix so credentials split across SDK chunks are still recognized.
  return redactSecretsInPrefix(task.rawText).slice(0, MAX_LIVE_TEXT_CHARS);
}

export function createGrokBuildSubagentObserver(): AcpTurnObserverFactory {
  return ({ emit }) => {
    const tracked = new Map<string, TrackedTask>();
    const pending = new Map<string, PendingQueue>();
    let settled = false;

    function flush(task: TrackedTask, tool?: SubagentEntry): void {
      const entries: SubagentEntry[] = [];
      const text = liveText(task);
      if (text.trim()) {
        task.lastText = text;
        entries.push({ kind: "text", text });
      }
      if (tool) entries.push(tool);
      task.rawText = "";
      task.truncated = false;
      if (entries.length) emit({ type: "subagent.updated", agentId: task.agentId, entries, ...(text ? { liveText: "" } : {}) });
    }

    function apply(task: TrackedTask, item: PendingActivity): void {
      const { agentId } = task;
      switch (item.kind) {
        case "heartbeat":
          emit({ type: "subagent.updated", agentId });
          break;
        case "text": {
          if (task.truncated) return;
          const next = boundedText(task.rawText + item.text);
          task.rawText = next.text;
          task.truncated = next.truncated;
          emit({ type: "subagent.updated", agentId, liveText: liveText(task) });
          break;
        }
        case "bounded_text":
          task.rawText = item.text;
          task.truncated = true;
          emit({ type: "subagent.updated", agentId, liveText: liveText(task) });
          break;
        case "tool":
          flush(task, item);
          break;
      }
    }

    function queuePending(queue: PendingQueue, item: Activity): void {
      queue.received += 1;
      if (item.kind === "heartbeat") {
        queue.items.push(item);
        return;
      }
      if (item.kind === "tool") {
        queue.committedChars += queue.rawText.length;
        queue.rawText = "";
        queue.truncated = false;
        queue.items.push(item);
        return;
      }
      const remaining = MAX_PENDING_TEXT_CHARS - queue.committedChars;
      const next = boundedText(queue.rawText + item.text, Math.min(MAX_LIVE_TEXT_CHARS, remaining));
      if (!next.truncated) {
        queue.rawText = next.text;
        queue.items.push(item);
        return;
      }
      let lastTool = -1;
      for (let i = queue.items.length - 1; i >= 0; i--) {
        if (queue.items[i].kind === "tool") {
          lastTool = i;
          break;
        }
      }
      queue.items = queue.items.filter((entry, index) => index <= lastTool || entry.kind !== "text");
      queue.items.push({ kind: "bounded_text", text: next.text });
      queue.committedChars += next.text.length;
      queue.rawText = "";
      queue.truncated = true;
    }

    function receive(agentId: string, delta: GrokBuildSubagentUpdate): void {
      const task = tracked.get(agentId);
      if (task?.state === "settled" || (!task && tracked.size >= MAX_TRACKED_SUBAGENTS)) return;
      if (task?.truncated && delta.kind === "text") return;
      const queued = task ? undefined : pending.get(agentId);
      if (queued && queued.received >= MAX_PENDING_DELTAS_PER_CALL) return;
      if (!task && !queued && pending.size >= MAX_PENDING_CALLS) return;
      if (queued && delta.kind === "text" && (queued.truncated || queued.committedChars >= MAX_PENDING_TEXT_CHARS)) return;
      const item = activity(delta);
      if (!item) return;
      if (task) {
        apply(task, item);
        return;
      }
      const queue = queued ?? { items: [], received: 0, rawText: "", truncated: false, committedChars: 0 };
      if (!queued) pending.set(agentId, queue);
      queuePending(queue, item);
    }

    function start(agentId: string, input: unknown): TrackedTask | undefined {
      const existing = tracked.get(agentId);
      if (existing || tracked.size >= MAX_TRACKED_SUBAGENTS) return existing;
      const task: TrackedTask = { agentId, state: "running", rawText: "", truncated: false };
      tracked.set(agentId, task);
      const args = record(input);
      const subagentType = short(taskSubagentLabel(args?.subagentType), 100);
      const model = short(args?.model, 100);
      const prompt = toolDetailPreview(args?.prompt);
      emit({
        type: "subagent.started", agentId, parentItemId: agentId,
        description: short(args?.description) ?? subagentType ?? "Subagent",
        ...(subagentType ? { subagentType } : {}),
        ...(model ? { model } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
      });
      for (const item of pending.get(agentId)?.items ?? []) apply(task, item);
      pending.delete(agentId);
      return task;
    }

    function complete(task: TrackedTask, status: "done" | "failed", result?: unknown): void {
      flush(task);
      task.state = "settled";
      const output = toolDetailPreview(result ?? (status === "done" ? task.lastText : undefined));
      task.lastText = undefined;
      emit({ type: "subagent.completed", agentId: task.agentId, status, ...(output !== undefined ? { output } : {}) });
    }

    return {
      onUpdate(update) {
        const meta = update._meta?.grokBuild;
        const agentId = update.toolCallId;
        if (meta?.subagentUpdate !== undefined) {
          if (!settled && typeof agentId === "string" && agentId && meta.subagentUpdate) receive(agentId, meta.subagentUpdate);
          return null;
        }
        if (settled || typeof agentId !== "string" || !agentId || (meta?.toolType !== "task" && !tracked.has(agentId))) return undefined;
        if (update.sessionUpdate === "tool_call") {
          start(agentId, update.rawInput);
        } else if (update.sessionUpdate === "tool_call_update" && (update.status === "completed" || update.status === "failed")) {
          const task = start(agentId, update.rawInput);
          if (!task || task.state === "settled") return undefined;
          const result = update.rawOutput;
          if (update.status === "failed" || result?.status === "error") {
            complete(task, "failed", result?.error?.message ?? result);
          } else if (task.state !== "running") {
            return undefined;
          } else if (result?.status === "success" && result.value?.isBackground === true) {
            task.state = "backgrounded";
            emit({ type: "subagent.updated", agentId });
          } else {
            complete(task, "done", taskOutput(result?.value));
          }
        }
        return undefined;
      },
      onSettle({ ok, stopReason }) {
        settled = true;
        const clean = ok && (stopReason === null || stopReason === "end_turn");
        for (const task of tracked.values()) {
          if (task.state !== "settled") complete(task, task.state === "backgrounded" && clean ? "done" : "failed");
        }
        tracked.clear();
        pending.clear();
      },
    };
  };
}
