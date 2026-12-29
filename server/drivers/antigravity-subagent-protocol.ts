// Antigravity ACP subagent and swarm protocol classification, launch decoding, and binding extraction.
//
// Adapted from pingdotgg/t3code@6764796ffcc, MIT License, Copyright (c) 2026
// T3 Tools Inc. (full text in third_party/t3-code/LICENSE); modified:
//   - apps/server/src/provider/acp/AntigravityProtocol.ts (forwarded child tool
//     session matching, subagent/swarm classification, and swarm tool titles);
//   - apps/server/src/provider/acp/AntigravityChildWork.ts (invoke_subagent and
//     swarm add launch argument expansion).
import { redactSecretsInText } from "../../shared/redact.ts";
import { antigravityChildToolSessionId as parseAntigravityChildToolSessionId } from "./antigravity-plan-updates.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LABELED_UUID_PATTERN = /(?:conversation[_ ]?id|session[_ ]?id|agent[_ ]?id)["']?\s*[:=]\s*["']?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

const MAX_SWARM_ADD_LAUNCHES = 64;
const MAX_TITLE_CHARS = 240;
const MAX_PROTOCOL_WALK_DEPTH = 32;

const ANTIGRAVITY_SUBAGENT_TITLES = new Set([
  "Running start_subagent", "Run start_subagent?", "Running invoke_subagent", "Run invoke_subagent?", "Run invoke_subagent",
]);

export type AntigravitySwarmToolName = "swarm" | "post_message" | "read_board" | "swarm_wait";

const ANTIGRAVITY_SWARM_TOOLS = new Set<AntigravitySwarmToolName>(["swarm", "post_message", "read_board", "swarm_wait"]);

const LEGACY_SWARM_TITLE_TO_TOOL = new Map<string, AntigravitySwarmToolName>(
  (["swarm", "post_message", "read_board", "swarm_wait"] as const).flatMap((tool) => [
    [`Running ${tool}`, tool],
    [`Run ${tool}?`, tool],
    [`Run ${tool}`, tool],
  ]),
);

export const FORWARDED_CHILD_UPDATES = new Set(["tool_call", "tool_call_update", "tool_call_content_chunk"]);

export interface AntigravityToolCallSnapshot {
  kind?: unknown;
  title?: unknown;
  status?: unknown;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
  locations?: unknown;
  _meta?: unknown;
}

export interface AntigravityChildLaunch {
  role: string;
  prompt: string;
  subagentType?: string;
  model?: string;
  handle?: string;
}

export interface AntigravityChildSessionBinding {
  conversationId: string;
  name?: string;
  model?: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function short(value: unknown, max = 200): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? redactSecretsInText(trimmed).slice(0, max) : undefined;
}

export function cleanHandle(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/^@/, "") : "";
}

function cleanChannel(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/^#/, "") : "";
}

function isSwarmToolName(value: unknown): value is AntigravitySwarmToolName {
  return typeof value === "string" && ANTIGRAVITY_SWARM_TOOLS.has(value as AntigravitySwarmToolName);
}

export function isAntigravityConversationId(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/**
 * `agy acp` forwards concurrent child subagent tool calls onto the root session with
 * `toolCallId = "<childConversationId>:<toolCallId>"` (or nested `<childUUID>:<grandchildUUID>:<callId>`).
 * Splits on the first `:` when the prefix is a conversation UUID distinct from `sessionId` and the suffix is non-empty.
 */
export function splitAntigravityChildToolCallId(
  toolCallId: string,
  sessionId: string | null | undefined,
): { childSessionId: string; childToolCallId: string } | undefined {
  const childSessionId = parseAntigravityChildToolSessionId(toolCallId, sessionId ?? undefined);
  if (!childSessionId) return undefined;
  return { childSessionId, childToolCallId: toolCallId.slice(childSessionId.length + 1) };
}

export function antigravityChildToolSessionId(
  toolCallId: string,
  sessionId: string | null | undefined,
): string | undefined {
  return parseAntigravityChildToolSessionId(toolCallId, sessionId ?? undefined);
}

export function isAntigravityForwardedChildToolUpdate(
  update: Record<string, unknown>,
  sessionId: string | null | undefined,
): boolean {
  if (typeof update.sessionUpdate !== "string" || !FORWARDED_CHILD_UPDATES.has(update.sessionUpdate)) return false;
  if (typeof update.toolCallId !== "string") return false;
  return antigravityChildToolSessionId(update.toolCallId, sessionId) !== undefined;
}

function readToolMeta(toolCall: AntigravityToolCallSnapshot, rawParams?: Record<string, unknown>): unknown {
  if (toolCall._meta !== undefined) return toolCall._meta;
  if (rawParams && isRecord(rawParams.update) && rawParams.update._meta !== undefined) return rawParams.update._meta;
  return rawParams?._meta;
}

export function identifyAntigravitySwarmToolCall(
  toolCall: AntigravityToolCallSnapshot,
  rawParams?: Record<string, unknown>,
): { tool: AntigravitySwarmToolName; action?: string; mcp: boolean } | undefined {
  const meta = readToolMeta(toolCall, rawParams);
  const mcp = isRecord(meta) && meta.is_mcp_tool_call === true;
  const antigravity = isRecord(meta) ? meta.antigravity : undefined;
  const swarmMeta = isRecord(antigravity) ? antigravity.swarm : undefined;
  const metaTool = isRecord(swarmMeta) ? swarmMeta.tool : undefined;
  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : undefined;
  const tool = isSwarmToolName(metaTool)
    ? metaTool
    : title !== undefined
      ? LEGACY_SWARM_TITLE_TO_TOOL.get(title)
      : undefined;
  if (tool === undefined) return undefined;
  const kind = toolCall.kind;
  if ((tool === "swarm" || tool === "post_message") && kind !== undefined && kind !== "other") return undefined;
  if (tool === "read_board" && kind !== undefined && kind !== "other" && kind !== "read") return undefined;
  if (tool === "swarm_wait" && kind !== undefined && kind !== "other" && kind !== "think") return undefined;
  const metaAction = isRecord(swarmMeta) && typeof swarmMeta.action === "string" ? swarmMeta.action.trim() : undefined;
  const inputAction = isRecord(toolCall.rawInput) && typeof toolCall.rawInput.action === "string"
    ? toolCall.rawInput.action.trim()
    : undefined;
  const action = metaAction || inputAction;
  return { tool, ...(action ? { action } : {}), mcp };
}

export function formatAntigravitySwarmToolPresentation(
  tool: AntigravitySwarmToolName,
  action: string | undefined,
  rawInput: unknown,
): { kind: "other" | "think"; title: string } {
  const input = isRecord(rawInput) ? rawInput : undefined;
  const bound = (kind: "other" | "think", title: string): { kind: "other" | "think"; title: string } => ({
    kind,
    title: redactSecretsInText(title).slice(0, MAX_TITLE_CHARS),
  });
  switch (tool) {
    case "swarm": {
      const name = cleanHandle(input?.name);
      switch (action?.toLowerCase()) {
        case "add": {
          const tasks = Array.isArray(input?.tasks) ? input.tasks.length : 0;
          const n = typeof input?.n === "number" && Number.isFinite(input.n) ? Math.trunc(input.n) : 0;
          const count = Math.min(Math.max(tasks, n), MAX_SWARM_ADD_LAUNCHES);
          if (count > 1 && name.length > 0) {
            return bound("other", `Add ${count} swarm workers (@${name}-1..${count})`);
          }
          if (count > 1) return bound("other", `Add ${count} swarm workers`);
          return bound("other", name.length > 0 ? `Add swarm worker @${name}` : "Add swarm worker");
        }
        case "kill":
          return bound("other", name.length > 0 ? `Stop swarm worker @${name}` : "Stop swarm worker");
        case "status":
          return bound("other", "Check swarm status");
        case "models":
          return bound("other", "List swarm models");
        case "model": {
          const model = typeof input?.model === "string" ? input.model.trim() : "";
          if (name.length > 0 && model.length > 0) return bound("other", `Switch @${name} model to ${model}`);
          if (name.length > 0) return bound("other", `Switch swarm model for @${name}`);
          if (model.length > 0) return bound("other", `Switch swarm model to ${model}`);
          return bound("other", "Switch swarm model");
        }
        case "title": {
          const title = typeof input?.title === "string" ? input.title.trim() : "";
          return bound("other", title.length > 0 ? `Set swarm title "${title}"` : "Set swarm title");
        }
        case "channel": {
          const op = typeof input?.op === "string" ? input.op.trim() : "";
          const channel = cleanChannel(input?.channel);
          if (op.length > 0 && channel.length > 0) return bound("other", `Swarm channel ${op} #${channel}`);
          return bound("other", op.length > 0 ? `Swarm channel ${op}` : "Manage swarm channels");
        }
        case "join": {
          const swarm = typeof input?.swarm === "string" ? input.swarm.trim() : "";
          return bound("other", swarm.length > 0 ? `Join swarm ${swarm}` : "Join swarm");
        }
        default:
          return bound("other", "Run swarm");
      }
    }
    case "post_message": {
      const channel = cleanChannel(input?.channel);
      return bound("other", channel.length > 0 && channel !== "main" ? `Post to #${channel}` : "Post to swarm board");
    }
    case "read_board": {
      if (input?.status === true) return bound("other", "Read swarm status");
      const channel = cleanChannel(input?.channel);
      return bound("other", channel.length > 0 && channel !== "main" && channel !== "*" ? `Read #${channel}` : "Read swarm board");
    }
    case "swarm_wait":
      return bound("think", "Wait for swarm board");
  }
}

export function classifyAntigravitySubagentToolCall(
  toolCall: AntigravityToolCallSnapshot,
  rawParams?: Record<string, unknown>,
): "subagent" | "mcp" | undefined {
  if (toolCall.kind !== undefined && toolCall.kind !== "other") return undefined;
  const swarm = identifyAntigravitySwarmToolCall(toolCall, rawParams);
  if (swarm !== undefined) {
    if (swarm.tool !== "swarm") return undefined;
    if (swarm.mcp) return "mcp";
    return swarm.action?.toLowerCase() === "add" ? "subagent" : undefined;
  }
  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : undefined;
  if (title === undefined || !ANTIGRAVITY_SUBAGENT_TITLES.has(title)) return undefined;
  const meta = readToolMeta(toolCall, rawParams);
  return isRecord(meta) && meta.is_mcp_tool_call === true ? "mcp" : "subagent";
}

function decodeSingleInvokeLaunch(value: unknown): AntigravityChildLaunch | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.Role !== "string" || typeof value.Prompt !== "string") return undefined;
  const subagentType = short(value.TypeName, 100);
  const model = short(value.Model ?? value.model, 100);
  return {
    role: value.Role,
    prompt: value.Prompt,
    ...(subagentType ? { subagentType } : {}),
    ...(model ? { model } : {}),
  };
}

function decodeSwarmAddLaunches(input: unknown, fallbackAction?: string): AntigravityChildLaunch[] | undefined {
  const record = isRecord(input) ? input : undefined;
  const action = (typeof record?.action === "string" ? record.action.trim() : undefined) || fallbackAction?.trim();
  if (!action || action.toLowerCase() !== "add") return undefined;
  const baseName = cleanHandle(record?.name);
  const brief = typeof record?.brief === "string" ? record.brief.trim() : "";
  const tasks = Array.isArray(record?.tasks)
    ? record.tasks.filter((task): task is string => typeof task === "string")
    : [];
  const requestedCount = typeof record?.n === "number" && Number.isFinite(record.n) ? Math.trunc(record.n) : 0;
  const count = Math.min(Math.max(tasks.length, requestedCount, 1), MAX_SWARM_ADD_LAUNCHES);
  const roleLabel = typeof record?.role === "string" ? record.role.trim() : "";
  const roleSuffix = roleLabel.length > 0 && roleLabel !== "worker" ? ` (${roleLabel})` : "";
  const model = short(record?.model, 100);

  if (count === 1) {
    const task = tasks[0]?.trim() ?? "";
    const prompt = brief.length > 0 && task.length > 0 ? `${brief}\n\n${task}` : brief || task;
    return [
      {
        role: baseName.length > 0 ? `@${baseName}${roleSuffix}` : `Swarm worker${roleSuffix}`,
        prompt,
        subagentType: "swarm",
        ...(model ? { model } : {}),
        ...(baseName ? { handle: baseName } : {}),
      },
    ];
  }

  return Array.from({ length: count }, (_, index) => {
    const task = tasks[index]?.trim() ?? "";
    const prompt = brief.length > 0 && task.length > 0 ? `${brief}\n\n${task}` : task || brief;
    const handle = baseName.length > 0 ? `${baseName}-${index + 1}` : undefined;
    const role = handle ? `@${handle}${roleSuffix}` : `Swarm worker ${index + 1}${roleSuffix}`;
    return {
      role,
      prompt,
      subagentType: "swarm",
      ...(model ? { model } : {}),
      ...(handle ? { handle } : {}),
    };
  });
}

export function antigravitySubagentLaunches(input: unknown, fallbackSwarmAction?: string): AntigravityChildLaunch[] | undefined {
  if (isRecord(input) && Array.isArray(input.Subagents) && input.Subagents.length > 0) {
    const batch: AntigravityChildLaunch[] = [];
    for (const entry of input.Subagents.slice(0, MAX_SWARM_ADD_LAUNCHES)) {
      const parsed = decodeSingleInvokeLaunch(entry);
      if (!parsed) return undefined;
      batch.push(parsed);
    }
    return batch;
  }
  const single = decodeSingleInvokeLaunch(input);
  if (single) return [single];
  return decodeSwarmAddLaunches(input, fallbackSwarmAction);
}

function bindingFromObject(value: Record<string, unknown>): AntigravityChildSessionBinding | undefined {
  const idCandidate =
    value.conversation_id ?? value.conversationId ?? value.session_id ?? value.sessionId ?? value.agent_id ?? value.agentId;
  if (typeof idCandidate !== "string") return undefined;
  const trimmed = idCandidate.trim();
  if (!isAntigravityConversationId(trimmed)) return undefined;
  const name = cleanHandle(value.name);
  const model = short(value.model, 100);
  return {
    conversationId: trimmed,
    ...(name ? { name } : {}),
    ...(model ? { model } : {}),
  };
}

function collectTextParts(value: unknown, out: string[], depth = 0): boolean {
  if (depth > MAX_PROTOCOL_WALK_DEPTH) return true;
  if (typeof value === "string") {
    if (value.trim()) out.push(value);
    return false;
  }
  if (Array.isArray(value)) {
    let truncated = false;
    for (const item of value) {
      if (collectTextParts(item, out, depth + 1)) truncated = true;
    }
    return truncated;
  }
  if (!isRecord(value)) return false;
  if (typeof value.text === "string" && value.text) out.push(value.text);
  if (typeof value.delta === "string" && value.delta) out.push(value.delta);
  if (value.content !== undefined) return collectTextParts(value.content, out, depth + 1);
  return false;
}

export function extractAntigravityChildSessionBindings(
  rawOutput: unknown,
  content?: unknown,
): AntigravityChildSessionBinding[] {
  const found: AntigravityChildSessionBinding[] = [];
  const seen = new Set<string>();
  const add = (binding: AntigravityChildSessionBinding | undefined) => {
    if (!binding) return;
    const key = binding.conversationId.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push(binding);
  };

  const inspect = (value: unknown, depth = 0): void => {
    if (depth > MAX_PROTOCOL_WALK_DEPTH) return;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (isAntigravityConversationId(trimmed)) {
        add({ conversationId: trimmed });
        return;
      }
      if (depth < MAX_PROTOCOL_WALK_DEPTH && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
        try {
          inspect(JSON.parse(trimmed), depth + 1);
          return;
        } catch {}
      }
      for (const match of trimmed.matchAll(LABELED_UUID_PATTERN)) {
        if (match[1]) add({ conversationId: match[1] });
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) inspect(item, depth + 1);
      return;
    }
    if (!isRecord(value)) return;
    add(bindingFromObject(value));
    for (const listKey of ["workers", "subagents", "agents"] as const) {
      if (Array.isArray(value[listKey])) {
        for (const item of value[listKey]) inspect(item, depth + 1);
      }
    }
    for (const idListKey of ["conversation_ids", "conversationIds"] as const) {
      if (Array.isArray(value[idListKey])) {
        for (const id of value[idListKey]) {
          if (typeof id === "string" && isAntigravityConversationId(id.trim())) {
            add({ conversationId: id.trim() });
          }
        }
      }
    }
  };

  inspect(rawOutput);
  if (content !== undefined) {
    const texts: string[] = [];
    collectTextParts(content, texts);
    for (const text of texts) inspect(text);
  }
  return found;
}

export function extractOutputModel(rawOutput: unknown): string | undefined {
  if (isRecord(rawOutput)) return short(rawOutput.model, 100);
  if (typeof rawOutput === "string" && rawOutput.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawOutput);
      if (isRecord(parsed)) return short(parsed.model, 100);
    } catch {}
  }
  return undefined;
}

export interface ExtractedChunkText {
  text: string;
  truncated: boolean;
}

export function extractChunkText(update: Record<string, unknown>): ExtractedChunkText {
  const parts: string[] = [];
  if (typeof update.delta === "string") parts.push(update.delta);
  if (typeof update.text === "string") parts.push(update.text);
  const truncated = update.content !== undefined ? collectTextParts(update.content, parts) : false;
  return { text: truncated ? "" : parts.join(""), truncated };
}

export function isSwarmFallbackTitle(title: unknown, tool: AntigravitySwarmToolName): boolean {
  if (typeof title !== "string" || !title.trim()) return true;
  const trimmed = title.trim();
  return LEGACY_SWARM_TITLE_TO_TOOL.has(trimmed) || trimmed === tool;
}

export function mergeToolMeta(prev: unknown, next: unknown): unknown {
  if (next === undefined) return prev;
  if (isRecord(prev) && isRecord(next)) {
    return {
      ...prev,
      ...next,
      ...(isRecord(prev.antigravity) && isRecord(next.antigravity)
        ? { antigravity: { ...prev.antigravity, ...next.antigravity } }
        : {}),
    };
  }
  return next;
}
