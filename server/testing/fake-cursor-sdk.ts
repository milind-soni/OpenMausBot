// A stand-in for `@cursor/sdk` with the SDK's own shapes (Agent.create/resume → send → Run, Cursor.auth.login), loaded
// by the Grok Build engine process under test. Scripted by environment variables:
//   FAKE_GROK_BUILD_LOG        append one JSON line per call (never a key: only whether one was given, and its last 4)
//   FAKE_GROK_BUILD_REPLY      the reply text (default "Hello from Grok Build"); "{prompt}" is replaced by the prompt
//   FAKE_GROK_BUILD_TOOL       "shell" | "todos" | "mcp-image" | "task" | "background-task"
//   FAKE_GROK_BUILD_FAIL       a send's run ends in this error message
//   FAKE_GROK_BUILD_FAIL_CODE  with FAKE_GROK_BUILD_FAIL: the run error's code (the backend's, e.g. plan_required)
//   FAKE_GROK_BUILD_AUTH_FAIL  "1": Agent.create throws the SDK's AuthenticationError
//   FAKE_GROK_BUILD_GATE       the run waits until this file exists before it finishes
//   FAKE_GROK_BUILD_STEER      "complete_delivered" | "revert_to_followup": what run.steer answers
//   FAKE_GROK_BUILD_AUTO_SUMMARY  "1": a send streams summary messages; onDelta does not see them
//   FAKE_GROK_BUILD_SUMMARIZE_GATE  summarize waits until this file exists, or until the run is cancelled
//   FAKE_GROK_BUILD_SUMMARIZE_CANCELLED  "1": summarize finishes as cancelled
//   FAKE_GROK_BUILD_LOGIN_MS   how long the login waits before it mints its key (default 50)
//   FAKE_GROK_BUILD_LOGIN_FAIL the login throws this message
import fs, { appendFileSync, existsSync } from "node:fs";
const steeredWords = (text: string) => text.replace(/\[OpenMausBot: this is a modification of the task already in progress,[^\]]*\]\n\n/u, "");
import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";

type Delta = Record<string, unknown> & { type: string };

function log(entry: Record<string, unknown>): void {
  if (process.env.FAKE_GROK_BUILD_LOG) appendFileSync(process.env.FAKE_GROK_BUILD_LOG, `${JSON.stringify(entry)}\n`);
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class NamedError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}

export class JsonlLocalAgentStore {
  readonly rootDir: string;
  constructor(rootDir: string) {
    this.rootDir = rootDir;
  }
}

function keyFacts(options: { apiKey?: unknown }): Record<string, unknown> {
  return typeof options.apiKey === "string" ? { apiKey: true, keyEnd: options.apiKey.slice(-4) } : { apiKey: false };
}

function policyFacts(options: any): Record<string, unknown> {
  return {
    model: options.model?.id,
    params: options.model?.params,
    maxMode: options.model?.maxMode,
    cwd: options.local?.cwd,
    sandbox: options.local?.sandboxOptions?.enabled,
    autoReview: options.local?.autoReview,
    settingSources: options.local?.settingSources,
    subagentInherit: options.local?.subagentInherit !== undefined,
    store: Boolean(options.local?.store?.rootDir),
    mcpServers: Object.keys(options.mcpServers ?? {}),
    tools: options.tools ?? null,
    disallowedTools: options.disallowedTools ?? null,
    envKeys: ["CURSOR_API_KEY", "GROK_BUILD_API_KEY"].filter((name) => process.env[name] !== undefined),
  };
}

function playTask(emit: (update: Delta) => void, isBackground: boolean): void {
  const parent = { callId: "task-1", modelCallId: "m1" };
  const task = { type: "task", args: {
    description: "Read the brief", prompt: "Summarize the brief", subagentType: { kind: "explore" }, model: "auto",
  } };
  const nested = (taskUpdate: Delta) => emit({ type: "tool-call-delta", ...parent, taskUpdate });
  emit({ type: "tool-call-started", ...parent, toolCall: task });
  nested({ type: "text-delta", text: "Checking the file" });
  const read = { type: "read", args: { path: "brief.md" } };
  const child = { callId: "read-1", modelCallId: "m2" };
  const result = { status: "success", value: { content: "draft", totalLines: 1, fileSize: 5 } };
  nested({ type: "tool-call-started", ...child, toolCall: read });
  nested({ type: "tool-call-completed", ...child, toolCall: { ...read, result } });
  nested({ type: "partial-tool-call", ...child, toolCall: read });
  const value = {
    agentId: "child-id", isBackground, backgroundReason: isBackground ? "agentRequest" : "unspecified",
    ...(!isBackground ? { resultSuffix: "Brief reviewed" } : {}),
  };
  emit({ type: "tool-call-completed", ...parent, toolCall: { ...task, result: { status: "success", value } } });
  if (isBackground) nested({ type: "text-delta", text: "Background report" });
}

class FakeRun {
  readonly id = `run-${randomUUID()}`;
  readonly agentId: string;
  status: "running" | "finished" | "error" | "cancelled" = "running";
  cancelled = false;
  private steered: string[] = [];
  private finished: Promise<Record<string, unknown>>;
  private readonly streamed: unknown[] = [];
  private readonly streamWait: Array<() => void> = [];
  private streamEnded = false;

  constructor(agentId: string, text: string, onDelta: ((args: { update: Delta }) => void) | undefined) {
    this.agentId = agentId;
    this.finished = this.play(text, onDelta).finally(() => {
      this.streamEnded = true;
      for (const wake of this.streamWait.splice(0)) wake();
    });
  }

  private pushStream(message: unknown): void {
    this.streamed.push(message);
    for (const wake of this.streamWait.splice(0)) wake();
  }

  private async play(text: string, onDelta: ((args: { update: Delta }) => void) | undefined): Promise<Record<string, unknown>> {
    const emit = (update: Delta) => onDelta?.({ update });
    await delay(5);
    if (text === "" && onDelta === undefined) {
      this.pushStream({ type: "summary", agent_id: this.agentId, run_id: this.id, status: "running" });
      if (this.cancelled || process.env.FAKE_GROK_BUILD_SUMMARIZE_CANCELLED === "1") {
        this.status = "cancelled";
        return { id: this.id, status: "cancelled" };
      }
      this.pushStream({ type: "summary", agent_id: this.agentId, run_id: this.id, status: "completed" });
      this.status = "finished";
      return { id: this.id, status: "finished", result: "summary" };
    }
    emit({ type: "thinking-delta", text: "Thinking it over. " });
    if (process.env.FAKE_GROK_BUILD_AUTO_SUMMARY === "1") {
      this.pushStream({ type: "summary", agent_id: this.agentId, run_id: this.id, status: "running" });
      this.pushStream({ type: "summary", agent_id: this.agentId, run_id: this.id, status: "completed" });
    }
    const tool = process.env.FAKE_GROK_BUILD_TOOL;
    if (tool === "write") {
      const call = { type: "write", args: { path: "/work/note.txt", fileText: "hello" } };
      emit({ type: "partial-tool-call", callId: "w", modelCallId: "m1", toolCall: { type: "write", args: { ...call.args, fileText: "he" } } });
      emit({ type: "tool-call-started", callId: "w", modelCallId: "m1", toolCall: call });
      emit({ type: "tool-call-completed", callId: "w", modelCallId: "m1", toolCall: { ...call, result: { status: "success", value: {} } } });
      emit({ type: "summary-started" });
      emit({ type: "summary-completed" });
    } else if (tool === "shell") {
      const call = { type: "shell", args: { command: "echo hi" } };
      emit({ type: "tool-call-started", callId: "call-1", modelCallId: "m1", toolCall: call });
      emit({ type: "tool-call-completed", callId: "call-1", modelCallId: "m1", toolCall: { ...call, result: { status: "success", value: { exitCode: 0, signal: "", stdout: "hi\n", stderr: "", executionTime: 1 } } } });
    } else if (tool === "task" || tool === "background-task") {
      playTask(emit, tool === "background-task");
    } else if (tool === "todos") {
      const call = { type: "updateTodos", args: { todos: [{ content: "Read the brief", status: "completed" }, { content: "Write the report", status: "inProgress" }] } };
      emit({ type: "tool-call-started", callId: "call-2", modelCallId: "m1", toolCall: call });
      emit({ type: "tool-call-completed", callId: "call-2", modelCallId: "m1", toolCall: { ...call, result: { status: "success", value: { todos: call.args.todos, totalCount: 2 } } } });
    } else if (tool === "mcp-image") {
      const call = { type: "mcp", args: { providerIdentifier: "browser", toolName: "screenshot", args: {} } };
      emit({ type: "tool-call-started", callId: "call-3", modelCallId: "m1", toolCall: call });
      emit({ type: "tool-call-completed", callId: "call-3", modelCallId: "m1", toolCall: { ...call, result: { status: "success", value: { content: [{ image: { data: "iVBORw0KGgo=", mimeType: "image/png" } }], isError: false } } } });
    }
    const gate = process.env.FAKE_GROK_BUILD_GATE;
    if (gate) {
      emit({ type: "text-delta", text: "working " });
      while (!existsSync(gate) && !this.cancelled) await delay(20);
    }
    if (this.cancelled) {
      this.status = "cancelled";
      return { id: this.id, status: "cancelled" };
    }
    const reply = (process.env.FAKE_GROK_BUILD_REPLY ?? "Hello from Grok Build").replace("{prompt}", text);
    emit({ type: "text-delta", text: reply });
    for (const steer of this.steered) emit({ type: "text-delta", text: ` (steered: ${steer})` });
    const usage = { inputTokens: 120, outputTokens: 30, cacheReadTokens: 40, cacheWriteTokens: 0 };
    emit({ type: "model-call-completed", modelCallId: "m1", usage });
    emit({ type: "turn-ended", usage });
    if (process.env.FAKE_GROK_BUILD_FAIL) {
      this.status = "error";
      return { id: this.id, status: "error", error: { message: process.env.FAKE_GROK_BUILD_FAIL, ...(process.env.FAKE_GROK_BUILD_FAIL_CODE ? { code: process.env.FAKE_GROK_BUILD_FAIL_CODE } : {}) } };
    }
    this.status = "finished";
    return { id: this.id, status: "finished", result: reply, usage: { ...usage, totalTokens: 150 } };
  }

  wait() { return this.finished; }

  async cancel() {
    log({ call: "cancel", run: this.id });
    this.cancelled = true;
  }

  async steer(text: string) {
    log({ call: "steer", text });
    const outcome = process.env.FAKE_GROK_BUILD_STEER ?? "revert_to_followup";
    if (outcome === "complete_delivered") this.steered.push(steeredWords(text));
    return outcome;
  }

  async *stream() {
    let index = 0;
    while (true) {
      while (index < this.streamed.length) yield this.streamed[index++];
      if (this.streamEnded) return;
      await new Promise<void>((resolve) => this.streamWait.push(resolve));
    }
  }
  supports() { return true; }
  unsupportedReason() { return undefined; }
  onDidChangeStatus() { return () => {}; }
}

class FakeAgent {
  readonly agentId: string;
  model: { id: string } | undefined;

  constructor(agentId: string, options: any) {
    this.agentId = agentId;
    this.model = options.model;
  }

  async send(message: string | { text: string; images?: unknown[] }, options: any = {}) {
    const text = typeof message === "string" ? message : message.text;
    const images = typeof message === "string" ? 0 : message.images?.length ?? 0;
    log({
      call: "send", agentId: this.agentId, text, images, model: options.model?.id, params: options.model?.params,
      maxMode: options.model?.maxMode, mode: options.mode, mcpServers: Object.keys(options.mcpServers ?? {}),
    });
    if (options.model) this.model = options.model;
    return new FakeRun(this.agentId, text, options.onDelta);
  }

  async summarize() {
    log({ call: "summarize", agentId: this.agentId });
    const gate = process.env.FAKE_GROK_BUILD_SUMMARIZE_GATE;
    if (gate) while (!existsSync(gate)) await delay(20);
    return new FakeRun(this.agentId, "", undefined);
  }

  close() { log({ call: "close", agentId: this.agentId }); }
  async reload() {}
}

export const Agent = {
  async create(options: any) {
    log({ call: "create", ...keyFacts(options), ...policyFacts(options) });
    if (process.env.FAKE_GROK_BUILD_AUTH_FAIL === "1") throw new NamedError("AuthenticationError", "Invalid API key");
    return new FakeAgent(`agent-${randomUUID()}`, options);
  },
  async resume(agentId: string, options: any) {
    log({ call: "resume", agentId, ...keyFacts(options), ...policyFacts(options) });
    if (!agentId.startsWith("agent-")) throw new NamedError("AgentNotFoundError", `Agent ${agentId} not found`);
    return new FakeAgent(agentId, options);
  },
};

function simulateWindowsLogin(busyRenames: number, busyRemoves: number): void {
  Object.defineProperty(process, "platform", { value: "win32" });
  const rename = fs.renameSync;
  const rm = fs.rmSync;
  fs.chmodSync = () => { throw new Error("Unexpected chmod on Windows"); };
  fs.renameSync = (from, to) => {
    log({ call: "rename" });
    if (busyRenames-- > 0) throw Object.assign(new Error("pending file busy"), { code: "EBUSY" });
    rename(from, to);
  };
  fs.rmSync = (target, options) => {
    log({ call: "rm" });
    if (busyRemoves-- > 0) throw Object.assign(new Error("staged file busy"), { code: "EPERM" });
    rm(target, options);
  };
  syncBuiltinESMExports();
}

export const Cursor = {
  models: {
    async list() { return JSON.parse(process.env.FAKE_GROK_BUILD_MODELS ?? "[]"); },
  },
  auth: {
    async login(options: { store?: { save(credentials: unknown): Promise<void> } | null; onLoginUrl?: (url: string) => void; openBrowser?: unknown; apiKeyName?: unknown }) {
      log({ call: "login", openBrowser: options.openBrowser, apiKeyName: options.apiKeyName, store: Boolean(options.store) });
      options.onLoginUrl?.(`https://cursor.com/loginDeepControl?challenge=${"c".repeat(43)}&uuid=${randomUUID()}&mode=login&redirectTarget=sdk`);
      await delay(Number(process.env.FAKE_GROK_BUILD_LOGIN_MS ?? 50));
      if (process.env.FAKE_GROK_BUILD_LOGIN_FAIL) throw new NamedError("CursorSdkError", process.env.FAKE_GROK_BUILD_LOGIN_FAIL);
      const credentials = { version: 1, backendUrl: "https://api2.cursor.sh", apiKey: "key_fake_minted_9z9z", email: "person@example.com", apiKeyExpiresAtMs: Date.now() + 86_400_000, createdAtMs: Date.now() };
      const busy = process.env.FAKE_GROK_BUILD_LOGIN_WIN32_BUSY;
      const busyRm = process.env.FAKE_GROK_BUILD_LOGIN_WIN32_RM_BUSY;
      if (busy || busyRm) simulateWindowsLogin(Number(busy ?? 0), Number(busyRm ?? 0));
      await options.store?.save(credentials);
      return { apiKey: credentials.apiKey, email: credentials.email, apiKeyExpiresAtMs: credentials.apiKeyExpiresAtMs };
    },
  },
};
