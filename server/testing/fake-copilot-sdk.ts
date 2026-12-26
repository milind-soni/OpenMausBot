// A stand-in for `@microsoft/copilot-sdk`, with the calls, events and orders recorded from Copilot CLI 1.0.129. The
// Copilot engine process loads it under test. Scripted by the environment the engine hands the CLI:
//   FAKE_COPILOT      a FakeCopilot object as JSON, or a file with one, which a test may change between turns
//   FAKE_COPILOT_LOG  append one JSON line per call
//   FAKE_STREAM_SCRIPT, FAKE_STREAM_CADENCE  a scripted reply chosen by a marker in the prompt (stream-script.ts)
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { streamChunks, streamScript } from "./stream-script.ts";

/** What the model does in a turn, one after the other. */
export type FakeStep =
  | { think: string }
  /** `pace`: how many characters come at a time, and how long after each other. */
  | { say: string; pace?: { chars: number; ms: number } }
  /** A command. `asks: false` runs it as Copilot runs a read-only one. It runs until the file `until` exists, where a
   * message sent meanwhile puts it aside; `background` leaves it running from the start, until that file exists. */
  | { shell: string; output?: string; exit?: number; asks?: boolean; until?: string; background?: string }
  /** The model stops every command left running. */
  | { stopsShells: true }
  /** Any other tool. `asks` is the prompt it puts to the person first, `outside` the paths it asks about before that. An
   * `invocation` says who may answer. */
  | { tool: string; args?: Record<string, unknown>; server?: string; asks?: Record<string, unknown>; outside?: string[]; outsideInvocation?: Record<string, unknown>; result?: Record<string, unknown> }
  /** A real call of a tool on one of the session's MCP servers, whose answer the model says. Without `call`: what every
   * server offers, one line per server. */
  | { mcp: string; call: string; args?: Record<string, unknown> }
  | { mcp: "*" }
  | { ask: string; choices?: string[] }
  /** The same in the form of a session that knows no other. */
  | { question: string; choices?: string[] }
  | { elicit: Record<string, unknown> }
  /** `actions`: how Copilot offers to go on with it, the one it recommends first. */
  | { plan: string; actions?: string[] }
  /** A background agent, which works on after the reply. `until`: it ends once this file exists. */
  | { agent: string; steps: FakeStep[]; until?: string }
  /** Any event as it is. */
  | { event: { type: string; data?: Record<string, unknown>; ephemeral?: boolean; agentId?: string } }
  | { waitFor: string }
  /** A company's rule drops the next message sent meanwhile, for this reason. */
  | { refuse: string }
  | { fail: Record<string, unknown> };

/** What GitHub says of an account. */
export interface FakePerson {
  user?: Record<string, unknown>;
  quota?: Record<string, unknown>;
  /** GitHub took the login back. */
  revoked?: boolean;
}

export interface FakeCopilot {
  /** The steps for a prompt that holds the key; any other says "Hello from Copilot". */
  turns?: Record<string, FakeStep[]>;
  /** Signed out when null. "saved": the logins in Copilot's own config.json, which signing in and out changes. */
  account?: { login: string; type?: string } & FakePerson | "saved" | null;
  /** The accounts behind saved logins. */
  people?: Record<string, FakePerson>;
  /** How the next sign-in goes. The code is entered once the file `until` exists. Without a keychain it asks whether a file will do. */
  signIn?: { login?: string; until?: string; fails?: { reason: string; message: string }; keychain?: boolean };
  /** Signing out fails with this message. */
  signOutFails?: string;
  models?: Array<Record<string, unknown>>;
  /** Listing the models fails with this message. */
  modelsFail?: string;
  auto?: Record<string, unknown>;
  own?: { providers: unknown[]; models: unknown[] };
  /** The person's settings.json. */
  settings?: Record<string, unknown>;
  agents?: Array<Record<string, unknown>>;
  /** Copilot's own commands and skills, each with its answer. */
  commands?: Array<{ name: string; kind: string; answer: Record<string, unknown> }>;
  /** Messages Copilot never takes up. */
  loses?: string[];
  /** Access modes a company refuses. */
  refusedModes?: string[];
  company?: Record<string, unknown>;
  /** How long Copilot reads the company's rules, in ms. It reviews no action by itself before that. */
  rulesTake?: number;
  trusted?: boolean;
  /** How often a session counts as open elsewhere before it is free. */
  inUse?: number;
  /** The start fails with this message. */
  startFails?: string;
}

const delay = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

const MODEL = (id: string, name: string, more: Record<string, unknown> = {}) => ({
  id, name, capabilities: { supports: { vision: true }, limits: { max_prompt_tokens: 128_000 } }, ...more,
});
const MODELS = [
  MODEL("auto", "Auto"),
  MODEL("gpt-5.4", "GPT-5.4", { supportedReasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "medium", billing: { multiplier: 1 } }),
  MODEL("claude-haiku-4.5", "Claude Haiku 4.5", { billing: { multiplier: 0.33 } }),
];

interface Login { host: string; login: string; kind?: string }

class Stage {
  readonly env: Record<string, string | undefined>;
  /** Copilot's own config.json as this process read it when it started, and has changed it since. */
  #config: { loggedInUsers?: Login[]; lastLoggedInUser?: Login } = {};
  constructor(env: Record<string, string | undefined>) {
    this.env = env;
    // The CLI goes on without what a missing or broken file would say.
    try { this.#config = JSON.parse(readFileSync(this.configFile, "utf8").replace(/^\/\/.*$/gm, "")); } catch {}
  }
  get script(): FakeCopilot {
    const { FAKE_COPILOT: script = "{}" } = this.env;
    return JSON.parse(script.startsWith("{") ? script : readFileSync(script, "utf8")) as FakeCopilot;
  }
  log(call: string, details: Record<string, unknown> = {}): void {
    if (this.env.FAKE_COPILOT_LOG) appendFileSync(this.env.FAKE_COPILOT_LOG, `${JSON.stringify({ call, ...details })}\n`);
  }
  get home(): string {
    return this.env.COPILOT_HOME || join(this.env.HOME ?? ".", ".copilot");
  }
  get configFile(): string {
    return join(this.home, "config.json");
  }
  file(id: string): string {
    return join(this.home, "session-state", id, "events.jsonl");
  }
  get account(): { login: string; type?: string } & FakePerson | null {
    const { account, people } = this.script;
    if (account === undefined) return { login: "octo" };
    if (account !== "saved") return account;
    const saved = this.#config.lastLoggedInUser ?? this.#config.loggedInUsers?.[0];
    return saved ? { login: saved.login, ...people?.[saved.login] } : null;
  }
  #save(change: (logins: Login[]) => { loggedInUsers: Login[]; lastLoggedInUser?: Login }): void {
    const { loggedInUsers = [], lastLoggedInUser: _last, ...rest } = this.#config;
    this.#config = { ...rest, ...change(loggedInUsers) };
    mkdirSync(this.home, { recursive: true });
    writeFileSync(this.configFile, `// This file is managed automatically.\n${JSON.stringify(this.#config, null, 2)}\n`);
  }
  addLogin(login: string): void {
    const { lastLoggedInUser } = this.#config;
    const added = { host: "https://github.com", login, kind: "githubDotCom" };
    this.#save((logins) => ({ loggedInUsers: [...logins.filter((other) => other.login !== login), added], ...(lastLoggedInUser ? { lastLoggedInUser } : {}) }));
  }
  chooseLogin(login: string): void {
    this.#save((logins) => ({ loggedInUsers: logins, lastLoggedInUser: logins.find((other) => other.login === login) }));
  }
  /** Takes out the login in use; the next one kept takes its place. */
  dropLogin(): void {
    const { login } = this.account!;
    this.#save((logins) => ({ loggedInUsers: logins.filter((other) => other.login !== login) }));
  }
}

/** What Copilot hands on when GitHub refuses its request. */
const refusal = (status: number, statusText: string) => `GenericFailure, ${JSON.stringify({ kind: "http", status, statusText, body: "{}", headers: [] })}`;

interface Pending { id: string; clientTurnId?: string; text: string; delivery: "idle" | "steering" | "queued" }

const DENIED: Record<string, string> = {
  "approve-once": "approved", "approve-for-session": "approved-for-session", "approve-read-only-for-session": "approved-for-session",
  reject: "denied-interactively-by-user", "user-not-available": "denied-no-approval-rule-and-could-not-request-from-user",
};

class FakeSession {
  readonly sessionId: string;
  readonly #stage: Stage;
  readonly #options: any;
  readonly #listeners = new Set<(event: any) => void>();
  readonly #queue: Pending[] = [];
  readonly #tasks = new Map<string, { type: "agent" | "shell"; cancelled: boolean }>();
  #open = true;
  #running: Promise<void> | null = null;
  #stopped: false | "abort" | "interrupt" = false;
  #turn = 0;
  #calls = 0;
  #mode = "manual";
  #rulesRead = false;

  constructor(stage: Stage, sessionId: string, options: any) {
    this.#stage = stage;
    this.sessionId = sessionId;
    this.#options = options;
  }

  start(): void {
    const { company, rulesTake } = this.#stage.script;
    const read = () => {
      this.#rulesRead = true;
      this.emit("session.managed_settings_resolved", { source: company ? "server" : "none", settings: company ?? {} }, { ephemeral: true });
    };
    if (rulesTake) setTimeout(read, rulesTake); else read();
  }

  emit(type: string, data: Record<string, unknown> = {}, more: Record<string, unknown> = {}): void {
    if (!this.#open) return;
    const event = { type, data, id: randomUUID(), timestamp: new Date().toISOString(), parentId: null, ...more };
    this.#options.events?.onEvent?.(event);
    for (const listener of this.#listeners) listener(event);
  }

  on(listener: (event: any) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  async send(options: any): Promise<string> {
    this.#stage.log("send", { session: this.sessionId, prompt: options.prompt, mode: options.mode, attachments: options.attachments?.length ?? 0 });
    if (!this.#open) throw new Error("Session is disconnected");
    const id = randomUUID();
    this.#queue.push({ id, clientTurnId: options.clientTurnId, text: options.prompt, delivery: this.#running ? "queued" : "idle" });
    this.emit("pending_messages.modified", {}, { ephemeral: true });
    this.#running ??= delay(1).then(() => this.#run()).finally(() => {
      this.#running = null;
    });
    return id;
  }

  async sendAndWait(options: any): Promise<unknown> {
    let reply: unknown, failure: Error | undefined;
    const off = this.on((event) => {
      if (event.type === "assistant.message") reply = event;
      if (event.type === "session.error") failure = new Error(event.data.message);
    });
    await this.send(options);
    await this.#running;
    off();
    if (failure) throw failure;
    return reply;
  }

  async abort(): Promise<void> {
    this.#stage.log("abort", { session: this.sessionId });
    for (const [id, task] of this.#tasks) if (task.type === "agent") this.#endAgent(id, true);
    this.#queue.length = 0;
    if (this.#running) this.#stopped = "abort";
  }

  async disconnect(): Promise<void> {
    this.#stage.log("disconnect", { session: this.sessionId });
    this.#open = false;
    this.#stopped = "abort";
  }

  // The agent loop

  async #run(): Promise<void> {
    for (let message = this.#queue.shift(); message; message = this.#queue.shift()) {
      this.#stopped = false;
      if (this.#lost(message)) continue;
      this.#take(message);
      this.emit("assistant.turn_start", { turnId: String(this.#turn), interactionId: message.id });
      this.emit("session.usage_info", { tokenLimit: 128_000, currentTokens: 13_000 + 100 * this.#turn }, { ephemeral: true });
      await this.#play(this.#steps(message.text), message);
      this.emit("assistant.turn_end", { turnId: String(this.#turn++) });
      if (this.#stopped) break;
    }
    const aborted = this.#stopped !== false;
    if (aborted) this.emit("abort", { reason: "user_initiated" });
    this.emit("assistant.idle", aborted ? { aborted } : {}, { ephemeral: true });
    if (!this.#tasks.size) this.emit("session.idle", { mode: "interactive", ...(aborted ? { aborted } : {}) }, { ephemeral: true });
    this.#stopped = false;
    if (this.#queue.length) return this.#run();
  }

  #lost({ text }: Pending): boolean {
    return this.#stage.script.loses?.includes(text) === true;
  }

  #take(message: Pending): void {
    this.emit("user.message", { content: message.text, messageId: message.id, clientTurnId: message.clientTurnId, delivery: message.delivery });
  }

  #steps(text: string): FakeStep[] {
    const scripted = streamScript(text);
    if (scripted) {
      return scripted.steps.map((step) => "tool" in step ? { shell: step.tool, asks: false } : "fail" in step ? { fail: { message: step.fail } } : "say" in step ? { ...step, pace: scripted } : step);
    }
    const script = Object.entries(this.#stage.script.turns ?? {}).find(([key]) => text.includes(key));
    return script ? script[1] : [{ say: "Hello from Copilot" }];
  }

  async #until(path: string, stopped: () => boolean): Promise<void> {
    while (!existsSync(path) && !stopped()) await delay(5);
  }

  async #play(steps: FakeStep[], message: Pending, agentId?: string): Promise<void> {
    const more = agentId ? { agentId } : {};
    const stopped = () => agentId ? this.#tasks.get(agentId)?.cancelled !== false : this.#stopped !== false;
    for (const step of steps) {
      await delay(1);
      if (stopped()) return;
      if ("refuse" in step) {
        const refused = this.#queue.shift();
        this.emit("session.warning", { warningType: "policy_blocked", message: step.refuse, originatingMessageId: refused?.id });
        continue;
      }
      // A message sent meanwhile is read between two steps.
      while (!agentId && this.#queue.length) {
        const steer = this.#queue.shift()!;
        if (this.#lost(steer)) continue;
        this.#take({ ...steer, delivery: "steering" });
        await this.#play(this.#steps(steer.text), steer);
      }
      if ("think" in step) {
        const reasoningId = randomUUID();
        this.emit("assistant.reasoning_delta", { reasoningId, deltaContent: step.think }, { ephemeral: true, ...more });
        this.emit("assistant.reasoning", { reasoningId, content: step.think }, { ephemeral: true, ...more });
      } else if ("say" in step) {
        const messageId = randomUUID(), { chars, ms } = step.pace ?? { chars: Math.ceil(step.say.length / 2) || 1, ms: 0 };
        for (const deltaContent of agentId ? [] : streamChunks(step.say, chars)) {
          this.emit("assistant.message_delta", { messageId, deltaContent }, { ephemeral: true });
          if (ms) await delay(ms);
          if (stopped()) return;
        }
        this.emit("assistant.usage", { model: "fake", inputTokens: 1200, outputTokens: 34, cacheReadTokens: 1000, cacheWriteTokens: 0, finishReason: "stop", contentFilterTriggered: false }, { ephemeral: true, ...more });
        this.emit("assistant.message", { messageId, originatingMessageId: message.id, content: step.say, toolRequests: [] }, more);
      } else if ("shell" in step) {
        await this.#shell(step, more);
      } else if ("stopsShells" in step) {
        for (const [shellId, task] of this.#tasks) if (task.type === "shell") this.#stopShell(shellId);
      } else if ("tool" in step) {
        await this.#tool(step, more);
      } else if ("mcp" in step) {
        const say = await this.#mcp(step).catch((error: Error) => `failed: ${error.message}`);
        this.emit("assistant.message", { messageId: randomUUID(), originatingMessageId: message.id, content: `${say}\n`, toolRequests: [] }, more);
      } else if ("ask" in step) {
        await this.#elicit({ message: step.ask, requestedSchema: { type: "object", properties: { answer: { type: "string", ...(step.choices ? { enum: step.choices } : {}) } } } }, "ask_user", more);
      } else if ("question" in step) {
        const answer = await this.#options.interaction.onUserInputRequest({ requestId: randomUUID(), ...step }, { sessionId: this.sessionId });
        this.#stage.log("userInput", { answer });
      } else if ("elicit" in step) {
        await this.#elicit(step.elicit, undefined, more);
      } else if ("plan" in step) {
        const requestId = randomUUID(), { actions = ["interactive"] } = step;
        const answer = await this.#options.interaction.onExitPlanModeRequest({ requestId, summary: "A plan", planContent: step.plan, actions, recommendedAction: actions[0] }, { sessionId: this.sessionId });
        this.#stage.log("plan", { answer });
      } else if ("agent" in step) {
        this.#agent(step, message);
      } else if ("event" in step) {
        this.emit(step.event.type, step.event.data, { ephemeral: step.event.ephemeral, agentId: step.event.agentId ?? agentId });
      } else if ("waitFor" in step) {
        await this.#until(step.waitFor, stopped);
      } else {
        this.emit("session.error", { errorType: "query", message: "Copilot failed", originatingMessageId: message.id, ...step.fail }, more);
        return;
      }
    }
  }

  // Tools

  #callId(): string {
    return `call_${this.#calls++}`;
  }

  async #permission(request: Record<string, unknown>, promptRequest: Record<string, unknown>, more: Record<string, unknown>): Promise<boolean> {
    const requestId = randomUUID();
    this.emit("permission.requested", { requestId, permissionRequest: request, promptRequest }, more);
    const answer = await this.#options.permissions.onRequest(request, { sessionId: this.sessionId, requestId, promptRequest, hostAutoApprovalAllowed: true, canAcceptAssistedApproval: false, ...(promptRequest.invocation as object | undefined) });
    const decision = answer.kind === "attributed" ? answer.result : answer;
    this.#stage.log("permission", { toolCallId: request.toolCallId, prompt: promptRequest.kind, answer });
    this.emit("permission.completed", { requestId, toolCallId: request.toolCallId, result: { kind: this.#stopped ? "cancelled" : DENIED[decision.kind] ?? decision.kind } }, more);
    return !this.#stopped && decision.kind.startsWith("approve");
  }

  async #shell(step: Extract<FakeStep, { shell: string }>, more: Record<string, unknown>): Promise<void> {
    const toolCallId = this.#callId(), command = step.shell;
    this.emit("tool.execution_start", { toolCallId, toolName: "bash", arguments: { command, description: "Run it", ...(step.background ? { mode: "async" } : {}) }, toolTitle: "Running command" }, more);
    const words = { toolCallId, fullCommandText: command, intention: "Run it" };
    const allowed = step.asks === false || await this.#permission({ kind: "shell", ...words }, { kind: "commands", ...words, commandIdentifiers: [command.split(" ")[0]], canOfferSessionApproval: true }, more);
    if (!allowed) return this.#refused(toolCallId, more);
    const output = step.output ?? "", exitCode = step.exit ?? 0;
    const print = () => { if (output) this.emit("tool.shell_output", { toolCallId, stream: "stdout", text: output, sequence: 0 }, { ephemeral: true, ...more }); };
    const runsOn = (until: string, words: string) => {
      const shellId = this.#background(until, exitCode, output, print);
      this.emit("tool.execution_complete", { toolCallId, success: true, result: { content: `<command ${words} shellId: ${shellId}>`, structuredContent: { shellId } } }, more);
    };
    if (step.background) return runsOn(step.background, "started in background with");
    if (step.until) await this.#until(step.until, () => this.#stopped !== false || this.#queue.length > 0);
    if (step.until && this.#queue.length) return runsOn(step.until, "moved to background for a new user message with");
    print();
    const content = `${output}<shellId: 0 completed with exit code ${exitCode}>`;
    this.emit("tool.execution_complete", { toolCallId, success: true, shellExecution: { exitCode }, result: { content, contents: [{ type: "shell_exit", shellId: "0", exitCode }, { type: "text", text: content }] } }, more);
  }

  /** A command left running. When it ends Copilot reads what it printed and starts a turn of its own. */
  #background(until: string, exitCode: number, output: string, print: () => void): string {
    const shellId = String(this.#calls);
    this.#tasks.set(shellId, { type: "shell", cancelled: false });
    void this.#until(until, () => this.#tasks.get(shellId)?.cancelled !== false || !this.#open).then(async () => {
      if (!this.#tasks.delete(shellId) || !this.#open) return;
      print();
      this.emit("session.background_tasks_changed", {}, { ephemeral: true });
      await delay(10);
      this.emit("system.notification", { content: "Shell command has completed", kind: { type: "shell_completed", shellId, exitCode } });
      const toolCallId = this.#callId();
      this.emit("tool.execution_start", { toolCallId, toolName: "read_bash", arguments: { shellId, delay: 0 } });
      this.emit("tool.execution_complete", { toolCallId, success: true, result: { content: `${output}<shellId: ${shellId} completed with exit code ${exitCode}>`, contents: [{ type: "shell_exit", shellId, exitCode }], structuredContent: { shellId } } });
      this.#own([{ say: "The command finished." }]);
    });
    return shellId;
  }

  #stopShell(shellId: string): void {
    const toolCallId = this.#callId();
    this.emit("tool.execution_start", { toolCallId, toolName: "stop_bash", arguments: { shellId }, toolTitle: "Stop shell" });
    this.#tasks.delete(shellId);
    this.emit("session.background_tasks_changed", {}, { ephemeral: true });
    this.emit("tool.execution_complete", { toolCallId, success: true, result: { content: `<command with id: ${shellId} stopped>`, structuredContent: { shellId } } });
  }

  /** A turn nobody asked for. */
  #own(steps: FakeStep[]): void {
    const play = async () => {
      await this.#running;
      this.emit("assistant.turn_start", { turnId: String(this.#turn) });
      await delay(20);
      await this.#play(steps, { id: randomUUID(), text: "", delivery: "idle" });
      this.emit("assistant.turn_end", { turnId: String(this.#turn++) });
      const aborted = this.#stopped !== false;
      if (aborted) this.emit("agent.interrupted", { activity: "model_call" });
      this.emit("assistant.idle", aborted ? { aborted } : {}, { ephemeral: true });
      if (!this.#tasks.size) this.emit("session.idle", { mode: "interactive" }, { ephemeral: true });
      this.#stopped = false;
      if (this.#queue.length) await this.#run();
    };
    const turn: Promise<void> = play().finally(() => { if (this.#running === turn) this.#running = null; });
    this.#running = turn;
  }

  async #tool(step: Extract<FakeStep, { tool: string }>, more: Record<string, unknown>): Promise<void> {
    const toolCallId = this.#callId();
    const server = step.server ? { mcpServerName: step.server, mcpConfigServerName: step.server, mcpToolName: step.tool, toolTitle: step.tool } : {};
    this.emit("tool.execution_start", { toolCallId, toolName: step.server ? `${step.server}-${step.tool}` : step.tool, arguments: step.args ?? {}, ...server }, more);
    const request = { toolCallId, kind: String(step.asks?.kind ?? "custom-tool"), ...step.args };
    if (step.outside && !await this.#permission(request, { kind: "path", accessKind: "read", paths: step.outside, toolCallId, invocation: step.outsideInvocation }, more)) return this.#refused(toolCallId, more);
    if (step.asks && !await this.#permission(request, { toolCallId, ...step.asks }, more)) return this.#refused(toolCallId, more);
    const { success = true, ...result } = step.result ?? {};
    this.emit("tool.execution_complete", { toolCallId, success, result: { content: "done", contents: [], ...result } }, more);
  }

  async #mcp(step: { mcp: string; call?: string; args?: Record<string, unknown> }): Promise<string> {
    const servers: Record<string, any> = this.#options.mcp?.servers ?? {};
    const connected = async <T>(name: string, use: (client: Client) => Promise<T>): Promise<T> => {
      const server = servers[name];
      if (!server) throw new Error(`there is no MCP server ${name}`);
      // Loading these takes longer than all the rest of a test.
      const [{ Client }, { StdioClientTransport }, { StreamableHTTPClientTransport }] = await Promise.all([
        import("@modelcontextprotocol/sdk/client/index.js"), import("@modelcontextprotocol/sdk/client/stdio.js"), import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
      ]);
      const client = new Client({ name: "github-copilot-developer", version: "1.0.0" });
      await client.connect(server.type === "stdio"
        ? new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env as Record<string, string>, ...server.env }, stderr: "ignore" })
        : new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }));
      try { return await use(client); } finally { await client.close(); }
    };
    if (step.call) {
      const { call, args = {} } = step;
      const { content } = await connected(step.mcp, (client) => client.callTool({ name: call, arguments: args }));
      return (content as Array<{ text?: string }>).map(({ text }) => text ?? "").join("");
    }
    const offered = await Promise.all(Object.keys(servers).map((name) => connected(name, (client) => client.listTools())
      .then(({ tools }) => `${name}: ${tools.map((tool) => tool.name).join(",")}`, (error: Error) => `${name} failed: ${error.message}`)));
    return offered.join("\n") || "no MCP servers";
  }

  #refused(toolCallId: string, more: Record<string, unknown>): void {
    this.emit("tool.execution_complete", { toolCallId, success: false, error: { message: "The user declined this action.", code: "denied" } }, more);
  }

  async #elicit(request: Record<string, unknown>, tool: string | undefined, more: Record<string, unknown>): Promise<void> {
    const requestId = randomUUID(), toolCallId = this.#callId();
    if (tool) this.emit("tool.execution_start", { toolCallId, toolName: tool, arguments: {} }, more);
    this.emit("elicitation.requested", { requestId, ...request, toolCallId }, { ephemeral: true, ...more });
    const answer = await this.#options.interaction.onElicitationRequest({ sessionId: this.sessionId, requestId, ...request });
    this.#stage.log("elicitation", { answer });
    this.emit("elicitation.completed", { requestId, action: answer.action }, { ephemeral: true, ...more });
    if (tool) this.emit("tool.execution_complete", { toolCallId, success: true, result: { content: JSON.stringify(answer.content ?? {}) } }, more);
  }

  // Agents

  #agent(step: Extract<FakeStep, { agent: string }>, message: Pending): void {
    const toolCallId = this.#callId(), agentId = randomUUID();
    this.emit("tool.execution_start", { toolCallId, toolName: "task", arguments: { description: step.agent, agent_type: "general-purpose", mode: "background" } });
    this.#tasks.set(agentId, { type: "agent", cancelled: false });
    this.emit("subagent.started", { toolCallId, agentName: "general-purpose", agentDisplayName: "worker", agentDescription: step.agent, executionMode: "background" }, { agentId });
    this.emit("tool.execution_complete", { toolCallId, success: true, result: { content: `Agent started in background with agent_id: ${agentId}` } });
    void (async () => {
      if (step.until) await this.#until(step.until, () => this.#tasks.get(agentId)?.cancelled !== false);
      await this.#play(step.steps, message, agentId);
      if (!this.#endAgent(agentId, false)) return;
      await delay(5);
      this.emit("system.notification", { content: "Agent is idle", kind: { type: "agent_idle", agentId } });
      this.#own([{ say: "The agent is done." }]);
    })();
  }

  #endAgent(agentId: string, cancelled: boolean): boolean {
    const task = this.#tasks.get(agentId);
    if (!task || !this.#open) return false;
    task.cancelled = true;
    this.#tasks.delete(agentId);
    this.emit("subagent.completed", { toolCallId: "", agentName: "general-purpose", agentDisplayName: "worker", ...(cancelled ? { cancelled } : {}) }, { agentId });
    return true;
  }

  readonly rpc = {
    account: { setActive: async ({ accountId }: { accountId: string }) => { this.#stage.log("setActive", { accountId }); this.#stage.chooseLogin(accountId); } },
    permissions: {
      setMode: async ({ mode }: { mode: string }) => {
        this.#stage.log("setMode", { mode });
        const success = (mode !== "assisted" || this.#rulesRead) && !this.#stage.script.refusedModes?.includes(mode);
        if (success) this.#mode = mode;
        return { success };
      },
      configure: async (options: unknown) => {
        this.#stage.log("configure", { mode: this.#mode, options });
        return { success: true };
      },
      folderTrust: { isTrusted: async () => ({ trusted: this.#stage.script.trusted === true }) },
    },
    metadata: { getWorkingDirectoryContext: async ({ cwd }: { cwd: string }) => ({ cwd }) },
    options: { update: async (options: unknown) => { this.#stage.log("options", { options }); return { success: true }; } },
    mcp: {
      enable: async ({ serverName }: { serverName: string }) => { this.#stage.log("mcp.enable", { serverName }); },
      disable: async ({ serverName }: { serverName: string }) => { this.#stage.log("mcp.disable", { serverName }); },
    },
    tasks: {
      list: async () => ({ tasks: [...this.#tasks].map(([id, { type }]) => ({ id, type, status: "running" })) }),
      cancel: async ({ id }: { id: string }) => {
        this.#stage.log("cancel", { type: this.#tasks.get(id)?.type });
        const task = this.#tasks.get(id);
        if (task?.type === "agent") return { cancelled: this.#endAgent(id, true) };
        if (task) task.cancelled = true;
        return { cancelled: this.#tasks.delete(id) };
      },
    },
    model: {
      switchTo: async (options: Record<string, unknown>) => {
        this.#stage.log("switchTo", options);
        const { account } = this.#stage;
        if (String(options.modelId).includes("/")) return { status: "applied" };
        if (!account) throw new Error("Request session.model.switchTo failed with message: Not authenticated. Please authenticate first.");
        if (account.user?.chat_enabled === false) throw new Error(refusal(403, "Forbidden"));
        return { status: "applied" };
      },
    },
    provider: { add: async (options: { providers: unknown[]; models: unknown[] }) => { this.#stage.log("provider.add", { providers: options.providers.length, models: options.models.length }); return { models: [] }; } },
    commands: {
      list: async () => ({ commands: (this.#stage.script.commands ?? []).map(({ name, kind }) => ({ name, kind })) }),
      invoke: async ({ name, input }: { name: string; input: string }) => {
        const { answer } = this.#stage.script.commands!.find((command) => command.name === name)!;
        return answer.kind === "agent-prompt" ? { ...answer, prompt: `${String(answer.prompt)} ${input}`.trim() } : answer;
      },
    },
    plan: { readSqlTodos: async () => ({ rows: [{ title: "Read the brief", status: "done" }, { title: "Write the report", status: "in_progress" }] }) },
    interruptMainTurn: async () => {
      this.#stage.log("interruptMainTurn", { session: this.sessionId });
      if (this.#running) this.#stopped = "interrupt";
      return {};
    },
  };
}

export const RuntimeConnection = {
  forSpawnedStdio: (options: Record<string, unknown>) => ({ kind: "spawned-stdio", ...options }),
};

export class CopilotClient {
  readonly #stage: Stage;
  readonly #options: any;
  #inUse: number;
  #signInSteps: Array<Record<string, unknown>> = [];
  #sessions = new Map<string, FakeSession>();

  constructor(options: any) {
    this.#options = options;
    this.#stage = new Stage(options.runtime.env ?? {});
    this.#inUse = this.#stage.script.inUse ?? 0;
  }

  async start(): Promise<void> {
    const { path, args, env, workingDirectory } = this.#options.runtime;
    this.#stage.log("start", { path, args, workingDirectory, clientInfo: this.#options.clientInfo, tokens: ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "COPILOT_ALLOW_ALL"].filter((name) => env[name] !== undefined) });
    if (this.#stage.script.startFails) throw new Error(this.#stage.script.startFails);
  }

  async stop(): Promise<Error[]> {
    this.#stage.log("stop");
    return [];
  }

  async forceStop(): Promise<void> {}

  async getStatus() { return { version: "1.0.129", protocolVersion: 4 }; }

  async getAuthStatus() {
    const { account } = this.#stage;
    return account ? { isAuthenticated: true, authType: account.type ?? "user", login: account.login } : { isAuthenticated: false, statusMessage: "Not authenticated" };
  }

  #signIn(request: { kind: string; host?: string }): void {
    const { login = "octo", fails, keychain = true } = this.#stage.script.signIn ?? {};
    const page = `https://${request.host ?? "github.com"}/login/device`;
    this.#signInSteps = [
      { kind: "device-code", userCode: "ABCD-1234", verificationUri: page, expiresIn: 900, interval: 5 },
      ...(keychain || fails ? [] : [{ kind: "plaintext-consent-required" }]),
      fails ? { kind: "failed", ...fails } : { kind: "completed", account: { accountId: login } },
    ];
  }

  async createSession(options: any): Promise<FakeSession> {
    return this.#opened(randomUUID(), options, "createSession");
  }

  async resumeSession(id: string, options: any): Promise<FakeSession> {
    if (!existsSync(this.#stage.file(id))) throw new Error(`Request session.resume failed with message: Failed to load session events: Session not found: ${id}`);
    return this.#opened(id, options, "resumeSession");
  }

  #opened(id: string, options: any, call: string): FakeSession {
    this.#stage.log(call, {
      session: id, workingDirectory: options.workingDirectory, system: options.systemMessage, servers: options.mcp?.servers, disabledServers: options.mcp?.disabledServers,
      hooks: options.hooks, tools: options.tools, skills: options.skills, sandbox: options.permissions?.sandbox, coauthor: options.git?.coauthorEnabled, memory: options.state?.memory,
      configDiscovery: options.enableConfigDiscovery, switchesToAuto: options.interaction?.onAutoModeSwitchRequest?.(),
    });
    mkdirSync(join(this.#stage.file(id), ".."), { recursive: true });
    writeFileSync(this.#stage.file(id), "");
    const session = new FakeSession(this.#stage, id, options);
    this.#sessions.set(id, session);
    session.start();
    return session;
  }

  async deleteSession(id: string): Promise<void> {
    this.#stage.log("deleteSession", { session: id });
    rmSync(join(this.#stage.file(id), ".."), { recursive: true, force: true });
  }

  readonly rpc = {
    account: {
      authenticate: {
        begin: async (request: { kind: string; host?: string }) => {
          this.#stage.log("signIn", request);
          this.#signIn(request);
          return { flowId: "flow" };
        },
        advance: async ({ allowPlaintext }: { allowPlaintext?: boolean }) => {
          if (allowPlaintext === false) return { kind: "failed", reason: "storage-declined", message: "Plaintext storage was declined" };
          await delay(20);
          const step = this.#signInSteps.shift()!, { until } = this.#stage.script.signIn ?? {};
          while (until && step.kind !== "device-code" && !existsSync(until)) await delay(20);
          if (step.kind === "completed") this.#stage.addLogin((step.account as { accountId: string }).accountId);
          return step;
        },
      },
      logoutCurrent: async () => {
        this.#stage.log("signOut");
        if (this.#stage.script.signOutFails) throw new Error(this.#stage.script.signOutFails);
        this.#stage.dropLogin();
        return true;
      },
      getCurrentAuth: async () => {
        const { account } = this.#stage;
        return account ? { authInfo: { type: account.type ?? "user", host: "https://github.com", login: account.login, copilotUser: account.user } } : {};
      },
      getQuota: async () => ({ quotaSnapshots: this.#stage.account?.quota ?? {} }),
    },
    user: { settings: { get: async () => ({ settings: Object.fromEntries(Object.entries(this.#stage.script.settings ?? {}).map(([name, value]) => [name, { value, isDefault: false }])) }) } },
    agents: { discover: async () => ({ agents: this.#stage.script.agents ?? [] }) },
    mcp: { discover: async () => ({ servers: [{ name: "from-settings" }] }) },
    providers: { config: { read: async () => this.#stage.script.own ?? { providers: [], models: [] } } },
    sessions: { checkInUse: async ({ sessionIds }: { sessionIds: string[] }) => ({ inUse: this.#inUse-- > 0 ? sessionIds : [] }) },
    models: {
      list: async () => {
        const { account } = this.#stage;
        if (!account) throw new Error("Request models.list failed with message: Not authenticated. Please authenticate first.");
        if (account.revoked) throw new Error(refusal(401, "Unauthorized"));
        if (account.user?.chat_enabled === false) throw new Error(refusal(403, "Forbidden"));
        if (this.#stage.script.modelsFail) throw new Error(this.#stage.script.modelsFail);
        return { models: this.#stage.script.models ?? MODELS, ...(this.#stage.script.auto ? { auto: this.#stage.script.auto } : {}) };
      },
    },
  };
}

export const createAttributedPermissionResult = (result: unknown, decisionContext: unknown) => ({ kind: "attributed", result, decisionContext });
export const acceptAssistedApproval = () => createAttributedPermissionResult({ kind: "approve-once" }, { source: "assisted_approval", surface: "sdk", outcome: "auto_approved" });
