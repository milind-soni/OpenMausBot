/** The client-visible wire model for tasks, bots, messages and rooms. A field
 * here is one the server emits in every response and SSE frame that carries
 * the shape. */
import type { PresenceFrame } from "./team-presence.ts"; import type { DefaultGroupKind, DepartmentMetaSnapshot } from "./departments.ts"; import type { BoardItemFrame } from "./board.ts"; import type { HandoffCardFields } from "./sign-in-request.ts";
import type { DataBroadcast } from "./data-surface.ts";
import type { ApprovalMode } from "./approval-mode.ts"; import type { ApprovalPolicyFields } from "./approval-policy.ts";
import type { ToolScope } from "./tool-scope.ts"; import type { ToolGroup } from "./tool-groups.ts";
import type { CommandAllowlistCandidate } from "./command-allowlist.ts";
import type { TurnDigest } from "./digest.ts";
import type { BotAvatarCrop, MascotFaceColor, MascotMaterial } from "./bot-avatar.ts";
import type { BotBodyId } from "./bot-body.ts";
import type { ReplyStyle } from "./reply-style.ts"; import type { BotStarter } from "./bot-starter.ts";
import type { CredentialTargetId, CUSTOM_SECRET_TARGET, SecretDelivery } from "./credential-request.ts"; import type { EmailOutgoingFields } from "./email.ts";
import type { TeamSetupRequest } from "./team-setup.ts"; import type { DefaultBotFields, HelperIntroField } from "./default-bot.ts";
import type { SetupCardFields } from "./setup-card.ts"; import type { BugReportField } from "./devs-report-status.ts"; import type { AccessRequestCardField, BotAccessFields } from "./bot-access.ts";
import type { RoutineRequestCardData } from "./routine-request.ts"; import type { SavedStepsMark } from "./saved-steps.ts";
import type { WebhookRequestCardData } from "./webhook-request.ts"; import type { WaitCardField, WaitLineField } from "./wait-request.ts"; import type { CheckBackLineField } from "./check-back.ts"; import type { HandoffStatusField } from "./handoff-status.ts"; import type { ComputerAskField } from "./computer-ask.ts"; import type { MoveAskField } from "./move-ask.ts";
import type { AppEventAttempt, AppTrigger, AppTriggerRequestCardData, AppTriggerService } from "./app-triggers.ts";
import type { ProfileRequestCardData } from "./profile-request.ts";
import type { ServerTextLine, ServerTextParams } from "./server-text.ts";
import type { WireTool } from "./wire-tool.ts"; import type { ModelSwitchFields } from "./model-switch.ts";
import type { ModelRequestCardData } from "./model-request.ts";
import type { ConnectorCardData } from "./connector-card.ts"; import type { McpChangeRequest } from "./mcp-request.ts"; import type { AppSettingCardField, WindowPrefFrame } from "./app-settings.ts"; import type { EmailDraftField } from "./email-draft.ts"; import type { DraftBlockField } from "./draft-block.ts"; import type { MeetingBlockersField } from "./meeting-blockers.ts";
import type { SkillRequestCardData } from "./skill-request.ts"; import type { OutsideWriteCardField } from "./outside-write.ts";
import type { QuestionRequestCardData } from "./ask-question.ts";
import type { AutomationLine, RoutineRunCardData } from "./routine-run.ts";
import type { WidgetPayload } from "./widget.ts"; import type { ServerCardFields } from "./server-card.ts"; import type { HomeWidget } from "./home-widget.ts";
import type { AppFromRef, AppPayload, AppPointedRef } from "./app.ts";
import type { GroupGoalRunCardData } from "./group-goal-run.ts"; import type { BurstCardData } from "./burst.ts"; import type { RuntimeEvent, SubagentRecord } from "./runtime-events.ts";
import type { NotificationLogEntry } from "./notification.ts";
import type { Routine, RoutineRun } from "./routines.ts";
import type { WebhookAttempt, WebhookTrigger } from "./webhooks.ts";
import type { PublishedPageCard } from "./published-page.ts";
import type { InboxItem, InboxTask } from "./inbox.ts";
import type { BotLiveOverride, LiveCallRecord, LiveCallState, LiveCodexProgressFrame } from "./live-call-wire.ts";
import type { TaskClosedBy, TaskCreation, TaskOpenedBy } from "./task-provenance.ts"; import type { RoomThreadCloser, RoomThreadOwner } from "./room-threads.ts";
import type { CompanionEndpointsSnapshot } from "./responses.ts";
/** What a team bot's main chat is called, beside each person's own chats. */
export const SHARED_CHAT_TITLE = "Shared chat";
/** What a bot's main thread is called until a person names it: never its first message or a generated title. */
export const MAIN_THREAD_TITLE = "Main";

export type { LiveCallRecord, LiveCallState, LiveCallStatus, LiveClient, LiveCodexProgressFrame, LiveElevenLabsSession, LiveElevenLabsTransport, LiveEndReason, LiveFishRelayCommand, LiveFishRelayEvent, LiveFishSessionToken, LiveFishTransport, LiveGeminiSession, LiveGeminiTransport, LiveHistoryLimits, LiveKeySource, LiveProvider, LiveSettings, LiveSpokenLine } from "./live-call-wire.ts";
export type { ForkOrigin, TaskClosedBy, TaskOpenedBy, ThreadMachine } from "./task-provenance.ts"; export type { DefaultGroupKind, DepartmentCoordination, DepartmentCoordinationMode, DepartmentMetaSnapshot, DepartmentPerson } from "./departments.ts";
export type { AuthPairResponse, AuthSessionResponse, BotCreateResponse, BotsResponse, BotUpdateResponse, CompanionE2EDescriptor, CompanionEndpointsSnapshot, InstancesResponse, LoopbackSessionResponse, PairedDevice, PairedSession, PairRequest, PairResponse, RoomCreateResponse, RoomTaskCreateResponse, RoomTaskUpdateResponse, RoomUpdateResponse, SearchHit, SearchResponse, SignedInSessionResponse, TaskResponse, WireComputerControl, WireInstance, WireMessagePage, WireModelOption } from "./responses.ts";

export const GLOBAL_EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

/** Reasoning-effort levels, ascending: a union of what any engine accepts;
 * each driver declares the subset its CLI will take. */
export const EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === "string" && (EFFORT_LEVELS as readonly string[]).includes(value);
}

/** instanceId is the routing key. */
export interface ModelSelection {
  instanceId: string;
  model: string;
  /** Optional: no effort means no flag, and the CLI keeps its own default. */
  effort?: EffortLevel;
  /** Explicit model-specific variant. Omitted leaves the native session alone. */
  variant?: string;
}

/** Which cloud computer backs computer: "cloud"; absent means Boat. */
export type CloudBackend = "box" | "vps";

/** A place a bot can act. `cloud` covers both cloud backends. */
export type Surface = "cloud" | "vm" | "local" | "browser";

export const MAUS_COLOR_NAMES = [
  "green", "blue", "red", "orange", "purple", "cyan", "pink",
  "yellow", "teal", "coral", "silver", "chrome",
] as const;
export type MausColor = (typeof MAUS_COLOR_NAMES)[number];

export function isMausColor(value: unknown): value is MausColor {
  return typeof value === "string" && (MAUS_COLOR_NAMES as readonly string[]).includes(value);
}

/** The face a bot rests on, as one of the engine's state names. */
export type MausExpression = string;

/** What the bot is doing right now, as the harness sees it. `parked.computer`
 * is task-level only: a turn that settled at the computer wait ceiling and
 * resumes when the seat frees. It never elevates the bot-level activity and
 * never counts as busy. */
export type BotActivity = "working" | "waiting-on-you" | "idle" | "no-signal" | "dead" | "parked.computer";

export type TaskUsageBilling = "metered" | "subscription" | "local" | "mixed";

/** What a task has spent, banked once per settled turn. */
export interface TaskUsage {
  input: number;
  output: number;
  /** cached share of input (context the model re-read) */
  cachedInput?: number;
  /** null until any turn reported a cost — most engines never do */
  costUsd: number | null;
  /** how cost-bearing turns on this task were billed */
  billing?: TaskUsageBilling;
  turns: number;
  /** the most recent settled turn on its own */
  lastTurn?: { input: number; output: number; cachedInput?: number; costUsd: number | null };
  /** what filled the model's window on the last model call, and the window's size when known */
  context?: { tokens: number; window?: number };
}

/** Accounting for the currently displayed room thread, across all speakers. */
export interface GroupThreadUsage extends TaskUsage {
  lastSpeaker?: { botId: string; name: string };
}

export interface BotMovedTo {
  team: { id: string; name: string };
  state: "moving" | "moved";
  at: number;
}

/** One task = one conversation with its own context, thread and provider session. */
export interface WireTask extends InboxTask, HandoffStatusField, TaskCreation {
  /** Outstanding handoffs, not an active provider turn. */
  waitingForTeammates?: boolean;
  threadId: string;
  title: string;
  createdAt: number;
  /** Whether the title is eligible for automatic updates. Absent on older threads. */
  titleMode?: "automatic" | "manual";
  titleFromFirstMessage?: true;
  /** Team Cloud only: this is the bot's main chat, everyone's who sees the bot. Its title is SHARED_CHAT_TITLE on every
   * person's copy, whatever is stored, and it can't be renamed. */
  sharedChat?: true;
  /** Organizational grouping only; never a directory or provider context. */
  projectId?: string;
  /** Detached routine execution, reachable through its visible results card. */ routineRunId?: string;
  /** Read by nothing: a conversation keeps no mark of the outside work it held, and a saved one stays only so a record still loads. */ outside?: true;
  /** An outside caller opened this thread through the bot's API, so only it may continue it; such a thread is outside too. */ botApi?: true; /** Opened with a key its owner marked as acting for them: at the bot's own level, not outside, while that key still does (server/bot-api-host.ts). */ botApiAsOwner?: true; /** Only the scoped platform API can address this thread externally. */ botApiPlatform?: true;
  /** Set when a bot, not a person, opened this thread. */ openedBy?: TaskOpenedBy;
  /** Show and tell's own conversation with this bot: its turns end without a "done" notice or an unread mark. */ quiet?: true;
  /** On a team's server: one person's conversation, seen by them alone (never by another member or an admin). */
  private?: true;
  /** On a team's server: a private conversation its person shared, never private again. `sharedWith`: shared with one person,
   * the other reader as this viewer sees them (`byYou` to the one who shared it); nobody else, an admin included, is sent it. */
  shared?: true; sharedWith?: { name: string; byYou?: true };
  /** Team Cloud, where several people write, while it works: whose request runs (they or an Owner or Admin stop it). */ askedBy?: ResolvedSender;
  /** Set by close_thread; absent while the thread is open. */
  closedBy?: TaskClosedBy;
  archivedAt?: number;
  /** Only true is stored; absent means unpinned. */
  pinned?: boolean;
  link?: string;
  linkAuto?: boolean;
  /** Epoch ms of the newest message, or createdAt when the thread has none.
   * Server-derived. Clients must not write it. */
  updatedAt?: number;
  lastThreadOrderAt?: number;
  /** 0 means "until new activity"; a future epoch ms means "until then", and
   * an expired value reads as absent. Absent = not snoozed. */
  snoozedUntil?: number;
  /** The thread's own model when a person picked one in it, else its bot's.
   * Always the effective one on the wire. */
  modelSelection?: ModelSelection;
  /** true: the thread runs on its bot's model and moves with it; false: a
   * person picked this thread's model. Derived at projection, never stored. */
  followsBotModel?: boolean;
  approvalMode?: ApprovalMode;
  autoApprove?: boolean;
  alwaysAllow?: string[];
  unread?: boolean; /** Marked unread by the person with it open: the newest message then ("" for none). Being on screen alone does not read it until a reply follows; opening it, writing in it or a new reply ends the mark. */ heldUnread?: string;
  /** The newest message on screen the last time the person read this
   * conversation. The New divider goes after it. */
  lastReadMessageId?: string;
  /** true after an edit/branch-switch rewound the visible conversation. */
  rewound?: boolean;
  pinnedMessageId?: string;
  /** Runtime-only state, reset on load and never persisted. */
  activity?: BotActivity;
  busy?: boolean;
  /** Epoch ms when this task's current busy stretch began; runtime-only. */
  turnStartedAt?: number;
  /** Where this conversation works when pinned; absent = follow the bot. */
  surface?: Surface;
  /** The pin above was set by the machine (an Auto turn or the bot's
   * select_computer), not a person, so the next Works on change moves it.
   * Derived at projection, never stored. */
  surfaceAuto?: true;
  usage?: TaskUsage;
  /** Prompt-cache keep-warm status for this thread, derived at projection;
   * absent when no window is open. */
  cacheKeepWarm?: CacheKeepWarmStatus;
  /** the folder this task's turns run in, pinned on its first turn; one in its own folder moves to its bot's working folder. */
  cwd?: string | null;
  /** Set me up was pressed here (server/setup-request.ts): the person's next line runs as a setup request. Server-owned; a
   * client only shows it. `by`: who pressed, where several people share the place (their reactor key); only their next
   * line takes it, and only they see its chip. `greeted`: the bot asked its maker what it is for; never sent. */
  setupRequest?: { at: number; by?: string; greeted?: true };
}

/** One thread's keep-warm window as a client shows it. Times are epoch ms. */
export interface CacheKeepWarmStatus {
  state: "warm" | "stopped";
  until?: number;
  nextPingAt?: number;
  last?: { at: number; read: number; write: number; costUsd: number | null };
  stopped?: string;
}

/** A lightweight organizational label within one bot. */
export interface BotProject {
  id: string;
  name: string;
  emoji?: string;
}

/** Public, package-authored playbooks installed for a bot. Process
 * guidance only — never executable code, credentials, or grants. */
export interface InstalledPlaybook {
  key: string;
  name: string;
  summary: string;
  triggers: string[];
  instructions: string;
}

/** Listing provenance and connector intent. It never means the apps are
 * authorized. */
export interface InstalledPackageMetadata {
  id: string;
  name: string;
  release: string;
  requiredApps: Array<{ slug: string; label: string; reason: string; optional?: boolean }>;
  /** Absent means "file". */
  source?: "file" | "org";
  /** file: a random id per import; org: derived from the organization and package. */
  installId?: string;
  /** This bot's key in the package, so a re-export keeps its identity. */
  agentKey?: string;
  /** Set when the bot was created from a package preset. */
  presetKey?: string;
  /** What the package suggested. Never applied: imported bots start at the default level. */
  suggestedApproval?: "ask" | "auto";
  /** org only */
  publisher?: { organizationId: string; slug: string; name: string };
  /** org only: "<publisher slug>/<package id>" */
  ref?: string;
  /** org only: the release bytes that were applied */
  sha256?: string;
}

/** One service's connector tool grant: `"*"` widens to every tool on the
 * service, an explicit list names exact tools. */
export interface ConnectorToolGrant {
  tools: "*" | string[];
}

/** Lowercased Composio service slug, e.g. `gmail`. */
export const CONNECTOR_SLUG_PATTERN = /^(?!__proto__$)[a-z0-9_][a-z0-9_-]{0,80}$/;
/** Composio tool names are upper-snake, e.g. `GMAIL_SEND_EMAIL`, or `_1PASSWORD_GET_ITEM` for a `_`-led toolkit. */
export const CONNECTOR_TOOL_NAME_PATTERN = /^(?:[A-Z][A-Z0-9_]{0,127}|_[A-Z0-9][A-Z0-9_]{0,126})$/;

/** Fails closed: only an absent switch or a strict true allows the helper model; a hand-edited "false" or 0 reads as never. */
export const helperModelAllowed = (bot: { helperModel?: unknown }): boolean => bot.helperModel === undefined || bot.helperModel === true;

/** A bot as a client may see it. avatarUrl is always present (null when the
 * bot has none). */
export interface WireBot extends DefaultBotFields, BotAccessFields, ApprovalPolicyFields {
  /** On an answer: the live events cursor when this copy was read. A frame that says a later one can come in before it. */ asOf?: string; waitingForTeammates?: boolean;
  id: string;
  /** The task selected in the UI; running turns keep their own thread id. */
  threadId: string;
  /** Where a routine without a thread of its own reports. Absent only for a bot without threads. */
  mainThreadId?: string;
  mainThreadChosen?: boolean; // Someone set it as main: such a routine reports there, no longer where it last did.
  /** newest first */
  tasks?: WireTask[];
  /** `tasks` is not the whole list: how many conversations each list holds for this viewer. `runs` are an automation's run conversations; the
   * finished ones are left out. `settledMore`: settled ones left out. On `?threads=page`, and with `?runs=active` (the stream's bot frames too) when a run was. */
  threadCounts?: { open: number; settled: number; archived: number; runs: number; settledMore: number };
  projects?: BotProject[];
  name: string;
  title: string;
  description: string;
  /** Standing instructions — the persona body. */
  soul?: string;
  /** sha256 of soul, for spotting a SOUL.md edited outside the app. */
  soulHash?: string;
  /** The SOUL.md mirror differed from soul at the last turn dispatch. */
  soulDrift?: boolean;
  notifications: boolean;
  color: MausColor;
  mascotExpression?: MausExpression | null;
  mascotBody?: BotBodyId | null;
  /** Overrides both eyes and mouth. Absent or null preserves the body's default inks. */
  mascotFaceColor?: MascotFaceColor | null; /** Lowercase `#rrggbb` tint for the avatar body only. Absent or null uses `color`. */ mascotBodyColor?: string | null; mascotMaterial?: MascotMaterial | null;
  /** App-owned attachment served as this bot's custom profile image;
   * always present on the wire, null when the bot has none. */
  avatarUrl: string | null;
  /** Mascot, or the crop applied to avatarUrl. */
  avatarCrop?: BotAvatarCrop;
  /** Zoom of a custom image. Absent means 1, the unzoomed cover crop. */
  avatarZoom?: number;
  /** Horizontal point of the image kept in the crop, 0–1. Absent means center. */
  avatarFocusX?: number;
  /** Vertical point of the image kept in the crop, 0–1. Absent means center. */
  avatarFocusY?: number;
  /** True when any task has unread output. */
  unread: boolean;
  /** The bot's model: every thread without a model of its own runs on it and moves with it. Navigating tasks never changes this value. */
  modelSelection: ModelSelection; /** Image-bearing turns use this model; absent follows modelSelection. */ imageModelSelection?: ModelSelection; /** Auto (task-routed): use the free, daily and advanced tiers. Absent follows the app default; false keeps modelSelection. */ taskRouting?: boolean; /** The three Auto (task-routed) tiers. A model is custom, false skips the tier, missing follows the app default. */ taskRoutingTiers?: { free?: ModelSelection | false; daily?: ModelSelection | false; advanced?: ModelSelection | false };
  /** A new thread starts on this, not modelSelection: its owner's latest pick in a thread, until they pick the bot's model. */ newThreadModel?: ModelSelection;
  /** where the bot works ("Works on"). Unset = auto. */
  computer?: Surface | "off";
  /** Which cloud computer backs computer: "cloud"; absent means Boat. */
  cloudBackend?: CloudBackend;
  /** Auto mode may prepare/start this bot's managed VPS container. */
  autoStartVps?: boolean;
  /** This bot's own SSH config alias for its managed VPS computer; absent
   * means the default server from Settings → API keys. */
  vpsAlias?: string;
  /** where its tasks run their tools; absent = each task's own folder. Its .claude/settings.json (else the bot folder's) applies in all. */
  cwd?: string;
  /** Auto mode: the bot approves its own tool permissions. */
  autoApprove?: boolean;
  /** Canonical approval level. Missing resolves through autoApprove. */
  approvalMode?: ApprovalMode;
  /** Tools this bot may always use without asking. */
  alwaysAllow?: string[];
  /** Speak this bot's replies aloud as they settle, without being asked. */
  speakReplies?: boolean;
  /** How replies are shaped. Absent = "default". */
  replyStyle?: ReplyStyle; /** The cards on this bot's new-chat screen, as its owner wrote them. Absent or empty: the built-in ones. */ starters?: BotStarter[];
  /** This bot's own voice id, so a room of bots doesn't sound like one person. */ voice?: string; /** Playback speed; absent follows the installation's setting. */ voicePlaybackRate?: number;
  /** This bot's own Live call voice, a GPT-Live, Gemini Live or Codex voice id; absent, or not the call provider's, uses the app's. */ liveVoice?: string;
  /** Absent uses the workspace's Live service. */ liveOverride?: BotLiveOverride;
  /** Whether this bot may send voice notes. Absent/true = allowed; false
   * hides the tool and refuses the route even with a voice configured. */
  voiceNotes?: boolean; /** The harness speaks each reply as a voice note; absent follows the installation's `tts.everyReply`. */ voiceNoteEveryReply?: boolean; /** May ring the owner's phone (call_phone). Absent/true = allowed; false hides the tool and refuses its ring. */ mayCallPhone?: boolean;
  /** Whether this bot may use the X research tools (x_search and its
   * actions), which spend the workspace's treg balance.
   * Absent/false = off: the person turns it on per bot. */
  xResearch?: boolean; /** Team Cloud: an admin let it change the team's shared files from any chat. Absent: it reads them only. */ teamFilesEdit?: boolean;
  /** Whether this bot uses native memory. Absent/true = enabled. */
  memoryEnabled?: boolean;
  /** Built-in tool groups turned off for this bot (shared/tool-groups.ts). Absent or empty: all on. */
  toolsOff?: ToolGroup[];
  /** Queue direct-chat messages behind outstanding delegated work. */
  parkDirectMessages?: boolean;
  /** Its own limit on threads running at once, 1 to 16. Absent: the number in Settings. */
  maxThreads?: number;
  /** true after an edit/branch-switch rewound the visible conversation. */
  rewound?: boolean;
  pinned?: boolean;
  hidden?: boolean;
  /** On My Cloud, a bot its person moved into one of their teams: `moving` while it goes (no turns, its routines off),
   * `moved` once it lives there (archived here, shown as a line that opens the team). */
  movedTo?: BotMovedTo;
  /** Optional labeled divider used to organize this bot in the sidebar. */
  section?: string;
  /** the one message pinned to the top of this bot's active thread */
  pinnedMessageId?: string;
  /** The coordinator for this bot's sidebar section. */
  chiefOfStaff?: boolean;
  /** Owner-selected additional teams this Chief may coordinate. */
  managedSections?: string[]; /** When `keepDesktopRunning` is true, this bot's Local VM desktop is never stopped by the idle timer. */ localVm?: { keepDesktopRunning?: boolean };
  /** Team Cloud only: the lowercased email of the member who created the bot (or moved it in). */
  createdBy?: string;
  /** Team Cloud only: the lowercased email of the member the bot reports to, whose inbox its questions, approvals,
   * failures and routine results reach. Absent: it reports to `createdBy`. */
  reportsTo?: string;
  /** Whether this bot may use the workspace's connected apps. */
  composio?: boolean;
  /** Which connected-app tools this bot may call, by service slug. Absent
   * defers to `composio` (unset/true = every tool, false = none); `{}` grants
   * none. Grants never travel in shareable exports. */
  connectorTools?: Record<string, ConnectorToolGrant>;
  connectorScopes?: { apps: Record<string, "read" | "write"> };
  outbound?: { policy: "ask" | "allow" };
  /** Which of a paired phone's apps this bot may use; absent: every bot may use what the phone allows (shared/phone-apps.ts). */
  phoneApps?: import("./phone-apps.ts").PhoneApps;
  /** Ordered backups used only by opt-in, pre-prompt startup recovery. */
  fallback?: ModelSelection[];
  /** Whether this bot gets the app's built-in browser. */
  browser?: boolean;
  /** Record a screenshot and a short note of each browser action, kept with the conversation. Off unless true. */
  recordBrowserSteps?: boolean;
  /** Capture facts from finished chats into memory and About me, and tidy nightly. On unless false. */
  memoryUpkeep?: boolean;
  /** When false, capture and the dream add nothing to About me; the bot's own notes are kept and tidied as before. On unless false. */
  memoryLearnAboutMe?: boolean;
  /** The model memory upkeep uses on this bot's OpenRouter connection; absent uses the connection's automatic pick. */
  memoryModel?: { instanceId: string; model: string };
  /** Prompt-cache keep-warm for this bot's Claude threads: true or false overrides the workspace setting; absent follows it. */
  cacheKeepWarm?: boolean;
  checkWork?: import("./check-work.ts").CheckWork;
  /** false: the workspace's helper model never writes this bot's background texts. Absent or true: allowed. */
  helperModel?: boolean;
  /** Which of the app-wide MCP servers this bot mounts, by name; absent: every enabled one. `mcpOptIns`: the selected-only ones it was picked for while it has no list. */
  mcpServers?: string[]; mcpOptIns?: string[];
  /** Owner-selected original tool identities. An empty allowlist permits none. */
  toolScope?: ToolScope;
  /** Id of a named browser profile; absent = the bot's own private session. */
  browserProfile?: string;
  playbooks?: InstalledPlaybook[];
  installedPackage?: InstalledPackageMetadata;
  /** Aggregate of task and room activity; transient, reset on load. */
  busy?: boolean;
  /** What the bot is doing right now; transient like busy. */
  activity?: BotActivity;
  createdAt: number;
  /** Who may see this bot on a workspace several people share. Absent means everyone. Sent to admins only; a member's copy of a bot never carries it. */
  visibility?: BotVisibility;
}

/** Who may see a bot: every signed-in person, admins only, or the listed
 * addresses (and `@domain` entries) plus admins. */
export type BotVisibility = "everyone" | "admins" | { people: string[] };

/** The person a user message is from, as the server resolved it from their
 * own session; no request body can supply it. `name` is attribution only:
 * nothing may be allowed or refused because of it. `id` is an opaque
 * server-derived key that decides only whose session may answer a card this
 * request raised. */
export interface ResolvedSender {
  name: string;
  id?: string;
}

/** Who answered a card: a signed-in person (named as their messages are), the owner on this machine, a session-less
 * local caller on a shared server (`worker`: the Slack worker, or any other process on that machine), or at Full access
 * the bot that decides a teammate's question (`bot`: no `answeredText` yet while it decides; "" when it picks itself). */
export type CardAnswerer = (
  /** `person`: the answering session's opaque person key, so the owner checks
   * can tell whose answer it was. */
  | { kind: "session"; name: string; person?: string }
  | { kind: "loopback" }
  | { kind: "worker" } | { kind: "bot"; name: string }
) & {
  /** "call": decided by voice on a Live call; "reaction": by a 👍 or 👎 on the
   * card. Absent: tapped. */
  via?: "call" | "reaction";
};

/** Opens every compaction summary written without a model (recent excerpts only); the chat labels stored records by it. */
export const EXCERPT_SUMMARY_HEADER = "Historical excerpts in chronological order; newer corrections override older requests. These excerpts may omit earlier details.";

/** How the server accepted a user line, never what its text claims: `client` (a user-facing client's entry point, which UI automation can share), `bot` (another bot handed or coordinated it), `routine`, `integration` (a webhook, app event, app message or external interface) or `api` (the Bot API). A stored line without one reads as unknown; bot lines carry none. */
export type MessageOrigin = "client" | "bot" | "routine" | "integration" | "api" | "unknown";

/** One transcript line, serialized as stored. */
export interface WireMessage extends ServerTextLine, HelperIntroField, SetupCardFields, WaitLineField, CheckBackLineField, HandoffStatusField, BugReportField, EmailDraftField, DraftBlockField, MeetingBlockersField, ServerCardFields, ModelSwitchFields {
  roomRequest?: { id: string; phase: "request" | "result" };
  id: string;
  role: "bot" | "user";
  kind: "text" | "options" | "activity" | "screen" | "connector" | "secret" | "signin" | "routine.run" | "goal.run" | "burst" | "digest" | "compaction" | "call" | "widget" | "app" | "subagent";
  subagent?: SubagentRecord;
  text?: string;
  digest?: TurnDigest;
  /** kind "compaction" with no `compaction` record: the engine condensed its own session. A marker for people, never context. */
  engineCompaction?: true;
  compaction?: { summary: string; firstKeptId: string; foldedThroughId: string; tokensBefore: number; by: "person" | "harness";
    /** The divider "Start fresh" leaves: no summary, and a provider reads nothing before it. */ fresh?: true };
  /** Renderers receive only the allowlisted /api/attachments URL. `file` entries are opened through the message-scoped
   * file route, never by path. `source`: a bot attach-file copy's original path on the server, for Show in folder.
   * `fromTool`: an image a tool's result returned while the bot worked, which it did not make or send. */
  attachments?: Array<
    | { kind: "image"; path: string; mime: string; name?: string; source?: string; fromTool?: true }
    | { kind: "file"; path: string; mime: string; name: string; source?: string }
    /** `text` is the words the note speaks (secret-redacted when stored): clients show it behind a
     * collapsed transcript, never as message body, and the model's replay folds it back after `text`. */
    | { kind: "audio"; path: string; mime: string; durationMs?: number; text?: string }
  >;
  card?: OptionCardData;
  /** widget rows (kind "widget"): a bot-authored UI tree. `text` is its
   * readable fallback for clients that do not know the kind. */
  widget?: WidgetPayload;
  /** A setup suggestion the device renders in its own words (server/host/helper-suggestion.ts); `text` is the English. */
  setupSuggestion?: { kind: "helperKey"; answer?: "notNow" };
  /** A setting's own control, drawn in chat by a device that has it (app_settings show_card); `text` is the English for
   * every other client. */
  settingsCard?: import("./app-settings.ts").SettingsCardData;
  /** A person's line Set me up turned into a setup request: the bot reads it as `/setup <text>`; the chat shows `text`. */
  setupRequest?: true;
  /** app rows (kind "app"): bot HTML or an MCP server's UI. `text` is always the readable fallback. */
  app?: AppPayload;
  /** user rows sent by an app's ui/message: the app row that sent them. Every client draws "Sent from <title>". */
  fromApp?: AppFromRef;
  /** user rows sent with parts of a bot's page the person pointed at in the preview: what each chip said. */
  pointed?: AppPointedRef[];
  connector?: ConnectorCardData;
  secret?: SecretRequestCardData;
  /** signin rows: the bot asked the person to sign in to a site themselves. */
  signIn?: SignInRequestCardData;
  /** One idempotently updated status card for a routine run. */
  routineRun?: RoutineRunCardData; /** The card a burst shows in its parent chat: first a preview, then its progress. */ burst?: BurstCardData;
  automation?: AutomationLine;
  /** Terminal receipt for a bounded multi-bot channel goal. */
  goalRun?: GroupGoalRunCardData;
  /** call rows (kind "call"): the finished Live call this row records. */
  call?: LiveCallRecord;
  /** activity messages: tool name + outcome. */
  tool?: WireTool & {
    clipped?: boolean;
    /** Words the harness wrote for what the call did, shown in place of `name`; `name` stays the tool's own. */
    label?: string;
    /** error rows: the reply came back; only a step the turn ran failed or wasn't allowed. */
    partial?: boolean;
    /** error rows: queued channel lines whose reported start failure this row records, so restart recovery does not report it again. */
    failedQueueIds?: string[];
  };
  /** A bot line a "post" webhook wrote: whoever called the webhook chose
   * its words. On a room line this also carries `from`, so the room renders
   * the webhook's bot as the speaker. */
  webhookPost?: boolean;
  /** user messages sent INTO a running turn (capabilities.queueing). */
  steered?: boolean;
  /** A steer with no acknowledgement may already have run. Never replay it automatically. */
  steerUnconfirmed?: true;
  /** user messages a peer bot handed to this thread's RUNNING turn: peer
   * context folded in mid-turn, never a new request. The text is stored
   * enveloped exactly as injected. */
  aside?: boolean;
  /** A user-role message that arrived through the server's HTTP API ("api"), or a request a person spoke on a Live call ("call"). */
  via?: "api" | "call"; /** A `via: "api"` line sent with a Bot API key its owner marked as acting for them: their request, at the bot's level. */ apiAsOwner?: true; /** Server-assigned on user lines only. */ origin?: MessageOrigin;
  /** The Live call a "call" line was spoken on (LiveCallState.callId); user messages with `via: "call"` only. A turn's own messages point at their request through `requestMessageId`. */
  callId?: string;
  /** A user line an external interface relayed through the guarded send
   * route (the Slack worker): nobody typed it in one of this workspace's
   * clients. A Live call never reads it back as what the caller typed. */
  relayed?: boolean;
  /** A user line a routine, webhook, room coordination or another bot's
   * message started a turn with: the person did not write it. */
  automated?: boolean;
  /** Which person sent this user message, when the workspace has more than
   * one. Absent reads as the profile name. */
  sender?: ResolvedSender;
  /** Provider turn that produced this message. */
  turnId?: string; /** A stopped row where several people use the server: who pressed Stop. */ stoppedBy?: ResolvedSender; /** A bot reply: the `itemId` its words streamed under, so a client swaps the streamed text for this message. */ itemId?: string;
  /** Server-proven originating user message, including supported harness
   * continuations. Absent means external clients must not infer ownership. */
  requestMessageId?: string;
  /** Provider completion outcome, independent of whether it emitted text. */
  turnSucceeded?: boolean;
  /** An exact request was stopped; a restart must not revive an old result. */
  requestCancelled?: boolean;
  /** Set before execution and cleared only after the request's verified
   * final turn and dependencies settle. A restart never clears it. */
  requestPending?: boolean;
  /** Teammate-only line posted without waking a bot (must not shadow an in-flight bot request). */
  peopleOnly?: true;
  /** The last assistant text item from a settled provider turn. */
  turnTerminal?: boolean;
  turnCompletedAt?: number; savedSteps?: SavedStepsMark;
  /** screen messages: a frame of the bot's computer (base64 image) */
  png?: string;
  mime?: string;
  at: number;
  /** the message this one follows; null = thread root. */
  parentId?: string | null;
  /** Optional flat reply reference for an inline quote. */
  replyToId?: string;
  /** Stable client identity for at-most-once chat POST retries. */
  sendId?: string;
  /** Per-send channel behavior. Absent is legacy quick chat. */
  channelMode?: "chat" | "goal";
  /** from: which member said this (group threads, and post_to_thread). threadPost: a bot posted this row with post_to_thread; seen once a run has read it. */
  from?: { botId: string; name: string; color: string }; threadPost?: { deliveryId: string; fromBotId: string; fromThreadId: string; seen?: boolean };
  /** Set on a room message a bot pushed in with post_to_room. */
  peerPost?: { unattended?: boolean };
  /** A room reply whose speaker the decision model picked (an Auto room),
   * with how sure it was. Absent on every other message; clients that do
   * not know it ignore it. */
  routedBy?: { provider: "jev" | "workersai" | "openrouter" | "custom" | "gemini"; probability: number };
  /** On a conversational bot's user line: the picker label of the quick model its reply ran on. */
  quickModel?: string; /** Auto (task-routed): which tier and model ran this turn and why. */ taskRoute?: { model: string; tier?: "free" | "daily" | "advanced" | "pin"; effort?: EffortLevel; reason: "free" | "free-limit" | "daily-limit" | "task-advanced" | "failure" | "capability" | "pin"; probability?: number };
  /** On a "Sent to" hand-off row: the done_when the sender set, redacted, so the chip can show what counts as finished. */
  doneWhen?: string; /** On a Check before done line that sent the answer back for fixing: that round, so a client can fold the answer it replaced. */ checkRound?: number; /** On its closing line, always (empty when nothing changed): what the fixes changed, shown folded under it. */ checkChanges?: string;
  /** Set on the user-role line another bot delivered into this bot's own
   * conversation (coordinate_bots, start_thread). `incident`: the line is a
   * Team incidents report about that bot's thread
   * in `threadId`, not its words; `notified`: the person was already buzzed. */
  peerAsk?: { botId: string; name: string; unattended?: boolean; incident?: { threadId: string; notified?: boolean } };
  /** One reaction per reactor (shared/reactions.ts REACTIONS). `by` is "user"
   * on a workspace one person uses, a person's opaque key, or a bot's id.
   * `name` is attribution only; `at` is when they chose it. */
  reactions?: Array<{ emoji: string; by: string; name?: string; at?: number }>;
  /** user lines a 👍 or 👎 made: the person reacted with this emoji to
   * `replyToId` instead of typing. Clients show the reaction on that message
   * and draw no bubble for this line. */
  reaction?: string;
  /** comm chips: "Messaged @X", linking to the bot-bot channel. */
  comm?: { groupId: string; threadId?: string; withBotId: string; withName: string; withColor: string };
  /** On a Team Cloud, a message passed between people: "told" on the chip in the asking conversation names whose inbox
   * got it, "reply" on an answer that came back names who answered, "assistant" one their assistant answered for them. */
  relay?: { kind: "told" | "reply" | "assistant"; email: string; name: string };
  /** On a Team Cloud, a line in its person's inbox: who it is from and where it came from. */ inbox?: InboxItem;
  /** On a Team Cloud, under a person's room line that tagged a teammate or a department: whose inbox it reached, the bots it woke, and each tagged department or teammate who can't see the thread. */ reach?: { people: string[]; bots: string[]; unseen: string[] };
  /** A hand-off to this bot that coordinate_bots refused: nothing was sent. `reason` absent: shared with different people. */ handoffRefused?: { botId: string; name: string; reason?: "department" | "rules" }; /** thread chips: "Opened thread #Title on @X". */
  threadRef?: { botId: string; threadId: string; title: string; questionRequestId?: string; machine?: import("./task-provenance.ts").ThreadMachine }; /** This row opened the thread it names (start_thread, a hand-off sent): the chat groups such rows by `turnId`, the turn that opened it, as subagents. Not the row's own `turnId`, which marks a turn's output (guardedRequestSnapshot). */ spawn?: { turnId?: string }; /** The quiet line recording hand-offs to this bot ("Mochi asked me: …"): who asked, how many it folds, their threads. */ askedBy?: { botId: string; name: string; count?: number; threadIds?: string[] };
  /** A "Sent to" row for work addressed into a room the bot `name` isn't in, so it went to the bot directly. `room`
   * names that room when this row is not in it. Clients say it in their own words; `tool.name` is the English. */
  sentDirectly?: { name: string; room?: string };
  /** A page the bot published to a public link (publish_page), or why it couldn't; `template`, a shareable template of the bot or its department (the share tool). `text` says the same in words. `media`: an image or clip the bot made with a media tool; its file, once made, is in `attachments` unless it is a working file. */
  publishedPage?: PublishedPageCard; template?: import("./share-card.ts").TemplateCard; media?: import("./media-card.ts").MediaCard;
  /** A published Data result, linked to its bot's main viewer. */
  dataResult?: { botId: string; cardId: string; title: string; kind: "table" | "chart" | "text"; sql?: string };
  /** user messages: the Data result the person was viewing when they sent
   * this. `text` stays exactly what they typed. */
  dataContext?: { cardId: string; draftSql?: string };
  /** user messages waiting in the steer-queue while the bot is mid-turn. */
  queued?: boolean;
  /** steer-queue entry this drained user line came from. */
  queueId?: string;
}

export const movesThreadToTop = (message: Pick<WireMessage, "role" | "kind" | "peerAsk" | "turnId" | "turnTerminal">): boolean =>
  message.role === "user" ? !message.peerAsk : message.kind === "text" && (message.turnTerminal === true || !message.turnId);

export { inMainList, isSnoozed, nextOpenThread, orderedThreadList } from "./thread-list.ts";

export interface OptionCardData extends WaitCardField, ComputerAskField, MoveAskField, AccessRequestCardField, OutsideWriteCardField, AppSettingCardField {
  /** The harness asks the owner to let this line of theirs use the lent computer (server/host/lending-lifts.ts). */ lendingLift?: { requestMessageId: string; memoryToken?: string; outside?: true; botOpened?: true; allowedAt?: number; checkBack?: { id: string; ownerLine: string } };
  /** calls: one per outbound call the card covers, in subtitle order. */
  outboundRequest?: { tool: string; app: string | null; calls?: Array<{ app: string | null; label: string }> };
  /** `revision`: the entry as it applied without a person, so Undo can tell it changed since (or as a waiting card shows it). `forget`: a removal. */
  teamMemoryRequest?: { section: string; entryId: string; kind: string; revision?: string; forget?: true };
  title: string;
  subtitle: string;
  /** Fixed `chat.notice.*` words for `subtitle`; the English fallback stays stored in `subtitle`. */
  summaryCode?: string;
  summaryParams?: ServerTextParams;
  options: string[];
  /** Distinguishes a provider question from an approval after its live run ends. */
  requestType?: "permission" | "question";
  answered?: string;
  /** What was actually answered, when the answer is words rather than a
   * verdict. */
  answeredText?: string;
  dismissed?: boolean;
  /** Who settled the card, when a person or service answered it. */
  answeredBy?: CardAnswerer;
  /** Present when this card is a live provider ask (approval/question). */
  requestId?: string;
  /** permission cards: the tool being requested. */
  tool?: string;
  /** why this card is waiting: guard, mode, sandbox or delivery error. */
  held?: string;
  /** Terminal: no answer came in time, or this proposal went stale while open (revision mismatch or a superseding
   * request). Nothing can answer it; a fresh proposal is needed, and clients must not offer its options. */
  expired?: boolean;
  /** Stop ended the work that asked: nothing can answer it any more. */
  stopped?: boolean;
  /** Catalog key for held when it is one of the fixed notes. */
  heldCode?: string;
  /** the narrow grant "always allow" remembers for a harness-native card. */
  allowKey?: string;
  /** the provider can remember an allow for the rest of its session. */
  allowSession?: boolean;
  /** the harness can remember an allow for this single active turn only. */
  allowTurn?: boolean;
  /** Exact native command offered for an owner/admin to remember. */
  commandAllowlist?: CommandAllowlistCandidate;
  /** Local actions never share remembered grants with cloud/tool approvals. */
  approvalScope?: "local-computer";
  /** The bot's change applied without a person (a change to the bot itself,
   * or Full access): clients show a one-line receipt with Undo instead of
   * the approval box. */
  autoApplied?: boolean;
  /** A person undid that change. */
  undone?: boolean;
  /** A durable chat-created routine proposal. */
  routineRequest?: RoutineRequestCardData;
  /** A webhook trigger a bot made or changed from chat. */
  webhookRequest?: WebhookRequestCardData;
  /** An app-event automation a bot made or changed from chat. */
  appTriggerRequest?: AppTriggerRequestCardData;
  /** A durable profile-change proposal (propose_profile). */
  profileRequest?: ProfileRequestCardData;
  /** A durable default-model proposal (propose_model). */
  modelRequest?: ModelRequestCardData;
  teamSetupRequest?: TeamSetupRequest;
  /** A bot's MCP server change waiting on the person (Ask, Edits or Auto). */
  mcpRequest?: McpChangeRequest;
  /** A durable learned-skill proposal. */
  skillRequest?: SkillRequestCardData;
  /** A learned-skill set reviewed together, with a decision per item. */
  skillBatch?: import("./skill-request.ts").SkillBatchCardData;
  /** A provider's structured question set. */
  questionRequest?: QuestionRequestCardData;
  /** The options are the whole answer: clients offer no free-text reply. */
  fixedOptions?: boolean;
  quotaSwitch?: QuotaSwitchCardData;
  /** Asks before a bot uses the person's own computer; what its first call names, for the question in their language. */
  yourComputer?: { app?: string; site?: string; files?: boolean };
}

/** Kept on the card so the offer survives a restart. `engines` follow the card's options; `messageId` is the
 * message to resend, `rootId` the failed request's job-runtime root. */
export interface QuotaSwitchCardData {
  engines: Array<{ instanceId: string; name: string }>;
  messageId?: string;
  rootId?: string;
}

export interface SecretRequestCardData {
  /** Fixed allowlisted credential id, never a config path; CUSTOM_SECRET_TARGET: a secret the bot names, kept off Settings. */
  target: CredentialTargetId | typeof CUSTOM_SECRET_TARGET;
  label: string;
  description: string;
  /** Optional named-key copy for client localization; `description` remains the complete fallback for English and older cards. */
  descriptionParts?: {
    baseCode: "secretCard.greenference.description" | "secretCard.modelgo.description" | "secretCard.geminiTts.description";
    reason: string;
    bot: string;
  };
  placeholder: string;
  helpUrl: string;
  /** A custom secret's use: "ref", OpenMausBot's own tools only; "file", the bot's commands; "email", the Email connector, never a bot. */ delivery?: SecretDelivery | "email";
  /** An email card: the mailbox it is for, when known; off a phone the person can change it on the card. */ address?: string;
  /** An email card: the incoming server that took the password, once it did, while sending is still being checked. */
  emailReading?: string;
  /** An email card for a connected mailbox that can't send: only its outgoing server, from what is known, never a password. */ emailOutgoing?: EmailOutgoingFields;
  /** A custom secret: the bot's own words on why; `description` adds what the bot may do with it, and helpUrl is empty. */
  reason?: string;
  /** A file secret's Local VM target key, when the asking turn ran in one. */
  vm?: string;
  /** When a custom secret was saved; its file goes a day later. */
  savedAt?: number;
  requestKey: string;
  phoneOperationId?: string;
  provided?: boolean;
  dismissed?: boolean;
  /** A newer request for the same credential replaced this card; it no
   * longer offers entry and cannot be provided or dismissed. */
  superseded?: boolean;
  resumed?: boolean;
  error?: string;
  /** Stop ended the turn this card paused: it offers no entry, and a key
   * saved afterwards is kept but continues nothing. */
  stopped?: boolean;
}

/** A bot asked the person to sign in to a website themselves: they type the
 * password into the page, or save a login the server fills for the bot. The
 * bot never sees the password either way. */
export interface SignInRequestCardData extends HandoffCardFields {
  /** The page to open, an http(s) address. */
  url: string;
  /** Its host, the card's headline. */
  site: string;
  /** The bot's own words: why it needs the sign-in. */
  reason?: string;
  /** Where the login has to happen: the place the asking turn worked in. */
  place: Surface;
  done?: boolean;
  cancelled?: boolean;
  /** A newer request for the same site in this conversation replaced this
   * card; it no longer offers Done or Cancel. */
  superseded?: boolean;
  /** Answered by saving a login: the site it was saved for (and a sign-in
   * host on another site the person confirmed), which the bot then fills
   * with fill_login. */
  savedLogin?: string;
  resumed?: boolean;
  error?: string;
  /** Stop ended the turn this card paused: it offers no Done or Cancel,
   * and an answer given afterwards is kept but continues nothing. */
  stopped?: boolean;
  /** The person answered in the conversation instead of pressing Done: it
   * offers no Done or Cancel, and the turn their line started goes on. */
  answeredInChat?: boolean;
}

/** The open sign-in request a bot's computer plea stands for, so whichever
 * panel shows the plea can settle that card. */
export interface ComputerHelpRef extends Pick<HandoffCardFields, "instruction"> {
  /** The asking bot: a team computer's plea reaches every member's panel. */
  botId: string;
  threadId: string;
  messageId: string;
  site: string;
  place: Surface;
}

/** Who answers a room message nobody was @mentioned in. `auto` asks the
 * decision model and falls back to `fallbackBotId` (else the first member)
 * whenever it is off or unsure. Readers must treat any kind they do not know
 * as the default lead. */
export type GroupDefaultResponder =
  | { kind: "member"; botId: string }
  | { kind: "everyone" }
  | { kind: "mentions" }
  | { kind: "auto"; fallbackBotId?: string };

/** One independent conversation inside a user-created channel. */
export interface GroupTask extends TaskCreation {
  threadId: string;
  /** Replies or a manual mark that have not been read. */
  unread?: boolean; manualUnread?: boolean;
  lastReadMessageId?: string;
  title: string;
  createdAt: number;
  pinnedCwd?: string | null;
  pinnedMessageId?: string;
  /** The person pinned this channel thread above the update-ordered list. */
  pinned?: boolean;
  /** This conversation's own turn limit: whole minutes a turn may go without progress. Absent uses
   * the global group turn limit. Direct chats do not use this limit. */
  turnTimeoutMinutes?: number;
  /** Epoch ms when the person archived this thread; absent while it is in the list. */ archivedAt?: number;
  /** A card in this thread waits on the person, with no turn running. */ activity?: "waiting-on-you"; /** Epoch ms when someone marked its work finished, with who did; both absent while it is open, and any new person's line or bot reply opens it again. Nothing is hidden from bots or search. */ closedAt?: number; closedBy?: RoomThreadCloser; /** The person currently owning this room thread, if assigned. */ owner?: RoomThreadOwner;
  /** Epoch ms of the newest message, or createdAt when the thread has none. */
  updatedAt?: number;
  lastThreadOrderAt?: number;
  /** Whether the title is eligible for automatic updates. Absent on older threads. */
  titleMode?: WireTask["titleMode"];
  titleFromFirstMessage?: true; /** The member bot that opened this thread (manage_room new_thread), the only bot that may rename it; absent when the person opened it. */ openedByBotId?: string;
  /** Whether a turn is actively running in this thread. */
  working?: boolean;
  /** The member bot currently speaking or generating in this thread, if any. */
  busyBotId?: string | null;
}

/** A room as a client may see it: the record plus the computed working flag. */
export interface WireGroup {
  /** Computed from the usage ledger, not stored in groups.json. */
  usage?: GroupThreadUsage | null; /** Transient: the department's Chief of Staff, when this room is without it. Null clears an earlier value. */ chiefAbsent?: { botId: string; name: string } | null; /** The room's members that live in another of the person's places: who each is, where it lives, and whether it can be reached now ("off": the link is off or its place is unlinked; "missing": its place no longer has it). Only on a room that has one. */ farMembers?: Array<{ id: string; name: string; place: string; state: "ok" | "off" | "missing" }>;
  /** transient: each member's context in the active thread, from its last
   * turn there, and whether its next turn there was asked to start
   * compacted. */
  memberContext?: Record<string, { tokens: number; window: number; compactRequested?: true }> | null;
  id: string;
  /** The active task's thread. Direct-message channels stay single-threaded. */
  threadId: string;
  /** User-created channels have independent tasks, newest first. */
  tasks?: GroupTask[];
  name: string;
  memberIds: string[];
  defaultResponder: GroupDefaultResponder;
  /** The room's shared instructions. */
  bulletin: string;
  /** Short one-line description shown under the room name; distinct from
   * the bulletin (long-form instructions) and any member bot's title.
   * null = explicitly cleared, so a client's shallow merge drops a stale value. */
  description?: string | null;
  unread: boolean;
  /** The newest message on screen the last time the person read this
   * conversation. The New divider goes after it. */
  lastReadMessageId?: string;
  createdAt: number;
  /** true for auto-created bot-bot channels. */
  dm?: boolean; /** Transient, on each person's copy on a Team Cloud: the newest thing said in any of its threads. */ said?: import("./room-threads.ts").RoomSaid;
  /** transient: the member currently running a turn. */
  busyBotId?: string | null;
  /** transient: when the busy member's turn started; never persisted. */
  turnStartedAt?: number;
  /** the room's shared desk; absent = each member's own default. */
  cwd?: string;
  pinnedCwd?: string | null;
  pinnedMessageId?: string;
  /** A team-wide group created without bots. Losing a room's last bot does not set this. */
  peopleOnly?: true; /** Transient, on the copy of the person who made this group on a Team Cloud: they may manage it as an admin can. */ youManage?: true;
  /** sidebar section heading this room is filed under, plus optional default-group & cross-department markers. */
  section?: string; defaultKind?: DefaultGroupKind; crossDepartment?: boolean;
  /** New user-created rooms start with setup pending. */
  setupCompletedAt?: number | null;
  setupSkippedAt?: number | null;
  /** The narrowest audience this room has ever had: a bot leaving never
   * widens who may see the transcript. Sent to admins only. */
  audienceFloor?: BotVisibility;
  /** True while any member (or hand-off) is mid-turn. Computed at
   * projection time, never persisted. */
  working: boolean;
  /** A direct-message channel's turn limit (minutes without progress). Null on the wire means the global group limit. Channel conversations store theirs on each task. */
  turnTimeoutMinutes?: number | null;
  /** Turns each member who answers a person's message takes, in order, before the room waits again; absent = 1. The last of several is marked final. */ turnsPerMember?: number;
  /** Members the person stopped in this room ("stop @Bot"), by bot id. A
   * held member gets no turn until it is @mentioned again or resumed. */
  holds?: Record<string, RoomHold>;
  /** Room messages addressed to a member while it was held, by bot id;
   * its next turn is shown them, then they are cleared. */
  heldMessages?: Record<string, RoomHeldMessage[]>;
  /** transient: who waits in each of the room's threads, and on whom; absent or empty when nobody waits. */
  queue?: RoomQueueEntry[];
}

export interface RoomQueueEntry {
  botId: string;
  threadId: string;
  state: "running" | "queued";
  /** 1-based place in that thread's line; `of` counts the whole line. */
  position: number;
  of: number;
  /** Who a queued member waits on: the member running now, else the one speaking (or the one ahead). `busyIn`: where it runs now outside this room, another room's thread (`groupId` set) or a thread of its own; it starts here when that finishes. */
  waitingForBotId?: string; busyIn?: { groupId?: string; threadId: string };
  assignmentId?: string;
}

/** One member's hold in a room: when the person stopped it, and whether the
 * room has already said so (the held line is written once per hold). */
export interface RoomHold {
  at: number;
  noted?: boolean;
}

/** A room message that reached a member while it was held. */
export interface RoomHeldMessage {
  threadId: string;
  messageId: string;
}

/** Why a steer-queue entry waits: a shared thread slot, or the bot's room
 * turn (which runs one at a time per bot). */
export type SteerQueueReason = "capacity" | "group-turn";

/** Pending steer-queue chips, as `queuedSteerSnapshot` emits them and the `bot.queued` frame carries them: threadId → queued items. */
export type BotQueuedMessages = Record<string, Array<{ queueId: string; text: string; reason?: SteerQueueReason; /** The reason in plain words, shown as it is. */ why?: string;
  /** Team Cloud, where several people write: whose line waits; only they remove it, and it runs after as their own turn. */ sender?: ResolvedSender; /** Waiting to change the task already running, rather than to start a new one after the turn. */ modification?: true }>>;

/** Skills library browse surface: one row per library entry, with the bots currently assigned to it. Version is null for locally imported skills. */
export interface SkillsLibrarySkillWire {
  name: string;
  description: string;
  source: string;
  enabled: boolean;
  everyBot: boolean;
  /** Departments, by name, whose bots all get this skill, now and when they join. Absent from older servers. */ departments?: string[];
  tags: string[];
  version: string | null;
  importedAt: string;
  license?: string;
  compatibility?: string;
  warnings: string[];
  assignedBots: Array<{ id: string; name: string }>;
}

/** PUT body for a bot's assignment list: the full list, applied
 * idempotently. */
export interface BotAssignedSkillsWire {
  skills: string[];
}

export type ServerFrame =
  /** Always the first frame of an event stream. `cursor` is `<stream id>:<last seq>`; `resumed`: the frames after `since`
   * follow, else the client reloads. `showToolCalls`: Settings › Show tool calls, for a phone with no choice of its own. */
  | { kind: "hello"; cursor: string; resumed: boolean; showToolCalls?: boolean }
  /** From a computer's companion, on a phone's own stream, when where the phone may connect changes. It has no seq. */
  | ({ kind: "companion.endpoints" } & CompanionEndpointsSnapshot)
  | { kind: "sections"; sections: string[] } | { kind: "departmentMeta"; departmentMeta: DepartmentMetaSnapshot }
  | { kind: "bot.queued"; queues: BotQueuedMessages }
  | { kind: "message"; threadId: string; message: WireMessage }
  | { kind: "message.patch"; threadId: string; message: WireMessage }
  | { kind: "thread"; threadId: string; activeLeafId: string }
  | { kind: "bot"; bot: WireBot; /** The frame's own cursor. */ asOf?: string; /** Only on a stream opened with `?frames=thread`: `bot.tasks` holds just the changed threads; keep the rest. With `&changes=any` too, which is for a client that lets no answer undo a newer frame (`asOf`), there may be several, new ones first, or none. */ tasksPartial?: true }
  | { kind: "group"; group: WireGroup }
  | { kind: "notify"; notification: NotificationLogEntry }
  | { kind: "notifications.read"; threadId: string; ids: string[] }
  | { kind: "group.deleted"; groupId: string }
  | { kind: "routine"; routine: Routine }
  | { kind: "routine.deleted"; routineId: string }
  /** A home-screen widget was pinned or re-pinned (whole widget), or unpinned. */
  | { kind: "home-widget"; widget: HomeWidget }
  | { kind: "home-widget.deleted"; id: string }
  | { kind: "routine.run"; run: RoutineRun }
  | { kind: "webhook"; webhook: WebhookTrigger }
  | { kind: "webhook.attempt"; attempt: WebhookAttempt }
  | { kind: "webhook.deleted"; webhookId: string }
  | { kind: "app-trigger"; botId: string; trigger: AppTrigger }
  | { kind: "app-trigger.attempt"; botId: string; attempt: AppEventAttempt }
  | { kind: "app-trigger.deleted"; triggerId: string }
  | { kind: "app-trigger.service"; service: AppTriggerService }
  | { kind: "runtime"; event: RuntimeEvent }
  /** An MCP server was added, changed or removed: a list of them is stale. `cli-login`: a terminal sign-in waits or was answered (admins only); `extension-login`: a MausBot sign-in does. */
  | { kind: "mcp.changed" } | { kind: "cli-login" } | { kind: "extension-login" }
  /** `surface` names what the frame shows: the bot's desktop (`computer`) or its built-in browser. */
  | { kind: "screen"; botId: string; threadId: string; png: string; mime?: string; surface?: "browser" | "computer" }
  /** A bot's computer is being set up or woken for a turn; the chat shows
   * one progress line until its first screen frame. `place` names a cloud
   * computer (absent: a Local VM). */
  | { kind: "computer"; botId: string; state: "provisioning" | "waking"; place?: "cloud" }
  | { kind: "computer-control"; botId: string; held: boolean; helpReason: string | null; help?: ComputerHelpRef | null }
  /** A bot's data sheet changed. Whole sheet each time. */
  | DataBroadcast
  | { kind: "bot.deleted"; botId: string; asOf?: string }
  /** Only on a stream opened with `?threads=page` or `?runs=active`: these conversations of the bot were deleted. A room's are not sent. */
  | { kind: "thread.deleted"; botId: string; threadIds: string[]; asOf?: string }
  /** The whole fleet (PUT /api/bots/order) or every room (PUT /api/groups/order) in its new order; a member is sent only the ones they see. */
  | { kind: "bots.order"; botIds: string[] } | { kind: "groups.order"; groupIds: string[] } | WindowPrefFrame | { kind: "theme"; skin?: string } | /** The Apps page's catalog changed; the list is read again. */ { kind: "apps-catalog" }
  | { kind: "live.call"; botId: string; threadId: string; call: LiveCallState | null } | LiveCodexProgressFrame
  /** A job is waiting for the phone whose registry key this is; it polls now. */
  | { kind: "device.job"; phone: string; id: string }
  /** Who is here on a Team Cloud (shared/team-presence.ts). */
  | { kind: "team.direct" }
  | PresenceFrame | /** A Team Board item was made, changed or removed (board.ts). */ BoardItemFrame
  /** The config status object spread flat into the frame. */
  | ({ kind: "config" } & Record<string, unknown>);
