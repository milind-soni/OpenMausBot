import { basename } from "node:path";

import { redactSecretsInText } from "../../../shared/redact.ts";
import { commandSummary, toolDetailPreview } from "../../tool-summary.ts";
import { parseTimestampMs, type JsonRow } from "../io.ts";
import type { AgentSessionMessage, AgentSessionTool } from "../types.ts";

export const TOOL_ITEM_TYPES = new Set([
  "commandExecution", "fileChange", "mcpToolCall", "webSearch", "imageView", "collabAgentToolCall",
]);
const RESPONSE_CALL_TYPES = new Set(["function_call", "local_shell_call", "custom_tool_call"]);
const RESPONSE_OUTPUT_TYPES = new Set(["function_call_output", "custom_tool_call_output"]);

const ITEM_TYPE_ALIASES: Record<string, string> = {
  UserMessage: "userMessage", user_message: "userMessage",
  AgentMessage: "agentMessage", agent_message: "agentMessage",
  CommandExecution: "commandExecution", command_execution: "commandExecution",
  FileChange: "fileChange", file_change: "fileChange",
  McpToolCall: "mcpToolCall", mcp_tool_call: "mcpToolCall",
  WebSearch: "webSearch", web_search: "webSearch",
  ImageView: "imageView", image_view: "imageView",
  CollabAgentToolCall: "collabAgentToolCall", collab_agent_tool_call: "collabAgentToolCall",
  ContextCompaction: "contextCompaction", context_compaction: "contextCompaction",
};

export const normalizeItemType = (raw: string): string => ITEM_TYPE_ALIASES[raw] ?? raw;

export const payloadOf = (row: JsonRow): JsonRow | undefined => {
  const payload = row.payload;
  return payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as JsonRow) : undefined;
};

export const stringField = (row: JsonRow | undefined, key: string): string =>
  row && typeof row[key] === "string" && (row[key] as string).trim() ? (row[key] as string).trim() : "";

export const timestampOf = (row: JsonRow): number => parseTimestampMs(row.timestamp) ?? 0;

export function contentText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.flatMap((part) => {
    if (!part || typeof part !== "object" || Array.isArray(part)) return [];
    const block = part as { type?: unknown; text?: unknown };
    return (block.type === "text" || block.type === "input_text" || block.type === "output_text" || block.type === "Text")
      && typeof block.text === "string" ? [block.text] : [];
  }).join("\n").trim();
}

export function responseCallOf(row: JsonRow): { callId: string; name: string; input: unknown; at: number } | null {
  const payload = payloadOf(row);
  if (row.type !== "response_item" || !payload || !RESPONSE_CALL_TYPES.has(String(payload.type))) return null;
  const callId = stringField(payload, "call_id") || stringField(payload, "id");
  if (!callId) return null;
  let input: unknown = payload.arguments ?? payload.input ?? payload.action;
  if (typeof input === "string") {
    try { input = JSON.parse(input); } catch { /* raw string remains usable as a preview */ }
  }
  const name = stringField(payload, "name") || (payload.type === "local_shell_call" ? "shell" : "tool");
  return { callId, name, input, at: timestampOf(row) };
}

export function responseOutputOf(row: JsonRow): { callId: string; output: unknown; ok: boolean } | null {
  const payload = payloadOf(row);
  if (row.type !== "response_item" || !payload || !RESPONSE_OUTPUT_TYPES.has(String(payload.type))) return null;
  const callId = stringField(payload, "call_id");
  if (!callId) return null;
  const output = payload.output;
  const record = output && typeof output === "object" && !Array.isArray(output) ? (output as JsonRow) : undefined;
  const ok = record?.success !== false && record?.is_error !== true;
  return { callId, output: record?.content ?? record?.output ?? output, ok };
}

const outputText = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const fromBlocks = contentText(value);
    if (fromBlocks) return fromBlocks;
    return value.filter((item): item is string => typeof item === "string").join("\n").trim();
  }
  if (value === undefined || value === null) return "";
  try { return JSON.stringify(value); } catch { return String(value); }
};

export function summaryText(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const fields = value as JsonRow;
  if (typeof fields.command === "string") return fields.command.replace(/\s+/g, " ").trim();
  if (Array.isArray(fields.command)) {
    const joined = fields.command.filter((part): part is string => typeof part === "string").join(" ").trim();
    if (joined) return joined;
  }
  if (typeof fields.cmd === "string") return fields.cmd.replace(/\s+/g, " ").trim();
  if (typeof fields.query === "string") return fields.query;
  return undefined;
}

function fileChangePaths(changes: unknown): string[] {
  if (Array.isArray(changes)) {
    return changes.flatMap((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const path = stringField(entry as JsonRow, "path");
      return path ? [path] : [];
    });
  }
  if (changes && typeof changes === "object") return Object.keys(changes as JsonRow);
  return [];
}

export function toolActivity(
  item: JsonRow,
  call: { name: string; input: unknown } | undefined,
  output: { output: unknown; ok: boolean } | undefined,
  at: number,
): AgentSessionMessage {
  const type = normalizeItemType(stringField(item, "type"));
  let name = call?.name || type || "tool";
  let input = call?.input;
  let summary: string | undefined;
  let result: string | undefined;
  let ok: boolean | undefined;
  if (type === "commandExecution") {
    const command = Array.isArray(item.command) ? item.command.filter((part): part is string => typeof part === "string") : [];
    const cmd = typeof item.command === "string" ? item.command : command.at(-1) ?? "";
    name = call?.name ?? "exec_command";
    input = call?.input ?? { command: cmd };
    summary = commandSummary({ command: cmd }) ?? commandSummary(input);
    result = outputText(item.aggregated_output ?? item.aggregatedOutput) || outputText(output?.output);
    const exitCode = typeof item.exit_code === "number" ? item.exit_code : typeof item.exitCode === "number" ? item.exitCode : undefined;
    ok = exitCode !== undefined ? exitCode === 0 : item.status === "completed";
  } else if (type === "mcpToolCall") {
    name = `${stringField(item, "server") || "mcp"}.${stringField(item, "tool") || "tool"}`;
    input = call?.input ?? item.arguments;
    summary = summaryText(input) ?? name;
    result = outputText((item.result as JsonRow | undefined)?.content) || outputText(output?.output);
    ok = item.status === "completed";
  } else if (type === "fileChange") {
    const paths = fileChangePaths(item.changes);
    name = call?.name ?? "apply_patch";
    input = call?.input ?? item.changes;
    summary = paths.length === 1 ? basename(paths[0]!) : paths.length > 1 ? `${paths.length} files` : "apply_patch";
    result = toolDetailPreview(item.changes);
    ok = item.status === undefined ? true : item.status !== "failed" && item.status !== "declined";
  } else if (type === "webSearch") {
    name = "web_search";
    input = call?.input ?? item.action;
    summary = stringField(item, "query") || call?.name || "web search";
    ok = true;
  } else if (type === "imageView") {
    name = "view_image";
    input = call?.input ?? { path: item.path };
    summary = typeof item.path === "string" ? basename(item.path) : "image";
    ok = true;
  } else if (type === "collabAgentToolCall") {
    name = "agent";
    input = call?.input ?? item;
    summary = stringField(item, "tool") || "agent";
    ok = item.status === "completed";
  } else {
    input = call?.input ?? item;
    summary = call?.name || type || "tool";
    result = outputText(output?.output) || undefined;
    ok = item.status === undefined ? (output?.ok ?? true) : item.status === "completed";
  }
  const inputPreview = toolDetailPreview(input);
  const tool: AgentSessionTool = {
    name,
    ...(inputPreview === undefined ? {} : { input: inputPreview }),
    ...(summary ? { summary: redactSecretsInText(summary).slice(0, 200) } : {}),
    ...(result !== undefined ? { output: toolDetailPreview(result) } : {}),
    ...(ok === undefined ? {} : { ok }),
  };
  return { role: "bot", kind: "activity", tool, at };
}
