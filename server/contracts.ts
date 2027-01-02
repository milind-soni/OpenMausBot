// Ported from upstream's provider contracts with Promises for Effect and listeners for Stream; shapes and names are kept.

import type { ApprovalMode } from "../shared/approval-mode.ts";
import type { ToolIdentity, ToolScope } from "../shared/tool-scope.ts";
import type { EffortLevel } from "../shared/wire.ts";
import type {
  DriverKind, InstanceId, ModelVariantOption, RuntimeEventListener, ThreadId, TurnId,
} from "../shared/runtime-events.ts";
import type { LocalModelFacts, OllamaProblem } from "../shared/local-model.ts";
import type { ProviderIcon } from "../shared/provider-icon.ts";
import type { EngineCliReason } from "../shared/engine-cli-reason.ts";
import type { ContextBreakdown } from "../shared/context-breakdown.ts";
import type { SignInOutcome } from "../shared/sign-in-outcome.ts";

export type { CloudBackend, EffortLevel, ModelSelection } from "../shared/wire.ts";
export type {
  DriverKind, InstanceId, ModelVariantOption, RuntimeEvent,
  RuntimeEventListener, ThreadId, TurnId,
} from "../shared/runtime-events.ts";


export type ProviderErrorCode =
  | "missing_cli"
  | "invalid_credentials"
  | "inactive_subscription"
  /** The account has no credit left for a pay-as-you-go model. */
  | "insufficient_funds"
  | "quota_or_region_restriction"
  | "upstream_outage"
  | "model_catalog_outage";

/** The attempt never reached a prompt or client-side action and its process stopped, so the harness may recover it. */
export class TurnNotStartedError extends Error {
  readonly turnId: TurnId;

  constructor(turnId: TurnId, message: string) {
    super(message);
    this.name = "TurnNotStartedError";
    this.turnId = turnId;
  }
}

/** The CLI refused sign-in before any model or tool activity, and its process stopped. `known`: refused here because the
 * engine is already known to be signed out, so it is no new refusal. */
export class TurnAuthenticationRefusedError extends TurnNotStartedError {
  override readonly name = "TurnAuthenticationRefusedError";
  readonly known: boolean;

  constructor(turnId: TurnId, message: string, known = false) {
    super(turnId, message);
    this.known = known;
  }
}

/** The engine's usage limit refused the turn before any model or tool activity (or is known to be refusing until
 * `resetsAt`), and no process of it is running the turn. `scope`: the limit is the account's on that engine, or one
 * model's own window ("model") or extra usage credits ("credits"), which leave the engine's other models working.
 * `known`: refused here by a limit already noted, so it is no new refusal. */
export class TurnUsageLimitRefusedError extends TurnNotStartedError {
  override readonly name = "TurnUsageLimitRefusedError";
  readonly resetsAt: number | undefined;
  readonly scope: "engine" | "model" | "credits";
  readonly known: boolean;

  constructor(turnId: TurnId, message: string, resetsAt?: number, scope: "engine" | "model" | "credits" = "engine", known = false) {
    super(turnId, message);
    this.resetsAt = resetsAt;
    this.scope = scope;
    this.known = known;
  }
}

/** Variants are opaque provider IDs, not the cross-engine effort enum. */
export function isModelVariant(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 &&
    value.trim() === value && !/\p{Cc}/u.test(value);
}

/** An image already admitted to the private attachment store; drivers get this, never a host path in the prompt. */
export interface TurnImageInput {
  path: string;
  mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  bytes: number;
  /** Distinguishes sampled video frames and images from earlier messages from a newly attached picture. */
  source?: "video-frame" | "replay";
}

/** A video already admitted to the private attachment store; a driver with `nativeImageInput` gets it as the clip within its `nativeVideoBytes`. Otherwise, best effort, a driver with `nativeImageInput` gets TurnImageInput frames when the turn has image slots left and ffprobe and ffmpeg can sample it, and none when they can't. */
export interface TurnVideoInput {
  path: string;
  mime: "video/mp4" | "video/webm" | "video/quicktime";
  bytes: number;
}

// `driver` is any slug: an unknown driver round-trips as an unavailable shadow snapshot.
export interface InstanceConfig {
  driver: DriverKind;
  displayName?: string;
  accentColor?: string;
  /** Presentation override for this instance only. */
  icon?: ProviderIcon;
  environment?: Record<string, string>;
  enabled?: boolean;
  /** Left out of every model list, picker and automatic choice; the engine itself (its CLI and sign-in) is untouched. */
  hidden?: boolean;
  /** Picker group over the driver's default: an `openai-compat` instance on a provider's own key is "api". */
  access?: EngineAccess;
  config?: unknown;
}

export type InstanceConfigMap = Record<InstanceId, InstanceConfig>;

/** `allowed-once` grants only the asked-about action; `unavailable` is the fail-closed default: no answerer, no action. */
export type RequestOutcome = "allowed-once" | "rejected" | "answered" | "unavailable";

// Sessions start implicitly on the first turn; resumeCursor carries the provider-native continuation (e.g. a Claude session id).
export interface SendTurnInput {
  threadId: ThreadId;
  /** Drivers namespace process-level resources (broker socket, CLI session) by botId too: threadIds may coincide across bots. */
  botId?: string;
  text: string;
  /** The recall block the harness put in front of `text`, for this turn. A transcript engine replays it as sent, so each
   * later request starts with this one and the provider's prompt cache keeps matching. */
  recalled?: string;
  /** The person's turn text before host-prepended wrappers (recall, unread thread posts, turn clock), used when
   * dispatching native slash commands as typed. */
  userText?: string;
  /** Reasserted every turn so a resumed native session cannot keep a stale, more permissive mode. */
  approvalMode?: ApprovalMode;
  /** The conversation's level right now, which the person may change while the turn runs. A driver that gates its own
   * tool calls reads it before each one; a native engine keeps `approvalMode` until its next turn. */
  approvalModeNow?: () => ApprovalMode;
  /** Fresh owner selection, independent of execution approval and resume state. */
  toolScope?: ToolScope;
  /** The engine's own picture tools are off for this turn: no person's message started it, or the bot has Images off.
   * A driver whose engine makes pictures under the person's sign-in turns that tool off. */
  noEngineImages?: true;
  /** A guest turn: no shell or command execution, no reads outside its folder. Sent only to drivers whose guestTurns is "confined". */
  guestConfined?: boolean;
  /** Work from the person's other place while it may not run commands here (server/bot-link/far-side.ts): no shell,
   * command execution or reads outside the working folders, at the level `approvalMode` says (writes in the working
   * folder only). Sent only to drivers whose guestTurns is "confined". */
  linkLimited?: true;
  /** Why this turn is confined, in the owner's words, for a refusal to end with. */
  confinedWhy?: string;
  /** Images to send, including any earlier images marked as replay. */
  images?: TurnImageInput[];
  /** Video clips for this user turn only, sent as they are; set only for a driver with `capabilities.nativeVideoBytes`. */
  videos?: TurnVideoInput[];
  model?: string;
  /** The saved thread model selection this turn ran for, when automatic routing dispatched a different `model`. */
  selectedModel?: string;
  effort?: EffortLevel;
  variant?: string;
  /** Auto (task-routed) on a driver whose session can switch models: a stronger model for a later step after a tool failure. */
  stepEscalate?: string;
  /** Recheck the installation's live provider holds immediately before switching. */
  canStepEscalate?: () => boolean;
  resumeCursor?: unknown;
  /** Start without the previous native context or retained process; wins over resumeCursor. */
  sessionReset?: boolean;
  /** Whether the host's session command store currently holds an entry for this thread and instance: false forces a
   * cached driver list to republish after eviction or clear; true lets an empty list clear stale entries even if the
   * driver's own cache evicted the thread. */
  sessionCommandsStored?: boolean;
  /** Keep the native session out of the person's engine history. A warm process may reuse it; a cold one rebuilds from recoveryText. */
  ephemeral?: boolean;
  /** Hold the startup ACK until prompt dispatch (Claude: first model activity); a retired transient setup failure or sign-in refusal may reject with TurnNotStartedError. */
  startupRecovery?: boolean;
  /** Given to a driver with `capabilities.engineAdmission`: awaited right before it starts an engine process ("process") or
   * adds this thread's session to the running one whose pid is `joining` ("session"); rejects with TurnNotStartedError when
   * the turn is stopped first. */
  engineAdmission?: (start: "process" | "session", joining?: number) => Promise<void>;
  /** The turn with the conversation replayed inline, sent once on a fresh session when the provider refuses resumeCursor before reading the prompt. */
  recoveryText?: string;
  /** Prior turns for transcript-replay providers (API-backed drivers). */
  transcript?: Array<{ role: "user" | "assistant"; text: string }>;
  /** Bot persona (name/title/description) as a system prompt. */
  system?: string;
  /** `system` without its volatile sections (systemVolatile). A per-thread CLI process keys on this half; request-per-turn drivers
   * carry the volatile half in the newest user message so the cached prefix stays byte-identical. */
  systemStable?: string;
  /** Id, length and label of each section of systemStable, in order, so a driver can resend only the sections that changed. */
  systemStableLayout?: Array<[string, number, string]>;
  systemVolatile?: string;
  /** The team roster as it appears in systemStable. It changes whenever a bot is added, renamed or removed, so a per-thread
   * process keys on systemStable without it and a warm one gets a changed roster as a note (prompt-split.ts). */
  systemRoster?: string;
  /** The message tags teammates, so digest-based delivery must not suppress the mentions note even when it is unchanged. */
  mentionTurn?: boolean;
  /** The bot will likely browse, so a driver may load browser tools up front rather than behind tool search. */
  preloadBrowserTools?: boolean;
  /** Per-bot integrations the driver may hand to the agent as tools. */
  integrations?: {
    /** A harness-owned stdio bridge to Composio, so connection requests become trusted chat cards. */
    composio?: { command: string; args: string[]; env: Record<string, string> };
    /** The same bridge to a Team Cloud member's own apps, only in that member's own turns. */
    composioOwn?: { command: string; args: string[]; env: Record<string, string> };
    /** Stdio connection to a computer MCP server. `scope` is set only for the host desktop, so host-only approval rules never apply elsewhere. */
    localComputer?: {
      command: string;
      args: string[];
      env: Record<string, string>;
      platform?: "darwin" | "linux" | "win32";
      generation?: string;
      scope?: "local-computer";
    };
    /** Loopback URL and turn-scoped bearer for the engine's hook helper; hooks observe and inject context, never decide state. */
    hooks?: { url: string; token: string };
    /** Peer-agent MCP proxy (list_bots / coordinate_bots); the harness owns turns, permissions and recursion limits. */
    agents?: { command: string; args: string[]; env: Record<string, string> };
    /** Physical Android phone tools over authorized USB debugging. */
    phone?: { command: string; args: string[]; env: Record<string, string> };
    /** The built-in browser's MCP proxy: one tab per bot, in its own persistent partition. */
    browser?: { command: string; args: string[]; env: Record<string, string> };
    /** The Data tools' MCP proxy: DuckDB on this bot's own database. */
    data?: { command: string; args: string[]; env: Record<string, string> };
    /** The Email tools' MCP proxy: the harness holds the passwords and the per-bot verdict. */
    email?: { command: string; args: string[]; env: Record<string, string> };
    /** The iCloud Calendar tools' MCP proxy: the harness holds the app-specific password and the per-bot verdict. */
    icloudcalendar?: { command: string; args: string[]; env: Record<string, string> };
    /** The paired phone's app tools' MCP proxy: the harness holds the jobs and the per-bot verdict. */
    device?: { command: string; args: string[]; env: Record<string, string> };
    /** dweb daemon tools; `url` is the dweb HTTP base. */
    dweb?: { url: string };
    /** The user's MCP servers, mounted without any pre-allow; a driver skips a kind it cannot speak. */
    custom?: Record<string, McpServerSpec>;
    /** The `custom` servers this turn mounts through an MCP Apps observer; `extension`: advertise the
     * UI extension (false once the server refused it). A server not named here is mounted unchanged. */
    mcpApps?: Record<string, { extension: boolean }>;
    /** Characters of one tool result per `custom` server; 0 = never trim, a missing name = the app default. */
    customResultBudgets?: Record<string, number>;
  };
  cwd?: string;
  /** Engines with no working folder (the chat drivers): where an MCP result too big for the model is saved whole; a folder attach_file can deliver from. */
  toolResultFolder?: string;
  /** Also load the person's own CLI MCP setup (Claude Code user scope, claude.ai connectors). */
  mcpFromUserConfig?: boolean;
  /** Claude Code loads the person's own `~/.claude/skills` from this folder's `.claude/skills` (`--add-dir`). */
  userSkillsDir?: string;
  /** When false, Codex must not load personal `$CODEX_HOME/skills` or `~/.agents/skills` for this turn. Absent means on. */
  codexUserSkills?: boolean;
  /** Harness-selected SKILL.md files available to this turn; a driver may stage their folders for native file access. */
  skillFiles?: readonly string[];
  /** The shared library skill folders this bot may read, for an engine in the bot box, which hides the rest of the data folder. */
  skillReadRoots?: readonly string[];
  /** The bot's own Claude Code settings: `.claude/settings.json` in its working folder, else in its own folder. A Claude
   * turn in any other folder takes their hooks, plugins, permission rules and env. */
  botSettingsFile?: string;
  /** Per-call ceiling (ms) for this turn's MCP tools; absent is the driver's default (10 min). */
  mcpCallTimeoutMs?: number;
  /** Times an API-model turn that answers after a failed tool call is sent back to re-run it (`loopGuard.correctiveRounds`); never after a denial. */
  toolErrorCorrectiveRounds?: number;
}

/** An MCP server this machine starts and talks to over stdio. */
export interface StdioMcpSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** An MCP server over streamable HTTP (`http`) or the older SSE transport; header values are credentials and never go on argv. */
export interface RemoteMcpSpec {
  type: "http" | "sse";
  url: string;
  headers: Record<string, string>;
}

export type McpServerSpec = StdioMcpSpec | RemoteMcpSpec;

export interface TurnStartResult {
  turnId: TurnId;
  /** True when the driver sent the turn as a native slash command using `userText`, omitting host-prepended context
   * such as unread thread posts so the host keeps them unread for the next ordinary turn. */
  slashCommand?: true;
}

export interface ProviderAdapter {
  readonly provider: DriverKind;
  readonly capabilities: {
    sessionModelSwitch: "in-session" | "unsupported";
    /** The driver runs an ACP engine whose session/prompt carries user text unless a driver-specific route holds the system prompt. */
    acp?: true;
    /** The driver mounts integrations.agents. Every *Mcp flag guards one rule: never tell a bot about tools its driver cannot mount. */
    agentsMcp?: boolean;
    /** The driver mounts isolated computer MCP descriptors. */
    computerMcp?: boolean;
    /** The driver mounts integrations.composio. */
    composioMcp?: boolean;
    /** The engine's tool search finds an MCP tool by the name its server gives it, dots and all (Claude Code's
     * `select:`), so the connected-app tools are offered as gmail.search_emails rather than gmail_search_emails. */
    mcpToolsFoundByName?: boolean;
    /** True when the driver can mount the first-party physical-phone MCP. */
    phoneMcp?: boolean;
    /** The driver can mount the built-in browser MCP. */
    browserMcp?: boolean;
    /** The driver can mount the Data tools MCP. */
    dataMcp?: boolean;
    /** The driver can mount the Email tools MCP. */
    emailMcp?: boolean;
    /** The driver can mount the phone apps MCP. */
    deviceMcp?: boolean;
    /** The engine accepts images in the prompt (gates composer paste). */
    images?: boolean;
    /** sendTurn consumes `images` as structured input, so dispatch strips the attachment path from `text`. */
    nativeImageInput?: boolean;
    /** With `nativeImageInput`, sendTurn also takes `videos` as the clips themselves, up to this many bytes per turn; any other clip arrives, best effort, as frames only when the turn has image slots left and ffprobe and ffmpeg can sample it. */
    nativeVideoBytes?: number;
    /** Effort levels the driver can pass to its CLI, ascending; absent hides the control. */
    effortLevels?: readonly EffortLevel[];
    /** The driver validates and applies model-specific variant IDs per session. */
    modelVariants?: boolean;
    /** The adapter verifies the requested variant against the live session before prompting. */
    sessionModelVariants?: boolean;
    /** The driver keeps a live session and can take a user message mid-turn (steer). */
    queueing?: boolean;
    /** steer() delivers `images` as structured input when the session accepts image bytes, and refuses the steer when it does not. Saved-path delivery is `steerImagePaths`. Requires queueing and nativeImageInput. */
    steerImages?: boolean;
    /** steer() leaves each image's saved path in `text` for an engine whose steer cannot take image bytes. Requires queueing. */
    steerImagePaths?: boolean;
    /** True only when local MCP calls can reach the human approval channel; full-auto/bypass instances must leave this false.
     * "full-access": the engine raises no approval requests, so only a bot at Full access may control this computer. */
    localComputerMcp?: boolean | "full-access";
    /** The driver mounts integrations.custom. */
    customMcp?: boolean;
    /** A resumeCursor turn runs in that exact native session, or fails, or starts a new one from recoveryText (session.started says
     * `rebuilt`), never a blank one. */
    strictResume?: boolean;
    /** The engine compacts its own session as it nears its window and reports it (`context.compacted`), so OpenMausBot
     * leaves that session alone and folds only one its engine left uncompacted. */
    nativeCompaction?: boolean;
    /** The engine can compact a kept session when asked (for example an advertised `/compact`). Compact now may use
     * this; automatic folding still runs unless `nativeCompaction` is set. */
    manualCompaction?: boolean;
    /** sendTurn can register the harness's hook helper with the engine (integrations.hooks). */
    hooks?: boolean;
    /** "confined": sendTurn honours `guestConfined`; absent, a guest turn is refused. */
    guestTurns?: "confined";
    /** "meter": `contextTokens` / `contextWindow` are the engine's own report, shown on the context meter but never used to time compaction. */
    contextReading?: "meter";
    /** sendTurn calls `engineAdmission` itself before it starts an engine process or joins one. */
    engineAdmission?: boolean;
    /** The tool the model asks the person with: its question and choices become a card they answer with a tap. */
    askTool?: ToolIdentity;
  };
  /** Whether a turn reaches this URL server of integrations.custom by OpenMausBot's own plain connection (mcp-remote-proxy.ts),
   * so the app's own try of its address holds for the turn. Absent where the engine connects by itself, or where its own
   * settings may name a proxy the app can't see; Claude Code, which does both, says so only of a server it waited for in vain. */
  connectsUrlMcp?(name: string, server: RemoteMcpSpec): boolean;
  sendTurn(input: SendTurnInput): Promise<TurnStartResult>;
  interruptTurn(threadId: ThreadId, turnId?: TurnId): Promise<void>;
  /** Never throws for a vanished ask: `unavailable` means nobody could take the answer, and the caller treats it as a deny. */
  respondToRequest(
    threadId: ThreadId,
    requestId: string,
    decision: {
      behavior: "allow" | "deny" | "answer";
      message?: string;
      /** "Always allow this session": the provider's own remembered approval; the app keeps no grant of its own. */
      always?: boolean;
    },
  ): Promise<RequestOutcome>;
  /** Deliver a user message into the running turn (drivers with `capabilities.queueing`).
   * - "steered": accepted into the live turn.
   * - "refused": provably not delivered; the caller may queue it.
   * - "indeterminate": maybe delivered; the caller must NOT re-queue, or it could run twice.
   * A driver that cannot read an attached image refuses the whole steer. */
  steer?(threadId: ThreadId, text: string, images?: readonly TurnImageInput[]): Promise<SteerOutcome>;
  hasSession(threadId: ThreadId): boolean;
  /** The local process running this thread's engine, while there is one: a long tool call's own processes are under it. */
  enginePid?(threadId: ThreadId): number | undefined;
  stopAll(): Promise<void>;
  onEvent(listener: RuntimeEventListener): () => void;
  /** `ping` sends one tool-less forked request without touching the thread's session; `hold` keeps the live session open until
   * `until` (epoch ms; null releases) and says whether one exists. `compact` summarizes the conversation with the engine's own
   * compaction on a fork of its session (`session`: the one it must still be on), so the next turn starts small; on success the
   * thread's process is closed and `session` is the conversation's session from now on. */
  cacheKeepWarm?: {
    ping(threadId: ThreadId, options?: { signal?: AbortSignal }): Promise<CacheWarmPingResult>;
    hold(threadId: ThreadId, until: number | null): boolean;
    compact?(threadId: ThreadId, options: { instructions: string; session?: string; signal?: AbortSignal }): Promise<IdleCompactResult>;
  };
  /** Keep this thread's idle native process through a scheduled operation; null releases the hold. */
  holdSession?(threadId: ThreadId, until: number | null): void;
  /** The engine's own compaction of this thread's native session, in place, asked for by the person or by the idle warm
   * summary for Codex. `session` is the
   * resume cursor the host holds, `model` the selection the next turn would run on, and `selectionNow` the instance and model read again
   * when the engine is about to be asked. Only a kept engine process that is
   * still on that session takes it: otherwise `ok` is false and nothing was sent to the engine. `usage` is null when the
   * engine reports none for the compaction. */
  compactSession?(threadId: ThreadId, options: { botId?: string; session: string; model?: string | null; selectionNow?: () => { instanceId: string; model: string | null } | undefined; signal?: AbortSignal }): Promise<EngineCompactResult>;
  /** Starting a thread's engine before its next message, so that message finds it running. `start` launches the process
   * exactly as a turn with this input would and sends it nothing; it resolves true once the process is launched, and the
   * process closes by itself after `waitMs` (a driver default when absent) with no turn. The next sendTurn on the thread
   * takes that process when its launch would have been the same, it resumes the same engine session (or none, for a
   * process started without one), it has started up (`ready`) and it is not older than its wait by the wall clock (it
   * waited through a sleep); it is replaced otherwise. `held`: one is launching or waiting. `running`: the thread has a
   * process up of any kind (one waiting, or one a turn used and kept), so there is nothing to start. `drop` stops one that
   * no turn took; a taken one is the turn's own. */
  prestart?: {
    start(input: SendTurnInput, waitMs?: number): Promise<boolean>;
    held(threadId: ThreadId): boolean;
    running(threadId: ThreadId): boolean;
    ready(threadId: ThreadId): boolean;
    drop(threadId: ThreadId): void;
  };
  /** The engine's own count, by category, of what fills this thread's context window. null when the thread has no live
   * engine process to ask or the engine gave no answer; never an estimate. */
  contextBreakdown?(threadId: ThreadId, options?: { model?: string; signal?: AbortSignal }): Promise<ContextBreakdown | null>;
}

/** Tokens are the ping's own; `costUsd` is notional on a subscription. `busy`: a turn was running and nothing was sent;
 * `limit`: the account's usage limit refused it. */
export type CacheWarmPingResult =
  | { ok: true; input: number; cacheRead: number; cacheWrite: number; output: number; costUsd: number | null; model: string | null }
  | { ok: false; reason: string; busy?: boolean; limit?: boolean };

/** A warm summary: the fork's `session` replaces `sessionBefore`; the tokens are the summary call's own. `busy`: a turn ran
 * meanwhile and nothing changed. */
export type IdleCompactResult =
  | { ok: true; session: string; sessionBefore: string; input: number; cacheRead: number; cacheWrite: number; output: number; costUsd: number | null; model: string | null }
  | { ok: false; reason: string; busy?: boolean; limit?: boolean };

export type EngineCompactResult =
  | { ok: true; usage: { input: number; output: number; cachedInput: number } | null; model: string | null }
  | { ok: false; reason: string };

export type SteerOutcome = "steered" | "refused" | "indeterminate";

export interface ProviderSnapshot {
  /** Separate, explicitly authorized ChatGPT-plan billing (not Codex login). */
  chatgptPlan?: boolean;
  /** Ready only through OpenCode's free no-login models (no login, subscription or key of the person's own): a backup that
   * ranks last for a new bot's default and never counts as "an AI already works" in the welcome. */
  freeFallback?: boolean;
  authenticationUnavailableReason?: string;
  /** Signed in, by a sign-in or a key set on the server, to an account whose plan cannot run this engine here (Grok
   * Build on a Free account): `authenticationUnavailableReason` says so in English for clients that do not know this. */
  paidPlanRequired?: "login" | "api-key";
  /** Ready only on models of the person's own, set up in the engine's CLI: its own account would add the rest. */
  ownModelsOnly?: true;
  state: "available" | "unavailable";
  reason?: string;
  /** `reason` as a code the desktop app translates; the English `reason` stays for everyone else. */
  reasonCode?: EngineCliReason;
  authenticated?: boolean;
  /** The CLI path runs another program: it answered --version as something other than this engine's own CLI. */
  notEngineCli?: true;
  /** The account runs Google's native Antigravity CLI, not the pinned (Classic) runtime. */
  nativeCli?: true;
  /** The account runs the Antigravity CLI the person installed on this machine themselves, not this app's copy. */
  ownCli?: true;
  /** Not ready because its runtime is being installed on this computer right now. */
  installing?: true;
  /** With `unavailable`: only because its runtime is not installed yet, which the card's install answers. */
  missing?: true;
  /** With `missing`: the person's own CLI found on this machine, too old to run. */
  oldCli?: { path: string; version: string };
  /** With `unavailable`: its status check could not finish (out of time, killed, no room to start it), which says nothing
   * about whether it is installed. Never a reason to show that no AI is connected. */
  busy?: true;
  /** With `available`: its program file is there but its status check could not finish yet; it is checked again. */
  unverified?: true;
  /** Display identity from the provider CLI, never credentials; `method` is a personal login, an API key, or a sign-in
   * token set in the engine's environment (CLAUDE_CODE_OAUTH_TOKEN). `plan`: the subscription's name as the CLI reports
   * it ("max", "pro"). `signInEndsAt`: when the CLI says the stored login ends for good (ISO 8601), if known. */
  account?: { email?: string; organization?: string; method?: "login" | "api-key" | "token"; plan?: string; signInEndsAt?: string };
  version?: string | null;
  /** A non-blocking provider update; the renderer shows the exact terminal command. */
  update?: {
    title: string;
    message: string;
    /** Absent when there is nothing to run here, e.g. My Cloud's engines update with the Cloud. */
    command?: string;
    /** False when the app installer cannot supply this version; offer the terminal command instead. */
    serverInstall?: false;
  };
  /** On a subscription or local model a reported cost is notional; neither is billed through the app. */
  billing?: "metered" | "subscription" | "local";
  /** A setup condition costing the person without their asking, with nothing to run. */
  warning?: {
    title: string;
    message: string;
  };
  /** Set with `unavailable` on a server recognised as Ollama: what stops it, for the app to say in its own words. */
  ollama?: OllamaProblem;
}

// How a user installs this engine; onboarding, the picker and settings render from it.
export interface EngineInstall {
  /** Added by the registry: commands run on this server, not its web client. */
  platform?: "darwin" | "win32" | "linux";
  /** One-liner per platform; omit a platform with no such command and the UI falls back to docsUrl. */
  command?: Partial<Record<"darwin" | "win32" | "linux", string>>;
  /** Docs or download page. The only route for GUI-installed engines. */
  docsUrl?: string;
  /** Interactive sign-in run after installing, when install isn't enough. */
  signInCommand?: string;
  /** `command` needs npm on PATH, so the UI can say so when Node is absent. */
  needsNode?: boolean;
  /** The vendor's npm package, for an engine whose `command` is its own installer script: Settings installs it on the
   * server when npm is there, while a terminal keeps the vendor's command. */
  npmPackage?: string;
  /** The app downloads and verifies a provider runtime itself. `downloadBytes` is a number for every client; with
   * `sizeUnknown` it is not the size of what will be downloaded, and a client shows no size. */
  managed?: {
    label: string;
    downloadBytes: number;
    sizeUnknown?: true;
  };
  /** The engine needs a key saved in the app rather than a terminal step. */
  settings?: "connections";
  /** The vendor's own build, pinned here, that the app can download, verify and install without Node.js. */
  standalone?: StandaloneRelease;
  /** Settings can install this on the server as its own user into an app-owned dir: the vendor's standalone build when one
   * exists for this platform, otherwise this npm package. Set by the registry, never by a client. */
  server?: { package?: string; standalone?: { version: string; downloadBytes: number } };
  /** Set by the registry: the CLI runs the copy the app installed, which the person's terminal does not reach. */
  appCopy?: boolean;
}

/** What a client may see of an install descriptor: the standalone pins (URLs, hashes) stay on the server. */
export function clientInstall(install: EngineInstall | undefined): EngineInstall | undefined {
  if (!install) return undefined;
  const { standalone: _pins, ...shown } = install;
  const windows = shown.command?.win32;
  // PowerShell runs npm.ps1 for a bare `npm`, and Windows' default execution policy blocks every .ps1.
  return windows ? { ...shown, command: { ...shown.command, win32: windows.replace(/^npm /, "npm.cmd ") } } : shown;
}

/** `${platform}-${arch}`, with `-musl` on a Linux without glibc. */
export type StandalonePlatform =
  | "darwin-arm64" | "darwin-x64"
  | "linux-x64" | "linux-arm64" | "linux-x64-musl" | "linux-arm64-musl"
  | "win32-x64" | "win32-arm64";

export interface StandaloneAsset {
  /** HTTPS, on one of the release's hosts. */
  url: string;
  sha256: string;
  archive: "zip" | "tar.gz" | "raw";
  /** The executable's `/`-separated path inside the archive; a raw download is saved under this name. */
  executable: string;
  /** SHA-256 of the executable itself, checked after unpacking, before reusing a copy and at every start. */
  executableSha256: string;
  /** About how big the download is; a download over twice this is stopped. */
  approxBytes: number;
}

/** One vendor release, written in code and never taken from a request. */
export interface StandaloneRelease {
  /** The AI's display name, for messages. */
  name: string;
  /** Its folder under tools/standalone. */
  engine: string;
  version: string;
  /** Every request, redirects included, must be HTTPS to one of these hosts. */
  hosts: readonly string[];
  /** macOS: the Apple Developer Team ID whose certificate must sign the executable. */
  macTeamId?: string;
  /** Environment for the app's own copy only, such as turning off the vendor's self-updater. */
  runEnv?: Readonly<Record<string, string>>;
  assets: Partial<Record<StandalonePlatform, StandaloneAsset>>;
  /** The program is a launcher that runs the rest of its folder (Cursor's runs a node and scripts beside it), so bin/
   * holds a link to it rather than a copy. POSIX only. */
  launcher?: true;
  /** Program SHA-256s of earlier pinned versions, per platform: a copy of one of those stays usable after the pin moves
   * on, until it is updated. Nothing in the data folder can add to this list. */
  previousPrograms?: Partial<Record<StandalonePlatform, readonly string[]>>;
}

export interface ProviderAuthenticationStart {
  phase: "waiting" | "succeeded";
  flowId: string | null;
  authorizationUrl: string | null;
  expiresAt: string | null;
  /** A short-lived code to enter only at the provider's authorization URL. */
  userCode?: string;
  /** `pasted-code`: the page the link leads to ends on a code (or an address holding it) that the person pastes back, and
   * not on a redirect to this computer. */
  kind?: "pasted-code";
}

export interface ProviderAuthenticationStatus extends Omit<ProviderAuthenticationStart, "phase"> {
  /** `verifying`: the person's part is done and the provider is finishing the sign-in. */
  phase: "waiting" | "verifying" | "succeeded" | "failed" | "expired" | "cancelled";
  /** Safe, actionable copy; never unfiltered CLI output or credentials. */
  message?: string;
  /** The sign-in command's own words so far, for a Details view: control characters removed, never anything the person
   * typed or pasted. */
  output?: string[];
  /** Why it ended, as a fixed code (shared/sign-in-outcome.ts), where the engine's sign-in knows; `interrupted` for a
   * sign-in the server's stop or restart cut short. Absent on `waiting`, `verifying` and `succeeded`. */
  reason?: SignInOutcome;
}

export interface ModelCatalog {
  default: string;
  options: Array<{
    id: string;
    label: string;
    custom?: boolean;
    loaded?: boolean;
    /** Upstream provider id (e.g. "zai"), shown as a badge so BYOK duplicates stay distinguishable. */
    provider?: string;
    /** Context window in tokens, when known; sizes the model-facing rebuild. */
    contextWindow?: number;
    /** Discovery hints; the native session revalidates these before each turn. */
    variants?: ModelVariantOption[];
    /** The last read of the list did not look this model up: `variants` are an earlier read's, and only the session can refuse one. */
    variantsUnconfirmed?: true;
    /** Effort levels this model accepts when narrower/wider than the engine default. */
    effortLevels?: readonly EffortLevel[];
    /** The organization of the signed-in account turned this model off: the engine would answer with another. */
    orgBlocked?: true;
    /** The installed CLI is too old for this model: the version it needs. */
    needsCliUpdate?: string;
    /** A newer model of the same line exists: the picker leaves it out of its suggested models. */
    older?: true;
    /** The vendor's small model where its name doesn't say so, and the level short replies run at on it. */
    quick?: { variant: string };
    imageInput?: false;
    local?: LocalModelFacts;
  }>;
}

/** Why an engine's model list could not be read: it refused the sign-in, it took too long, or anything else. */
export type ModelListProblem = "signedOut" | "timedOut" | "failed";

/** "gpt-5.4-mini" → "Gpt 5.4 Mini", splitting on the caller's word breaks. */
export function titleCaseModelId(id: string, wordBreaks: RegExp): string {
  return id
    .split(wordBreaks)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/** A picker label with a second facet (display name, provider host) unless the id already says it. */
export function qualifiedModelLabel(
  id: string,
  qualifier: string | null | undefined,
  options: {
    redundantWhen?: (id: string, qualifier: string) => boolean;
    decorate?: (qualifier: string) => string;
  } = {},
): string {
  const { redundantWhen = () => false, decorate = (facet) => ` — ${facet}` } = options;
  if (!qualifier || redundantWhen(id, qualifier)) return id;
  return `${id}${decorate(qualifier)}`;
}

export interface DriverCreateInput<Config> {
  instanceId: InstanceId;
  displayName: string | undefined;
  environment: Record<string, string>;
  enabled: boolean;
  config: Config;
}

export interface TextGenerationUsage {
  modelUnconfirmed?: true;
  model: string;
  input?: number;
  output?: number;
  cachedInput?: number;
  costUsd?: number;
}

export interface TextGenerationOptions {
  signal?: AbortSignal;
  /** Optional conversation thread identifier for one-shot calls tied to a thread (e.g. compaction summaries). */
  threadId?: string;
  onUsage?: (usage: TextGenerationUsage) => void;
  /** One of this instance's models instead of the driver's quick-call choice: the helper model setting, and the setup
   * card's quick model (side-jobs.ts). */
  model?: string;
  /** Explicit reasoning for one-off calls. Null requests the engine's normal default. */
  effort?: EffortLevel | null;
  variant?: string;
  /** Decline if a requested model cannot be applied instead of using the session default. */
  requireModel?: boolean;
  /** A one-shot call can reject the resolved model before sending the prompt. */
  checkModel?: (model: string) => void;
  /** How long the caller will wait; drivers with their own process timer use it instead of their default. */
  timeoutMs?: number;
  /** Output token budget, including reasoning where the provider counts it. */
  maxOutputTokens?: number;
  /** Return final answer text only. Empty final content is allowed. */
  finalTextOnly?: boolean;
  /** For a bot's own engine whose driver picks a small model of its own. */
  fallback?: SmallModelFallback;
}

/** A tool-free conversation kept warm on one engine process: each `ask` continues it, so a caller that needs an answer
 * within a second (a live meeting) pays the engine's start-up once. */
export interface TextSessionOptions {
  system: string;
  model?: string;
  effort?: EffortLevel;
  onUsage?: (usage: TextGenerationUsage) => void;
}

export interface TextSessionAsk {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Called with each piece of the answer as the engine writes it. */
  onDelta?: (text: string) => void;
}

export interface TextSession {
  /** One at a time. Rejects when stopped by `signal`, on `timeoutMs`, or when the engine fails; a session whose engine
   * process is gone says so with `closed`. */
  ask(prompt: string, options?: TextSessionAsk): Promise<string>;
  readonly closed: boolean;
  close(): void;
}

export interface SmallModelFallback {
  /** The bot's own model on this instance: used instead of a small model the sign-in cannot use, and once more when the provider refuses the small one. */
  model?: string;
  /** Small models this instance refused before: never picked. */
  refused: ReadonlySet<string>;
  onRefused: (model: string) => void;
}

export interface ProviderInstance {
  readonly instanceId: InstanceId;
  readonly driverKind: DriverKind;
  readonly displayName: string | undefined;
  readonly enabled: boolean;
  readonly models: ModelCatalog;
  /** An unmanaged OpenRouter connection, where upkeep can name a model from this account's catalog. */
  readonly openRouter?: true;
  /** True while the catalog is the driver's fixed list or a failed read's leftover, not a list the engine gave. */
  readonly modelsUnconfirmed?: boolean;
  /** Set with modelsUnconfirmed when the engine's last read of its list failed: why, for the picker to say. */
  readonly modelsUnreadable?: ModelListProblem;
  /** False while the sign-in can refuse a model its catalog lists (Codex on a ChatGPT account): a short message and background text then stay on the bot's own model. */
  readonly quickModelsUsable?: () => boolean;
  /** Refresh a live catalog without recreating the provider instance. */
  readonly refreshModels?: () => Promise<void>;
  /** Awaited before this instance's model list is sent, so a catalog it refreshes is the one the caller reads. */
  prepareModelList?(): Promise<void>;
  /** Reads one model's variant choices and merges them into the live catalog; false means none were confirmed. */
  readonly discoverModelVariants?: (model: string) => Promise<boolean>;
  /** Set while the last run's catalog is still refreshing; a turn awaits it, listen does not. */
  readonly startupModelRefresh?: Promise<void>;
  /** Optional first-party runtime installation and account setup. */
  readonly installRuntime?: () => Promise<void>;
  readonly startAuthentication?: () => Promise<ProviderAuthenticationStart>;
  /** Named when the calls an instance offers do not tell its sign-in apart; `callback-url` is a link plus a redirect URL pasted back. */
  readonly authenticationMethod?: "browser-pkce" | "browser" | "browser-url" | "callback-url";
  readonly getAuthentication?: (flowId: string) => Promise<ProviderAuthenticationStatus>;
  readonly completeAuthentication?: (flowId: string, callbackUrl: string) => Promise<void>;
  readonly cancelAuthentication?: () => Promise<void>;
  /** Opens this computer's own terminal running the engine's sign-in command, for a person at this computer; the sign-in
   * happens there and in their browser, and nothing of it reaches this server. */
  readonly openSignInTerminal?: () => Promise<void>;
  /** Whether the engine's CLI is signed in now, by its cheapest read: what a page polls while a terminal sign-in runs. */
  readonly readTerminalSignIn?: () => Promise<boolean>;
  /** Remove the provider CLI's stored sign-in on this server; never touches another instance's home. */
  readonly signOut?: () => Promise<void>;
  /** Drops what was last learned about this instance's sign-in, so the next read asks the engine again. */
  readonly forgetAuthentication?: () => void;
  /** The plan's usage windows as the engine's own CLI reports them for its own sign-in, raw (plan-usage.ts reads them); null
   * when this sign-in has none to report. Rejects when the read could not finish. Security: through the CLI only, never
   * by reading its stored login. */
  readonly readPlanUsage?: () => Promise<unknown>;
  /** Whether the plan lists this model at no charge, so it keeps running once the plan's allowance is used up. */
  readonly freeOfPlanLimit?: (model: string) => boolean;
  /** The model a turn runs, and says it runs, in place of `model` while the engine's list lacks it; null when none stands in. */
  standInModel?(model: string): string | null;
  readonly adapter: ProviderAdapter;
  /** `fresh`: something that can change the status happened, or a person asked again. An answer kept from before then does
   * not do. */
  snapshot(options?: { fresh?: boolean }): Promise<ProviderSnapshot>;
  /** Cheap one-shot text call (titles, summaries); the signal is a best-effort cap. */
  generateText?(prompt: string, options?: TextGenerationOptions): Promise<string>;
  /** A warm tool-free conversation, where the engine can keep one. */
  openTextSession?(options: TextSessionOptions): TextSession;
  /** One-shot text for background steps only, on engines whose turns are whole agent processes; never for titles or compaction. */
  generateMemoryText?(prompt: string, options?: TextGenerationOptions): Promise<string>;
  /** Explicitly requested workflow comparisons only. Requires a pinned model, no tools, no session and no fallback. */
  generateComparisonText?(prompt: string, options?: TextGenerationOptions): Promise<string>;
  /** Isolated, tool-free permission review; separate from generateText so no security capability is inferred from a generic helper. */
  reviewPermission?(prompt: string, signal?: AbortSignal): Promise<string>;
  dispose(): Promise<void>;
}

/** How an engine is presented in the picker rail.
 *  `subscription` — first-party cloud catalog; Custom is extra.
 *  `custom` — no subscription catalog; Custom is the product.
 *  `api` — a cloud model catalog billed through an API key. */
export type EngineAccess = "subscription" | "custom" | "api";

export interface ProviderDriver<Config = unknown> {
  readonly driverKind: DriverKind;
  readonly metadata: {
    displayName: string;
    supportsMultipleInstances?: boolean;
    access?: EngineAccess;
    /** Set when the app's sign-in uses a subscription on this account (Google, ChatGPT, Claude): bots may say no API key is needed. */
    signInAccount?: string;
    /** What the engine's own CLI answers to `--version`; another answer means the CLI path runs another program. */
    cliVersion?: RegExp;
  };
  /** Omit for engines that need no local binary (API-key drivers). */
  readonly install?: EngineInstall;
  /** Decode the opaque config envelope; throw on invalid (→ shadow). */
  decodeConfig(raw: unknown): Config;
  defaultConfig(): Config;
  readonly models: ModelCatalog;
  /** Owns all per-instance state; must reject, never throw synchronously (a rejection becomes an unavailable shadow snapshot). */
  create(input: DriverCreateInput<Config>): Promise<ProviderInstance>;
}

export type AnyProviderDriver = ProviderDriver<any>;

let eventCounter = 0;
export const newEventId = () => `ev-${Date.now().toString(36)}-${(eventCounter++).toString(36)}`;
export const newId = () => crypto.randomUUID();
