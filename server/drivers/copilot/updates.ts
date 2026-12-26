// What a Copilot session reports, as the ACP `session/update`s OpenMausBot's ACP runtime reads.
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { SessionEvent } from "@microsoft/copilot-sdk";

export type AcpUpdate = Record<string, unknown> & { sessionUpdate: string };

type ToolStart = Extract<SessionEvent, { type: "tool.execution_start" }>["data"];
type ToolEnd = Extract<SessionEvent, { type: "tool.execution_complete" }>["data"];
type ToolKind = "read" | "edit" | "search" | "execute" | "think" | "fetch" | "other";

const SHELL_TOOLS = new Set(["bash", "powershell", "shell", "local_shell"]);
const SHELL_READERS = new Set(["read_bash", "read_powershell"]);
const RUNS_ON = "Still running in the background.";
const EDIT_TOOLS = new Set(["create", "edit", "write", "str_replace", "apply_patch"]);
const KIND: Record<string, ToolKind> = {
  view: "read", grep: "search", rg: "search", glob: "search", lexical_code_search: "search", semantic_code_search: "search",
  web_fetch: "fetch", web_search: "fetch", task: "think",
};
/** Bookkeeping the person sees another way (a question card, a plan) or not at all. */
const HIDDEN_TOOLS = new Set(["ask_user", "exit_plan_mode", "report_intent", "task_complete"]);
/** Calls Copilot makes for itself, without a title of its own. */
const TITLES: Record<string, string> = { read_bash: "Read command output", read_powershell: "Read command output", read_agent: "Read agent result" };
const TODO_TABLE = /\btodo(?:s|_deps)\b/i;
const PLAN_FILE = /[\\/]session-state[\\/][^\\/]+[\\/]plan\.md$/u;
/** The line Copilot adds for the model after a command's output (CLI 1.0.129). */
const SHELL_MARKER = /\n?(?:<(?:shellId: \S+ completed with exit code -?\d+|command (?:with|started) [^>]*)>|Read interrupted by user steering; shell continues in background\.)\s*$/u;

const OUTPUT_TAIL = 60_000;
const OUTPUT_EVERY_MS = 200;
const INPUT_MAX = 60_000;
const AGENT_STEPS_MAX = 60;
const IMAGE_MAX_BYTES = 25 * 1024 * 1024;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const words = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value : undefined;

const textContent = (text: string) => [{ type: "content", content: { type: "text", text } }];

function patchedFiles(patch: string): string[] {
  return [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((match) => match[1]!.trim());
}

/** The files a call names in its input. */
function toolPaths(data: ToolStart): string[] {
  const args = record(data.arguments);
  const path = words(args.path) ?? words(args.file_path);
  if (path) return [path];
  const patch = typeof data.arguments === "string" ? data.arguments : words(args.input) ?? words(args.patch);
  return data.toolName === "apply_patch" && patch ? patchedFiles(patch) : [];
}

export function isHiddenTool(data: ToolStart): boolean {
  if (data.mcpServerName) return false;
  if (HIDDEN_TOOLS.has(data.toolName)) return true;
  if (data.toolName === "sql") return TODO_TABLE.test(words(record(data.arguments).query) ?? "");
  return toolPaths(data).some((path) => PLAN_FILE.test(path));
}

function toolTitle(data: ToolStart, mcpServerName: (name: string) => string): string {
  const server = data.mcpConfigServerName ?? data.mcpServerName;
  if (server) return `mcp__${mcpServerName(server)}__${data.mcpToolName ?? data.toolName}`;
  const args = record(data.arguments);
  if (SHELL_TOOLS.has(data.toolName)) return words(args.command) ?? "Run a command";
  const target = toolPaths(data).join(", ");
  if (data.toolName === "view") return `Read ${target}`.trim();
  if (EDIT_TOOLS.has(data.toolName)) return `${data.toolName === "create" || data.toolName === "write" ? "Create" : "Edit"} ${target}`.trim();
  const subject = words(args.pattern) ?? words(args.query) ?? words(args.url) ?? words(args.description);
  if (data.toolName === "task") return subject ?? "Run an agent";
  const name = TITLES[data.toolName] ?? data.toolTitle ?? data.toolName;
  return subject ? `${name} ${subject}` : name;
}

/** A call's input, with a whole file's text cut to what a card can show. */
function toolInput(value: unknown): unknown {
  if (typeof value === "string") return value.length > INPUT_MAX ? `${value.slice(0, INPUT_MAX)}…` : value;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, typeof entry === "string" ? toolInput(entry) : entry]));
}

/** The pictures Copilot's own image tool saved. A tool of an MCP server names no file of ours to read. */
export function generatedImages(data: ToolEnd): Array<{ data: string; mimeType: string }> {
  const images = record(record(record(data.result).structuredContent).imageGeneration).images;
  return (Array.isArray(images) ? images : []).flatMap((image) => {
    const path = words(record(image).savedPath);
    if (!path) return [];
    try {
      if (statSync(path).size > IMAGE_MAX_BYTES) return [];
      return [{ data: readFileSync(path).toString("base64"), mimeType: /\.jpe?g$/i.test(path) ? "image/jpeg" : /\.webp$/i.test(path) ? "image/webp" : "image/png" }];
    } catch {
      return [];
    }
  });
}

/** The shell a call ran or read. Without an exit code, its command runs on after the call. */
function shellOf(data: ToolEnd): { id: string; exitCode?: number } | undefined {
  const exit = data.result?.contents?.find((entry) => entry.type === "shell_exit");
  if (exit?.type === "shell_exit") return { id: exit.shellId, exitCode: exit.exitCode };
  const id = data.success ? words(record(data.result?.structuredContent).shellId) : undefined;
  return id ? { id } : undefined;
}

/** What a finished command printed: what streamed when Copilot cut its own copy, without the line meant for the model. */
function toolOutput(data: ToolEnd, streamed: string): string {
  const exit = data.result?.contents?.find((entry) => entry.type === "shell_exit");
  if (exit?.type === "shell_exit" && exit.outputTruncated) return streamed || exit.outputPreview || "";
  const text = (data.result?.content ?? data.error?.message ?? "").replace(SHELL_MARKER, "");
  return text.trim() ? text : streamed;
}

export function planEntries(rows: unknown): Array<{ content: string; status: "pending" | "in_progress" | "completed"; priority: "medium" }> {
  return (Array.isArray(rows) ? rows : []).flatMap((row) => {
    const { title, description, status } = record(row);
    const content = words(title) ?? words(description);
    if (!content) return [];
    return [{ content, status: status === "in_progress" ? "in_progress" as const : status === "done" || status === "completed" ? "completed" as const : "pending" as const, priority: "medium" as const }];
  });
}

/** Fusion streams drafts it can still throw away; the one it keeps arrives whole. Its tools ran either way. */
export function isDraft(event: SessionEvent): boolean {
  const fusion = record(event.data).fusion;
  return event.ephemeral === true && fusion !== undefined && record(fusion).commitId == null && !event.type.startsWith("tool.");
}

interface ToolItem {
  output: string;
  sent: string;
  timer: ReturnType<typeof setTimeout> | null;
  own: boolean;
  /** It runs a command or reads what one printed. */
  shell: boolean;
}

interface Agent {
  /** The tool item its steps show in. */
  itemId: string;
  background: boolean;
  steps: string[];
}

export interface CopilotStreamOptions {
  cwd: string;
  /** An MCP server's name in OpenMausBot, from the name Copilot was given for it. */
  mcpServerName(name: string): string;
  send(update: AcpUpdate): void;
}

const gapAfter = (text: string): string => text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";

/** One session's output, as the updates of the turn it belongs to. */
export class CopilotStream {
  readonly #options: CopilotStreamOptions;
  readonly #tools = new Map<string, ToolItem>();
  readonly #agents = new Map<string, Agent>();
  /** Commands Copilot put aside for a message, each with the item of the call that waited for it. */
  readonly #shells = new Map<string, string>();
  /** How the item of a background agent, or of a command put aside, ends: its call is over long before its work is. */
  readonly #held = new Map<string, AcpUpdate>();
  readonly #texts = new Map<string, number>();
  /** The text last sent of each kind since a tool ran, with the line breaks that keep the next one apart from it. */
  #last: { message?: { id: string; gap: string }; thought?: { id: string; gap: string } } = {};

  constructor(options: CopilotStreamOptions) {
    this.#options = options;
  }

  get agentsRunning(): boolean {
    return this.#agents.size > 0;
  }

  /** Commands put aside whose end was not reported yet. */
  get shellIds(): string[] {
    return [...this.#shells.keys()];
  }

  /** `messageWaits`: a message was sent that Copilot has not read. It puts the running command aside to read it, and
   * goes on with the command by itself once that has ended. */
  handle(event: SessionEvent, messageWaits = false): void {
    if (this.#agentEvent(event) || isDraft(event)) return;
    switch (event.type) {
      case "assistant.message_delta": return this.#text("message", event.data.messageId, event.data.deltaContent, false);
      case "assistant.message": return this.#text("message", event.data.messageId, event.data.content, true);
      case "assistant.reasoning_delta": return this.#text("thought", event.data.reasoningId, event.data.deltaContent, false);
      case "assistant.reasoning": return this.#text("thought", event.data.reasoningId, event.data.content, true);
      case "tool.execution_start": return this.#toolStarted(event.data);
      case "tool.shell_output": return this.#toolOutput(event.data.toolCallId, event.data.text);
      case "tool.execution_complete": return this.#toolEnded(event.data, messageWaits);
      case "system.notification":
        if (event.data.kind.type === "shell_completed") this.shellEnded(event.data.kind.shellId, (event.data.kind.exitCode ?? 0) !== 0);
        return;
      case "session.usage_info":
        return this.#options.send({ sessionUpdate: "usage_update", used: event.data.currentTokens, size: event.data.tokenLimit });
    }
  }

  /** Words of the model that come by another way than its messages. */
  say(text: string): void {
    this.#text("message", randomUUID(), text, true);
  }

  /** Forgets a finished turn. A call still open then never reported its end: its item ends with the turn. */
  reset(): void {
    for (const tool of this.#tools.values()) if (tool.timer) clearTimeout(tool.timer);
    this.#tools.clear();
    this.#agents.clear();
    this.#shells.clear();
    this.#held.clear();
    this.#texts.clear();
    this.#last = {};
  }

  #text(kind: "message" | "thought", id: string, text: string, whole: boolean): void {
    const key = `${kind}:${id}`;
    const streamed = this.#texts.get(key) ?? 0;
    // The finished text repeats what already streamed; only what is missing from it is new.
    const rest = whole ? text.slice(streamed) : text;
    this.#texts.set(key, whole ? Math.max(streamed, text.length) : streamed + text.length);
    if (!rest) return;
    const last = this.#last[kind];
    const apart = last && last.id !== id ? last.gap : "";
    this.#last[kind] = { id, gap: gapAfter(rest) };
    this.#options.send({
      sessionUpdate: kind === "message" ? "agent_message_chunk" : "agent_thought_chunk",
      ...(kind === "message" ? { messageId: id } : {}),
      content: { type: "text", text: apart + rest },
    });
  }

  /** The model is silent while its agents and commands work on. A chat shows a reply up to its last space, so the line
   * it is in ends here. */
  rest(): void {
    const last = this.#last.message;
    if (last?.gap !== "\n\n") return;
    last.gap = "\n";
    this.#options.send({ sessionUpdate: "agent_message_chunk", messageId: last.id, content: { type: "text", text: "\n" } });
  }

  #toolStarted(data: ToolStart): void {
    if (isHiddenTool(data)) return;
    const paths = toolPaths(data).map((path) => resolve(this.#options.cwd, path));
    const own = !data.mcpServerName;
    this.#tools.set(data.toolCallId, { output: "", sent: "", timer: null, own, shell: own && (SHELL_TOOLS.has(data.toolName) || SHELL_READERS.has(data.toolName)) });
    this.#last = {};
    this.#options.send({
      sessionUpdate: "tool_call",
      toolCallId: data.toolCallId,
      title: toolTitle(data, this.#options.mcpServerName),
      kind: data.mcpServerName ? "other" : SHELL_TOOLS.has(data.toolName) ? "execute" : EDIT_TOOLS.has(data.toolName) ? "edit" : KIND[data.toolName] ?? "other",
      status: "in_progress",
      rawInput: toolInput(data.arguments ?? {}),
      ...(paths.length ? { locations: paths.map((path) => ({ path })) } : {}),
    });
  }

  #toolOutput(toolCallId: string, text: string): void {
    const tool = this.#tools.get(toolCallId);
    if (!tool || !text) return;
    tool.output = (tool.output + text).slice(-OUTPUT_TAIL);
    tool.timer ??= setTimeout(() => {
      tool.timer = null;
      this.#showOutput(toolCallId, tool);
    }, OUTPUT_EVERY_MS);
  }

  #showOutput(toolCallId: string, tool: ToolItem): void {
    if (tool.output === tool.sent) return;
    tool.sent = tool.output;
    this.#options.send({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress", content: textContent(tool.output) });
  }

  #toolEnded(data: ToolEnd, messageWaits: boolean): void {
    const tool = this.#tools.get(data.toolCallId);
    if (!tool) return;
    if (tool.timer) clearTimeout(tool.timer);
    tool.timer = null;
    const shell = tool.shell ? shellOf(data) : undefined;
    if (shell?.exitCode !== undefined) this.shellEnded(shell.id, shell.exitCode !== 0);
    const runsOn = shell !== undefined && shell.exitCode === undefined;
    const putAside = runsOn && messageWaits && !this.#shells.has(shell.id);
    if (putAside) this.#shells.set(shell.id, data.toolCallId);
    const output = [toolOutput(data, tool.output), runsOn && !putAside ? RUNS_ON : ""].filter(Boolean).join("\n");
    const images = tool.own ? [] : (data.result?.contents ?? []).flatMap((entry) => entry.type === "image" ? [{ type: "content", content: { type: "image", data: entry.data, mimeType: entry.mimeType } }] : []);
    const edited = (data.fileEdits ?? []).map((edit) => ({ path: resolve(this.#options.cwd, edit.path) }));
    const update: AcpUpdate = {
      sessionUpdate: "tool_call_update",
      toolCallId: data.toolCallId,
      status: !data.success || (data.shellExecution !== undefined && data.shellExecution.exitCode !== 0) ? "failed" : "completed",
      rawOutput: output,
      ...(edited.length ? { locations: edited } : {}),
      ...(images.length ? { content: [...(output ? textContent(output) : []), ...images] } : {}),
    };
    const waits = putAside || (data.success && [...this.#agents.values()].some((agent) => agent.background && agent.itemId === data.toolCallId));
    if (waits) this.#held.set(data.toolCallId, update);
    else {
      this.#tools.delete(data.toolCallId);
      this.#options.send(update);
    }
    if (!tool.own) return;
    for (const image of generatedImages(data)) this.#options.send({ sessionUpdate: "agent_message_chunk", content: { type: "image", ...image } });
  }

  /** Follows the agents Copilot starts, and takes their own output: it shows as steps of the call that started them. */
  #agentEvent(event: SessionEvent): boolean {
    const { agentId } = event;
    if (event.type === "subagent.started" && agentId) {
      this.#agentStarted(agentId, event.data);
      return true;
    }
    if ((event.type === "subagent.completed" || event.type === "subagent.failed") && agentId) {
      this.#agentEnded(agentId, event.type === "subagent.failed" || event.data.cancelled === true);
      return true;
    }
    if (!agentId) return false;
    const agent = this.#agents.get(agentId);
    const step = event.type === "tool.execution_start" ? isHiddenTool(event.data) ? undefined : toolTitle(event.data, this.#options.mcpServerName)
      : event.type === "assistant.message" ? words(event.data.content) : undefined;
    if (!agent || !step || !this.#tools.has(agent.itemId)) return true;
    agent.steps = [...agent.steps, step.trim()].slice(-AGENT_STEPS_MAX);
    this.#options.send({ sessionUpdate: "tool_call_update", toolCallId: agent.itemId, status: "in_progress", content: textContent(agent.steps.join("\n")) });
    return true;
  }

  #agentStarted(agentId: string, data: Extract<SessionEvent, { type: "subagent.started" }>["data"]): void {
    const background = data.executionMode === "background";
    let itemId = data.toolCallId;
    // An agent of an agent has no call of its own here; one in the background still needs an open item while it works.
    if (background && !this.#tools.has(itemId)) {
      itemId = `agent-${agentId}`;
      const update: AcpUpdate = { sessionUpdate: "tool_call", toolCallId: itemId, title: words(data.agentDescription) ?? data.agentDisplayName, kind: "think", status: "in_progress", rawInput: {} };
      this.#tools.set(itemId, { output: "", sent: "", timer: null, own: true, shell: false });
      this.#options.send(update);
      this.#held.set(itemId, { sessionUpdate: "tool_call_update", toolCallId: itemId });
    }
    this.#agents.set(agentId, { itemId, background, steps: [] });
  }

  #agentEnded(agentId: string, failed: boolean): void {
    const agent = this.#agents.get(agentId);
    if (!agent) return;
    this.#agents.delete(agentId);
    this.#release(agent.itemId, failed, agent.steps.length ? agent.steps.join("\n") : undefined);
  }

  shellEnded(shellId: string, failed: boolean): void {
    const itemId = this.#shells.get(shellId);
    if (!itemId) return;
    this.#shells.delete(shellId);
    this.#release(itemId, failed, this.#tools.get(itemId)?.output.trimEnd() || undefined);
  }

  #release(itemId: string, failed: boolean, rawOutput: string | undefined): void {
    const update = this.#held.get(itemId), tool = this.#tools.get(itemId);
    if (!update) return;
    if (tool?.timer) clearTimeout(tool.timer);
    this.#held.delete(itemId);
    this.#tools.delete(itemId);
    this.#options.send({ ...update, status: failed ? "failed" : "completed", ...(rawOutput === undefined ? {} : { rawOutput }) });
  }
}
