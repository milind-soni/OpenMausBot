import type { SubagentEntry } from "../../shared/subagents.ts";
import { toolDetailPreview } from "../tool-summary.ts";
import type { AcpSubagentEvent, AcpSubagentObserver } from "./acp/driver-hooks.ts";

type Update = Record<string, any>;
type SwarmTool = "swarm" | "post_message" | "read_board" | "swarm_wait";
type ToolEntry = Extract<SubagentEntry, { kind: "tool" }>;

interface SwarmCall {
  tool: SwarmTool;
  action?: string;
  mcp: boolean;
}

interface LaunchSpec {
  role?: string;
  prompt?: string;
}

interface LaunchState {
  agentId: string;
  parentItemId: string;
  kind: "subagent" | "swarm";
  specs: LaunchSpec[];
  childIds: Set<string>;
  entries: Map<string, ToolEntry>;
  status: "running" | "done" | "failed";
  model?: string;
  output?: string;
}

const LAUNCH_TITLE = /^(?:Run|Running) (?:start_subagent|invoke_subagent)\??$/u;
const SWARM_TITLE = /^(?:Run|Running) (swarm|post_message|read_board|swarm_wait)\??$/u;
const NATIVE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isSwarmTool(value: string): value is SwarmTool {
  return value === "swarm" || value === "post_message" || value === "read_board" || value === "swarm_wait";
}

function metaOf(update: Update): Record<string, unknown> | undefined {
  return record(update._meta) ?? record(record(update.rawInput)?.meta);
}

function swarmCall(update: Update): SwarmCall | undefined {
  const meta = metaOf(update);
  const antigravity = record(meta?.antigravity);
  const swarm = record(antigravity?.swarm);
  const title = SWARM_TITLE.exec(text(update.title));
  const toolValue = text(swarm?.tool) || title?.[1];
  if (!toolValue || !isSwarmTool(toolValue)) return undefined;
  const action = text(swarm?.action) || text(record(update.rawInput)?.action);
  return { tool: toolValue, ...(action ? { action } : {}), mcp: meta?.is_mcp_tool_call === true };
}

export function antigravityChildToolSessionId(toolCallId: unknown, rootSessionId: string | null): string | undefined {
  if (typeof toolCallId !== "string") return undefined;
  const separator = toolCallId.indexOf(":");
  if (separator <= 0) return undefined;
  const prefix = toolCallId.slice(0, separator);
  if (!NATIVE_UUID.test(prefix) || !toolCallId.slice(separator + 1).trim()) return undefined;
  return rootSessionId && prefix.toLowerCase() === rootSessionId.trim().toLowerCase() ? undefined : prefix;
}

export function classifyAntigravitySubagentToolCall(update: Update): "subagent" | "mcp" | undefined {
  if (update?.sessionUpdate !== "tool_call" && update?.sessionUpdate !== "tool_call_update") return undefined;
  const meta = metaOf(update);
  const mcp = meta?.is_mcp_tool_call === true;
  const swarm = swarmCall(update);
  if (swarm) {
    if (swarm.mcp) return "mcp";
    return swarm.tool === "swarm" && swarm.action?.toLowerCase() === "add" ? "subagent" : undefined;
  }
  const kind = update.kind;
  if ((kind === undefined || kind === null || kind === "other") && LAUNCH_TITLE.test(text(update.title))) {
    return mcp ? "mcp" : "subagent";
  }
  return undefined;
}

function cleanHandle(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/^@/u, "") : "";
}

function cleanChannel(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/^#/u, "") : "";
}

function swarmTitle(swarm: SwarmCall, update: Update): { title: string; kind: string } {
  const input = record(update.rawInput) ?? {};
  const name = cleanHandle(input.name);
  const action = swarm.action?.toLowerCase();
  if (swarm.tool === "swarm") {
    switch (action) {
      case "add": {
        const tasks = Array.isArray(input.tasks) ? input.tasks.length : 0;
        const requested = typeof input.n === "number" && Number.isFinite(input.n) ? Math.trunc(input.n) : 0;
        const count = Math.max(tasks, requested);
        if (count > 1 && name) return { title: `Add ${count} swarm workers (@${name}-1..${count})`, kind: "other" };
        if (count > 1) return { title: `Add ${count} swarm workers`, kind: "other" };
        return { title: name ? `Add swarm worker @${name}` : "Add swarm worker", kind: "other" };
      }
      case "kill": return { title: name ? `Stop swarm worker @${name}` : "Stop swarm worker", kind: "other" };
      case "status": return { title: "Check swarm status", kind: "other" };
      case "models": return { title: "List swarm models", kind: "other" };
      case "model": {
        const model = text(input.model);
        if (name && model) return { title: `Switch @${name} model to ${model}`, kind: "other" };
        if (name) return { title: `Switch swarm model for @${name}`, kind: "other" };
        if (model) return { title: `Switch swarm model to ${model}`, kind: "other" };
        return { title: "Switch swarm model", kind: "other" };
      }
      case "title": {
        const value = text(input.title);
        return { title: value ? `Set swarm title "${value}"` : "Set swarm title", kind: "other" };
      }
      case "channel": {
        const op = text(input.op), channel = cleanChannel(input.channel);
        return { title: op && channel ? `Swarm channel ${op} #${channel}` : op ? `Swarm channel ${op}` : "Manage swarm channels", kind: "other" };
      }
      case "join": {
        const group = text(input.swarm);
        return { title: group ? `Join swarm ${group}` : "Join swarm", kind: "other" };
      }
      default: return { title: "Run swarm", kind: "other" };
    }
  }
  if (swarm.tool === "post_message") {
    const channel = cleanChannel(input.channel);
    return { title: channel && channel !== "main" ? `Post to #${channel}` : "Post to swarm board", kind: "other" };
  }
  if (swarm.tool === "read_board") {
    if (input.status === true) return { title: "Read swarm status", kind: "other" };
    const channel = cleanChannel(input.channel);
    return { title: channel && channel !== "main" && channel !== "*" ? `Read #${channel}` : "Read swarm board", kind: "other" };
  }
  return { title: "Wait for swarm board", kind: "think" };
}

function formatSwarmUpdate(update: Update): Update {
  const swarm = swarmCall(update);
  if (!swarm || swarm.mcp) return update;
  const presentation = swarmTitle(swarm, update);
  return update.title === presentation.title && (update.kind === undefined || update.kind === presentation.kind)
    ? update
    : { ...update, title: presentation.title, kind: presentation.kind };
}

function launchSpecs(update: Update): LaunchSpec[] {
  const input = record(update.rawInput) ?? {};
  const list = Array.isArray(input.Subagents) ? input.Subagents
    : Array.isArray(input.subagents) ? input.subagents
      : Array.isArray(input.tasks) ? input.tasks : undefined;
  if (list) {
    return list.flatMap((entry) => {
      if (typeof entry === "string") return entry.trim() ? [{ role: entry.trim() }] : [];
      const item = record(entry);
      const role = text(item?.Role) || text(item?.role) || text(item?.description);
      const prompt = text(item?.Prompt) || text(item?.prompt) || text(item?.task);
      return role || prompt ? [{ ...(role ? { role } : {}), ...(prompt ? { prompt } : {}) }] : [];
    });
  }
  const role = text(input.Role) || text(input.role);
  const prompt = text(input.Prompt) || text(input.prompt);
  return role || prompt ? [{ ...(role ? { role } : {}), ...(prompt ? { prompt } : {}) }] : [];
}

function launchModel(update: Update): string | undefined {
  const output = record(update.rawOutput), input = record(update.rawInput);
  return text(output?.model) || text(input?.model) || undefined;
}

function describeLaunch(specs: readonly LaunchSpec[], kind: "subagent" | "swarm"): string {
  const roles = specs.map((spec) => spec.role).filter((role): role is string => Boolean(role));
  if (roles.length) return roles.join(", ").slice(0, 200);
  const prompt = specs.find((spec) => spec.prompt)?.prompt;
  return prompt ? prompt.slice(0, 200) : kind === "swarm" ? "Swarm" : "Subagent";
}

function entryFor(update: Update, previous: ToolEntry | undefined): ToolEntry | undefined {
  const itemId = typeof update.toolCallId === "string" && update.toolCallId ? update.toolCallId : undefined;
  if (!itemId) return undefined;
  const name = (text(update.title) || text(update.kind) || previous?.name || "tool").slice(0, 120);
  const input = toolDetailPreview(update.rawInput);
  const output = toolDetailPreview(update.rawOutput ?? update.content);
  const ok = update.status === "failed" ? false : update.status === "completed" ? true : previous?.ok;
  return {
    kind: "tool",
    itemId,
    name,
    ...(input !== undefined ? { input } : previous?.input !== undefined ? { input: previous.input } : {}),
    ...(output !== undefined ? { output } : previous?.output !== undefined ? { output: previous.output } : {}),
    ...(ok !== undefined ? { ok } : {}),
  };
}

function startedEvent(launch: LaunchState): AcpSubagentEvent {
  const prompt = launch.specs.map((spec) => spec.prompt).filter(Boolean).join("\n\n");
  return {
    type: "subagent.started",
    agentId: launch.agentId,
    parentItemId: launch.parentItemId,
    description: describeLaunch(launch.specs, launch.kind),
    subagentType: launch.kind,
    ...(launch.model ? { model: launch.model } : {}),
    ...(prompt ? { prompt: prompt.slice(0, 8_000) } : {}),
  };
}

export function antigravitySubagentObserver(): AcpSubagentObserver {
  const launches: LaunchState[] = [];
  const childOwner = new Map<string, LaunchState>();
  let syntheticSequence = 0;

  const newLaunch = (update: Update, kind: "subagent" | "swarm", id?: string): LaunchState => {
    const agentId = id ?? `antigravity-subagent-${++syntheticSequence}`;
    return {
      agentId,
      parentItemId: agentId,
      kind,
      specs: launchSpecs(update),
      childIds: new Set(),
      entries: new Map(),
      status: "running",
      ...(launchModel(update) ? { model: launchModel(update) } : {}),
    };
  };

  return {
    observe(update, context) {
      const childId = antigravityChildToolSessionId(update.toolCallId, context.sessionId);
      if (childId && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) {
        let launch = childOwner.get(childId)
          ?? launches.find((candidate) => candidate.childIds.has(childId))
          ?? launches.filter((candidate) => candidate.status === "running" && candidate.childIds.size < Math.max(1, candidate.specs.length)).at(-1)
          ?? launches.filter((candidate) => candidate.status === "running").at(-1)
          ?? launches.at(-1);
        if (!launch) {
          launch = newLaunch(update, "subagent", childId);
          launches.push(launch);
          context.emit(startedEvent(launch));
        }
        childOwner.set(childId, launch);
        launch.childIds.add(childId);
        const entry = entryFor(update, launch.entries.get(String(update.toolCallId)));
        if (entry) {
          launch.entries.set(entry.itemId, entry);
          context.emit({ type: "subagent.updated", agentId: launch.agentId, entries: [entry] });
        }
        return { suppress: true };
      }

      const normalized = formatSwarmUpdate(update);
      const toolCallId = typeof normalized.toolCallId === "string" && normalized.toolCallId ? normalized.toolCallId : undefined;
      let launch = toolCallId ? launches.find((candidate) => candidate.agentId === toolCallId) : undefined;
      const classification = classifyAntigravitySubagentToolCall(update);
      if (!launch && classification === "subagent" && (normalized.sessionUpdate === "tool_call" || normalized.sessionUpdate === "tool_call_update")) {
        launch = newLaunch(normalized, swarmCall(update)?.tool === "swarm" ? "swarm" : "subagent", toolCallId);
        launches.push(launch);
        context.emit(startedEvent(launch));
      }
      if (launch && (normalized.sessionUpdate === "tool_call" || normalized.sessionUpdate === "tool_call_update")) {
        const model = launchModel(normalized);
        if (model && model !== launch.model) {
          launch.model = model;
          context.emit({ type: "subagent.updated", agentId: launch.agentId, model });
        }
        const known = text(record(normalized.rawOutput)?.conversation_id) || text(record(normalized.rawOutput)?.conversationId);
        if (known) {
          launch.childIds.add(known);
          childOwner.set(known, launch);
        }
        const output = toolDetailPreview(normalized.rawOutput);
        if (output) launch.output = output;
        if (normalized.status === "failed") {
          launch.status = "failed";
          context.emit({ type: "subagent.completed", agentId: launch.agentId, status: "failed", ...(output ? { output } : {}) });
        }
      }
      return normalized !== update ? { update: normalized } : undefined;
    },

    settle(context) {
      for (const launch of launches) {
        if (launch.status !== "running") continue;
        launch.status = context.ok ? "done" : "failed";
        context.emit({
          type: "subagent.completed",
          agentId: launch.agentId,
          status: context.ok ? "done" : "failed",
          ...(launch.output ? { output: launch.output } : {}),
        });
      }
      launches.length = 0;
      childOwner.clear();
    },
  };
}
