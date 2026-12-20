// Antigravity ACP live subagent and swarm launch projection.
//
// Adapted from pingdotgg/t3code@6764796ffcc, MIT License, Copyright (c) 2026
// T3 Tools Inc. (full text in third_party/t3-code/LICENSE); modified:
//   - apps/server/src/provider/acp/AntigravityProtocol.ts (forwarded child tool
//     session matching, subagent/swarm classification, and swarm tool titles);
//   - apps/server/src/provider/acp/AntigravityChildWork.ts (invoke_subagent and
//     swarm add launch argument expansion);
//   - apps/server/src/orchestration-v2/Adapters/AntigravityAdapter.ts (subagent
//     launch status and failure output mapping).
import type { SubagentEntry } from "../../shared/subagents.ts";
import { HELD_SECRET_MASK, redactSecretsInPrefix, redactSecretsInText } from "../../shared/redact.ts";
import { toolDetailPreview } from "../tool-summary.ts";
import { acpToolDetailFields } from "./acp/tool-items.ts";
import type { AcpTurnObserver, AcpTurnObserverEvent, AcpTurnObserverFactory } from "./acp/turn-observer.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LABELED_UUID_PATTERN = /(?:conversation[_ ]?id|session[_ ]?id|agent[_ ]?id)["']?\s*[:=]\s*["']?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

const MAX_SWARM_ADD_LAUNCHES = 64;
const MAX_LIVE_TEXT = 4_000;
const RAW_LIVE_OVERLAP = 512;
const RAW_ACTIVE_SECRET_KEEP = 256;
const OPEN_PEM_TAIL_KEEP = 64;
const OPEN_PEM_COMPACT_THRESHOLD = 256;
const MAX_TITLE_CHARS = 240;
const MAX_TRACKED_CALLS = 256;
const MAX_PENDING_CHILD_SESSIONS = 32;
const MAX_PENDING_UPDATES_PER_CHILD = 64;

const PEM_BEGIN_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z ]*PRIVATE KEY-----/g;
const REDACTED_MARKER_RE = /«redacted \d+ chars»/g;
const TRAILING_REDACTED_MARKER_RE = /«redacted (\d+) chars»$/;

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

const FORWARDED_CHILD_UPDATES = new Set(["tool_call", "tool_call_update", "tool_call_content_chunk"]);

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function short(value: unknown, max = 200): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? redactSecretsInText(trimmed).slice(0, max) : undefined;
}

function cleanHandle(value: unknown): string {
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
  const separator = toolCallId.indexOf(":");
  if (separator <= 0) return undefined;
  const suffix = toolCallId.slice(separator + 1);
  if (suffix.trim().length === 0) return undefined;
  const prefix = toolCallId.slice(0, separator);
  if (!isAntigravityConversationId(prefix)) return undefined;
  if (sessionId && prefix.toLowerCase() === sessionId.trim().toLowerCase()) return undefined;
  return { childSessionId: prefix, childToolCallId: suffix };
}

export function antigravityChildToolSessionId(
  toolCallId: string,
  sessionId: string | null | undefined,
): string | undefined {
  return splitAntigravityChildToolCallId(toolCallId, sessionId)?.childSessionId;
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

function collectTextParts(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    if (value.trim()) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectTextParts(item, out);
    return;
  }
  if (!isRecord(value)) return;
  if (typeof value.text === "string" && value.text) out.push(value.text);
  if (typeof value.delta === "string" && value.delta) out.push(value.delta);
  if (value.content !== undefined) collectTextParts(value.content, out);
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

  const inspect = (value: unknown): void => {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (isAntigravityConversationId(trimmed)) {
        add({ conversationId: trimmed });
        return;
      }
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
          inspect(JSON.parse(trimmed));
          return;
        } catch {}
      }
      for (const match of trimmed.matchAll(LABELED_UUID_PATTERN)) {
        if (match[1]) add({ conversationId: match[1] });
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) inspect(item);
      return;
    }
    if (!isRecord(value)) return;
    add(bindingFromObject(value));
    for (const listKey of ["workers", "subagents", "agents"] as const) {
      if (Array.isArray(value[listKey])) {
        for (const item of value[listKey]) inspect(item);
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

function extractOutputModel(rawOutput: unknown): string | undefined {
  if (isRecord(rawOutput)) return short(rawOutput.model, 100);
  if (typeof rawOutput === "string" && rawOutput.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawOutput);
      if (isRecord(parsed)) return short(parsed.model, 100);
    } catch {}
  }
  return undefined;
}

function extractChunkText(update: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof update.delta === "string") parts.push(update.delta);
  if (typeof update.text === "string") parts.push(update.text);
  if (update.content !== undefined) collectTextParts(update.content, parts);
  return parts.join("");
}

function isSwarmFallbackTitle(title: unknown, tool: AntigravitySwarmToolName): boolean {
  if (typeof title !== "string" || !title.trim()) return true;
  const trimmed = title.trim();
  return LEGACY_SWARM_TITLE_TO_TOOL.has(trimmed) || trimmed === tool;
}

function mergeToolMeta(prev: unknown, next: unknown): unknown {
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

function findOpenPemBlock(text: string): { start: number; header: string } | undefined {
  for (PEM_BEGIN_RE.lastIndex = 0; ;) {
    const begin = PEM_BEGIN_RE.exec(text);
    if (!begin) return undefined;
    PEM_END_RE.lastIndex = PEM_BEGIN_RE.lastIndex;
    const end = PEM_END_RE.exec(text);
    if (!end) return { start: begin.index, header: begin[0] };
    PEM_BEGIN_RE.lastIndex = PEM_END_RE.lastIndex;
  }
}

function findLastRedactionEnd(text: string): number {
  let end = -1;
  REDACTED_MARKER_RE.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = REDACTED_MARKER_RE.exec(text)); ) {
    end = m.index + m[0].length;
  }
  const heldAt = text.lastIndexOf(HELD_SECRET_MASK);
  if (heldAt >= 0) end = Math.max(end, heldAt + HELD_SECRET_MASK.length);
  return end;
}

function sliceRedactedLead(prefix: string, maxChars: number): { commit: string; lead: string } {
  if (prefix.length <= maxChars) return { commit: "", lead: prefix };
  let cut = prefix.length - maxChars;
  const nextClose = prefix.indexOf("»", cut);
  const nextOpen = prefix.indexOf("«", cut);
  if (nextClose >= 0 && (nextOpen < 0 || nextClose < nextOpen)) {
    cut = nextClose + 1;
  }
  return { commit: prefix.slice(0, cut), lead: prefix.slice(cut) };
}

interface MergedParentCall extends AntigravityToolCallSnapshot {
  toolCallId: string;
  swarmAction?: string;
  swarmFormatted?: boolean;
  formattedPresentation?: { kind: "other" | "think"; title: string };
}

interface TrackedAgent {
  agentId: string;
  parentItemId: string;
  handle?: string;
  model?: string;
  childSessionId?: string;
  childSessionExplicit?: boolean;
  launchStatus: "pending" | "in_progress" | "completed" | "failed";
  settled: boolean;
  liveText: string;
  redactedLivePrefix: string;
  rawLiveText: string;
  toolNames: Map<string, string>;
}

interface LaunchGroup {
  parentItemId: string;
  kind: "subagent" | "swarm";
  agents: TrackedAgent[];
}

export function createAntigravitySubagentTracker(
  emit: (event: AcpTurnObserverEvent) => void,
  currentSessionId?: () => string | null,
): AcpTurnObserver {
  const calls = new Map<string, MergedParentCall>();
  const launches = new Map<string, LaunchGroup>();
  const agentByChildSession = new Map<string, TrackedAgent>();
  const agentByHandle = new Map<string, TrackedAgent>();
  const pendingForwarded = new Map<string, Array<{ childToolCallId: string; update: Record<string, any> }>>();
  const activeOrder: TrackedAgent[] = [];

  const enqueuePendingForwarded = (childKey: string, childToolCallId: string, update: Record<string, any>): void => {
    let queue = pendingForwarded.get(childKey);
    if (!queue) {
      if (pendingForwarded.size >= MAX_PENDING_CHILD_SESSIONS) return;
      queue = [];
      pendingForwarded.set(childKey, queue);
    }
    if (queue.length >= MAX_PENDING_UPDATES_PER_CHILD) return;
    queue.push({ childToolCallId, update });
  };

  const bindChildSession = (childSessionId: string, agent: TrackedAgent, explicit = false): void => {
    const key = childSessionId.toLowerCase();
    const prevOwner = agentByChildSession.get(key);
    if (prevOwner === agent) {
      if (explicit) agent.childSessionExplicit = true;
      return;
    }
    if (prevOwner && prevOwner !== agent) {
      prevOwner.childSessionId = undefined;
      prevOwner.childSessionExplicit = false;
    }
    if (agent.childSessionId) {
      const staleKey = agent.childSessionId.toLowerCase();
      if (staleKey !== key && agentByChildSession.get(staleKey) === agent) {
        agentByChildSession.delete(staleKey);
      }
    }
    agent.childSessionId = childSessionId;
    agent.childSessionExplicit = explicit;
    agentByChildSession.set(key, agent);
    const queued = pendingForwarded.get(key);
    if (queued) {
      pendingForwarded.delete(key);
      for (const item of queued) applyForwardedUpdate(agent, item.childToolCallId, item.update);
    }
  };

  // Security invariant: redact combined raw chunks before slicing and never retain a decapitated
  // raw secret prefix across compaction boundaries.
  const appendLiveText = (agent: TrackedAgent, chunk: string): string => {
    const combinedRaw = agent.rawLiveText + chunk;
    const redactedTail = redactSecretsInPrefix(combinedRaw);
    const next = (agent.redactedLivePrefix + redactedTail).slice(-MAX_LIVE_TEXT);
    const commitPrefix = (text: string): void => {
      if (text.length > 0) agent.redactedLivePrefix = (agent.redactedLivePrefix + text).slice(-MAX_LIVE_TEXT);
    };

    const openPem = findOpenPemBlock(combinedRaw);
    if (openPem) {
      if (openPem.start > 0) commitPrefix(redactSecretsInText(combinedRaw.slice(0, openPem.start)));
      const pemRest = combinedRaw.slice(openPem.start);
      agent.rawLiveText =
        pemRest.length <= OPEN_PEM_COMPACT_THRESHOLD ? pemRest : `${openPem.header}\n${pemRest.slice(-OPEN_PEM_TAIL_KEEP)}`;
    } else {
      const trailingMask = redactedTail !== combinedRaw ? TRAILING_REDACTED_MARKER_RE.exec(redactedTail) : null;
      if (trailingMask && !combinedRaw.endsWith(trailingMask[0])) {
        const secretStart = Math.max(0, combinedRaw.length - Number(trailingMask[1]));
        const { commit, lead } = sliceRedactedLead(redactedTail.slice(0, trailingMask.index), RAW_LIVE_OVERLAP);
        commitPrefix(commit);
        agent.rawLiveText = lead + combinedRaw.slice(secretStart, secretStart + RAW_ACTIVE_SECRET_KEEP);
      } else {
        const lastMaskEnd = redactedTail !== combinedRaw ? findLastRedactionEnd(redactedTail) : -1;
        if (lastMaskEnd > 0) {
          const afterMask = redactedTail.slice(lastMaskEnd);
          commitPrefix(
            afterMask.length > RAW_LIVE_OVERLAP
              ? redactedTail.slice(0, lastMaskEnd) + afterMask.slice(0, -RAW_LIVE_OVERLAP)
              : redactedTail.slice(0, lastMaskEnd),
          );
          agent.rawLiveText = afterMask.length > RAW_LIVE_OVERLAP ? afterMask.slice(-RAW_LIVE_OVERLAP) : afterMask;
        } else if (combinedRaw.length > RAW_LIVE_OVERLAP) {
          commitPrefix(combinedRaw.slice(0, -RAW_LIVE_OVERLAP));
          agent.rawLiveText = combinedRaw.slice(-RAW_LIVE_OVERLAP);
        } else {
          agent.rawLiveText = combinedRaw;
        }
      }
    }

    agent.liveText = next;
    return next;
  };

  const applyForwardedUpdate = (agent: TrackedAgent, childToolCallId: string, update: Record<string, any>): void => {
    if (agent.settled) return;
    if (update.sessionUpdate === "tool_call_content_chunk") {
      const chunk = extractChunkText(update);
      if (!chunk) return;
      const next = appendLiveText(agent, chunk);
      emit({ type: "subagent.updated", agentId: agent.agentId, liveText: next });
      return;
    }

    const isStart = update.sessionUpdate === "tool_call";
    const fields = acpToolDetailFields(update);
    const previousName = agent.toolNames.get(childToolCallId);
    const hasExplicitTitle = typeof update.title === "string" && update.title.trim().length > 0;
    const resolvedName =
      hasExplicitTitle || (fields.title && fields.title !== "tool")
        ? fields.title
        : previousName ?? (isStart ? "tool" : undefined);

    const output = toolDetailPreview(update.rawOutput) ?? toolDetailPreview(update.content);
    const status = update.status;
    const ok = status === "completed" ? true : status === "failed" ? false : undefined;
    if (ok !== undefined) agent.toolNames.delete(childToolCallId);
    else if (resolvedName) agent.toolNames.set(childToolCallId, resolvedName);

    const entry: Extract<SubagentEntry, { kind: "tool" }> = {
      kind: "tool",
      itemId: childToolCallId,
      ...(resolvedName !== undefined ? { name: resolvedName } : {}),
      ...(fields.input !== undefined ? { input: fields.input } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(ok !== undefined ? { ok } : {}),
    };

    const hasEntryDetail =
      isStart ||
      entry.name !== undefined ||
      entry.input !== undefined ||
      entry.output !== undefined ||
      entry.ok !== undefined;
    const clearLive =
      ok !== undefined &&
      (agent.liveText.length > 0 || agent.redactedLivePrefix.length > 0 || agent.rawLiveText.length > 0);
    if (clearLive) {
      agent.liveText = "";
      agent.redactedLivePrefix = "";
      agent.rawLiveText = "";
    }
    if (!hasEntryDetail && !clearLive) return;

    emit({
      type: "subagent.updated",
      agentId: agent.agentId,
      ...(hasEntryDetail ? { entries: [entry] } : {}),
      ...(clearLive ? { liveText: "" } : {}),
    });
  };

  const unmappedRunningAgents = (): TrackedAgent[] =>
    activeOrder.filter((agent) => !agent.settled && agent.childSessionId === undefined);

  const hasPendingUnmappedLaunch = (unmapped: readonly TrackedAgent[]): boolean =>
    unmapped.some((agent) => agent.launchStatus === "pending" || agent.launchStatus === "in_progress");

  const flushPendingToUnmapped = (onlyWhenAllLaunchesSettled: boolean): void => {
    if (pendingForwarded.size === 0) return;
    for (const childKey of pendingForwarded.keys()) {
      const unmapped = unmappedRunningAgents();
      if (unmapped.length === 0) break;
      if (onlyWhenAllLaunchesSettled && unmapped.length > 1 && hasPendingUnmappedLaunch(unmapped)) break;
      const target = onlyWhenAllLaunchesSettled
        ? unmapped.find((agent) => agent.launchStatus === "completed")
        : unmapped[0];
      if (!target) break;
      bindChildSession(childKey, target);
    }
  };

  const startLaunchGroup = (
    parentItemId: string,
    kind: "subagent" | "swarm",
    specs: readonly AntigravityChildLaunch[],
    status: TrackedAgent["launchStatus"],
  ): LaunchGroup => {
    const agents: TrackedAgent[] = specs.map((spec, index) => {
      const agentId = specs.length === 1 ? parentItemId : `${parentItemId}#${index + 1}`;
      const description = short(spec.role) ?? spec.subagentType ?? (kind === "swarm" ? "Swarm worker" : "Subagent");
      const prompt = spec.prompt.trim() ? toolDetailPreview(spec.prompt) : undefined;
      const tracked: TrackedAgent = {
        agentId,
        parentItemId,
        ...(spec.handle ? { handle: spec.handle } : {}),
        ...(spec.model ? { model: spec.model } : {}),
        launchStatus: status,
        settled: false,
        liveText: "",
        redactedLivePrefix: "",
        rawLiveText: "",
        toolNames: new Map(),
      };
      activeOrder.push(tracked);
      if (spec.handle) agentByHandle.set(spec.handle.toLowerCase(), tracked);
      emit({
        type: "subagent.started",
        agentId,
        parentItemId,
        description,
        ...(spec.subagentType ? { subagentType: spec.subagentType } : {}),
        ...(spec.model ? { model: spec.model } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
      });
      return tracked;
    });
    const group: LaunchGroup = { parentItemId, kind, agents };
    launches.set(parentItemId, group);
    return group;
  };

  const finishAgent = (agent: TrackedAgent, status: "done" | "failed", output?: string): void => {
    if (agent.settled) return;
    agent.settled = true;
    agent.liveText = "";
    agent.redactedLivePrefix = "";
    agent.rawLiveText = "";
    agent.toolNames.clear();
    emit({
      type: "subagent.completed",
      agentId: agent.agentId,
      status,
      ...(output !== undefined ? { output } : {}),
    });
  };

  const bindLaunchOutput = (group: LaunchGroup, merged: MergedParentCall, sessionId: string | null): void => {
    const rootKey = sessionId?.trim().toLowerCase();
    const bindings = extractAntigravityChildSessionBindings(merged.rawOutput, merged.content).filter(
      (binding) => !rootKey || binding.conversationId.toLowerCase() !== rootKey,
    );
    const topModel = extractOutputModel(merged.rawOutput);

    for (const [index, binding] of bindings.entries()) {
      const byIndex = group.agents[index];
      const bindingKey = binding.conversationId.toLowerCase();
      const matched =
        (binding.name
          ? group.agents.find((agent) => agent.handle?.toLowerCase() === binding.name!.toLowerCase())
          : undefined) ??
        group.agents.find((agent) => agent.childSessionExplicit && agent.childSessionId?.toLowerCase() === bindingKey) ??
        (byIndex && !byIndex.childSessionExplicit ? byIndex : undefined) ??
        group.agents.find((agent) => agent.childSessionId === undefined) ??
        group.agents.find((agent) => !agent.childSessionExplicit);
      if (!matched) continue;
      bindChildSession(binding.conversationId, matched, true);
      const nextModel = binding.model ?? topModel;
      if (nextModel && nextModel !== matched.model && !matched.settled) {
        matched.model = nextModel;
        emit({ type: "subagent.updated", agentId: matched.agentId, model: nextModel });
      }
    }

    if (bindings.length === 0 && topModel) {
      for (const agent of group.agents) {
        if (topModel !== agent.model && !agent.settled) {
          agent.model = topModel;
          emit({ type: "subagent.updated", agentId: agent.agentId, model: topModel });
        }
      }
    }
  };

  const mergeParentCall = (update: Record<string, any>, rawParams?: Record<string, unknown>): MergedParentCall | undefined => {
    if (typeof update.toolCallId !== "string" || !update.toolCallId) return undefined;
    const prev = calls.get(update.toolCallId);
    if (!prev && calls.size >= MAX_TRACKED_CALLS) {
      let victim: string | undefined;
      let nonLaunchFallback: string | undefined;
      for (const [id, entry] of calls) {
        if (!launches.has(id)) {
          if (entry.status === "completed" || entry.status === "failed") {
            victim = id;
            break;
          }
          if (nonLaunchFallback === undefined) nonLaunchFallback = id;
        }
      }
      const evictId = victim ?? nonLaunchFallback ?? calls.keys().next().value;
      if (evictId !== undefined) calls.delete(evictId);
    }
    const nextTitle = typeof update.title === "string" && update.title.trim().length > 0 ? update.title : undefined;
    const mergedMeta = mergeToolMeta(mergeToolMeta(prev?._meta, rawParams?._meta), update._meta);
    const merged: MergedParentCall = {
      toolCallId: update.toolCallId,
      kind: update.kind ?? prev?.kind,
      title: nextTitle ?? prev?.title,
      status: update.status ?? prev?.status,
      rawInput: update.rawInput !== undefined ? update.rawInput : prev?.rawInput,
      rawOutput: update.rawOutput !== undefined ? update.rawOutput : prev?.rawOutput,
      content: update.content !== undefined ? update.content : prev?.content,
      locations: update.locations !== undefined ? update.locations : prev?.locations,
      _meta: mergedMeta,
      swarmAction: prev?.swarmAction,
      swarmFormatted: prev?.swarmFormatted,
      formattedPresentation: prev?.formattedPresentation,
    };
    calls.set(update.toolCallId, merged);
    return merged;
  };

  const trimCompletedPayloads = (merged: MergedParentCall): void => {
    if (merged.status !== "completed" && merged.status !== "failed") return;
    merged.rawInput = undefined;
    merged.rawOutput = undefined;
    merged.content = undefined;
    merged.locations = undefined;
  };

  return {
    onUpdate(update, meta) {
      const sessionId = meta.sessionId ?? currentSessionId?.() ?? null;
      const updateType = update.sessionUpdate;
      if (typeof updateType !== "string") return update;

      if (FORWARDED_CHILD_UPDATES.has(updateType) && typeof update.toolCallId === "string") {
        const split = splitAntigravityChildToolCallId(update.toolCallId, sessionId);
        if (split) {
          const childKey = split.childSessionId.toLowerCase();
          let agent = agentByChildSession.get(childKey);
          if (!agent) {
            const unmapped = unmappedRunningAgents();
            if (unmapped.length === 1) {
              bindChildSession(split.childSessionId, unmapped[0]!);
              agent = unmapped[0]!;
            } else if (unmapped.length > 1) {
              if (!hasPendingUnmappedLaunch(unmapped)) {
                const completedUnmapped = unmapped.find((candidate) => candidate.launchStatus === "completed");
                if (completedUnmapped) {
                  bindChildSession(split.childSessionId, completedUnmapped);
                  agent = completedUnmapped;
                }
              }
              if (!agent) {
                enqueuePendingForwarded(childKey, split.childToolCallId, update);
                return null;
              }
            }
          }
          if (agent) applyForwardedUpdate(agent, split.childToolCallId, update);
          return null;
        }
      }

      if (updateType !== "tool_call" && updateType !== "tool_call_update") return update;
      const merged = mergeParentCall(update, meta.rawParams);
      if (!merged) return update;

      const swarm = identifyAntigravitySwarmToolCall(merged, meta.rawParams);
      if (swarm?.action) merged.swarmAction = swarm.action;
      const swarmAction = swarm?.action ?? merged.swarmAction;
      let outgoing = update;
      if (swarm && !swarm.mcp) {
        const updateTitle = typeof update.title === "string" && update.title.trim().length > 0 ? update.title : undefined;
        const shouldRewrite =
          merged.swarmFormatted === true ||
          (updateTitle !== undefined && isSwarmFallbackTitle(updateTitle, swarm.tool)) ||
          isSwarmFallbackTitle(merged.title, swarm.tool);
        if (shouldRewrite) {
          const presentation = merged.rawInput !== undefined || !merged.formattedPresentation
            ? formatAntigravitySwarmToolPresentation(swarm.tool, swarmAction, merged.rawInput)
            : merged.formattedPresentation;
          merged.swarmFormatted = true;
          merged.formattedPresentation = presentation;
          outgoing = {
            ...update,
            title: presentation.title,
            ...(presentation.kind === "think" ? { kind: "think" } : {}),
          };
        }
        if (swarm.tool === "swarm" && swarmAction?.toLowerCase() === "kill" && merged.status === "completed") {
          const killedName = isRecord(merged.rawInput) ? cleanHandle(merged.rawInput.name) : "";
          const killedAgent = killedName ? agentByHandle.get(killedName.toLowerCase()) : undefined;
          if (killedAgent && !killedAgent.settled) finishAgent(killedAgent, "done");
        }
      }

      const existingGroup = launches.get(merged.toolCallId);
      const classification = classifyAntigravitySubagentToolCall(merged, meta.rawParams);
      const isSubagentLaunch =
        classification === "subagent" ||
        (existingGroup !== undefined && classification !== "mcp" && !swarm?.mcp) ||
        (swarm !== undefined && !swarm.mcp && swarm.tool === "swarm" && swarmAction?.toLowerCase() === "add");
      if (!isSubagentLaunch) {
        trimCompletedPayloads(merged);
        return outgoing;
      }

      const launchKind: "subagent" | "swarm" = existingGroup?.kind ?? (swarm?.tool === "swarm" ? "swarm" : "subagent");
      const status: TrackedAgent["launchStatus"] =
        merged.status === "failed"
          ? "failed"
          : merged.status === "completed"
            ? "completed"
            : merged.status === "in_progress"
              ? "in_progress"
              : "pending";

      let group = existingGroup;
      if (!group) {
        const parsed = antigravitySubagentLaunches(merged.rawInput, swarm?.tool === "swarm" ? swarmAction : undefined);
        if (parsed && parsed.length > 0) {
          group = startLaunchGroup(merged.toolCallId, launchKind, parsed, status);
        } else if (status === "completed" || status === "failed") {
          group = startLaunchGroup(
            merged.toolCallId,
            launchKind,
            [{
              role: launchKind === "swarm" ? "Swarm worker" : "Subagent",
              prompt: "",
              ...(launchKind === "swarm" ? { subagentType: "swarm" } : {}),
            }],
            status,
          );
        }
      }

      if (!group) {
        trimCompletedPayloads(merged);
        return outgoing;
      }

      for (const agent of group.agents) {
        if (status === "failed" || (agent.launchStatus !== "completed" && agent.launchStatus !== "failed")) {
          agent.launchStatus = status;
        }
      }
      bindLaunchOutput(group, merged, sessionId);

      if (status === "failed") {
        const errorOutput = toolDetailPreview(merged.rawOutput) ?? toolDetailPreview(merged.content);
        for (const agent of group.agents) finishAgent(agent, "failed", errorOutput);
        flushPendingToUnmapped(true);
      } else if (status === "completed") {
        flushPendingToUnmapped(true);
      }
      trimCompletedPayloads(merged);

      return outgoing;
    },

    onSettle({ ok, stopReason }) {
      flushPendingToUnmapped(false);
      const turnSucceeded = ok && stopReason === null;
      for (const agent of activeOrder) {
        if (agent.settled) continue;
        const status: "done" | "failed" = turnSucceeded && agent.launchStatus === "completed" ? "done" : "failed";
        finishAgent(agent, status);
      }
      calls.clear();
      launches.clear();
      agentByChildSession.clear();
      agentByHandle.clear();
      pendingForwarded.clear();
      activeOrder.length = 0;
    },
  };
}

export const antigravityTurnObserver: AcpTurnObserverFactory = ({ emit, sessionId }) =>
  createAntigravitySubagentTracker(emit, sessionId);
