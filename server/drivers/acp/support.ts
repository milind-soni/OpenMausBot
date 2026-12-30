import type { AcpLimitFacts } from "./failure-words.ts";
import type { ServerText } from "../../../shared/server-text.ts";
import type { EffortLevel, EngineInstall, ModelCatalog, ProviderErrorCode, ProviderSnapshot, SendTurnInput } from "../../contracts.ts";
import type { DeviceSignIn } from "../device-auth.ts";
import type { ColdStartCost } from "../session-idle.ts";
import type { AcpMcpServer } from "../turn-mcp.ts";
import type { AppliedConfig } from "./applied-config.ts";
import type { AcpBackgroundWork } from "./background-work.ts";
import type { AcpBrowserSignInSpec } from "./browser-auth.ts";
import type { AcpClientFileSystem } from "./client-file-request.ts";
import type { AcpDriverHooks } from "./driver-hooks.ts";
import type { StderrFailure } from "./harness-failure.ts";
import type { CatalogContext } from "./model-catalog.ts";
import type { AcpQuestionRequest } from "./question-requests.ts";
import type { LogSignal, QuietHints } from "./quiet-status.ts";
import type { AcpModelSelection } from "./session-model-controls.ts";
import type { AcpSessionModes } from "./session-modes.ts";
import type { AcpSteerSupport } from "./steer.ts";
import type { AcpModelVariantResolver } from "./targeted-model-variant-discovery.ts";
import type { AcpSession } from "./turn-state.ts";

/** Failures fixed on the provider account, not by retrying; the reporting process stays pooled. */
export type AccountErrorCode = Extract<ProviderErrorCode,
  "invalid_credentials" | "inactive_subscription" | "insufficient_funds" | "quota_or_region_restriction">;

export interface AcpConfig {
  cli: string; fullAuto: boolean; workspace?: string;
  /** Custom ACP only: the complete version probe command, including arguments. */ versionCommand?: string;
  /** Custom ACP only: the agent advertises a `steer` command and answers `/steer <text>` during a turn as Hermes does. */ steer?: boolean;
}

/** Per-CLI specifics plugged into the shared ACP runtime; `askTool` is the native tool `questionRequests` come from. */
export interface AcpSupport extends AcpDriverHooks, QuietHints {
  questionRequests?: Readonly<Record<string, AcpQuestionRequest>>; askTool?: string; /** No approval requests: This computer only on a Full access turn. */ localComputerFullAccessOnly?: boolean;
  /** Verified native catalog parameters, applied before both new and restored sessions. */
  toolScopeSessionParams?(turn: SendTurnInput, initializeResult: unknown, hasMcp: boolean,
    context: { config: AcpConfig; env: Record<string, string | undefined>; cwd: string }): Record<string, unknown>;
  /** Existing native restrictions also participate in scoped session reuse. */
  toolScopeCacheKey?(context: { config: AcpConfig; env: Record<string, string | undefined>; cwd: string }): string;
  driverKind: string;
  displayName: string; /** The engine compacts its own session (`/compact` or Grok's compact extension). */ nativeCompaction?: boolean; /** What this CLI's own `--version` looks like: any other answer is another program behind the CLI path. */ cliVersion?: RegExp;
  /** The oldest Node.js the CLI runs on: an exit before its reply on an older one names both versions. */ minNodeVersion?: string;
  /** Omit for subscription CLIs. Custom-only CLIs have no first-party cloud catalog. */
  access?: "subscription" | "custom";
  models: ModelCatalog;
  /** Effort levels the CLI accepts, ascending; omit when it has none. Static because describe()
   * runs before any session exists. */
  effortLevels?: readonly EffortLevel[];
  /** Discover and select opaque model variants through ACP config options. */
  modelVariants?: boolean;
  /** Default CLI binary name if the instance config doesn't override it. */
  defaultCli: string;
  /** Optional live model catalog; a failed lookup keeps the last usable one. `config` lets a support ask the binary it will
   *  spawn, not whatever is on PATH; `fresh` is the person's Refresh; `allowEnv`, the instance's own keys for the bot box. */
  resolveModels?(
    environment: Record<string, string | undefined>,
    config: AcpConfig,
    instanceId: string, fresh?: boolean, allowEnv?: readonly string[],
  ): ModelCatalog | Promise<ModelCatalog>; resolveModelVariants?: AcpModelVariantResolver<AcpConfig>;
  /** Some managed agents are not probed at app startup; their Refresh is the only lookup. */
  resolveModelsOnCreate?: boolean; /** Models the provider withdrew: a list an older build saved with one as its default gives way to `models`. */ withdrawnModels?: readonly string[];
  /** Lifetime of the account whose last-good models may stand in for a failed read. */
  modelCatalogContext?(environment: Record<string, string | undefined>): CatalogContext;
  modelConfigMtimeMs?(environment: Record<string, string | undefined>): number | undefined;
  /** Native-protocol log label, e.g. "grok.acp". */
  nativeSource: string;
  /** Whether models behind this CLI can consume a referenced image. */
  images?: boolean;
  /** A text-only runtime can keep earlier image references without their bytes. */
  allowReplayImageFallback?: boolean;
  /** Narrow compatibility exception for a CLI with verified native image
   * transport but a defective initialize capability (never a path fallback). */
  acceptsUnadvertisedImages?(initializeResult: unknown): boolean;
  /** Message shown when the CLI is present but not signed in. */
  loginNote: string;
  /** How a user installs this harness's CLI; surfaced by the setup UI. */
  install?: EngineInstall;
  /** Sign-ins from the app, run with the turns' binary and environment: the CLI's own device-code login (`grok login
   * --device-auth`, confirmed by isAuthenticated), or its ACP `authenticate` with the engine opening the browser (browser-auth.ts). */
  deviceSignIn?: DeviceSignIn; browserSignIn?: AcpBrowserSignInSpec;
  /** CLI argv AFTER the binary name to enter ACP stdio mode. */
  spawnArgs(config: AcpConfig, turn: SendTurnInput): string[]; /** Plan usage through the engine's own CLI, from the same executable and env as its turns. */ readPlanUsage?(env: Record<string, string | undefined>, config: AcpConfig, instanceId: string, allowEnv: readonly string[]): Promise<unknown>;
  /** Provider credential variables this ACP child is allowed to inherit; `apiKeyEnv` narrows which ones report `account: { method: "api-key" }`. */
  credentialEnv?: readonly string[]; apiKeyEnv?: readonly string[];
  /** Select the model through a session config option instead of argv (opencode's ACP subcommand
   *  takes no -m). The agent must confirm it before the prompt. */
  selectModel?: AcpModelSelection;
  /** With `selectModel`: the model a turn runs when it asked for none or for one (`wanted`) this session
   * does not offer; null keeps the strict behaviour. */
  fallbackModel?(sessionConfig: unknown, catalogDefault: string, wanted?: string): string | null;
  /** Env var the runtime reads its new-session default model from, set at spawn so session/new runs
   * it. The runtime takes any id unchecked, so it is set only for a model this account offered. Not
   * part of the spawn contract. */
  sessionModelEnv?: string;
  /** Spawn-contract state outside the env that a running process never re-reads (OpenCode's auth.json). */
  spawnFingerprint?(env: Record<string, string | undefined>, config: AcpConfig): string;
  /** The approval mode is applied per turn by configureSession, which must throw unless the runtime
   * confirms it; an approval change never respawns the process. */
  sessionScopedApproval?: boolean;
  /** False when this engine cannot run memory upkeep's one-shot text call cleanly; oneShotFolder holds a one-shot's folder. */
  backgroundText?: false; oneShotFolder?(): Promise<string>; oneShotModel?(model: string, env: Record<string, string | undefined>, models: ModelCatalog): string | undefined; /** Work the agent goes on with after its turn: ended at Stop and when it wakes a turn between ours. */ backgroundWork?: AcpBackgroundWork;
  /** Mutate the child env in place. `instanceEnvironment` tells a key put there on purpose from one
   *  riding along in the server's own env. */
  transformEnv?(
    env: Record<string, string | undefined>,
    config: AcpConfig,
    instanceId: string,
    instanceEnvironment: Readonly<Record<string, string>>,
  ): void;
  /** Resolve a managed or account-scoped executable just before use; `turn` is the request it serves. */
  resolveCommand?(
    env: Record<string, string | undefined>,
    config: AcpConfig,
    instanceId: string, turn?: SendTurnInput,
  ): Promise<{ command: string; args?: string[]; ephemeralArgs?: (signal?: AbortSignal) => Promise<string[]>; env?: Record<string, string | undefined>; ro?: readonly string[]; rw?: readonly string[] }>;
  /** Snapshot override for agents whose binary has no conventional --version. */
  snapshot?(
    env: Record<string, string | undefined>,
    config: AcpConfig,
    instanceId: string,
  ): Promise<ProviderSnapshot>;
  /** A cold start of this engine takes tens of seconds: where memory allows, its idle process is kept longer (session-idle.ts). */
  coldStartCost?: ColdStartCost;
  /** A turn the saved model list serves goes ahead while the startup read runs (startup-refresh.ts). */
  modelListStandsIn?: boolean;
  /** Lines on the agent's stderr after which its process cannot run a turn (harness-failure.ts). */
  stderrFailure?: StderrFailure;
  /** How long session/new and session/resume (or load) may go unanswered on a live process; initialize keeps its own limit. */
  sessionSetupTimeoutMs?: number;
  resumeMethod?: "load" | "resume";
  /** Fall back to session/load if the agent omits the resume capability or rejects the method as unknown. */
  resumeFallback?: "load";
  /** Rethrow unrecognized session/load and session/resume failures instead of rebuilding history from recoveryText. */
  strictResumeErrors?: boolean;
  /** Some agents acknowledge a live load without applying new MCP credentials. */
  restartOnMcpChange?: boolean; /** A resumed session keeps the app bearer it was opened with: one opened under an older bearer is rebuilt from history instead. */ freshSessionOnBearerChange?: boolean; /** The turn's MCP servers come from launcher-owned configuration, not ACP session parameters. */ mcpServersFromLaunch?: boolean;
  /** How the agent takes a person's message into its running turn; without it a message sent mid-turn waits for the next. */
  steer?: AcpSteerSupport;
  /** hermes-agent 0.22.4 re-sends a streamed reply whole under its messageId, as its `💭` reasoning block, a blank line,
   * then the reply; that chunk is dropped instead of appended. */
  resendsReasoningReply?: boolean;
  /** Threads with the same spawn contract run their sessions in one process (OpenCode 1.19: about 100 MB a session
   * instead of about 450 MB a process), up to SHARED_SESSIONS_MAX. */
  shareProcess?: boolean; /** mistral-vibe 3.1.2 loads its live session as a second open copy, and both stream every reply. */ closeBeforeLiveLoad?: boolean;
  /** Route workspace file access through ACP so edits retain approval cards. */
  clientFileSystem?: AcpClientFileSystem;
  /** Additional server-owned directories this turn may read; writes remain confined to cwd. */
  clientReadRoots?(turn: SendTurnInput, where: { instanceId: string; sessionId: string | null }): readonly string[]; /** Images (base64) a finished call of the engine's own media tool made, which its update names but does not carry as an image block. */ toolMedia?(update: { rawOutput?: unknown; content?: unknown }, where: { env: Record<string, string | undefined>; cwd: string }): string[];
  /** Sent as `clientCapabilities._meta` on initialize, where agents read vendor capabilities. */
  clientCapabilitiesMeta?: Record<string, unknown>;
  /** Made once per process: rewrites a session/update before the turn reads it, or drops it by returning null; `calls` is this session's tool-call record, shared with permissionRequest. */
  updateFilter?(calls: Map<string, Record<string, any>>): (update: Record<string, any>, sessionId?: string) => Record<string, any> | null; trackFilteredTools?: boolean; /** Rewrites a session/request_permission's params (its options and tool call) before the card is built, with the tool calls this session's filter recorded. */ permissionRequest?(params: Record<string, any>, calls: ReadonlyMap<string, Record<string, any>>): Record<string, any>;
  /** OpenMausBot's own MCP servers as this server's endpoints, no process each: always, or in each session whose agent's `initialize` says it reaches MCP servers by URL. */
  ownMcpOverHttp?: boolean | "advertised"; /** Under `ownMcpOverHttp: "advertised"`, whether an agent whose `initialize` advertises no MCP transport reaches MCP servers by URL anyway. */ takesUnadvertisedHttpMcp?(init: unknown): boolean; /** The agent's budget in bytes for all of a session's MCP tool definitions, by its `initialize` answer: OpenMausBot's own servers share it out. */ sessionToolBudget?(init: unknown): number | undefined; /** Which of those servers it lazy-loads, so their definitions stay out of that budget. */ lazyMcpServers?(init: unknown): ((server: string) => boolean) | undefined;
  /** How many tools the agent lists of its own beside the MCP servers', counted against a provider's tool limit. */
  engineTools?: number;
  /** The agent's own debug log, read while a prompt is quiet: a new line proves it alive and `parse`
   * picks what to tell the person. Null when this process keeps none. A `shared` log holds every session's
   * and process's lines, so its lines prove nothing about this turn and only `parse` reads them. */
  statusLog?: {
    path(env: Record<string, string | undefined>, sessionId: string): string | null;
    parse(line: string, sessionId: string): LogSignal | null;
    shared?: true;
  };
  /** Bound provider-native tool payloads before writing diagnostic logs. */
  sanitizeToolPayload?: boolean;
  /** Mutate the child env once the turn model is known; catalog refresh and snapshot see only `transformEnv`. */
  applyTurnEnv?(
    env: Record<string, string | undefined>,
    ctx: { model?: string; requestedModel?: string; fullAuto: boolean; botId?: string; cwd: string; toolScope?: SendTurnInput["toolScope"]; threadId: string; mcpServers: AcpMcpServer[]; noEngineImages?: true },
  ): void;
  /** The authenticate methodId from initialize's authMethods; null skips authenticate. */
  pickAuthMethod(authMethods: Array<{ id?: string }>, env: Record<string, string | undefined>, context?: "background"): string | null;
  /** Extra authenticate params, e.g. an API key the CLI does not read from the environment. Never logged. */
  authMeta?(env: Record<string, string | undefined>, instanceId?: string): Record<string, unknown> | undefined;
  /** "fail": abort if auth is missing/errors (subscription CLIs). "fail-request": cached API credentials need no method,
   * but a requested OAuth login must succeed. "continue": proceed on an ambient login. */
  authFailure: "fail" | "fail-request" | "continue";
  /** Whether this CLI can run a turn (env carries the merged config). */
  isAuthenticated(env: Record<string, string | undefined>, config: AcpConfig, instanceId: string, allowEnv?: readonly string[]): boolean | Promise<boolean>;
  /** Ask isAuthenticated before authenticate: this CLI's login method, run again, clears the login it holds. */ skipAuthenticateWhenAuthenticated?: boolean;
  /** Refuse a first-party cloud turn before spawning when snapshot auth is
   * false. Local injected models deliberately bypass this subscription gate. */
  requireAuthenticationBeforeSpawn?: boolean;
  /** Classify provider-native failures without coupling the core to messages. */
  classifyError?(error: unknown): ProviderErrorCode | undefined;
  /** A session/prompt error saying the agent never reached its model; startup recovery then holds the ACK for it. */
  promptUnreachedModel?(error: unknown): boolean;
  /** How far a usage limit the engine reports reaches: its whole account, or one allowance its models share (OpenCode's free models, its Go subscription, one provider's key), with the models that allowance holds. */ limitFacts?(text: string, model?: string): AcpLimitFacts; /** ProviderInstance.freeOfPlanLimit. */ freeOfPlanLimit?(model: string): boolean;
  /** Plain words for an account failure (bad key, no credit, a used-up
   * quota, no subscription) in place of the provider's raw RPC text. */
  describeAccountError?(code: AccountErrorCode, model?: string): string | undefined;
  accountErrorText?(code: AccountErrorCode): ServerText | undefined;
  /** Compose the session/prompt text. Default prepends the persona. */
  buildPromptText?(turn: SendTurnInput): string;
  /** Rewrite a picker id (`omlx::model`) into the CLI-native id before spawn and session/select. */
  resolveTurnModel?(model: string | undefined, env: Record<string, string | undefined>, catalog: ModelCatalog): string | undefined;
  /** Map a saved selection onto the live session's catalog (a retired model id), once session/new or load answers. */
  normalizeSessionSelection?(turn: SendTurnInput, offeredModels: readonly string[], catalog: ModelCatalog): SendTurnInput;
  /** Per-session settings between session/new (or load) and the first prompt. Some CLIs ignore argv
   * and take the model/mode over the wire (droid); a throw fails the turn rather than run another model. */
  configureSession?(ctx: {
    request: (method: string, params: unknown, timeoutMs?: number) => Promise<any>;
    sessionId: string; instanceId: string; child?: AcpSession["child"]; signal?: AbortSignal;
    env: Record<string, string | undefined>;
    config: AcpConfig;
    turn: SendTurnInput;
    /** The session's advertised models, verbatim: some CLIs name ACP model ids differently from
     * their argv slugs (Cursor answers `default[]` for the CLI's `auto`). */
    sessionModels: Array<{ modelId?: string; name?: string }>;
    /** Last model acknowledged by session/new/load/set_model, preserved for pooled turns. */
    currentModelId?: string; sessionModes?: AcpSessionModes; currentModeId?: string; expectMode?: (modeId: string) => void;
    /** The session's effort, and where a live change to it is recorded. */ currentEffort?: EffortLevel; effortApplied?(effort: EffortLevel | undefined): void;
    /** What this live session last confirmed per config option; absent for a one-shot session. */ applied?: AppliedConfig;
    /** session/new's or session/load's `configOptions`, verbatim. */
    configOptions: Array<{ id?: unknown; currentValue?: unknown }>;
    /** Tell the person the session runs another model than the one picked. */
    notice: (message: string) => void;
  }): Promise<void>;
}
