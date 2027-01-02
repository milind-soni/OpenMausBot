// One OpenMausBot chat on one Copilot session: its settings, its turns, and what Copilot asks the person meanwhile.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type {
  AttributedPermissionResult, CopilotClient, CopilotSession, ElicitationContext, ElicitationHandlerResult, ExitPlanModeRequest, ExitPlanModeResult,
  PermissionHandlerInvocation, PermissionRequest, PermissionRequestResult, SessionEvent, UserInputRequest, UserInputResponse,
} from "@microsoft/copilot-sdk";
import type { AskQuestion } from "../../../shared/ask-question.ts";
import { expandCommand } from "./commands.ts";
import { chatNotice, turnFailure } from "./failures.ts";
import { ModelSelection, selectOption } from "./model-selection.ts";
import { companyModel, type CompanyModel, type ModelCatalogue } from "./models.ts";
import { addUsage, noUsage, promptMessage, type PromptResult, type TurnUsage } from "./prompt.ts";
import { consented, consentQuestion, elicitationForm, userInputPrompt } from "./questions.ts";
import { DECLINED, needsPerson, permissionAnswer, permissionCard, permissionOptions, reviewed, type PermissionCard, type PermissionChoice } from "./requests.ts";
import { asBridgeError, BridgeError, copilotError, errorText, within, type CopilotSdk } from "./sdk.ts";
import { ACCESS_LEVELS, chatOptions, projectPrograms, type AccessLevel, type ChatHandlers, type ChatSetup } from "./session-options.ts";
import { CopilotStream, planEntries, type AcpUpdate } from "./updates.ts";

/** The person's side of a chat, reached through OpenMausBot. */
export interface ChatClient {
  update(update: AcpUpdate): void;
  /** A line for the chat that is not part of the reply. */
  notice(message: string): void;
  /** The option chosen on an approval card, or undefined when nobody chose one. */
  permission(card: PermissionCard, options: ReturnType<typeof permissionOptions>): Promise<PermissionChoice | undefined>;
  /** The answers by question text and the reply as typed, or null when nobody answered. */
  ask(questions: AskQuestion[]): Promise<{ answers: Record<string, string>; text: string } | null>;
}

/** `unread`: Copilot has not taken the prompt up. `resting`: its main loop is done, though what it started may still work.
 * `idle`: nothing of it works any more. */
type TurnState = "unread" | "working" | "resting" | "idle";

interface Steer { resolve(result: PromptResult): void; reject(error: BridgeError): void }

interface Turn {
  readonly id: string;
  state: TurnState;
  stopping: boolean;
  /** It ended by itself, without a failure. */
  completed: boolean;
  /** The prompt is on its way to Copilot, so what Copilot reports can be about it. */
  handed: boolean;
  /** Agents ran in it, or a command was put aside: Copilot takes up their results by itself. */
  delegated: boolean;
  /** Copilot's id for the prompt, once it confirmed it. */
  sentId?: string;
  readonly sent: Promise<void>;
  markSent(): void;
  readonly rested: Promise<void>;
  markRested(): void;
  readonly steers: Map<string, Steer>;
  readonly noticed: Set<string>;
  readonly usage: TurnUsage;
  failure?: BridgeError;
  timer?: ReturnType<typeof setTimeout>;
  readonly done: Promise<PromptResult>;
  finish(outcome: PromptResult | BridgeError): void;
}

/** A failure is final once Copilot rests, or once nothing followed it for this long. */
const FAILURE_SETTLES_MS = 5_000;
/** How long a message may stay unread once Copilot has nothing else to do. */
const UNREAD_WAIT_MS = 10_000;
const RESULT_WAIT_MS = 3_000;
/** A command is off Copilot's list a moment before Copilot says how it ended. */
const EXIT_REPORT_MS = 300;
/** A command put aside may be a server that never ends. */
const PUT_ASIDE_WAIT_MS = 10 * 60_000;
const STOP_MS = 2_500;
const SHELL_TREES_MS = 1_000;
const COMPANY_RULES_WAIT_MS = 3_000;
/** What the main loop does after an error it got over. */
const WORK = new Set<SessionEvent["type"]>(["assistant.turn_start", "assistant.message", "assistant.message_delta", "assistant.reasoning_delta", "tool.execution_start"]);
const REQUEST_ENDS = new Set<SessionEvent["type"]>(["permission.completed", "user_input.completed", "elicitation.completed", "exit_plan_mode.completed"]);
const SANDBOX_CONFLICT = /\/sandbox configuration update violates managed policy|managed_sandbox_policy_conflict/i;
const ACCESS_REFUSED = "GitHub Copilot does not allow this access mode, usually because of a company policy. It asks before each action instead.";
const ON_OFF = [{ id: "on", label: "On" }, { id: "off", label: "Off" }];
const NOT_TAKEN = "GitHub Copilot did not take up your last message. Send it again.";

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve = () => {};
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const pause = (ms: number) => new Promise<void>((done) => { setTimeout(done, ms).unref(); });

const endProcessTree = (pid: number) => new Promise<void>((done) => {
  execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => done());
});

function openTurn(): Turn {
  const sent = deferred(), rested = deferred();
  let finish: Turn["finish"] = () => {};
  const done = new Promise<PromptResult>((resolve, reject) => {
    finish = (outcome) => outcome instanceof BridgeError ? reject(outcome) : resolve(outcome);
  });
  return {
    id: randomUUID(), state: "unread", stopping: false, completed: false, handed: false, delegated: false, steers: new Map(), noticed: new Set(),
    usage: noUsage(),
    sent: sent.promise, markSent: sent.resolve, rested: rested.promise, markRested: rested.resolve, done, finish,
  };
}

export interface CopilotChatOptions {
  sdk: CopilotSdk;
  client: CopilotClient;
  setup: ChatSetup;
  models: ModelCatalogue;
  /** An MCP server's name in OpenMausBot, from the name Copilot was given for it. */
  mcpServerName(name: string): string;
  person: ChatClient;
}

export class CopilotChat {
  readonly #sdk: CopilotSdk;
  readonly #client: CopilotClient;
  readonly #setup: ChatSetup;
  readonly #models: ModelSelection;
  readonly #mcpServerName: (name: string) => string;
  readonly #person: ChatClient;
  readonly #stream: CopilotStream;
  #opened: CopilotSession | null = null;

  #company: CompanyModel = {};
  readonly #companyRules = deferred();
  #access: AccessLevel | null = null;
  #accessRefused = false;
  #trusted = false;
  #pictures: boolean;

  #turn: Turn | null = null;
  /** Prompts given up before Copilot took them up, which it may still start. */
  readonly #abandoned = new Set<string>();
  /** What Copilot reported while no turn ran, such as a hook that failed as the session opened. */
  #notices: string[] = [];
  /** Requests out with the person, by Copilot's id for each. */
  readonly #requests = new Map<string, () => void>();
  /** Calls whose access outside the folder the person allowed: Copilot asks about the call itself next, in the same words. */
  readonly #allowedPaths = new Map<string, string>();

  constructor({ sdk, client, setup, models, mcpServerName, person }: CopilotChatOptions) {
    this.#sdk = sdk;
    this.#client = client;
    this.#setup = setup;
    this.#models = new ModelSelection(models);
    this.#mcpServerName = mcpServerName;
    this.#person = person;
    this.#pictures = setup.user.imageGeneration;
    this.#stream = new CopilotStream({ cwd: setup.cwd, mcpServerName, send: (update) => person.update(update) });
  }

  get id(): string {
    return this.#session.sessionId;
  }

  get #session(): CopilotSession {
    if (!this.#opened) throw new Error("The Copilot session is not open yet.");
    return this.#opened;
  }

  /** Opens the session: a new one, or the one `resume` names with its history. */
  async open(resume?: string): Promise<void> {
    const start = (sandbox: boolean) => {
      const options = chatOptions(this.#setup, this.#handlers(), sandbox);
      return resume ? this.#client.resumeSession(resume, { ...options, suppressResumeEvent: true }) : this.#client.createSession(options);
    };
    try {
      this.#opened = await start(true);
    } catch (error) {
      // A company may run a sandbox of its own, which the person's settings must not touch.
      const data = JSON.stringify((error as { data?: unknown }).data ?? "");
      if (!this.#setup.user.sandbox || !SANDBOX_CONFLICT.test(`${errorText(error)} ${data}`)) throw error;
      this.#opened = await start(false);
    }
  }

  async close(): Promise<void> {
    await this.#endShellTrees();
    if (this.#turn) this.#end(this.#turn, { stopReason: "cancelled" });
    await within(this.#stopTasks(), STOP_MS, "Copilot's background commands did not stop in time.").catch(() => {});
    await this.#session.disconnect();
  }

  // Settings

  get configOptions(): unknown[] {
    return [
      ...this.#models.options, selectOption("mode", "mode", this.#access ?? "ask", ACCESS_LEVELS),
      ...(this.#setup.user.imageGeneration ? [selectOption("pictures", "pictures", this.#pictures ? "on" : "off", ON_OFF)] : []),
    ];
  }

  pickModel(id: string): void {
    this.#models.pick(id);
  }

  pickLevel(level: string): void {
    this.#models.pickLevel(level);
  }

  /** Whether the chat runs on a model of the person's own, which needs no GitHub account. */
  get ownModel(): boolean {
    return this.#models.own;
  }

  /** How much of what Copilot asks for reaches the person. Full access still asks OpenMausBot, which answers for itself. */
  async setAccess(wanted: AccessLevel): Promise<void> {
    if (wanted === this.#access) return;
    const { rpc } = this.#session;
    const { user } = this.#setup;
    const setMode = async (mode: "assisted" | "manual") => (await rpc.permissions.setMode({ mode })).success;
    let level = wanted;
    if (wanted === "auto" && !await setMode("assisted")) {
      // Copilot refuses what the company may forbid until it has read its rules.
      await this.#companyModel();
      if (!await setMode("assisted")) {
        level = "ask";
        if (!this.#accessRefused) this.#notice(ACCESS_REFUSED);
        this.#accessRefused = true;
      }
    }
    if (level !== "auto" && !await setMode("manual")) throw copilotError("policy", "GitHub Copilot did not switch to asking before each action.");
    const { success } = await rpc.permissions.configure({
      paths: { unrestricted: false, includeTempDirectory: true, additionalDirectories: [] },
      approveAllReadPermissionRequests: true,
      approveReadOnlyShellPermissionRequests: true,
      rules: {
        approved: level === "edits" ? [{ kind: "write", argument: null }] : [],
        denied: user.deniedUrls.map((argument) => ({ kind: "url", argument })),
      },
      ...(user.allowedUrls.length ? { urls: { initialAllowed: user.allowedUrls } } : {}),
      ...(user.assistedApprovalInstructions ? { assistedApprovalInstructions: user.assistedApprovalInstructions } : {}),
    });
    if (!success) throw copilotError("policy", "GitHub Copilot did not take this chat's access settings.");
    await this.#trustProject(level === "full" || await this.#projectTrusted());
    this.#access = level;
  }

  /** Whether Copilot's own picture tool is there, for a person who turned it on in Copilot's settings. */
  async setPictures(on: boolean): Promise<void> {
    if (!this.#setup.user.imageGeneration) throw new BridgeError(-32602, "This GitHub Copilot session makes no pictures.");
    if (on === this.#pictures) return;
    const { hooks, tools } = projectPrograms(this.#trusted);
    await this.#session.rpc.options.update({ hooks, tools: { ...tools, imageGeneration: { enabled: on } } });
    this.#pictures = on;
  }

  /** Whether the person trusted this repository in the Copilot CLI. */
  async #projectTrusted(): Promise<boolean> {
    const { rpc } = this.#session;
    const { cwd } = this.#setup;
    const { gitRoot } = await rpc.metadata.getWorkingDirectoryContext({ cwd });
    return (await rpc.permissions.folderTrust.isTrusted({ path: gitRoot ?? cwd })).trusted;
  }

  async #trustProject(trusted: boolean): Promise<void> {
    if (trusted === this.#trusted) return;
    const { rpc } = this.#session;
    await rpc.options.update(projectPrograms(trusted));
    await Promise.all(this.#setup.projectServers.map((serverName) =>
      (trusted ? rpc.mcp.enable({ serverName }) : rpc.mcp.disable({ serverName })).catch((error: unknown) => {
        // One that cannot start is Copilot's to report; one that cannot be stopped must not stay.
        if (!trusted) throw error;
      })));
    this.#trusted = trusted;
  }

  /** What the company sets for a model, which fills in what the person left open. */
  async #companyModel(): Promise<CompanyModel> {
    await Promise.race([this.#companyRules.promise, pause(COMPANY_RULES_WAIT_MS)]);
    return this.#company;
  }

  // Turns

  /** Runs a prompt as a turn, or hands it to the turn already running. */
  prompt(blocks: unknown): Promise<PromptResult> {
    if (this.#turn) return this.#steer(this.#turn, blocks);
    const turn = openTurn();
    this.#turn = turn;
    void this.#begin(turn, blocks).catch((error: unknown) => this.#end(turn, asBridgeError(error)));
    return turn.done;
  }

  async #begin(turn: Turn, blocks: unknown): Promise<void> {
    await this.#models.apply(this.#session, () => this.#companyModel());
    const message = await this.#message(blocks);
    if (this.#turn !== turn || turn.stopping) return;
    turn.handed = true;
    const sending = this.#session.send({ ...message, mode: "immediate", clientTurnId: turn.id });
    turn.markSent();
    turn.sentId = await sending;
  }

  async #message(blocks: unknown): Promise<ReturnType<typeof promptMessage>> {
    const message = promptMessage(blocks);
    return { ...message, prompt: await expandCommand(this.#session, message.prompt) };
  }

  async #steer(turn: Turn, blocks: unknown): Promise<PromptResult> {
    // A command Copilot cannot run is for the model to answer: the turn it joins goes on either way.
    const message = await this.#message(blocks).catch(() => promptMessage(blocks));
    // It must reach Copilot after the prompt it adds to.
    await Promise.race([turn.sent, turn.done.catch(() => {})]);
    // A turn that was stopped or failed takes along what was sent into it.
    if (turn.stopping || (this.#turn !== turn && !turn.completed)) return steered();
    if (this.#turn !== turn) return this.prompt(blocks);
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      turn.steers.set(id, { resolve, reject });
      this.#session.send({ ...message, mode: "immediate", clientTurnId: id }).catch((error: unknown) => {
        if (turn.steers.delete(id)) reject(asBridgeError(error));
        this.#settle(turn);
      });
    });
  }

  /** Ends the running turn and everything it started. */
  async stop(): Promise<void> {
    const turn = this.#turn;
    if (!turn || turn.stopping) return;
    turn.stopping = true;
    this.#dropRequests();
    const stopped = (async () => {
      await this.#endShellTrees();
      await Promise.all([this.#session.abort(), this.#stopTasks()]);
      if (turn.state !== "unread") await turn.rested;
    })();
    // The turn ends for the person either way; what Copilot still starts of it is interrupted.
    await within(stopped, STOP_MS, "Copilot did not stop in time.").catch(() => {});
    this.#end(turn, { stopReason: "cancelled", usage: turn.usage });
  }

  async #runningTasks() {
    return (await this.#session.rpc.tasks.list()).tasks.filter((task) => task.status === "running");
  }

  /** `abort` leaves commands in the background running (CLI 1.0.129), so each is cancelled by name. */
  async #stopTasks(): Promise<void> {
    await Promise.all((await this.#runningTasks()).map(({ id }) => this.#session.rpc.tasks.cancel({ id }).catch(() => {})));
  }

  /** Copilot ends only the shell itself. On Windows what the shell started then runs on, and nothing leads to it any more. */
  async #endShellTrees(): Promise<void> {
    if (process.platform !== "win32") return;
    const ending = this.#runningTasks().then((tasks) => Promise.all(tasks.flatMap((task) => task.type === "shell" && task.pid ? [endProcessTree(task.pid)] : [])));
    await within(ending, SHELL_TREES_MS, "The running commands did not end in time.").catch(() => {});
  }

  #end(turn: Turn, outcome: PromptResult | BridgeError): void {
    if (this.#turn !== turn) return;
    this.#turn = null;
    turn.completed = !(outcome instanceof BridgeError) && outcome.stopReason === "end_turn";
    clearTimeout(turn.timer);
    this.#dropRequests();
    if (this.#stream.agentsRunning) void this.#stopTasks().catch(() => {});
    this.#stream.reset();
    if (turn.state === "unread") this.#abandoned.add(turn.id);
    for (const [id, steer] of turn.steers) {
      this.#abandoned.add(id);
      steer.resolve(steered());
    }
    turn.markSent();
    turn.finish(outcome);
  }

  #wait(turn: Turn, ms: number, then: () => void): void {
    clearTimeout(turn.timer);
    turn.timer = setTimeout(then, ms);
  }

  /** Ends the turn once nothing of it is left: the reply, messages sent into it, and the agents it started. */
  #settle(turn: Turn): void {
    if (this.#turn !== turn || turn.stopping) return;
    clearTimeout(turn.timer);
    const working = turn.state === "working" || turn.state === "unread";
    const { failure } = turn;
    if (failure) return working ? this.#wait(turn, FAILURE_SETTLES_MS, () => this.#end(turn, failure)) : this.#end(turn, failure);
    if (working) return;
    const finish = () => this.#end(turn, { stopReason: "end_turn", usage: turn.usage });
    if (turn.steers.size) return this.#wait(turn, UNREAD_WAIT_MS, () => this.#loseSteers(turn));
    const commandsRun = this.#stream.shellIds.length > 0;
    if (this.#stream.agentsRunning || commandsRun) this.#stream.rest();
    if (this.#stream.agentsRunning) return;
    if (commandsRun) return this.#wait(turn, PUT_ASIDE_WAIT_MS, finish);
    // Copilot is wholly idle only once it has taken up what its agents and commands brought.
    return turn.delegated && turn.state !== "idle" ? this.#wait(turn, RESULT_WAIT_MS, finish) : finish();
  }

  /** Copilot tells how a command it put aside ended, but not when the model stopped it. */
  async #checkShells(turn: Turn): Promise<void> {
    if (!this.#stream.shellIds.length) return;
    const running = new Set((await this.#runningTasks().catch(() => [])).map(({ id }) => id));
    const gone = this.#stream.shellIds.filter((id) => !running.has(id));
    if (!gone.length) return;
    await pause(EXIT_REPORT_MS);
    if (this.#turn !== turn) return;
    for (const id of gone) this.#stream.shellEnded(id, true);
    this.#settle(turn);
  }

  #loseSteers(turn: Turn): void {
    for (const [id, steer] of turn.steers) {
      this.#abandoned.add(id);
      steer.reject(copilotError("other", NOT_TAKEN));
    }
    turn.steers.clear();
    this.#settle(turn);
  }

  // Events

  onEvent(event: SessionEvent): void {
    if (REQUEST_ENDS.has(event.type)) this.#requests.get((event.data as { requestId: string }).requestId)?.();
    if (event.agentId) {
      if (this.#turn && this.#turn.state !== "unread") this.#agentEvent(this.#turn, event);
      return;
    }
    if (event.type === "session.managed_settings_resolved") {
      this.#company = companyModel(event.data.settings);
      this.#companyRules.resolve();
    }
    if (event.type === "user.message") this.#taken(event.data.clientTurnId);
    const turn = this.#turn;
    const failure = turn?.handed ? turnFailure(event, turn.sentId, turn.state === "unread") : null;
    if (turn && failure) {
      turn.failure = failure;
      return this.#settle(turn);
    }
    const notice = chatNotice(event, (id) => this.#models.label(id));
    if (notice) this.#notice(notice);
    if (event.type === "session.model_change" && notice) this.#models.forget();
    // Copilot starts a turn of its own when a command it left running ends. OpenMausBot runs no turn nobody asked for.
    if (!turn && event.type === "assistant.turn_start") this.#interrupt();
    if (!turn) return;
    if (turn.state !== "unread") return this.#turnEvent(turn, event);
    if (turn.handed && !turn.failure && (event.type === "assistant.idle" || event.type === "session.idle")) {
      this.#wait(turn, UNREAD_WAIT_MS, () => this.#end(turn, copilotError("other", NOT_TAKEN)));
    }
  }

  /** Copilot has read a message: the prompt of a turn, one sent into it, or one given up meanwhile. */
  #taken(id: string | undefined): void {
    if (!id) return;
    if (this.#abandoned.delete(id)) return this.#interrupt();
    const turn = this.#turn;
    if (!turn) return;
    const steer = turn.steers.get(id);
    if (id !== turn.id && !steer) return;
    clearTimeout(turn.timer);
    turn.state = "working";
    turn.steers.delete(id);
    steer?.resolve(steered());
    for (const notice of this.#notices.splice(0)) this.#notice(notice);
  }

  #turnEvent(turn: Turn, event: SessionEvent): void {
    if (WORK.has(event.type)) {
      turn.state = "working";
      turn.failure = undefined;
      clearTimeout(turn.timer);
    }
    this.#stream.handle(event, turn.steers.size > 0);
    switch (event.type) {
      case "assistant.usage":
        addUsage(turn.usage, event.data);
        return;
      case "tool.execution_complete":
        this.#allowedPaths.delete(event.data.toolCallId);
        if (this.#stream.shellIds.length) turn.delegated = true;
        return;
      case "session.background_tasks_changed":
      case "system.notification":
        if (turn.state === "working") return;
        void this.#checkShells(turn);
        return this.#settle(turn);
      case "session.todos_changed":
        void this.#showPlan(turn);
        return;
      case "session.warning":
        // Copilot reads messages in the order they came, so a refused one is the first still unread.
        if (event.data.warningType === "policy_blocked") this.#refuseSteer(turn);
        return;
      case "assistant.idle":
        turn.state = "resting";
        turn.markRested();
        void this.#checkShells(turn);
        return this.#settle(turn);
      case "session.idle":
        turn.state = "idle";
        turn.markRested();
        return this.#settle(turn);
    }
  }

  /** The chat shows Copilot's reason; the turn the message was meant for goes on without it. */
  #refuseSteer(turn: Turn): void {
    const [refused] = turn.steers;
    if (!refused) return;
    turn.steers.delete(refused[0]);
    refused[1].resolve(steered());
    this.#settle(turn);
  }

  #agentEvent(turn: Turn, event: SessionEvent): void {
    this.#stream.handle(event);
    if (event.type === "assistant.usage") addUsage(turn.usage, event.data);
    if (event.type === "subagent.started" && event.data.executionMode === "background") turn.delegated = true;
    if (event.type === "subagent.completed" || event.type === "subagent.failed") this.#settle(turn);
  }

  #interrupt(): void {
    this.#opened?.rpc.interruptMainTurn({}).catch(() => {});
  }

  async #showPlan(turn: Turn): Promise<void> {
    const read = await this.#session.rpc.plan.readSqlTodos().catch(() => null);
    if (read && this.#turn === turn) this.#person.update({ sessionUpdate: "plan", entries: planEntries(read.rows) });
  }

  /** Shown once a turn: a hook can fail on every tool call. */
  #notice(text: string): void {
    const turn = this.#turn;
    if (!turn || turn.state === "unread") {
      if (!this.#notices.includes(text)) this.#notices.push(text);
      return;
    }
    if (turn.noticed.has(text)) return;
    turn.noticed.add(text);
    this.#person.notice(text);
  }

  // Requests

  #handlers(): ChatHandlers {
    return {
      onEvent: (event) => this.onEvent(event),
      onPermission: (request, invocation) => this.#permission(request, invocation),
      onElicitation: (request) => this.#elicitation(request),
      onUserInput: (request) => this.#userInput(request),
      onPlan: (request) => this.#plan(request),
    };
  }

  /** Waits for the person's answer, or until Copilot itself is done with the request; it does not say so to its caller. */
  async #whileOpen<T>(id: string | undefined, answer: () => Promise<T>): Promise<T | undefined> {
    if (!this.#turn || this.#turn.stopping) return undefined;
    const key = id ?? randomUUID();
    const over = new Promise<undefined>((resolve) => { this.#requests.set(key, () => resolve(undefined)); });
    try {
      return await Promise.race([answer(), over]);
    } finally {
      this.#requests.delete(key);
    }
  }

  #dropRequests(): void {
    for (const drop of this.#requests.values()) drop();
    this.#allowedPaths.clear();
  }

  async #ask(id: string | undefined, questions: AskQuestion[]) {
    return await this.#whileOpen(id, () => this.#person.ask(questions)) ?? null;
  }

  /** A yes or no from a person alone; undefined when nobody answered. */
  async #consent(id: string | undefined, text: string): Promise<boolean | undefined> {
    const question = consentQuestion(text);
    const reply = await this.#ask(id, [question]);
    return reply ? consented(question, reply.answers) : undefined;
  }

  async #permission(request: PermissionRequest, invocation: PermissionHandlerInvocation): Promise<PermissionRequestResult | AttributedPermissionResult> {
    const person = needsPerson(invocation), byReviewer = reviewed(invocation);
    const call = request.toolCallId, words = JSON.stringify(request);
    const isPath = invocation.promptRequest?.kind === "path";
    if (call && !isPath && !person && this.#allowedPaths.get(call) === words) {
      this.#allowedPaths.delete(call);
      return byReviewer ? this.#sdk.acceptAssistedApproval() : { kind: "approve-once" };
    }
    const card = permissionCard(request, invocation, { cwd: this.#setup.cwd, mcpServerName: this.#mcpServerName });
    const choice = person
      ? await this.#consent(invocation.requestId, card.text).then((yes): PermissionChoice | undefined => yes === undefined ? undefined : yes ? "allow_once" : "reject_once")
      : await this.#whileOpen(invocation.requestId, () => this.#person.permission(card, permissionOptions(card)));
    const allowed = choice === "allow_once" || choice === "allow_always";
    // A yes to the reviewer's is about the folder alone: nobody read the call.
    if (call && isPath && allowed && !byReviewer) this.#allowedPaths.set(call, words);
    if (byReviewer && choice === "allow_once") return this.#sdk.acceptAssistedApproval();
    const answer = permissionAnswer(card, choice);
    if (person && choice) return this.#sdk.createAttributedPermissionResult(answer, BY_PERSON);
    return allowed && this.#access === "full" ? this.#sdk.createAttributedPermissionResult(answer, { source: "host_policy", surface: "sdk", outcome: "auto_approved" }) : answer;
  }

  async #elicitation(request: ElicitationContext): Promise<ElicitationHandlerResult> {
    const answered = (yes: boolean | undefined): ElicitationHandlerResult => yes ? { action: "accept", content: {}, decisionContext: BY_PERSON } : { action: "decline" };
    if (request.mode === "url") return answered(await this.#consent(request.requestId, [request.message, request.url].filter(Boolean).join("\n")));
    const form = elicitationForm(request);
    if (!form) {
      this.#notice("A tool asked for input that OpenMausBot cannot collect, so the request was declined.");
      return { action: "decline" };
    }
    const [first] = form.questions;
    if (!first) return this.#access === "full" ? { action: "accept", content: {} } : answered(await this.#consent(request.requestId, request.message));
    const reply = await this.#ask(request.requestId, form.questions);
    if (!reply) return { action: "decline" };
    let content = form.content(reply.answers);
    // Words typed in place of the choices answer Copilot's own question.
    if (!request.elicitationSource && !Object.keys(content ?? {}).length) content = form.content({ [first.question]: reply.text });
    return content ? { action: "accept", content, decisionContext: BY_PERSON } : { action: "decline" };
  }

  async #userInput(request: UserInputRequest): Promise<UserInputResponse> {
    const prompt = userInputPrompt(request);
    const reply = await this.#ask(request.requestId, [prompt.question]);
    if (!reply) return { answer: "The user did not answer.", wasFreeform: true };
    const resolved = prompt.answer(reply.answers[prompt.question.question] ?? reply.text);
    if (!resolved) return { answer: "The user did not answer.", wasFreeform: true };
    return { ...resolved, decisionContext: BY_PERSON };
  }

  async #plan(request: ExitPlanModeRequest): Promise<ExitPlanModeResult> {
    // The chat has room for a plan and shows its Markdown; a question's card has neither.
    if (this.#turn && !this.#turn.stopping) this.#stream.say(request.planContent?.trim() || request.summary);
    if (!await this.#consent(request.requestId, "Start on this plan?")) return { approved: false, feedback: DECLINED };
    // Copilot may recommend its autopilot, which stops asking. That is more than the question says.
    const selectedAction = request.actions.includes("interactive") ? "interactive" : request.actions.find((action) => !action.startsWith("autopilot"));
    return { approved: true, ...(selectedAction ? { selectedAction } : {}), decisionContext: BY_PERSON };
  }
}

const BY_PERSON = { source: "human_response", responseCapability: "interactive", surface: "sdk", outcome: "prompted_user" } as const;

const steered = (): PromptResult => ({ stopReason: "end_turn", _meta: { copilot: { steered: true } } });
