import type { SubagentEntry, SubagentUsage } from "../../shared/subagents.ts";
import { redactSecretsInText } from "../../shared/redact.ts";
import { toolDetailPreview } from "../tool-summary.ts";
import { extractMcpImages } from "../mcp-tool-images.ts";

type SubagentEvent =
  | { type: "subagent.started"; agentId: string; parentItemId: string; description: string; subagentType?: string; model?: string; prompt?: string }
  | { type: "subagent.updated"; agentId: string; model?: string; entries?: SubagentEntry[]; usage?: SubagentUsage }
  | { type: "subagent.completed"; agentId: string; status: "done" | "failed"; output?: string };

type ToolUse = { id?: unknown; name?: unknown; input?: unknown };
type ToolResult = { tool_use_id?: unknown; is_error?: unknown; content?: unknown };

const short = (value: unknown, max = 200): string | undefined => typeof value === "string" && value.trim()
  ? redactSecretsInText(value.trim()).slice(0, max)
  : undefined;

const usageOf = (usage: any): SubagentUsage | undefined => usage ? ({
  input: (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0),
  output: usage.output_tokens || 0,
  ...(typeof usage.cache_read_input_tokens === "number" ? { cachedInput: usage.cache_read_input_tokens } : {}),
}) : undefined;

export function createClaudeSubagents(emit: (event: SubagentEvent) => void) {
  const owners = new Map<string, string>();
  const running = new Set<string>();

  const heartbeat = (agentId: string) => emit({ type: "subagent.updated", agentId });

  return {
    start(block: ToolUse): string | null {
      if (typeof block.id !== "string" || !block.id || (block.name !== "Agent" && block.name !== "Task")) return null;
      const agentId = block.id;
      owners.set(agentId, agentId);
      running.add(agentId);
      const input = block.input && typeof block.input === "object" ? block.input as Record<string, unknown> : {};
      const subagentType = short(input.subagent_type, 100);
      const description = short(input.description) ?? subagentType ?? "Subagent";
      emit({
        type: "subagent.started", agentId, parentItemId: agentId, description,
        ...(subagentType ? { subagentType } : {}),
        ...(short(input.model, 100) ? { model: short(input.model, 100) } : {}),
        ...(input.prompt !== undefined ? { prompt: toolDetailPreview(input.prompt) } : {}),
      });
      return agentId;
    },

    owner(nativeId: unknown): string | undefined {
      return typeof nativeId === "string" ? owners.get(nativeId) : undefined;
    },

    assistant(frame: any, agentId: string): void {
      const entries: SubagentEntry[] = [];
      for (const block of Array.isArray(frame.message?.content) ? frame.message.content : []) {
        if (block.type === "text" && typeof block.text === "string" && block.text.trim()) entries.push({ kind: "text", text: block.text });
        if (block.type !== "tool_use" || typeof block.id !== "string" || !block.id) continue;
        owners.set(block.id, agentId);
        entries.push({
          kind: "tool", itemId: block.id, name: typeof block.name === "string" ? block.name : "tool",
          ...(toolDetailPreview(block.input) !== undefined ? { input: toolDetailPreview(block.input) } : {}),
        });
      }
      const model = typeof frame.message?.model === "string" ? frame.message.model : undefined;
      const usage = usageOf(frame.message?.usage);
      if (entries.length || model || usage) emit({
        type: "subagent.updated", agentId,
        ...(model ? { model } : {}),
        ...(entries.length ? { entries } : {}),
        ...(usage ? { usage } : {}),
      });
      if (frame.is_api_error_message === true || typeof frame.error === "string") {
        running.delete(agentId);
        emit({ type: "subagent.completed", agentId, status: "failed", output: toolDetailPreview(frame.message?.content) });
      }
    },

    toolResult(agentId: string, block: ToolResult): void {
      const output = toolDetailPreview(block.content);
      if (block.tool_use_id === agentId) {
        running.delete(agentId);
        emit({ type: "subagent.completed", agentId, status: block.is_error ? "failed" : "done", ...(output !== undefined ? { output } : {}) });
        return;
      }
      const entry: SubagentEntry = {
        kind: "tool", itemId: String(block.tool_use_id), ok: !block.is_error,
        ...(output !== undefined ? { output } : {}),
      };
      emit({ type: "subagent.updated", agentId, entries: [entry] });
    },

    heartbeat,

    settle(): void {
      for (const agentId of running) emit({ type: "subagent.completed", agentId, status: "failed" });
      running.clear();
      owners.clear();
    },
  };
}

export function claudeSubagentFrame(subagents: ReturnType<typeof createClaudeSubagents>, frame: any): boolean {
  if (frame.type === "user" || !frame.parent_tool_use_id) return false;
  const agentId = subagents.owner(frame.parent_tool_use_id);
  if (frame.type === "tool_progress" && !agentId) return false;
  if (!agentId) return true;
  if (frame.type === "assistant") subagents.assistant(frame, agentId);
  else subagents.heartbeat(agentId);
  return true;
}

export function handleClaudeUserFrame(input: {
  frame: any;
  pendingSteers?: Set<string>;
  subagents: ReturnType<typeof createClaudeSubagents>;
  ownScreenToolIds: Set<string>;
  emit: (event: any) => void;
}): void {
  const { frame, pendingSteers, subagents, ownScreenToolIds, emit } = input;
  // --replay-user-messages: a model call took this stdin message in.
  if (frame.isReplay === true) {
    if (typeof frame.uuid === "string") pendingSteers?.delete(frame.uuid);
    return;
  }
  for (const block of Array.isArray(frame.message?.content) ? frame.message.content : []) {
    if (block.type !== "tool_result") continue;
    const agentId = subagents.owner(block.tool_use_id) ?? subagents.owner(frame.parent_tool_use_id);
    if (agentId) subagents.toolResult(agentId, block);
    if (frame.parent_tool_use_id || (agentId && block.tool_use_id !== agentId)) continue;
    emit({ type: "item.completed", itemType: "tool", itemId: block.tool_use_id, ok: !block.is_error, output: toolDetailPreview(block.content) });
    for (const img of ownScreenToolIds.delete(block.tool_use_id) ? [] : extractMcpImages(block.content)) {
      emit({ type: "item.completed", itemType: "assistant_image", data: img.data, fromTool: true });
    }
  }
}
