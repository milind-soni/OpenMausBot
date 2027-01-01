// What a Grok Build run reports, as the ACP `session/update`s OpenMausBot's ACP runtime reads.
import type { InteractionUpdate, NestedTaskUpdate, SDKMessage, TokenUsage, ToolCall } from "@cursor/sdk";

export type AcpUpdate = Record<string, unknown> & { sessionUpdate: string };

export type GrokBuildSubagentUpdate =
  | { kind: "text"; text: string }
  | { kind: "tool_started"; callId: string; title: string; rawInput: unknown }
  | { kind: "tool_completed"; callId: string; title: string; ok: boolean; rawOutput: unknown }
  | { kind: "heartbeat" };

type ToolKind = "read" | "edit" | "delete" | "search" | "execute" | "think" | "fetch" | "other";

const KIND: Partial<Record<ToolCall["type"], ToolKind>> = {
  shell: "execute",
  read: "read",
  ls: "read",
  readLints: "read",
  write: "edit",
  edit: "edit",
  delete: "delete",
  grep: "search",
  glob: "search",
  semSearch: "search",
  task: "think",
};

export function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

export function taskSubagentLabel(value: unknown): string | undefined {
  const type = record(value);
  const kind = text(type?.kind)?.trim();
  return text(type?.name)?.trim() || (kind && kind !== "unspecified" ? kind : undefined);
}

function toolTitle(call: ToolCall): string {
  const args = record(call.args) ?? {};
  switch (call.type) {
    case "shell": return text(args.command) ?? "shell";
    case "task": return text(args.description) ?? taskSubagentLabel(args.subagentType) ?? "task";
    case "mcp": return [text(args.providerIdentifier), text(args.toolName)].filter(Boolean).join(".") || "mcp";
    case "read": case "write": case "edit": case "delete": case "ls": return `${call.type} ${text(args.path) ?? ""}`.trim();
    case "grep": case "glob": return `${call.type} ${text(args.pattern) ?? text(args.globPattern) ?? ""}`.trim();
    default: return call.type;
  }
}

function toolLocations(call: ToolCall): Array<{ path: string }> | undefined {
  const path = text(record(call.args)?.path);
  return path ? [{ path }] : undefined;
}

/** The MCP result as ACP content blocks, so OpenMausBot sees the images its own tools return. */
function mcpContent(result: unknown): unknown[] | undefined {
  const items = record(record(result)?.value)?.content;
  if (!Array.isArray(items)) return undefined;
  const blocks: unknown[] = [];
  for (const item of items) {
    const entry = record(item);
    const textItem = record(entry?.text);
    const image = record(entry?.image);
    if (typeof textItem?.text === "string") blocks.push({ type: "content", content: { type: "text", text: textItem.text } });
    else if (typeof image?.data === "string") blocks.push({ type: "content", content: { type: "image", data: image.data, mimeType: text(image.mimeType) ?? "image/png" } });
  }
  return blocks.length ? blocks : undefined;
}

function rawInput(call: ToolCall): unknown {
  if (call.type === "shell") return { command: (call.args as { command: string }).command, ...(call.args.workingDirectory ? { cwd: call.args.workingDirectory } : {}) };
  if (call.type === "write") return { path: call.args.path, ...(typeof call.args.fileText === "string" ? { bytes: Buffer.byteLength(call.args.fileText) } : {}) };
  if (call.type === "edit") return { path: call.args.path };
  return call.args;
}

function toolPreview(call: ToolCall) {
  if (call.type !== "write" && call.type !== "edit") return {};
  const args = record(call.args);
  const path = text(args?.path);
  if (!args || !path) return {};
  const oldText = call.type === "write" ? null : args.oldText;
  const newText = call.type === "write" ? args.fileText : args.newText;
  if (typeof newText !== "string" || (call.type === "edit" && typeof oldText !== "string")) return {};
  return { content: [{ type: "diff", path, oldText, newText }] };
}

function failed(call: ToolCall): boolean {
  return record(call.result)?.status === "error";
}

/** The ACP plan entries of an `updateTodos` call. */
export function planEntries(call: ToolCall): Array<{ content: string; status: "pending" | "in_progress" | "completed"; priority: "medium" }> | null {
  if (call.type !== "updateTodos") return null;
  const todos = (call.args as { todos?: unknown }).todos;
  if (!Array.isArray(todos)) return null;
  return todos.flatMap((todo) => {
    const item = record(todo);
    const content = text(item?.content);
    if (!content || item?.status === "cancelled") return [];
    const status = item?.status === "completed" ? "completed" : item?.status === "inProgress" ? "in_progress" : "pending";
    return [{ content, status, priority: "medium" as const }];
  });
}

function toolIdentity(callId: string, call: ToolCall) {
  return {
    toolCallId: callId,
    title: toolTitle(call),
    ...(call.type === "task" ? { _meta: { grokBuild: { toolType: "task" } } } : {}),
  };
}

export function toolStarted(callId: string, call: ToolCall, truncated = false): AcpUpdate[] {
  const toolSummary = text(record(call.args)?.toolSummary);
  return [{
    sessionUpdate: "tool_call",
    ...toolIdentity(callId, call),
    kind: KIND[call.type] ?? "other",
    status: "in_progress",
    rawInput: rawInput(call),
    ...(toolSummary ? { toolSummary } : {}),
    ...(!truncated ? toolPreview(call) : {}),
    ...(toolLocations(call) ? { locations: toolLocations(call) } : {}),
  }];
}

export function toolCompleted(callId: string, call: ToolCall): AcpUpdate[] {
  const updates: AcpUpdate[] = [{
    sessionUpdate: "tool_call_update",
    ...toolIdentity(callId, call),
    status: failed(call) ? "failed" : "completed",
    rawOutput: call.result ?? null,
    ...(call.type === "mcp" && mcpContent(call.result) ? { content: mcpContent(call.result) } : {}),
  }];
  const entries = planEntries(call);
  if (entries) updates.push({ sessionUpdate: "plan", entries });
  if (call.type === "createPlan" && text(call.args.plan)) {
    updates.push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${call.args.plan}\n\n` } });
  }
  if (call.type === "generateImage") {
    const data = text(record(record(call.result)?.value)?.imageData);
    if (data) updates.push({ sessionUpdate: "agent_message_chunk", content: { type: "image", data, mimeType: "image/png" } });
  }
  return updates;
}

/** What the model's window held on its last call: its whole prompt, cache reads and writes included. */
export function contextUsed(usage: Pick<TokenUsage, "inputTokens" | "cacheReadTokens" | "cacheWriteTokens">): number {
  return usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}

function nestedTaskUpdate(delta: NestedTaskUpdate): GrokBuildSubagentUpdate | undefined {
  switch (delta.type) {
    case "text-delta":
      return delta.text ? { kind: "text", text: delta.text } : undefined;
    case "thinking-delta":
      return { kind: "heartbeat" };
    case "tool-call-started":
      return { kind: "tool_started", callId: delta.callId, title: toolTitle(delta.toolCall), rawInput: rawInput(delta.toolCall) };
    case "tool-call-completed":
      return { kind: "tool_completed", callId: delta.callId, title: toolTitle(delta.toolCall), ok: !failed(delta.toolCall), rawOutput: delta.toolCall.result ?? null };
    default:
      return undefined;
  }
}

function summaryUpdate(summary: "running" | "completed" | "error", fallback?: boolean): AcpUpdate {
  return { sessionUpdate: "session_info_update", _meta: { grokBuild: { summary, ...(fallback ? { fallback } : {}) } } };
}

/** One streamed interaction update as the ACP updates it means; most bookkeeping updates mean none. */
export function interactionUpdates(update: InteractionUpdate): AcpUpdate[] {
  switch (update.type) {
    case "text-delta":
      return update.text ? [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: update.text } }] : [];
    case "thinking-delta":
      return update.text ? [{ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: update.text } }] : [];
    case "summary-started":
      return [summaryUpdate("running")];
    case "summary-completed":
      return [summaryUpdate(update.failed ? "error" : "completed", update.fallback)];
    case "partial-tool-call": {
      const call = update.toolCall;
      if (!text(update.callId) || !text(call?.type) || !record(call.args)) return [];
      const toolSummary = text(record(call.args)?.toolSummary);
      return [{
        sessionUpdate: "tool_call_update",
        toolCallId: update.callId,
        kind: KIND[call.type] ?? "other",
        title: toolTitle(call),
        ...(toolSummary ? { toolSummary } : {}),
        locations: toolLocations(call),
        ...toolPreview(call),
      }];
    }
    case "tool-call-started":
      return toolStarted(update.callId, update.toolCall);
    case "tool-call-completed":
      return toolCompleted(update.callId, update.toolCall);
    case "tool-call-delta": {
      const subagentUpdate = nestedTaskUpdate(update.taskUpdate);
      return subagentUpdate ? [{
        sessionUpdate: "tool_call_update", toolCallId: update.callId,
        _meta: { grokBuild: { subagentUpdate } },
      }] : [];
    }
    case "shell-tool-call-delta":
      return update.content ? [{ sessionUpdate: "tool_call_update", toolCallId: update.callId, status: "in_progress", content: [{ type: "content", content: { type: "text", text: update.content } }] }] : [];
    case "model-call-completed":
      return [{ sessionUpdate: "usage_update", used: contextUsed(update.usage) }];
    default:
      return [];
  }
}

/** A run's stream messages as ACP updates: used for a run the SDK started on its own (a queued follow-up). */
export function streamMessageUpdates(message: SDKMessage): AcpUpdate[] {
  switch (message.type) {
    case "summary":
      return [summaryUpdate(message.status, message.fallback)];
    case "assistant":
      return message.message.content.flatMap((block) => block.type === "text" && block.text
        ? [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: block.text } }] : []);
    case "thinking":
      return message.text ? [{ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: message.text } }] : [];
    case "tool_call": {
      const call = { type: message.name, args: message.args ?? {}, ...(message.result !== undefined ? { result: message.result } : {}) } as ToolCall;
      if (message.status === "running") return toolStarted(message.call_id, call, message.truncated?.args);
      const updates = toolCompleted(message.call_id, call);
      if (message.status === "error") updates[0] = { ...updates[0]!, status: "failed" };
      return updates;
    }
    default:
      return [];
  }
}

/** A finished run's token totals as an ACP prompt reply reports them. */
export function promptUsage(usage: TokenUsage | undefined): Record<string, number> | undefined {
  if (!usage) return undefined;
  return {
    inputTokens: usage.inputTokens + usage.cacheWriteTokens,
    outputTokens: usage.outputTokens,
    ...(usage.cacheReadTokens > 0 ? { cachedReadTokens: usage.cacheReadTokens } : {}),
    totalTokens: usage.inputTokens + usage.cacheWriteTokens + usage.outputTokens + usage.cacheReadTokens,
  };
}
