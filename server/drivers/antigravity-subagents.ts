// Antigravity ACP live subagent and swarm launch projection.
//
// Adapted from pingdotgg/t3code@6764796ffcc, MIT License, Copyright (c) 2026
// T3 Tools Inc. (full text in third_party/t3-code/LICENSE); modified:
//   - apps/server/src/orchestration-v2/Adapters/AntigravityAdapter.ts (subagent
//     launch status and failure output mapping).
import type { SubagentEntry } from "../../shared/subagents.ts";
import { toolDetailPreview } from "../tool-summary.ts";
import { acpToolDetailFields } from "./acp/tool-items.ts";
import type { AcpTurnObserver, AcpTurnObserverEvent, AcpTurnObserverFactory } from "./acp/turn-observer.ts";
import {
  appendLiveTextChunk,
  clearLiveText,
  createLiveTextBuffer,
  hasLiveText,
  type LiveTextBuffer,
} from "./antigravity-live-text.ts";
import {
  antigravityChildToolSessionId,
  antigravitySubagentLaunches,
  classifyAntigravitySubagentToolCall,
  cleanHandle,
  extractAntigravityChildSessionBindings,
  extractChunkText,
  extractOutputModel,
  formatAntigravitySwarmToolPresentation,
  FORWARDED_CHILD_UPDATES,
  identifyAntigravitySwarmToolCall,
  isAntigravityConversationId,
  isAntigravityForwardedChildToolUpdate,
  isRecord,
  isSwarmFallbackTitle,
  mergeToolMeta,
  short,
  splitAntigravityChildToolCallId,
  type AntigravityChildLaunch,
  type AntigravityChildSessionBinding,
  type AntigravitySwarmToolName,
  type AntigravityToolCallSnapshot,
} from "./antigravity-subagent-protocol.ts";

export {
  antigravityChildToolSessionId,
  antigravitySubagentLaunches,
  classifyAntigravitySubagentToolCall,
  extractAntigravityChildSessionBindings,
  formatAntigravitySwarmToolPresentation,
  identifyAntigravitySwarmToolCall,
  isAntigravityConversationId,
  isAntigravityForwardedChildToolUpdate,
  splitAntigravityChildToolCallId,
  type AntigravityChildLaunch,
  type AntigravityChildSessionBinding,
  type AntigravitySwarmToolName,
  type AntigravityToolCallSnapshot,
};

const MAX_TRACKED_CALLS = 256;
const MAX_PENDING_CHILD_SESSIONS = 32;
const MAX_PENDING_UPDATES_PER_CHILD = 64;
const MAX_PENDING_FORWARDED_BYTES = 256 * 1024;
const PENDING_ENTRY_OVERHEAD_BYTES = 64;
const MAX_LIVE_BUFFERS_PER_AGENT = 32;
const MAX_SUPPRESSED_LIVE_TOOLS = 256;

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
  liveByTool: Map<string, LiveTextBuffer>;
  activeLiveToolId?: string;
  toolNames: Map<string, string>;
}

interface LaunchGroup {
  parentItemId: string;
  kind: "subagent" | "swarm";
  agents: TrackedAgent[];
}

type PreparedForwardedUpdate =
  | {
      kind: "chunk";
      childToolCallId: string;
      text: string;
      bytes: number;
    }
  | {
      kind: "tool";
      childToolCallId: string;
      isStart: boolean;
      hasExplicitTitle: boolean;
      title: string;
      input?: string;
      output?: string;
      ok?: boolean;
      bytes: number;
    };

function prepareForwardedChunk(
  childToolCallId: string,
  text: string,
): Extract<PreparedForwardedUpdate, { kind: "chunk" }> {
  return {
    kind: "chunk",
    childToolCallId,
    text,
    bytes: PENDING_ENTRY_OVERHEAD_BYTES + Buffer.byteLength(childToolCallId, "utf8") + Buffer.byteLength(text, "utf8"),
  };
}

function prepareForwardedToolUpdate(
  childToolCallId: string,
  update: Record<string, any>,
): Extract<PreparedForwardedUpdate, { kind: "tool" }> {
  const isStart = update.sessionUpdate === "tool_call";
  const fields = acpToolDetailFields(update);
  const hasExplicitTitle = typeof update.title === "string" && update.title.trim().length > 0;
  const output = toolDetailPreview(update.rawOutput) ?? toolDetailPreview(update.content);
  const status = update.status;
  const ok = status === "completed" ? true : status === "failed" ? false : undefined;
  const bytes =
    PENDING_ENTRY_OVERHEAD_BYTES +
    Buffer.byteLength(childToolCallId, "utf8") +
    Buffer.byteLength(fields.title, "utf8") +
    (fields.input !== undefined ? Buffer.byteLength(fields.input, "utf8") : 0) +
    (output !== undefined ? Buffer.byteLength(output, "utf8") : 0);

  return {
    kind: "tool",
    childToolCallId,
    isStart,
    hasExplicitTitle,
    title: fields.title,
    ...(fields.input !== undefined ? { input: fields.input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(ok !== undefined ? { ok } : {}),
    bytes,
  };
}

export function createAntigravitySubagentTracker(
  emit: (event: AcpTurnObserverEvent) => void,
  currentSessionId?: () => string | null,
): AcpTurnObserver {
  const calls = new Map<string, MergedParentCall>();
  const launches = new Map<string, LaunchGroup>();
  const agentByChildSession = new Map<string, TrackedAgent>();
  const agentByHandle = new Map<string, TrackedAgent>();
  const pendingForwarded = new Map<string, PreparedForwardedUpdate[]>();
  const suppressedLiveTools = new Set<string>();
  let allLivePreviewsDisabled = false;
  let pendingForwardedBytes = 0;
  const activeOrder: TrackedAgent[] = [];

  const liveToolSuppressionKey = (childKey: string, childToolCallId: string): string =>
    `${childKey}\0${childToolCallId}`;

  // Security invariant: once any streaming chunk for a child tool is dropped or its live buffer
  // is evicted, suppress further chunks for that tool until completion; if suppressed-tool tracking
  // hits its cap, fail closed by disabling all live previews for the rest of the turn.
  const suppressToolLive = (childKey: string, childToolCallId: string): void => {
    if (allLivePreviewsDisabled) return;
    const toolKey = liveToolSuppressionKey(childKey, childToolCallId);
    if (suppressedLiveTools.has(toolKey)) return;
    if (suppressedLiveTools.size >= MAX_SUPPRESSED_LIVE_TOOLS) {
      allLivePreviewsDisabled = true;
      suppressedLiveTools.clear();
      for (const agent of activeOrder) {
        const hasActivePreview =
          !agent.settled &&
          (agent.activeLiveToolId !== undefined || [...agent.liveByTool.values()].some(hasLiveText));
        for (const live of agent.liveByTool.values()) clearLiveText(live);
        agent.liveByTool.clear();
        agent.activeLiveToolId = undefined;
        if (hasActivePreview) {
          emit({ type: "subagent.updated", agentId: agent.agentId, liveText: "" });
        }
      }
      return;
    }
    suppressedLiveTools.add(toolKey);
  };

  const isToolLiveSuppressed = (childKey: string, childToolCallId: string): boolean =>
    allLivePreviewsDisabled || suppressedLiveTools.has(liveToolSuppressionKey(childKey, childToolCallId));

  const takePendingForwarded = (childKey: string): PreparedForwardedUpdate[] | undefined => {
    const queued = pendingForwarded.get(childKey);
    if (!queued) return undefined;
    pendingForwarded.delete(childKey);
    for (const item of queued) pendingForwardedBytes = Math.max(0, pendingForwardedBytes - item.bytes);
    return queued;
  };

  const enqueuePendingForwarded = (childKey: string, item: PreparedForwardedUpdate): void => {
    if (item.kind === "chunk" && isToolLiveSuppressed(childKey, item.childToolCallId)) return;
    let queue = pendingForwarded.get(childKey);
    if (!queue) {
      if (pendingForwarded.size >= MAX_PENDING_CHILD_SESSIONS) {
        if (item.kind === "chunk") suppressToolLive(childKey, item.childToolCallId);
        return;
      }
      queue = [];
      pendingForwarded.set(childKey, queue);
    }
    if (queue.length >= MAX_PENDING_UPDATES_PER_CHILD || pendingForwardedBytes + item.bytes > MAX_PENDING_FORWARDED_BYTES) {
      if (item.kind === "chunk") suppressToolLive(childKey, item.childToolCallId);
      if (queue.length === 0) pendingForwarded.delete(childKey);
      return;
    }
    queue.push(item);
    pendingForwardedBytes += item.bytes;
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
    const queued = takePendingForwarded(key);
    if (queued) {
      for (const item of queued) applyForwardedUpdate(agent, item, key);
    }
  };

  const getOrCreateToolLiveBuffer = (
    agent: TrackedAgent,
    childKey: string,
    childToolCallId: string,
  ): LiveTextBuffer | undefined => {
    const existing = agent.liveByTool.get(childToolCallId);
    if (existing) {
      agent.liveByTool.delete(childToolCallId);
      agent.liveByTool.set(childToolCallId, existing);
      return existing;
    }
    if (agent.liveByTool.size >= MAX_LIVE_BUFFERS_PER_AGENT) {
      const oldestKey = agent.liveByTool.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = agent.liveByTool.get(oldestKey);
        if (oldest) clearLiveText(oldest);
        agent.liveByTool.delete(oldestKey);
        if (agent.activeLiveToolId === oldestKey) agent.activeLiveToolId = undefined;
        suppressToolLive(childKey, oldestKey);
        if (allLivePreviewsDisabled) return undefined;
      }
    }
    const created = createLiveTextBuffer();
    agent.liveByTool.set(childToolCallId, created);
    return created;
  };

  const clearToolLiveBuffer = (agent: TrackedAgent, childToolCallId: string): boolean => {
    const toolLive = agent.liveByTool.get(childToolCallId);
    const clearLive = toolLive !== undefined && agent.activeLiveToolId === childToolCallId && hasLiveText(toolLive);
    if (toolLive) {
      clearLiveText(toolLive);
      agent.liveByTool.delete(childToolCallId);
    }
    if (agent.activeLiveToolId === childToolCallId) agent.activeLiveToolId = undefined;
    return clearLive;
  };

  const applyForwardedUpdate = (agent: TrackedAgent, item: PreparedForwardedUpdate, childKey: string): void => {
    if (agent.settled) return;
    if (item.kind === "chunk") {
      if (isToolLiveSuppressed(childKey, item.childToolCallId)) return;
      const live = getOrCreateToolLiveBuffer(agent, childKey, item.childToolCallId);
      if (!live) return;
      const next = appendLiveTextChunk(live, item.text);
      agent.activeLiveToolId = item.childToolCallId;
      emit({ type: "subagent.updated", agentId: agent.agentId, liveText: next });
      return;
    }

    const previousName = agent.toolNames.get(item.childToolCallId);
    const resolvedName =
      item.hasExplicitTitle || (item.title && item.title !== "tool")
        ? item.title
        : previousName ?? (item.isStart ? "tool" : undefined);

    if (item.ok !== undefined) {
      agent.toolNames.delete(item.childToolCallId);
      suppressedLiveTools.delete(liveToolSuppressionKey(childKey, item.childToolCallId));
    } else if (resolvedName) {
      agent.toolNames.set(item.childToolCallId, resolvedName);
    }

    const entry: Extract<SubagentEntry, { kind: "tool" }> = {
      kind: "tool",
      itemId: item.childToolCallId,
      ...(resolvedName !== undefined ? { name: resolvedName } : {}),
      ...(item.input !== undefined ? { input: item.input } : {}),
      ...(item.output !== undefined ? { output: item.output } : {}),
      ...(item.ok !== undefined ? { ok: item.ok } : {}),
    };

    const hasEntryDetail =
      item.isStart ||
      entry.name !== undefined ||
      entry.input !== undefined ||
      entry.output !== undefined ||
      entry.ok !== undefined;
    const clearLive = item.ok !== undefined ? clearToolLiveBuffer(agent, item.childToolCallId) : false;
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

  const flushUnambiguousPending = (): void => {
    if (pendingForwarded.size !== 1) return;
    const unmapped = unmappedRunningAgents();
    if (unmapped.length !== 1) return;
    const childKey = pendingForwarded.keys().next().value;
    if (childKey !== undefined) bindChildSession(childKey, unmapped[0]!);
  };

  const flushAllPendingOnSettle = (): void => {
    if (pendingForwarded.size === 0) return;
    for (const childKey of pendingForwarded.keys()) {
      const unmapped = unmappedRunningAgents();
      if (unmapped.length === 0) break;
      bindChildSession(childKey, unmapped[0]!);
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
        liveByTool: new Map(),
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
    for (const live of agent.liveByTool.values()) clearLiveText(live);
    agent.liveByTool.clear();
    agent.activeLiveToolId = undefined;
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
          if (agent?.settled) return null;
          let prepared: PreparedForwardedUpdate | undefined;
          if (updateType === "tool_call_content_chunk") {
            const chunk = extractChunkText(update);
            if (chunk.truncated) {
              suppressToolLive(childKey, split.childToolCallId);
              if (agent && clearToolLiveBuffer(agent, split.childToolCallId)) {
                emit({ type: "subagent.updated", agentId: agent.agentId, liveText: "" });
              }
              return null;
            }
            if (!chunk.text) return null;
            prepared = prepareForwardedChunk(split.childToolCallId, chunk.text);
          }

          if (!agent) {
            const unmapped = unmappedRunningAgents();
            if (unmapped.length === 1 && pendingForwarded.size === 0) {
              bindChildSession(split.childSessionId, unmapped[0]!);
              agent = unmapped[0]!;
            } else if (unmapped.length >= 1) {
              enqueuePendingForwarded(childKey, prepared ?? prepareForwardedToolUpdate(split.childToolCallId, update));
              return null;
            } else {
              if (prepared?.kind === "chunk") suppressToolLive(childKey, split.childToolCallId);
              return null;
            }
          }
          applyForwardedUpdate(agent, prepared ?? prepareForwardedToolUpdate(split.childToolCallId, update), childKey);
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
          if (killedAgent && !killedAgent.settled) {
            finishAgent(killedAgent, "done");
            flushUnambiguousPending();
          }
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
      }
      flushUnambiguousPending();
      trimCompletedPayloads(merged);

      return outgoing;
    },

    onSettle({ ok, stopReason }) {
      flushAllPendingOnSettle();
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
      suppressedLiveTools.clear();
      allLivePreviewsDisabled = false;
      pendingForwardedBytes = 0;
      activeOrder.length = 0;
    },
  };
}

export const antigravityTurnObserver: AcpTurnObserverFactory = ({ emit, sessionId }) =>
  createAntigravitySubagentTracker(emit, sessionId);
