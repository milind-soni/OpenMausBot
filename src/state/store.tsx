import { sendEdit } from "./send-edit";
import { emitSplitScreenActive, emitSplitScreenMessage, getSplitScreenMessages, useSplitScreenStore } from "@/lib/split-screen-store";
import { cloudAsleep, onCloudPower } from "../lib/cloud-power";
import { api, saveSettings, ApiError, retryRequest, snapshotArrays } from "./api"; import { serverFetch } from "@/lib/relay-server";
import { cancelGroupQueued, steerGroupQueued } from "./group-queue-actions"; import { claudeSignInWay, type ClaudeSignInWay } from "@/lib/claude-sign-in";
import { capHeldInBackground, loadOlderPage, MESSAGE_PAGE_SIZE, olderThanHeld, reduceOlderMessages, reduceTrimHeldMessages } from "./message-history"; import { EMPTY_DEPARTMENT_META, type DepartmentMetaSnapshot } from "../../shared/departments";
import { loadSnapshotBoundary, normalizeSnapshotFailure, readChatSnapshot } from "./chat-snapshot";
import { firstSnapshotSettled, openWithFirstSnapshot } from "./first-snapshot";
import { createHydration } from "./hydration";
import { appendPeripheralUpdate, peripheralUpdate } from "./peripheral-snapshot";
import { followHeldTails, noteAppPagePatch } from "./held-tails";
export { MESSAGE_PAGE_SIZE } from "./message-history";
import { addForkOptimistic, reduceForkPanel, removeForkOptimistic, runForkEffect, type ForkPanelAction, type ForkPanelState } from "./fork-panel";
import { use, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createAppStore } from "./app-store"; import { keepNewer } from "./older-copies"; import { readOneBot } from "./bot-read"; import { sameJson } from "./same-json"; import { forgetSharedSession } from "@/lib/session-reuse"; import { StoreContext, StoreSourceContext } from "./store-context";
import { flushSync } from "react-dom";
import type { BotMovedTo, BotVisibility, CardAnswerer, CloudBackend, ConnectorToolGrant, EffortLevel, InstalledPackageMetadata, LiveCallState, ServerFrame, GroupThreadUsage, ResolvedSender, SteerQueueReason, WireBot, WireGroup, WireTask, OptionCardData as WireOptionCard } from "../../shared/wire"; import type { InstanceEndpointInfo } from "../../shared/claude-endpoint";
import { movesThreadToTop } from "../../shared/wire"; import type { DefaultBotFields } from "../../shared/default-bot";
import { reorderIfMoved, reorderNamesIfMoved } from "../../shared/bot-order";
import { withOneChief } from "../../shared/bot-owner";
import { DATA_ROUTES, type DataSheet, type DataTable } from "../../shared/data-surface";
import type { NotificationLogEntry } from "../../shared/notification";
import { isNotificationFeedAction, reduceNotificationFeed, type NotificationFeedAction } from "./notification-feed";
import { bumpThreadUpdatedAt, mergeTaskStamps, rewindThreadUpdatedAt } from "./thread-stamps"; import { leavesRunsOut } from "./held-runs"; import { noteDeleted, openRunOf, recheckOpenRuns, withKnownRuns, withLoadedThreads, withoutThreads } from "./left-out-runs";
import { botOpensTo, prepareThreadSwitch, threadReveal, closeTrayUnlessShown, closeUnpinnedTray, dropPendingSwitch, focusSwitchedWait, openBot, openThread, visibleNotificationThread, withRememberedTrayPin } from "./thread-navigation";
import { patchGroupTask, pinGroupMessage, pinGroupMessagePath } from "./thread-edits"; import { unreadBeyondFrame, wholeBotFrame } from "./bot-thread-frame";
import type { EngineInstall } from "./engine-install"; import { holdRestoredUnread, launchNavigation } from "./read-visible";
import { leafAfterOptimisticRollback, optimisticMessageId, optimisticUserMessage, sendArrived, sendReconciled } from "./optimistic-send";
import { applyDirectSendReceipt, applySteerQueuedReceipt } from "./send-receipt";
import { applyRoomSnapshot, patchedGroups, roomAnswers, type GroupSnapshotAction } from "./room-frames";
import { readSavedState, type SavedOwner } from "./saved-state";
import { advancesSelection, homeSelection, hydratedSelectedId, keepBotNavigation, keepGroupNavigation, navigatedSince, openedBehindSkills, reconcileSwitchRead, replaySwitchEvents, switchedBot, switchBotBranch, visibleMessages } from "./snapshot-navigation";
export { visibleMessages } from "./snapshot-navigation";
export { awayFromMainThread, botOpensTo, markedThread, openBot, openBotRow, openBotThread, openRoomThread, openThread, visibleNotificationThread, type ThreadTarget } from "./thread-navigation";
import type { TurnDigest } from "../../shared/digest";
import type { ToolScope } from "../../shared/tool-scope";
import type { ModelVariantOption, RuntimeEvent } from "../../shared/runtime-events";
import type { MausColor, MausMotion } from "@/lib/mascot";
import type { BotAvatarCrop } from "../../shared/bot-avatar";
import { approvalModeFor, type ApprovalMode } from "../../shared/approval-mode";
import { askResetBridge, desktopCapabilitiesNow } from "@/lib/desktop"; import { isBotLimitRefusal, showCreatedPaused, stoppedAtBotLimit } from "@/lib/bot-limit"; import { saveOrChatAlone, type ChatAlone } from "@/lib/chat-alone"; import { taskPatchFields, type TaskUpdatePatch } from "./task-patch";
import { followBotModel, sameModelSelection } from "../../shared/thread-model";
import type { BotBodyId } from "../../shared/bot-body";
import { StoreRefContext } from "./store-ref-context";
import type { QuestionRequestCardData } from "../../shared/ask-question";
import type { ProfileRequestCardData } from "../../shared/profile-request";
import type { ModelRequestCardData } from "../../shared/model-request";
import type { RoutineRequestCardData } from "../../shared/routine-request";
import type { RoutineRunCardData } from "../../shared/routine-run";
import type { GroupGoalRunCardData } from "../../shared/group-goal-run"; import type { BurstCardData } from "../../shared/burst";
import type { PlaceRow } from "../../shared/place-view";
import {
  reviewedSkillSha256,
  type SkillRequestCardData,
} from "../../shared/skill-request";
import type { Routine, RoutineInput, RoutineRun, RoutineRunLimits, RoutineRunStatusFilter } from "@/lib/routines";
import type { WebhookAttempt, WebhookIngressStatus, WebhookTrigger } from "@/lib/webhooks";
import { duplicateBotProfile, restrictedCopyRequest } from "@/lib/bot-duplicate";
import { holdMarkedUnread, launchTagged, markVisibleBotThreadsRead, markVisibleGroupThreadsRead, type ReadReason } from "./read-visible"; import { feedThreadAction, roomFeedShows } from "@/lib/room-feed";
import { applyWindowPref } from "@/lib/window-prefs"; import { applyThemeFrame } from "@/lib/theme/runtime"; import { appCatalogAnnounced } from "@/lib/app-catalog-signal";
import { placeUnreadDivider, threadOpensUnread, threadReadCursor, unreadDividerFor, type UnreadDivider } from "@/lib/unread-divider";
import type { ComputerStart } from "@/lib/computer-start";
import { parseComputerHelp } from "@/lib/computer-control";
import { dismissResponse, skillAnswerResponse, skillDecisionFields, type SkillDecisions } from "@/lib/card-answer";
import { forgetLiveTurns, noteRuntimeTurn, sendStop } from "@/lib/stop-turn";
import { readLastConversation, rememberConversation } from "@/lib/last-conversation";
import { readLastBotSection, rememberBotSection } from "@/lib/last-bot-section";
import { showNotification } from "@/lib/notify";
import { randomUuid } from "@/lib/random-uuid";
import { useShowThreads } from "@/lib/thread-preferences";
import { speechOwner, spokenReplyStream } from "@/lib/spoken-reply-stream";
import { t } from "@/lib/i18n";
export { formatTime } from "@/lib/clock-time";
import { createBotPatchQueue, flushWhenLeaving, keepaliveFits, type BotUpdatePatch } from "./bot-patch-queue"; import { mcpClicksSettled } from "@/lib/mcp-switch-queue"; import { createNewTaskOnce } from "./new-task-once"; import { createNewChat, reduceNewChat, type NewChatAction, type NewChat } from "./new-chat";
import { liveCallFromFrame, nextLiveCallLookup } from "./live-call";
import { isNoAiRefusal, useChatErrorClear } from "./chat-error"; import { useAwaitedChat } from "./awaited-chat";
import { openLiveEvents, placeFrames, publishLiveFrame, publishMissedFrames, withoutScreenPixels } from "@/lib/live-events"; import { isPlaceId, keptPlaceBots } from "@/lib/place-chat";
import { asAdmin, unlessRefused } from "@/lib/admin-scope";
import { olderRunsSince, ROUTINE_RUNS_WINDOW_MS, trimRoutineRuns, withOlderRoutineRuns } from "./routine-runs";
import { reconcileSnapshotQueues, rememberConsumedQueueId, replaceBotQueues } from "./queue-receipts";

export type { MausColor } from "@/lib/mascot";
export type { RoutineRunCardData } from "../../shared/routine-run";

export interface OptionCardData extends Pick<WireOptionCard, "fixedOptions" | "lendingLift" | "webhookRequest" | "appTriggerRequest" | "yourComputer" | "computerAsk" | "moveAsk" | "waitRequest" | "stopped" | "accessRequest" | "mcpRequest" | "appSettingRequest" | "summaryCode" | "summaryParams" | "skillBatch"> {
  title: string;
  subtitle: string;
  options: string[];
  requestType?: "permission" | "question";
  optionHints?: Record<string, string>;
  multiSelect?: boolean;
  answered?: string;
  answeredText?: string;
  answeredBy?: CardAnswerer;
  pendingAnswer?: string;
  dismissed?: boolean;
  requestId?: string;
  tool?: string;
  held?: string;
  expired?: boolean;
  heldCode?: string;
  allowKey?: string;
  allowSession?: boolean; allowTurn?: boolean;
  commandAllowlist?: { command: string; cwd: string; providerInstanceId: string };
  approvalScope?: "local-computer";
  autoApplied?: boolean;
  undone?: boolean;
  routineRequest?: RoutineRequestCardData;
  skillRequest?: SkillRequestCardData;
  outboundRequest?: { tool: string; app: string | null; calls?: Array<{ app: string | null; label: string }> };
  teamMemoryRequest?: { section: string; entryId: string; kind: string; revision?: string; forget?: true };
  profileRequest?: ProfileRequestCardData;
  modelRequest?: ModelRequestCardData;
  teamSetupRequest?: import("../../shared/team-setup").TeamSetupRequest;
  questionRequest?: QuestionRequestCardData;
}

export type ConnectorCardData = import("../../shared/connector-card").ConnectorCardData;

export type SecretRequestCardData = Omit<import("../../shared/wire").SecretRequestCardData, "phoneOperationId" | "vm">;

export type ComputerControlState = { held: boolean; helpReason: string | null; help?: import("../../shared/wire").ComputerHelpRef | null };

export interface Message extends Pick<import("../../shared/wire").WireMessage, "peopleOnly" | "steered" | "steerUnconfirmed" | "widget" | "app" | "automated" | "waitId" | "fromApp" | "pointed" | "routedBy" | "modelSwitch" | "quickModel" | "automation" | "publishedPage" | "template" | "media" | "sender" | "setupSuggestion" | "settingsCard" | "emailDraft" | "draftBlock" | "helperIntro" | "helperWords" | "meetingBlockers" | "helperFollowup" | "setupOffer" | "savedSteps" | "setupChoices" | "setupChoicesPending" | "setupChoicesUpdating" | "setupRequest" | "relay" | "inbox" | "reach" | "handoffRefused" | "sentDirectly" | "doneWhen" | "checkBack" | "checkRound" | "checkChanges" | "handoff" | "bugReport" | "engineCompaction" | "itemId" | "stoppedBy" | "askedBy" | "spawn" | "subagent"> {
  id: string;
  role: "bot" | "user";
  kind: "text" | "options" | "activity" | "screen" | "connector" | "secret" | "signin" | "routine.run" | "goal.run" | "burst" | "digest" | "compaction" | "call" | "widget" | "app" | "subagent";
  text?: string;
  digest?: TurnDigest;
  compaction?: import("../../shared/wire").WireMessage["compaction"];
  attachments?: import("../../shared/wire").WireMessage["attachments"];
  card?: OptionCardData;
  connector?: ConnectorCardData;
  secret?: SecretRequestCardData;
  signIn?: import("../../shared/wire").SignInRequestCardData;
  routineRun?: RoutineRunCardData;
  goalRun?: GroupGoalRunCardData; burst?: BurstCardData;
  call?: import("../../shared/wire").LiveCallRecord;
  channelMode?: "chat" | "goal";
  tool?: { name: string; ok?: boolean; spoken?: string; setup?: boolean; claudeUpdate?: boolean; place?: PlaceRow; limitResetsAt?: number; partial?: boolean; summary?: string; input?: string; output?: string ; itemId?: string; outputPath?: string; fullResult?: boolean; clipped?: boolean; nameCode?: string; nameParams?: Record<string, string | number>; summaryCode?: string; summaryParams?: Record<string, string | number>; rescue?: import("../../shared/first-reply-rescue").FirstReplyRescue; step?: import("../../shared/turn-progress").LiveStep; whose?: { person: string; app: string }; label?: string; problem?: string };
  via?: "api" | "call";
  callId?: string;
  requestMessageId?: string;
  turnId?: string;
  turnTerminal?: boolean;
  turnCompletedAt?: number;
  optimisticThreadOrderAt?: number;
  hasImage?: boolean;
  png?: string;
  mime?: string;
  at: number;
  parentId?: string | null;
  replyToId?: string;
  sendId?: string;
  from?: { botId: string; name: string; color: MausColor };
  peerAsk?: { botId: string; name: string; unattended?: boolean };
  roomRequest?: { id: string; phase: "request" | "result" };
  reactions?: import("../../shared/wire").WireMessage["reactions"];
  reaction?: string;
  comm?: { groupId: string; threadId?: string; withBotId: string; withName: string; withColor: MausColor };
  threadRef?: { botId: string; threadId: string; title: string; machine?: import("../../shared/wire").ThreadMachine };
  dataResult?: import("../../shared/wire").WireMessage["dataResult"];
  queued?: boolean;
  queueId?: string;
}

export type GroupDefaultResponder = import("../../shared/wire").GroupDefaultResponder;

export interface Group extends Pick<WireGroup, "memberContext" | "queue" | "chiefAbsent" | "farMembers" | "turnsPerMember" | "defaultKind" | "crossDepartment" | "youManage" | "said"> {
  usage?: GroupThreadUsage | null;
  id: string;
  threadId: string;
  name: string;
  memberIds: string[];
  defaultResponder: GroupDefaultResponder;
  bulletin: string;
  description?: string;
  unread: boolean;
  lastReadMessageId?: string;
  createdAt: number;
  dm?: boolean;
  busyBotId?: string | null;
  turnStartedAt?: number | null;
  working?: boolean;
  cwd?: string;
  pinnedCwd?: string | null;
  pinnedMessageId?: string;
  section?: string;
  setupCompletedAt?: number | null;
  setupSkippedAt?: number | null;
  turnTimeoutMinutes?: number | null;
  holds?: Record<string, import("../../shared/wire").RoomHold>;
  heldMessages?: Record<string, import("../../shared/wire").RoomHeldMessage[]>;
  tasks?: GroupTask[];
  messages: Message[];
  hasMore?: boolean;
}

export interface GroupTask extends Pick<import("../../shared/wire").GroupTask, "unread" | "manualUnread" | "lastReadMessageId"> {
  threadId: string;
  origin?: import("../../shared/wire").ForkOrigin;
  title: string; titleMode?: "automatic" | "manual";
  createdAt: number;
  pinnedCwd?: string | null;
  pinnedMessageId?: string;
  pinned?: boolean;
  updatedAt?: number;
  turnTimeoutMinutes?: number;
  archivedAt?: number; activity?: "waiting-on-you"; closedAt?: number; closedBy?: import("../../shared/room-threads").RoomThreadCloser; owner?: import("../../shared/room-threads").RoomThreadOwner;
  lastThreadOrderAt?: number;
  working?: boolean;
  busyBotId?: string | null;
}

export interface ModelSelection {
  instanceId: string;
  model: string;
  effort?: EffortLevel;
  variant?: string;
}

export interface Task extends Pick<WireTask, "heldUnread" | "private" | "shared" | "sharedWith" | "setupRequest" | "inbox" | "openAsks" | "askedBy" | "handoff" | "sideOf" | "contextMode" | "machine"> {
  waitingForTeammates?: boolean; sharedChat?: true;
  threadId: string;
  origin?: import("../../shared/wire").ForkOrigin;
  routineRunId?: string;
  projectId?: string;
  title: string;
  createdAt: number;
  pinned?: boolean;
  link?: string;
  updatedAt?: number;
  lastThreadOrderAt?: number;
  usage?: TaskUsage;
  cacheKeepWarm?: import("../../shared/wire").CacheKeepWarmStatus;
  cwd?: string | null;
  modelSelection?: ModelSelection;
  followsBotModel?: boolean;
  approvalMode?: ApprovalMode;
  autoApprove?: boolean;
  alwaysAllow?: string[];
  activity?: Bot["activity"];
  busy?: boolean;
  turnStartedAt?: number;
  unread?: boolean;
  lastReadMessageId?: string;
  pinnedMessageId?: string;
  surface?: "cloud" | "vm" | "local" | "browser";
  surfaceAuto?: true;
  openedBy?: ThreadOpener;
  closedBy?: ThreadCloser; /** A room thread's: when it was closed, and the person who owns it. */ closedAt?: number; owner?: import("../../shared/room-threads").RoomThreadOwner;
  archivedAt?: number;
  snoozedUntil?: number;
}

export interface ThreadOpener {
  botId: string;
  name: string;
  delegationId?: string;
  at: number; burstId?: string; /** The opener's conversation this was opened from; "work" closes once its result is back. */ threadId?: string; kind?: "pair" | "work"; /** start_thread: the conversation it was opened from. */ parentThreadId?: string; /** start_thread helper: kept off the default list. */ helper?: true;
}

export type RoomThreadOwner = import("../../shared/room-threads").RoomThreadOwner;
export interface ThreadCloser {
  botId: string;
  name: string;
  at: number;
}

export interface TaskUsage {
  input: number;
  output: number;
  cachedInput?: number;
  costUsd: number | null; billing?: "metered" | "subscription" | "local" | "mixed";
  turns: number;
  lastTurn?: { input: number; output: number; cachedInput?: number; costUsd: number | null };
  context?: { tokens: number; window?: number };
}

export interface Bot extends DefaultBotFields, Pick<WireBot, "asOf" | "mascotFaceColor" | "mascotBodyColor" | "mascotMaterial" | "access" | "yourAccess" | "onlyPeopleAdded" | "departmentShared" | "departmentPlusPeople" | "accessAsked" | "voicePlaybackRate" | "liveOverride" | "newThreadModel"> {
  toolScope?: ToolScope;
  waitingForTeammates?: boolean;
  id: string;
  threadId: string;
  mainThreadId?: string; mainThreadChosen?: boolean;
  tasks?: Task[];
  projects?: BotProject[];
  name: string;
  title: string;
  description: string; movedTo?: BotMovedTo;
  soul?: string;
  soulDrift?: boolean;
  notifications: boolean;
  color: MausColor;
  mascotExpression?: string | null;
  mascotBody?: BotBodyId | null;
  avatarUrl?: string | null;
  avatarCrop?: BotAvatarCrop;
  avatarZoom?: number;
  avatarFocusX?: number;
  avatarFocusY?: number;
  unread: boolean;
  busy?: boolean;
  activity?: "working" | "waiting-on-you" | "idle" | "no-signal" | "dead" | "parked.computer";
  turnStartedAt?: number | null;
  modelSelection: ModelSelection; imageModelSelection?: ModelSelection;
  computer?: "cloud" | "vm" | "local" | "browser" | "off";
  cloudBackend?: CloudBackend;
  autoStartVps?: boolean;
  vpsAlias?: string;
  cwd?: string;
  autoApprove?: boolean;
  approvalMode?: ApprovalMode;
  alwaysAllow?: string[];
  speakReplies?: boolean;
  replyStyle?: import("../../shared/wire").WireBot["replyStyle"];
  voice?: string; liveVoice?: string; // liveVoice: the bot's own Live call voice; "" or absent: the app's
  voiceNotes?: boolean; mayCallPhone?: boolean; xResearch?: boolean; teamFilesEdit?: boolean; toolsOff?: import("../../shared/tool-groups").ToolGroup[]; voiceNoteEveryReply?: boolean | null; // null or absent: follows the Voice setting
  memoryEnabled?: boolean;
  pinned?: boolean;
  hidden?: boolean;
  section?: string;
  pinnedMessageId?: string;
  chiefOfStaff?: boolean;
  managedSections?: string[]; localVm?: { keepDesktopRunning?: boolean };
  createdBy?: string; reportsTo?: string;
  composio?: boolean;
  connectorTools?: Record<string, ConnectorToolGrant>;
  connectorScopes?: { apps: Record<string, "read" | "write"> }; phoneApps?: import("../../shared/phone-apps").PhoneApps;
  outbound?: { policy: "ask" | "allow" };
  fallback?: ModelSelection[];
  browser?: boolean;
  recordBrowserSteps?: boolean;
  memoryUpkeep?: boolean; memoryLearnAboutMe?: boolean;
  cacheKeepWarm?: boolean | null; maxThreads?: number | null;
  helperModel?: boolean; checkWork?: import("../../shared/check-work").CheckWork | null;
  mcpServers?: string[] | null; mcpOptIns?: string[] | null;
  browserProfile?: string | null;
  visibility?: BotVisibility;
  installedPackage?: InstalledPackageMetadata;
  messages: Message[]; threadCounts?: WireBot["threadCounts"];
  hasMore?: boolean;
  awaitingThreadSnapshot?: boolean;
  /** The server announces a switch before its snapshot lands; until then this, not threadId, is on screen. */
  switchingTo?: string;
  activeLeafId?: string | null;
}

export interface BotProject {
  id: string;
  name: string;
  emoji?: string;
}

export type ProjectUpdatePatch = { name?: string; emoji?: string | null };

export function threadApprovalModes(bot: Pick<Bot, "approvalMode" | "autoApprove" | "tasks">): ApprovalMode[] {
  return (bot.tasks ?? []).map((task) => approvalModeFor({
    approvalMode: task.approvalMode ?? (task.autoApprove === undefined ? bot.approvalMode : undefined),
    autoApprove: task.autoApprove ?? bot.autoApprove,
  }));
}

export function currentTaskBot(bot: Bot, threadId = bot.threadId): Bot {
  const task = bot.tasks?.find((candidate) => candidate.threadId === threadId);
  if (!task) return bot;
  return {
    ...bot,
    threadId,
    modelSelection: task.modelSelection ?? bot.modelSelection,
    approvalMode: task.approvalMode ?? (task.autoApprove === undefined ? bot.approvalMode : undefined),
    autoApprove: task.autoApprove ?? bot.autoApprove,
    alwaysAllow: task.alwaysAllow ?? bot.alwaysAllow,
    activity: task.activity ?? bot.activity,
    busy: task.busy ?? (task.activity ? task.activity === "working" || task.activity === "waiting-on-you" : bot.busy),
    unread: task.unread ?? bot.unread,
    pinnedMessageId: task.pinnedMessageId,
    turnStartedAt: task.turnStartedAt ?? null,
    waitingForTeammates: task.waitingForTeammates ?? false,
  };
}

function openedUnreadDivider(state: AppState, threadId: string, unread: boolean, messages: readonly Message[], lastReadMessageId?: string, hasMore?: boolean): AppState["unreadDivider"] {
  return unread ? unreadDividerFor(threadId, messages, lastReadMessageId, hasMore) : placeUnreadDivider(state.unreadDivider?.threadId === threadId ? state.unreadDivider : null, threadId, messages, Boolean(hasMore));
}

import type { BrowserEngineSummary, BrowserProfile, ConfigStatus, ManagedPolicySummary, OpenAiCompatCustomHeadersSummary } from "./config-status"; import type { EngineCliReason } from "../../shared/engine-cli-reason";
export type { BrowserEngineSummary, BrowserProfile, ConfigStatus, ManagedPolicySummary, OpenAiCompatCustomHeadersSummary };

import { configStatusFromFrame, type ConfigStatusFrame } from "@/lib/config-status-frame";
export { configStatusFromFrame, type ConfigStatusFrame };

export type { EngineInstall } from "./engine-install";

export interface InstanceInfo extends InstanceEndpointInfo {
  instanceId: string;
  driverKind: string;
  displayName: string;
  icon?: import("../../shared/provider-icon").ProviderIcon; /** An OpenAI-compatible server recognised as Ollama. */ serverKind?: "ollama";
  readOnly?: boolean; /** On a Team Cloud: a Claude subscription account each person signs in to with their own (`own-auth`). */ ownSignIn?: boolean;
  trialCredit?: "active" | "used_up" | "ended";
  managed?: { organizationId: string; organizationName: string };
  policy?: { organizationName: string; reason: string; team?: boolean };
  snapshot: {
    state: "available" | "unavailable";
    reason?: string; /** `reason` as a code this app translates; absent from older servers and for reasons without one. */ reasonCode?: EngineCliReason;
    authenticated?: boolean; /** Its status check could not finish (a busy machine): not a sign that it is missing. */ busy?: true; /** Installed, not yet confirmed. */ unverified?: true; /** The CLI path runs another program, not this engine's CLI. */ notEngineCli?: true; /** Runs Google's native Antigravity CLI. */ nativeCli?: true; /** Runs the Antigravity CLI the person installed on that machine themselves. */ ownCli?: true; /** Its runtime is being installed now. */ installing?: true; /** Its runtime is not installed yet. */ missing?: true; /** With `missing`: the person's own CLI found there, too old. */ oldCli?: { path: string; version: string };
    chatgptPlan?: boolean;
    /** Ready only through OpenCode's free no-login models: a backup, never "an AI already works". */
    freeFallback?: boolean;
    authenticationUnavailableReason?: string; /** Signed in to an account whose plan cannot run this engine here (Grok Build on a Free account). */ paidPlanRequired?: "login" | "api-key"; /** Ready only on models of the person's own (GitHub Copilot): its account would add the rest. */ ownModelsOnly?: true;
    account?: { email?: string; organization?: string; method?: "login" | "api-key" | "token"; plan?: string; signInEndsAt?: string };
    version?: string | null;
    update?: { title: string; message: string; command?: string; serverInstall?: false };
    billing?: "metered" | "subscription" | "local";
    warning?: { title: string; message: string }; ollama?: import("../../shared/local-model").OllamaProblem;
  };
  /** What one tiny test message through this AI showed, for its current sign-in; absent until one is sent. */
  aiTest?: import("../../shared/ai-ranking").AiTestState;
  /** Why it didn't answer: in plain words when it said (signed out, a used-up limit…), and as a word from a fixed list. */
  aiTestError?: string; aiTestReason?: import("../../shared/ai-ranking").AiTestReason;
  models: { default: string; options: Array<{ id: string; label: string; custom?: boolean; loaded?: boolean; provider?: string; variants?: ModelVariantOption[]; effortLevels?: readonly EffortLevel[]; orgBlocked?: true; needsCliUpdate?: string; older?: true; imageInput?: false; local?: import("../../shared/local-model").LocalModelFacts }> };
  capabilities?: {
    computerMcp?: boolean;
    agentsMcp?: boolean;
    composioMcp?: boolean;
    /** the engine can mount the native Email tools (a connected app without Composio), the paired phone's app tools and the Data tools */
    emailMcp?: boolean; deviceMcp?: boolean; dataMcp?: boolean;
    browserMcp?: boolean;
    images?: boolean; nativeImageInput?: boolean;
    effortLevels?: readonly EffortLevel[];
    modelVariants?: boolean;
    queueing?: boolean; steerImages?: boolean;
    localComputerMcp?: boolean | "full-access";
    approvalReview?: boolean;
    backgroundText?: boolean;
  };
  access?: "subscription" | "custom" | "api";
  authentication?: { method: "device-code" | "paste-code" | "browser" | "browser-pkce" | "callback-url"; signOut?: boolean };
  install?: EngineInstall;
  cli?: string;
  cliDefault?: string;
  cliCandidates?: string[];
  claudeAccount?: { configDir: string; signInCommand: string; signInShell: "powershell" | "sh"; isDefault: boolean };
  freeUpSpace?: boolean; replyWaitMinutes?: number; customHeaders?: OpenAiCompatCustomHeadersSummary; modelsUnconfirmed?: true; /** Why the engine's last read of its list failed. */ modelsUnreadable?: "signedOut" | "timedOut" | "failed"; /** The app updated its own copy of this engine to this version lately. */ autoUpdated?: { version: string; at: number };
}

/** A Settings page (`SettingsPageId`) or an older page name that `settings-index.ts` sends to its new page and section. */
export type AppSettingsSection = SettingsPageId
  | "desktopWorkspaces" | "organization" | "cloudAccount" | "experimental" | "connections" | "decisionModel" | "meetingDecisions" | "imageGeneration"
  | "engines" | "companion" | "remote" | "computer" | "logins" | "botAccess" | "activity" | "backups" | "workspaces"
  | "skills" | "import" | "updates" | "phone" | "notifications" | "externalMemory";
export type SettingsPageId = "overview" | "devices" | "ai" | "bots" | "desktops" | "vault" | "usage" | "transfer" | "storage" | "data" | "people"
  | "customers" | "installations" | "account" | "plan" | "app" | "general" | "voice" | "appearance" | "privacy" | "features";

export type BotSettingsSection =
  | "overview"
  | "identity"
  | "slack"
  | "soul"
  | "skills"
  | "memory"
  | "library"
  | "routines"
  | "access" | "vault"
  | "model"
  | "permissions"
  | "voice"
  | "visibility"
  | "history"
  | "usage";

export interface ModelVariantSession {
  instanceId: string;
  model: string;
  turnId: string;
  startedAt: string;
  acceptingUpdates: boolean;
  variants?: { options: ModelVariantOption[]; currentValue?: string };
}

export interface AppState {
  bots: Bot[];
  groups: Group[];
  sections?: string[]; departmentMeta: DepartmentMetaSnapshot;
  instances: InstanceInfo[]; /** How this viewer signs Claude in, from the last read of the AI list. */ claudeSignIn?: ClaudeSignInWay;
  instancesLoaded: boolean;
  modelVariantSessions: Record<string, ModelVariantSession>;
  config: ConfigStatus | null;
  liveCall: LiveCallState | null;
  liveCallVersion: number;
  liveCallLookupSeq: number;
  selectedId: string; home?: string;
  directPeer?: string; activeView: "team" | "team-bots" | "direct" | "chat" | "team-map" | "routines" | "files" | "web-panel" | "published-apps" | "team-files" | "announcements" | "skill-burgers";
  /** Folders a finished move left on this computer, for Files to offer sharing. */
  filesSuggest: string[] | null; webPanelId?: string; skillsFinder?: { botId?: string; left?: number };
  routines: Routine[]; routineRunLimits?: RoutineRunLimits;
  routineRuns: RoutineRun[];
  routinesLoadState: "loading" | "ready" | "error"; routineRunsSince: number | null;
  routinesFocus: { section?: "schedule" | "logs" | "history"; view?: "calendar" | "list"; botId?: string; routineId?: string; runStatus?: RoutineRunStatusFilter; nonce: number };
  webhooks: WebhookTrigger[];
  webhookAttempts: WebhookAttempt[];
  webhookIngress: WebhookIngressStatus | null;
  settingsOpen: boolean;
  pluginsOpen: boolean;
  pluginsSurface: "apps" | "mcp";
  botCreationPending: boolean;
  computerOpen: boolean;
  inspectorOpen: boolean;
  forkPanel: ForkPanelState | null;
  activityOpen: boolean;
  /** Shared across bots. Unpinned, it closes on a chat switch and when another side panel opens; pinned, it stays open. */
  notificationsOpen: boolean;
  notificationsPinned: boolean;
  notifications: NotificationLogEntry[];
  appSettingsOpen: boolean;
  appSettingsSection: AppSettingsSection; appSettingsAnchor: string | null;
  appSettingsCloudLink: number;
  appSettingsPhonePairing: number;
  shortcutsOpen: boolean;
  cloudAdd: import("@/lib/cloud-add-web").CloudAddRequest | null;
  cloudHowTo: boolean;
  welcomeOpen: boolean;
  tourOpen: boolean;
  botSettingsSection: BotSettingsSection;
  botSettingsExpandAccordion: boolean;
  botSettingsSectionStored: boolean;
  botSettingsExpandRemembered: boolean;
  computerStarts: Record<string, ComputerStart>;
  deletingBots: Record<string, true>;
  computerControl: Record<string, ComputerControlState>;
  dataSheets: Record<string, DataSheet>;
  dataTables: Record<string, DataTable[]>;
  dataResultFocus: { botId: string; id: string; requestId: number; consumed: boolean } | null;
  signInFocus: { botId: string; messageId: string; url: string; site: string; place: import("../../shared/wire").Surface; expand?: boolean; threadId?: string; requestId: number; consumed: boolean } | null;
  dataView: import("@/lib/composer-attachments").DataViewContext | null;
  focusMessage: { threadId: string; messageId: string; matchText?: string; nonce: number; consumed: boolean } | null;
  unreadDivider: UnreadDivider | null;
  connected: boolean;
  hydrated?: true;
  error: string | null;
  notice: { kind: "thread-gone" | "bot-gone" | "steer-images" | "note"; botName: string | null; text?: string; threadId?: string } | null;
  revealThread: { threadId: string; nonce: number } | null;
  revealNonce: number; preserveFolderFor?: string;
  newChat?: NewChat | null;
  mascotMotion: {
    botId: string;
    nonce: number;
    kind: Exclude<MausMotion, "none">;
  } | null;
  pendingQueued: Record<string, Array<{ queueId: string; text: string; reason?: SteerQueueReason; sender?: ResolvedSender }>>;
  consumedQueueIds: Record<string, true>;
  backgroundThreadEvents: Record<string, Array<Extract<Action, { type: "messageAdded" | "messagePatched" | "threadActive" | "optimisticMessageRemoved" }>>>;
  loadingOlder: Record<string, true>;
  /** Bumped when a transcript is replaced or its branch moves, never on append; stale scrollback pages are dropped. */
  transcriptGeneration: Record<string, number>;
}

export type BotAnnouncement = Omit<Bot, "messages"> & { messages?: Message[] };

export type Action =
  | {
      type: "hydrate"; /** The live events cursor when the list was read. */ asOf?: string;
      bots: Bot[];
      groups: Group[];
      sections?: string[]; departmentMeta?: DepartmentMetaSnapshot;
      computerControl: Record<string, ComputerControlState>;
      botQueuedMessages?: AppState["pendingQueued"];
      preserveNavigation?: boolean;
      navigationSince?: AppState["transcriptGeneration"];
      taskIdsAtStart?: ReadonlySet<string>;
      resumeId?: string; home?: string;
    }
  | { type: "botQueues"; queues: AppState["pendingQueued"] }
  | { type: "sections"; sections: string[] } | { type: "sectionsOrdered"; sections: string[] } | { type: "departmentMeta"; departmentMeta: DepartmentMetaSnapshot }
  | { type: "botsOrdered"; botIds: string[] } | { type: "groupsOrdered"; groupIds: string[] }
  | { type: "sectionDeleted"; section: string; sections: string[] }
  | { type: "showRoutines"; section?: "schedule" | "logs" | "history"; view?: "calendar" | "list"; botId?: string; routineId?: string; runStatus?: RoutineRunStatusFilter }
  | { type: "showTeamMap" } | { type: "showPublishedApps" } | { type: "showSkillBurgers" } | { type: "showTeamFiles" } | { type: "showTeam" } | { type: "showTeamBots" } | { type: "showDirect"; peer?: string } | { type: "showAnnouncements" } | { type: "showSkills"; botId?: string } | { type: "closeSkills" } | { type: "showWebPanel"; id: string }
  | { type: "showFiles"; suggest?: string[] }
  | { type: "showChat" }
  | { type: "peripheralSnapshot"; snapshot: Action; updates: readonly Action[] }
  | { type: "routinesHydrated"; routines: Routine[]; runs: RoutineRun[]; since?: number; runLimits?: RoutineRunLimits }
  | { type: "routinesLoadFailed" } | { type: "routineRunsLoaded"; runs: RoutineRun[]; from?: number; to?: number }
  | { type: "routinePatched"; routine: Routine }
  | { type: "routineDeleted"; routineId: string }
  | { type: "routineRunPatched"; run: RoutineRun }
  | NotificationFeedAction
  | { type: "toggleNotifications"; open?: boolean }
  | { type: "toggleNotificationsPinned"; pinned?: boolean }
  | { type: "webhooksHydrated"; webhooks: WebhookTrigger[]; attempts: WebhookAttempt[]; ingress: WebhookIngressStatus }
  | { type: "webhookPatched"; webhook: WebhookTrigger }
  | { type: "webhookAttempted"; attempt: WebhookAttempt }
  | { type: "webhookDeleted"; webhookId: string }
  | { type: "createRoutine"; input: RoutineInput }
  | { type: "updateRoutine"; routineId: string; patch: Partial<RoutineInput> }
  | { type: "deleteRoutine"; routineId: string }
  | { type: "runRoutine"; routineId: string; onStarted?: (run: RoutineRun) => void; onError?: (error: unknown) => void; onSettled?: () => void }
  | { type: "cancelRoutineRun"; runId: string }
  | { type: "markRoutineRunSeen"; runId: string }
  | { type: "markAllRoutineRunsSeen" }
  | { type: "groupPatched"; group: Partial<Group> & { id: string } }
  | GroupSnapshotAction
  | { type: "groupDeleted"; groupId: string }
  | { type: "createGroup"; peopleOnly?: true; memberIds: string[]; name?: string; section?: string; setup?: { bulletin: string; defaultResponder: GroupDefaultResponder } }
  | {
      type: "sendGroup";
      groupId: string;
      text: string;
      sendId?: string;
      replyToId?: string;
      threadId?: string;
      mode?: "chat" | "goal"; mentions?: string[]; pointed?: import("../../shared/app-frame/point").PointedElement[]; /** Spoken in this room meeting. */ meetingId?: string; /** What they talked over to say it. */ cutOff?: import("../../shared/meeting-cut-off").MeetingCutOff;
      followUp?: import("../../shared/follow-up").FollowUp;
      onError?: () => void;
    }
  | {
      type: "patchGroup";
      groupId: string;
      patch: Partial<Pick<Group, "name" | "bulletin" | "description" | "memberIds" | "defaultResponder" | "turnsPerMember" | "pinnedMessageId" | "section">>;
    }
  | { type: "deleteGroup"; groupId: string; onError?: (cause: unknown) => void }
  | { type: "newGroupTask"; groupId: string }
  | ForkPanelAction | NewChatAction
  | { type: "switchGroupTask"; groupId: string; threadId: string; selectOnSuccess?: boolean; onError?: () => void }
  | { type: "renameGroupTask"; groupId: string; threadId: string; title: string }
  | { type: "pinGroupTask"; groupId: string; threadId: string; pinned: boolean } | { type: "pinGroupMessage"; groupId: string; threadId: string; messageId: string }
  | { type: "archiveGroupTask"; groupId: string; threadId: string; archivedAt: number | null }
  | { type: "setConversationTurnLimit"; groupId: string; threadId: string; minutes: number | null; dm: boolean }
  | { type: "deleteGroupTask"; groupId: string; threadId: string }
  | { type: "interruptGroup"; groupId: string; threadId?: string; onError?: () => void }
  | { type: "setGroupHold"; groupId: string; botId: string; held: boolean }
  | { type: "instances"; instances: InstanceInfo[]; claudeSignIn?: ClaudeSignInWay }
  | { type: "configStatus"; config: ConfigStatus }
  | { type: "liveCall"; call: LiveCallState | null }
  /** Applied only if no live.call frame landed and no later lookup answered while it was out. */
  | { type: "liveCallLookup"; call: LiveCallState | null; since: number; seq: number }
  | { type: "profileSaved"; profile: Partial<NonNullable<ConfigStatus["profile"]>> }
  | { type: "select"; id: string; keepPanel?: boolean }
  | {
      type: "send";
      startedAt?: number;
      botId: string;
      text: string;
      sendId?: string;
      replyToId?: string;
      threadId?: string;
      dataContext?: import("../../shared/data-context").DataContext; pointed?: Array<import("../../shared/file-comment").PointedItem | import("../../shared/browser-pick").BrowserPick | import("../../shared/screen-pick").ScreenPick | import("../../shared/demonstration").DemonstrationPick>; openPage?: import("../lib/open-page").OpenPage; mode?: "chat" | "goal";
      followUp?: import("../../shared/follow-up").FollowUp; mentions?: string[]; apps?: string[]; onError?: () => void;
    }
  | { type: "pendingQueued"; threadId: string; queueId: string; text: string; reason?: SteerQueueReason }
  | { type: "consumePendingQueued"; threadId: string; queueId: string }
  | { type: "cancelQueued"; botId: string; queueId: string; threadId?: string; onCancelled?: () => void }
  | { type: "steerQueued"; botId: string; queueId: string; threadId?: string; onError?: () => void; onSettled?: () => void }
  | { type: "cancelGroupQueued"; groupId: string; threadId: string; queueId: string; onCancelled?: () => void }
  | { type: "steerGroupQueued"; groupId: string; queueId: string; threadId?: string; force?: boolean; onError?: () => void; onSettled?: () => void }
  | { type: "editMessage"; botId: string; messageId: string; text: string; threadId?: string; sendId?: string; /** Redo this step: its files go back first (server/routes/put-back-files.ts). */ redoTurnId?: string }
  | { type: "switchBranch"; botId: string; messageId: string; threadId?: string }
  | { type: "threadActive"; threadId: string; activeLeafId: string }
  | { type: "loadOlderMessages"; threadId: string } | { type: "trimHeldMessages"; threadId: string; keepFromId?: string }
  | { type: "olderMessages"; threadId: string; generation: number; before?: string; messages: Message[]; hasMore: boolean }
  | ({ type: "answerCard"; botId: string; messageId: string; answer: string; threadId?: string; groupId?: string } & SkillDecisions)
  | { type: "answerCardFailed"; botId: string; messageId: string; answer: string; threadId?: string; groupId?: string }
  | { type: "dismissCard"; botId: string; messageId: string; threadId?: string; groupId?: string }
  | ({
      type: "decideRequest";
      threadId: string;
      requestId: string; notificationMessageId?: string;
      behavior: "allow" | "deny" | "answer";
      message?: string;
      reviewedSha256?: string;
      alwaysAllow?: { botId: string; key: string };
      always?: boolean;
      rememberCommand?: boolean; allowTurn?: boolean;
      onError?: (message: string) => void;
    } & SkillDecisions)
  | { type: "newTask"; botId: string; projectId?: string; cwd?: string; onCreated?: () => void; onError?: (message: string) => void; blankChat?: number }
  | { type: "switchTask"; botId: string; threadId: string; whole?: true; auto?: true; focusWait?: true; preserveSidebar?: true }
  | { type: "switchTaskFailed"; botId: string; threadId: string }
  | { type: "taskSwitched"; bot: Bot; taskAtStart?: Task }
  | { type: "renameTask"; botId: string; threadId: string; title: string }
  | { type: "regenerateTaskTitle"; botId: string; threadId: string; onSettled?: (ok: boolean) => void }
  | { type: "deleteTask"; botId: string; threadId: string }
  | { type: "newBot"; section?: string; preserveSelection?: boolean; onCreated?: (bot: Bot) => void; onError?: (message: string) => void }
  | { type: "botCreationPending"; on: boolean }
  | { type: "updateTask"; botId: string; threadId: string; patch: TaskUpdatePatch }
  | { type: "refreshTaskPermissions"; botId: string; threadId: string; acknowledgeLocalAuto?: boolean }
  | { type: "followBotModel"; botId: string; onSettled?: (result: { busy: number }) => void }
  | { type: "createProject"; botId: string; name: string; emoji?: string | null; onCreated?: (project: BotProject) => void; onError?: (message: string) => void }
  | { type: "updateProject"; botId: string; projectId: string; patch: ProjectUpdatePatch; onSaved?: () => void; onError?: (message: string) => void }
  | { type: "deleteProject"; botId: string; projectId: string; onDeleted?: () => void; onError?: (message: string) => void }
  | { type: "reorderProjects"; botId: string; projectIds: string[]; onSaved?: () => void; onError?: (message: string) => void }
  | { type: "botAdded"; bot: Bot; preserveSelection?: boolean }
  | { type: "deleteBot"; botId: string; onError?: (cause: unknown) => void; asOf?: string }
  | { type: "botDeletionPending"; botId: string; on: boolean }
  | { type: "duplicateBot"; botId: string }
  | { type: "markUnread"; botId: string }
  | { type: "botPatched"; bot: BotAnnouncement; tasksPartial?: true; /** What a live frame said, without what this page is still saving, and the frame's cursor: the `asOf` of the others here too (older-copies.ts). */ frame?: { asOf: string; bot: BotAnnouncement } } | { type: "threadsDeleted"; botId: string; threadIds: string[]; asOf?: string } | { type: "threadsLoaded"; botId: string; threads: Task[] }
  | { type: "messageAdded"; threadId: string; message: Message }
  | { type: "messagePatched"; threadId: string; message: Message }
  | { type: "optimisticMessageRemoved"; threadId: string; sendId: string; restoreLeafId?: string | null }
  | { type: "computerStart"; botId: string; start: ComputerStart | null }
  | ({ type: "computerControl"; botId: string } & ComputerControlState)
  | { type: "dataSheet"; sheet: DataSheet; tables?: DataTable[] }
  | { type: "dataView"; view: AppState["dataView"] }
  | { type: "loadDataSheet"; botId: string; onError?: (message: string) => void }
  | { type: "modelVariantRuntime"; event: RuntimeEvent }
  | { type: "setModel"; botId: string; selection: ModelSelection; threadId?: string; updateBotDefault?: boolean; resetApprovalToAsk?: boolean; orChatAlone?: ChatAlone }
  | { type: "interrupt"; botId: string; threadId?: string; sendQueued?: true; onError?: () => void }
  | { type: "connected"; value: boolean }
  | { type: "error"; message: string | null }
  | { type: "notice"; notice: AppState["notice"] }
  | { type: "revealThread"; threadId: string | null }
  | { type: "toggleSettings"; open?: boolean; section?: BotSettingsSection; botId?: string }
  | { type: "togglePlugins"; open?: boolean; surface?: "apps" | "mcp" }
  | { type: "toggleComputer"; open?: boolean; botId?: string }
  | { type: "openDataResult"; botId: string; cardId: string }
  | { type: "dataResultFocusConsumed"; requestId: number }
  | { type: "openSignIn"; botId: string; messageId: string; url: string; site: string; place: import("../../shared/wire").Surface; expand?: boolean; threadId?: string }
  | { type: "signInFocusConsumed"; requestId: number }
  | { type: "toggleInspector"; open?: boolean }
  | { type: "toggleActivity"; open?: boolean }
  | { type: "focusMessage"; threadId: string; messageId: string; matchText?: string }
  | { type: "focusMessageConsumed"; nonce: number }
  | { type: "unreadDividerDone"; threadId: string }
  | { type: "toggleAppSettings"; open?: boolean; section?: AppSettingsSection; anchor?: string; cloudLink?: boolean; phonePairing?: boolean }
  | { type: "toggleShortcuts"; open?: boolean }
  | ({ type: "openCloudAdd" } & import("@/lib/cloud-add-web").CloudAddRequest)
  | { type: "closeCloudAdd" }
  | { type: "cloudHowTo"; open: boolean }
  | { type: "toggleWelcome"; open?: boolean }
  | { type: "toggleTour"; open?: boolean }
  | {
      type: "updateBot";
      botId: string;
      patch: BotUpdatePatch;
    };

function reconcileModelVariantSessions(state: AppState): AppState {
  const sessions = Object.entries(state.modelVariantSessions);
  const kept = sessions.filter(([threadId, session]) => {
    const owner = state.bots.find((bot) => bot.threadId === threadId || bot.tasks?.some((task) => task.threadId === threadId));
    if (!owner) return false;
    const selection = currentTaskBot(owner, threadId).modelSelection;
    return selection.instanceId === session.instanceId && selection.model === session.model;
  });
  return kept.length === sessions.length ? state : { ...state, modelVariantSessions: Object.fromEntries(kept) };
}

export function pinBotThreadAction(action: Action, bots: Bot[]): Action {
  if (!("botId" in action) || ("threadId" in action && action.threadId) ||
      !["send", "interrupt", "editMessage", "switchBranch", "answerCard", "dismissCard", "cancelQueued", "steerQueued"].includes(action.type)) return action;
  const botId = action.botId;
  const threadId = bots.find((bot) => bot.id === botId)?.threadId;
  return { ...action, threadId } as Action;
}

function bumpTranscriptGeneration(state: AppState, threadId: string | undefined | null): AppState {
  if (!threadId) return state;
  return {
    ...state,
    transcriptGeneration: {
      ...state.transcriptGeneration,
      [threadId]: (state.transcriptGeneration[threadId] ?? 0) + 1,
    },
  };
}

function updateBot(state: AppState, botId: string, fn: (b: Bot) => Bot): AppState {
  return { ...state, bots: state.bots.map((b) => (b.id === botId ? fn(b) : b)) };
}

function withMascotMotion(
  state: AppState,
  botId: string,
  kind: Exclude<MausMotion, "none">,
): AppState {
  return {
    ...state,
    mascotMotion: {
      botId,
      nonce: (state.mascotMotion?.nonce ?? 0) + 1,
      kind,
    },
  };
}

function withPatchedCard(messages: Message[], messageId: string, patch: Partial<OptionCardData>): Message[] {
  return messages.map((m) => (m.id === messageId && m.card ? { ...m, card: { ...m.card, ...patch } } : m));
}

function patchCard(state: AppState, botId: string, messageId: string, patch: Partial<OptionCardData>): AppState {
  return updateBot(state, botId, (b) => ({ ...b, messages: withPatchedCard(b.messages, messageId, patch) }));
}

function patchGroupCard(state: AppState, groupId: string, messageId: string, patch: Partial<OptionCardData>): AppState {
  return {
    ...state,
    groups: state.groups.map((g) =>
      g.id === groupId ? { ...g, messages: withPatchedCard(g.messages, messageId, patch) } : g,
    ),
  };
}

function cardMessages(state: AppState, botId: string, groupId?: string, threadId?: string): readonly Message[] | undefined {
  const panel = state.forkPanel;
  if (threadId && panel?.threadId === threadId && panel.kind === (groupId ? "group" : "bot") && panel.ownerId === (groupId ?? botId)) {
    return panel.messages;
  }
  const host = groupId ? state.groups.find((group) => group.id === groupId) : state.bots.find((bot) => bot.id === botId);
  if (!threadId || host?.threadId === threadId) return host?.messages;
  return getSplitScreenMessages(threadId);
}

function patchThreadCard(state: AppState, action: { botId: string; messageId: string; threadId?: string; groupId?: string }, patch: Partial<OptionCardData>): AppState {
  const panel = state.forkPanel;
  if (action.threadId && panel?.threadId === action.threadId && panel.kind === (action.groupId ? "group" : "bot") && panel.ownerId === (action.groupId ?? action.botId)) {
    return { ...state, forkPanel: { ...panel, messages: withPatchedCard(panel.messages, action.messageId, patch) } };
  }
  if (action.groupId) {
    const group = state.groups.find((candidate) => candidate.id === action.groupId);
    return !action.threadId || group?.threadId === action.threadId ? patchGroupCard(state, action.groupId, action.messageId, patch) : state;
  }
  const bot = state.bots.find((candidate) => candidate.id === action.botId);
  return !action.threadId || bot?.threadId === action.threadId ? patchCard(state, action.botId, action.messageId, patch) : state;
}

function openOnboardingCard(bot: Bot): Message | undefined {
  return bot.messages.find(
    (message) => message.kind === "options" && message.card && !message.card.requestId && !message.card.dismissed,
  );
}

function dismissOnboardingCard(state: AppState, botId: string): AppState {
  const bot = state.bots.find((candidate) => candidate.id === botId);
  const quiz = bot ? openOnboardingCard(bot) : undefined;
  return quiz ? patchCard(state, botId, quiz.id, { dismissed: true }) : state;
}

export const CLOUD_LINK_SETTINGS = { type: "toggleAppSettings", open: true, section: "cloudAccount", cloudLink: true } as const satisfies Action;
export function reducer(state: AppState, action: Action): AppState { return olderThanHeld(state, action) ? state : capHeldInBackground(reduceApp(state, action), action); }
const closedToolPanels = { settingsOpen: false, computerOpen: false, inspectorOpen: false, activityOpen: false, appSettingsOpen: false, pluginsOpen: false };
function reduceApp(state: AppState, action: Action): AppState {
  const [newChatState, newChatOnly] = reduceNewChat(state, action); if (newChatOnly) return newChatState; state = openedBehindSkills(newChatState, action);
  if (action.type === "optimisticMessageRemoved") state = removeForkOptimistic(state, action);
  if (action.type === "messageAdded" || action.type === "messagePatched" || action.type === "threadActive" || action.type === "optimisticMessageRemoved") {
    const owner = state.bots.find((bot) => bot.switchingTo === action.threadId ||
      ((bot.threadId !== action.threadId || bot.awaitingThreadSnapshot) && bot.tasks?.some((task) => task.threadId === action.threadId)));
    if (owner) {
      const frames = [...(state.backgroundThreadEvents[action.threadId] ?? []), action].slice(-256);
      state = { ...state, backgroundThreadEvents: { ...state.backgroundThreadEvents, [action.threadId]: frames } };
      if (owner.threadId !== action.threadId || owner.awaitingThreadSnapshot) {
        return (action.type === "messageAdded" || action.type === "messagePatched") && movesThreadToTop(action.message)
          ? bumpThreadUpdatedAt(state, action.threadId, action.message.at, true, action.message.turnCompletedAt ?? action.message.at)
          : action.type === "messageAdded" ? bumpThreadUpdatedAt(state, action.threadId, action.message.at)
          : action.type === "threadActive" ? bumpTranscriptGeneration(state, action.threadId) : state;
      }
    }
  }
  if (isNotificationFeedAction(action)) return { ...state, notifications: reduceNotificationFeed(state.notifications, action) };
  switch (action.type) {
    case "hydrate": {
      const placed = keptPlaceBots(state.bots), selectedId = hydratedSelectedId(state.selectedId, [...action.bots, ...placed], action.groups, action.resumeId, action.home); // a bot open in place is My Cloud's
      const hydrated = {
        ...state, home: action.home ?? state.home,
        bots: [...action.bots.map((sent) => {
          const bot = sent.messages ? sent : { ...sent, messages: [] };
          const previous = state.bots.find((candidate) => candidate.id === bot.id);
          const stays = action.preserveNavigation === true && navigatedSince(previous, action.navigationSince, state.transcriptGeneration), listed = withKnownRuns(openRunOf(previous, stays), bot);
          return keepBotNavigation(previous, previous ? { ...bot, tasks: mergeTaskStamps(previous.tasks, listed.tasks) } : listed, stays, action.taskIdsAtStart);
        }), ...placed],
        groups: action.groups.map((group) => {
          const previous = state.groups.find((candidate) => candidate.id === group.id);
          const merged = previous ? { ...group, tasks: mergeTaskStamps(previous.tasks, group.tasks) } : group;
          // The wire carries an explicitly-cleared description as null; client state keeps it absent.
          if (merged.description === null) merged.description = undefined;
          return keepGroupNavigation(previous, merged, action.preserveNavigation === true && navigatedSince(previous, action.navigationSince, state.transcriptGeneration), action.taskIdsAtStart);
        }),
        sections: action.sections ?? [], departmentMeta: action.departmentMeta ?? state.departmentMeta,
        computerControl: action.computerControl,
        selectedId,
        hydrated: true as const,
        backgroundThreadEvents: {},
        loadingOlder: {},
        transcriptGeneration: {},
        modelVariantSessions: {},
      };
      const held = [...hydrated.bots, ...hydrated.groups].find((owner) => owner.threadId === state.unreadDivider?.threadId);
      if (held) hydrated.unreadDivider = placeUnreadDivider(state.unreadDivider, held.threadId, visibleMessages(held), Boolean(held.hasMore));
      return reconcileSnapshotQueues(
        action.botQueuedMessages ? replaceBotQueues(hydrated, action.botQueuedMessages) : hydrated,
        [...action.bots, ...action.groups],
      );
    }
    case "loadOlderMessages":
      return state.loadingOlder[action.threadId]
        ? state
        : { ...state, loadingOlder: { ...state.loadingOlder, [action.threadId]: true } };
    case "olderMessages": return reduceOlderMessages(state, action);
    case "trimHeldMessages": return reduceTrimHeldMessages(state, action);
    case "sectionDeleted":
      return {
        ...state, sections: action.sections,
        bots: state.bots.map(bot => bot.section === action.section ? { ...bot, section: undefined } : bot),
        groups: state.groups.map(group => group.section === action.section ? { ...group, section: undefined } : group),
      };
    case "sections": return { ...state, sections: action.sections }; case "departmentMeta": return { ...state, departmentMeta: action.departmentMeta };
    case "sectionsOrdered": { const sections = reorderNamesIfMoved(state.sections ?? [], action.sections); return sections ? { ...state, sections } : state; }
    // The server's fleet or room order (PUT /api/bots/order, /api/groups/order): a stable partial reorder, so the sidebar shows what a phone just did.
    case "botsOrdered": { const bots = reorderIfMoved(state.bots, action.botIds); return bots ? { ...state, bots } : state; }
    case "groupsOrdered": { const groups = reorderIfMoved(state.groups, action.groupIds); return groups ? { ...state, groups } : state; }
    case "botQueues":
      return reconcileSnapshotQueues(replaceBotQueues(state, action.queues), [...state.bots, ...state.groups]);
    case "showRoutines":
      return {
        ...state,
        activeView: "routines",
        routinesFocus: { section: action.section, view: action.view, botId: action.botId, routineId: action.routineId, runStatus: action.runStatus, nonce: state.routinesFocus.nonce + 1 },
        ...closedToolPanels,
        notificationsOpen: false,
      };
    case "showSkills":
      return { ...state, skillsFinder: { botId: action.botId } };
    case "closeSkills":
      return { ...state, skillsFinder: undefined };
    case "showChat":
      return state.activeView === "chat" ? state : { ...state, activeView: "chat" };
    case "forkMessage": case "openForkPanel": case "forkPanelLoaded": case "forkPanelLoadFailed":
    case "forkPanelMessage": case "forkPanelActive": case "closeForkPanel":
      return reduceForkPanel(state, action);
    case "showTeam": case "showTeamBots": case "showDirect":
      return state.config?.team ? { ...state, activeView: action.type === "showDirect" ? "direct" : action.type === "showTeam" ? "team" : "team-bots", directPeer: action.type === "showDirect" ? action.peer : undefined, forkPanel: null,
        ...closedToolPanels, notificationsOpen: false } : state;
    case "showTeamMap":
    case "showFiles": case "showWebPanel": case "showPublishedApps": case "showSkillBurgers": case "showTeamFiles": case "showAnnouncements":
      return {
        ...state,
        activeView: action.type === "showFiles" ? "files" : action.type === "showWebPanel" ? "web-panel" : action.type === "showPublishedApps" ? "published-apps" : action.type === "showSkillBurgers" ? "skill-burgers" : action.type === "showTeamFiles" ? "team-files" : action.type === "showAnnouncements" ? "announcements" : "team-map",
        filesSuggest: action.type === "showFiles" && action.suggest?.length ? action.suggest : null, webPanelId: action.type === "showWebPanel" ? action.id : state.webPanelId,
        ...closedToolPanels,
      };
    case "peripheralSnapshot":
      return action.updates.reduce(reducer, reducer(state, action.snapshot));
    case "routinesHydrated":
      return { ...state, routines: action.routines, routineRuns: trimRoutineRuns(action.runs), routineRunsSince: action.since ?? null, routinesLoadState: "ready", routineRunLimits: action.runLimits };
    case "routinesLoadFailed":
      return { ...state, routinesLoadState: "error" };
    case "routinePatched": {
      const existing = state.routines.find((routine) => routine.id === action.routine.id);
      // A PATCH's answer and the server's broadcast of it can arrive in either order: never step back to an older edit.
      if (existing && existing.updatedAt > action.routine.updatedAt) return state;
      return {
        ...state,
        routines: existing
          ? state.routines.map((routine) => (routine.id === action.routine.id ? action.routine : routine))
          : [action.routine, ...state.routines],
      };
    }
    case "routineDeleted":
      return { ...state, routines: state.routines.filter((routine) => routine.id !== action.routineId) };
    case "routineRunPatched": {
      const exists = state.routineRuns.some((run) => run.id === action.run.id);
      const runs = exists
        ? state.routineRuns.map((run) => (run.id === action.run.id ? action.run : run))
        : [action.run, ...state.routineRuns];
      return { ...state, routineRuns: trimRoutineRuns(runs) };
    }
    case "routineRunsLoaded":
      return { ...state, routineRuns: withOlderRoutineRuns(state.routineRuns, action.runs), routineRunsSince: olderRunsSince(state.routineRunsSince, action) };
    case "webhooksHydrated":
      return { ...state, webhooks: action.webhooks, webhookAttempts: action.attempts, webhookIngress: action.ingress };
    case "webhookPatched": {
      const exists = state.webhooks.some((webhook) => webhook.id === action.webhook.id);
      return {
        ...state,
        webhooks: exists
          ? state.webhooks.map((webhook) => (webhook.id === action.webhook.id ? action.webhook : webhook))
          : [action.webhook, ...state.webhooks],
      };
    }
    case "webhookDeleted":
      return {
        ...state,
        webhooks: state.webhooks.filter((webhook) => webhook.id !== action.webhookId),
        webhookAttempts: state.webhookAttempts.filter((attempt) => attempt.webhookId !== action.webhookId),
      };
    case "webhookAttempted": {
      const attempts = state.webhookAttempts.some((attempt) => attempt.id === action.attempt.id)
        ? state.webhookAttempts.map((attempt) => attempt.id === action.attempt.id ? action.attempt : attempt)
        : [...state.webhookAttempts, action.attempt];
      return { ...state, webhookAttempts: attempts.slice(-2_000) };
    }
    case "groupPatched": {
      const fenced = action.group.messages ? bumpTranscriptGeneration(state, action.group.threadId) : state;
      const groups = patchedGroups(state.groups, action.group), held = action.group.messages && groups.find((g) => g.id === action.group.id && g.threadId === state.unreadDivider?.threadId);
      return { ...fenced, groups, ...(held ? { unreadDivider: placeUnreadDivider(state.unreadDivider, held.threadId, visibleMessages(held), Boolean(held.hasMore)) } : {}) };
    }
    case "groupSnapshot": return applyRoomSnapshot(state, action, reducer);
    case "groupDeleted": {
      const groups = state.groups.filter((g) => g.id !== action.groupId);
      const selectedId = state.selectedId === action.groupId ? homeSelection(state.bots, state.home) : state.selectedId;
      return { ...state, groups, selectedId };
    }
    case "instances": {
      const supported = new Set(action.instances.filter(instance => instance.capabilities?.modelVariants).map(instance => instance.instanceId));
      const known = new Set(action.instances.map(instance => instance.instanceId));
      const modelVariantSessions = Object.fromEntries(Object.entries(state.modelVariantSessions).filter(([, session]) => supported.has(session.instanceId) || !known.has(session.instanceId)));
      return { ...state, instances: action.instances, instancesLoaded: true, modelVariantSessions, ...(action.claudeSignIn ? { claudeSignIn: action.claudeSignIn } : {}) };
    }
    case "configStatus":
      return sameJson(state.config, action.config) ? state : { ...state, config: action.config };
    case "liveCall":
      return { ...state, liveCall: action.call, liveCallVersion: state.liveCallVersion + 1 };
    case "liveCallLookup":
      return action.since === state.liveCallVersion && action.seq > state.liveCallLookupSeq
        ? { ...state, liveCall: action.call, liveCallLookupSeq: action.seq }
        : state;
    case "profileSaved":
      return state.config ? {
        ...state,
        config: { ...state.config, profile: { name: "", email: "", ...state.config.profile, ...action.profile } },
      } : state;
    case "select": {
      if (state.preserveFolderFor) state = { ...state, preserveFolderFor: undefined };
      const room = state.groups.find((g) => g.id === action.id);
      if (room) {
        return {
          ...(action.id === state.selectedId && state.activeView === "chat" ? state : closeUnpinnedTray(state)),
          unreadDivider: openedUnreadDivider(state, room.threadId,
            room.tasks?.find((task) => task.threadId === room.threadId)?.unread ?? room.unread,
            room.messages, room.lastReadMessageId, room.hasMore),
          activeView: "chat",
          selectedId: action.id,
          forkPanel: action.keepPanel && state.forkPanel?.ownerId === action.id ? state.forkPanel : null,
          groups: state.groups.map((g) => {
            if (g.id !== action.id) return g;
            const tasks = g.tasks?.map((task) => task.threadId === g.threadId && !roomFeedShows(state.config, g) ? { ...task, unread: false } : task);
            return { ...g, tasks, unread: tasks ? tasks.some((task) => task.unread) : false };
          }),
        };
      }
      const opened = state.bots.find((b) => b.id === action.id);
      return updateBot(
        withMascotMotion(
          {
            ...(action.id === state.selectedId && state.activeView === "chat" ? state : closeUnpinnedTray(state)),
            unreadDivider: opened
              ? openedUnreadDivider(state, opened.threadId, threadOpensUnread(opened), visibleMessages(opened), threadReadCursor(opened), opened.hasMore)
              : state.unreadDivider,
            activeView: "chat",
            selectedId: action.id,
            forkPanel: action.keepPanel && state.forkPanel?.ownerId === action.id ? state.forkPanel : null,
          },
          action.id,
          "switch",
        ),
        action.id,
        (b) => ({ ...b, unread: Boolean(b.tasks?.some((task) => task.threadId !== b.threadId && task.unread && !task.routineRunId && task.archivedAt === undefined)), tasks: b.tasks?.map((task) => task.threadId === b.threadId ? { ...task, unread: false } : task) }),
      );
    }
    case "answerCard": {
      const card = cardMessages(state, action.botId, action.groupId, action.threadId)?.find((message) => message.id === action.messageId)?.card;
      const patched = patchThreadCard(state, action, {
        answered: action.answer,
        ...(card?.requestId ? { pendingAnswer: action.answer } : action.groupId ? {} : { dismissed: true }),
      });
      return action.groupId ? patched : withMascotMotion(patched, action.botId, "working");
    }
    case "answerCardFailed": {
      const card = cardMessages(state, action.botId, action.groupId, action.threadId)?.find((message) => message.id === action.messageId)?.card;
      if (card?.pendingAnswer !== action.answer) return state;
      const reopened = { answered: undefined, pendingAnswer: undefined };
      return patchThreadCard(state, action, reopened);
    }
    case "dismissCard":
      return patchThreadCard(state, action, { dismissed: true });
    case "decideRequest":
      return state;
    case "botAdded":
      return withMascotMotion({
        ...(action.preserveSelection || action.bot.id === state.selectedId ? state : closeUnpinnedTray(state)),
        // The HTTP response and its SSE broadcast race; fold both without showing the bot twice.
        bots: [action.bot.messages ? action.bot : { ...action.bot, messages: [] }, ...state.bots.filter((bot) => bot.id !== action.bot.id)],
        ...(action.preserveSelection ? {} : { activeView: "chat" as const, selectedId: action.bot.id }),
      }, action.bot.id, "arrive");
    case "deleteBot": {
      const bots = state.bots.filter((b) => b.id !== action.botId);
      const selectedId = state.selectedId === action.botId ? homeSelection(bots, state.home) : state.selectedId;
      const { [action.botId]: _deleted, ...deletingBots } = state.deletingBots;
      return reconcileModelVariantSessions({ ...state, bots, selectedId, deletingBots });
    }
    case "botDeletionPending": {
      if (action.on) {
        if (state.deletingBots[action.botId]) return state;
        return { ...state, deletingBots: { ...state.deletingBots, [action.botId]: true } };
      }
      if (!state.deletingBots[action.botId]) return state;
      const { [action.botId]: _settled, ...deletingBots } = state.deletingBots;
      return { ...state, deletingBots };
    }
    case "markUnread":
      return updateBot(withMascotMotion(state, action.botId, "surprise"), action.botId, (b) => ({ ...b, unread: true }));
    case "botPatched": {
      const before = state.bots.find((b) => b.id === action.bot.id); const listed = action.tasksPartial ? action.bot : withKnownRuns(before, action.bot);
      if (listed !== action.bot) return reducer(state, { type: "botPatched", bot: listed });
      if (action.tasksPartial) return before ? reducer(state, { type: "botPatched", bot: { ...wholeBotFrame(before, action.bot), threadCounts: before.threadCounts } }) : state;
      if (!before) {
        const added = {
          ...state,
          bots: [{ ...action.bot, messages: action.bot.messages ?? [] }, ...state.bots],
        };
        return reconcileSnapshotQueues(added, [action.bot]);
      }
      const kind =
        action.bot.unread && !before?.unread
          ? "surprise"
          : action.bot.busy === true && !before?.busy
            ? "working"
            : action.bot.busy === false && before?.busy
              ? "celebrate"
              : null;
      const motioned = kind ? withMascotMotion(state, action.bot.id, kind) : state;
      const animated = action.bot.busy === false && before?.busy && motioned.computerStarts[action.bot.id]
        ? reducer(motioned, { type: "computerStart", botId: action.bot.id, start: null }) : motioned;
      const next = action.bot.chiefOfStaff ? { ...animated, bots: withOneChief(animated.bots, action.bot) } : animated;
      const switchedThread =
        typeof action.bot.threadId === "string" && action.bot.threadId !== before.threadId &&
        !action.bot.tasks?.some((task) => task.threadId === before.threadId);
      let switching = next;
      if (switchedThread) {
        const { [action.bot.threadId]: _stale, ...otherThreadEvents } = next.backgroundThreadEvents;
        switching = { ...next, backgroundThreadEvents: otherThreadEvents };
      }
      if ((switchedThread || (before.awaitingThreadSnapshot && action.bot.threadId === before.threadId)) &&
          Array.isArray(action.bot.messages)) {
        // The slim deletion broadcast can beat the full snapshot; later duplicate snapshots must not overwrite newer messages. Neither leaves a blank new chat.
        return { ...reducer(switching, { type: "taskSwitched", bot: { ...before, ...action.bot, computer: action.bot.computer, section: action.bot.section, toolScope: action.bot.toolScope, managedSections: action.bot.managedSections, messages: action.bot.messages, browserProfile: action.bot.browserProfile, vpsAlias: action.bot.vpsAlias, phoneApps: action.bot.phoneApps, onlyPeopleAdded: action.bot.onlyPeopleAdded, departmentShared: action.bot.departmentShared, departmentPlusPeople: action.bot.departmentPlusPeople, accessAsked: action.bot.accessAsked, liveVoice: action.bot.liveVoice, newThreadModel: action.bot.newThreadModel, pinnedMessageId: action.bot.pinnedMessageId } }), newChat: switching.newChat };
      }
      const patched = updateBot(switching, action.bot.id, (b) => ({
        ...b,
        ...action.bot,
        threadId: switchedThread ? action.bot.threadId : b.threadId,
        activeLeafId: switchedThread ? null : b.activeLeafId,
        ...(switchedThread ? { pinnedMessageId: action.bot.pinnedMessageId } : {}),
        awaitingThreadSnapshot: switchedThread || b.awaitingThreadSnapshot,
        // Complete frames omit cleared optional fields; copy them so the spread cannot keep stale values.
        browserProfile: action.bot.browserProfile,
        computer: action.bot.computer,
        toolScope: action.bot.toolScope,
        section: action.bot.section, managedSections: action.bot.managedSections,
        vpsAlias: action.bot.vpsAlias, phoneApps: action.bot.phoneApps, onlyPeopleAdded: action.bot.onlyPeopleAdded, departmentShared: action.bot.departmentShared, departmentPlusPeople: action.bot.departmentPlusPeople, accessAsked: action.bot.accessAsked, liveVoice: action.bot.liveVoice, liveOverride: action.bot.liveOverride, newThreadModel: action.bot.newThreadModel,
        ...(action.bot.tasks ? { tasks: mergeTaskStamps(b.tasks, action.bot.tasks), threadCounts: action.bot.threadCounts } : { tasks: b.tasks }),
        // Old approvals must never be sent to the replacement thread while its transcript loads.
        messages: switchedThread ? [] : b.messages,
        hasMore: switchedThread ? undefined : b.hasMore,
      }));
      const demoted = Boolean(before.defaultBot) && !action.bot.defaultBot;
      return reconcileModelVariantSessions(demoted ? { ...patched, notice: { kind: "note" as const, botName: null, text: t("defaultBot.demoted", { name: action.bot.name }) } } : patched);
    }
    case "messageAdded": {
      const bot = state.bots.find((b) => b.threadId === action.threadId);
      if (!bot) {
        const group = state.groups.find((g) => g.threadId === action.threadId || g.tasks?.some((task) => task.threadId === action.threadId));
        if (!group) return state;
        if (group.threadId === action.threadId && group.messages.some((m) => m.id === action.message.id)) return state;
        const stamped = bumpThreadUpdatedAt(state, action.threadId, action.message.at, movesThreadToTop(action.message), action.message.turnCompletedAt ?? action.message.at);
        if (group.threadId !== action.threadId) return stamped;
        const optimisticIndex = action.message.sendId
          ? group.messages.findIndex(
              (message) => message.id === optimisticMessageId(action.message.sendId!),
            )
          : -1;
        return {
          ...stamped,
          groups: stamped.groups.map((g) =>
            g.id === group.id
              ? {
                  ...g,
                  messages: optimisticIndex >= 0
                    ? g.messages.map((message, index) =>
                        index === optimisticIndex ? action.message : message
                      )
                    : [...g.messages, action.message],
                }
              : g,
          ),
        };
      }
      // The POST response and its SSE frame race; moving the leaf back to a repeat can hide a newer reply.
      if (bot.messages.some((message) => message.id === action.message.id)) return state;
      const stamped = bumpThreadUpdatedAt(state, action.threadId, action.message.at, movesThreadToTop(action.message), action.message.turnCompletedAt ?? action.message.at);
      const optimisticId = action.message.sendId
        ? optimisticMessageId(action.message.sendId)
        : null;
      const optimisticIndex = optimisticId
        ? bot.messages.findIndex((message) => message.id === optimisticId)
        : -1;
      if (optimisticIndex >= 0) {
        return updateBot(stamped, bot.id, (current) => ({
          ...current,
          messages: current.messages.map((message, index) =>
            index === optimisticIndex ? action.message : message
          ),
          activeLeafId: current.activeLeafId === optimisticId
            ? action.message.id
            : current.activeLeafId,
        }));
      }
      const next = updateBot(stamped, bot.id, (b) => {
        // A message parented off the leaf is a late chain-insert; the leaf stays put.
        const adoptsLeaf = (action.message.parentId ?? null) === (b.activeLeafId ?? null);
        return { ...b, messages: [...b.messages, action.message], activeLeafId: adoptsLeaf ? action.message.id : b.activeLeafId };
      });
      const motion =
        action.message.role === "user" && action.message.kind === "text" && Boolean(action.message.queueId)
          ? "working"
          : action.message.kind === "options"
          ? "thinking"
          : action.message.kind === "activity"
            ? action.message.tool?.ok === false
              ? "failure"
              : action.message.tool?.ok === true
                ? "success"
                : "working"
            : action.message.role === "bot" && action.message.kind === "text"
              ? "blink"
              : null;
      const animated = motion ? withMascotMotion(next, bot.id, motion) : next;
      return animated;
    }
    case "optimisticMessageRemoved": {
      const id = optimisticMessageId(action.sendId);
      const remove = (messages: Message[], optimistic: Message) => messages
        .filter((message) => message.id !== id)
        .map((message) => message.optimisticThreadOrderAt === optimistic.at
          ? { ...message, optimisticThreadOrderAt: optimistic.optimisticThreadOrderAt }
          : message);
      const bot = state.bots.find((candidate) => candidate.threadId === action.threadId);
      if (bot) {
        const optimistic = bot.messages.find((message) => message.id === id);
        if (!optimistic) return state;
        const cleared = updateBot(state, bot.id, (current) => ({
          ...current,
          messages: remove(current.messages, optimistic),
          activeLeafId: current.activeLeafId === id
            ? (action.restoreLeafId !== undefined ? action.restoreLeafId : leafAfterOptimisticRollback(current.messages, optimistic))
            : current.activeLeafId,
        }));
        const task = bot.tasks?.find((candidate) => candidate.threadId === action.threadId);
        const kept = cleared.bots.find((candidate) => candidate.id === bot.id)?.messages ?? [];
        return rewindThreadUpdatedAt(cleared, action.threadId, kept, task?.createdAt ?? 0, bot.hasMore ? optimistic.optimisticThreadOrderAt : undefined);
      }
      const group = state.groups.find((candidate) => candidate.threadId === action.threadId);
      const optimistic = group?.messages.find((message) => message.id === id);
      if (!group || !optimistic) return state;
      const cleared = {
        ...state,
        groups: state.groups.map((candidate) => candidate.id === group.id
          ? { ...candidate, messages: remove(candidate.messages, optimistic) }
          : candidate),
      };
      const task = group.tasks?.find((candidate) => candidate.threadId === action.threadId);
      const kept = cleared.groups.find((candidate) => candidate.id === group.id)?.messages ?? [];
      return rewindThreadUpdatedAt(cleared, action.threadId, kept, task?.createdAt ?? group.createdAt, group.hasMore ? optimistic.optimisticThreadOrderAt : undefined);
    }
    case "messagePatched": {
      const stamped = movesThreadToTop(action.message) ? bumpThreadUpdatedAt(state, action.threadId, action.message.at, true, action.message.turnCompletedAt ?? action.message.at) : state;
      const bot = stamped.bots.find((b) => b.threadId === action.threadId);
      if (!bot) {
        const group = stamped.groups.find((g) => g.threadId === action.threadId);
        if (!group) return stamped;
        return {
          ...stamped,
          groups: stamped.groups.map((g) =>
            g.id === group.id
              ? { ...g, messages: g.messages.map((m) => (m.id === action.message.id ? action.message : m)) }
              : g,
          ),
        };
      }
      const motion =
        action.message.kind === "activity"
          ? action.message.tool?.ok === false
            ? "failure"
            : action.message.tool?.ok === true
              ? "success"
              : "working"
          : null;
      const next = motion ? withMascotMotion(stamped, bot.id, motion) : stamped;
      return updateBot(next, bot.id, (b) => ({
        ...b,
        messages: b.messages.map((m) => (m.id === action.message.id ? action.message : m)),
      }));
    }
    case "computerStart": {
      const { [action.botId]: _ended, ...others } = state.computerStarts;
      return {
        ...(action.start ? withMascotMotion(state, action.botId, "launch") : state),
        computerStarts: action.start ? { ...others, [action.botId]: action.start } : others,
      };
    }
    case "computerControl":
      return {
        ...state,
        computerControl: {
          ...state.computerControl,
          [action.botId]: { held: action.held, helpReason: action.helpReason, help: action.help ?? null },
        },
      };
    case "modelVariantRuntime": {
      const event = action.event;
      if (!event.turnId) return state;
      const owner = state.bots.find((bot) => bot.threadId === event.threadId || bot.tasks?.some((task) => task.threadId === event.threadId));
      if (!owner) return state;
      const selection = currentTaskBot(owner, event.threadId).modelSelection;
      const instance = state.instances.find((candidate) => candidate.instanceId === selection.instanceId);
      if (selection.instanceId !== event.providerInstanceId ||
          (instance && !instance.capabilities?.modelVariants)) return state;
      const previous = state.modelVariantSessions[event.threadId];
      if (event.type === "turn.started") {
        if (previous && (previous.turnId === event.turnId || Date.parse(previous.startedAt) > Date.parse(event.createdAt))) return state;
        return { ...state, modelVariantSessions: { ...state.modelVariantSessions, [event.threadId]: {
          instanceId: selection.instanceId, model: selection.model, turnId: event.turnId, startedAt: event.createdAt, acceptingUpdates: true,
        } } };
      }
      if (!previous?.acceptingUpdates || previous.turnId !== event.turnId || previous.instanceId !== selection.instanceId || previous.model !== selection.model) return state;
      if (event.type === "session.model-variants" && event.model === selection.model) {
        return { ...state, modelVariantSessions: { ...state.modelVariantSessions, [event.threadId]: { ...previous, variants: event.variants } } };
      }
      if (event.type === "turn.completed") {
        return { ...state, modelVariantSessions: { ...state.modelVariantSessions, [event.threadId]: { ...previous, acceptingUpdates: false } } };
      }
      return state;
    }
    case "setModel":
      if (action.threadId) {
        const picked = reducer(state, { type: "updateTask", botId: action.botId, threadId: action.threadId,
          patch: { modelSelection: action.selection, resetApprovalToAsk: action.resetApprovalToAsk } });
        return updateBot(picked, action.botId, (bot) => ({ ...bot, tasks: bot.tasks?.map((task) => task.threadId !== action.threadId ? task
          : { ...task, followsBotModel: Boolean(action.updateBotDefault) || sameModelSelection(action.selection, bot.modelSelection) }) }));
      }
      return reconcileModelVariantSessions(updateBot(state, action.botId, (b) => ({ ...b, modelSelection: action.selection, tasks: followBotModel(action.selection, b.tasks) })));
    case "updateTask": {
      const patch = taskPatchFields(action.patch);
      return reconcileModelVariantSessions(updateBot(state, action.botId, (bot) => ({
        ...bot,
        tasks: (bot.tasks ?? [{ threadId: bot.threadId, title: "New thread", createdAt: Date.now() }]).map((task) =>
          task.threadId === action.threadId ? { ...task, ...patch } : task),
      })));
    }
    case "connected":
      return { ...state, connected: action.value };
    case "error":
      return {
        ...(action.message && state.selectedId
          ? withMascotMotion(state, state.selectedId, "alert")
          : state),
        error: action.message,
      };
    case "toggleSettings": {
      if (action.botId !== undefined && !state.bots.some((bot) => bot.id === action.botId && !bot.hidden)) return state;
      const selectedId = action.botId ?? state.selectedId;
      const open = action.open ?? (action.botId !== undefined || !state.settingsOpen);
      const freshOpen = open && !state.settingsOpen;
      const named = action.section !== undefined;
      return {
        ...state,
        selectedId,
        settingsOpen: open,
        activityOpen: open ? false : state.activityOpen,
        botSettingsSection: action.section ?? state.botSettingsSection,
        botSettingsExpandAccordion: open ? named || (freshOpen && state.botSettingsSectionStored) : false,
        botSettingsExpandRemembered: open ? !named && freshOpen && state.botSettingsSectionStored : false,
        botSettingsSectionStored: named || state.botSettingsSectionStored,
        appSettingsOpen: open ? false : state.appSettingsOpen,
      };
    }
    case "togglePlugins": {
      const open = action.open ?? !state.pluginsOpen;
      return {
        ...state,
        pluginsOpen: open,
        pluginsSurface: action.surface ?? state.pluginsSurface,
        ...(open ? { settingsOpen: false, appSettingsOpen: false, shortcutsOpen: false } : {}),
      };
    }
    case "botCreationPending":
      return { ...state, botCreationPending: action.on };
    case "notice":
      return { ...state, notice: action.notice };
    case "revealThread":
      return { ...state, appSettingsOpen: false, shortcutsOpen: false, pluginsOpen: false, ...threadReveal(state, action.threadId) };
    case "focusMessage":
      return {
        ...state,
        focusMessage: {
          threadId: action.threadId,
          messageId: action.messageId,
          matchText: action.matchText,
          nonce: (state.focusMessage?.nonce ?? 0) + 1,
          consumed: false,
        },
      };
    case "focusMessageConsumed":
      if (!state.focusMessage || state.focusMessage.nonce !== action.nonce) return state;
      return { ...state, focusMessage: { ...state.focusMessage, consumed: true } };
    case "unreadDividerDone":
      return state.unreadDivider?.threadId === action.threadId ? { ...state, unreadDivider: null } : state;
    case "openDataResult": {
      if (!state.bots.some((bot) => bot.id === action.botId)) return state;
      const selected = reducer(reducer(state, { type: "select", id: action.botId }), { type: "toggleComputer", open: true });
      return { ...selected, dataResultFocus: { botId: action.botId, id: action.cardId, requestId: (state.dataResultFocus?.requestId ?? 0) + 1, consumed: false } };
    }
    case "dataResultFocusConsumed":
      return state.dataResultFocus?.requestId === action.requestId
        ? { ...state, dataResultFocus: { ...state.dataResultFocus, consumed: true } } : state;
    case "openSignIn": {
      if (!state.bots.some((bot) => bot.id === action.botId)) return state;
      const selected = reducer(reducer(state, { type: "select", id: action.botId }), { type: "toggleComputer", open: true });
      const { type: _, ...request } = action;
      return { ...selected, signInFocus: { ...request, requestId: (state.signInFocus?.requestId ?? 0) + 1, consumed: false } };
    }
    case "signInFocusConsumed":
      return state.signInFocus?.requestId === action.requestId
        ? { ...state, signInFocus: { ...state.signInFocus, consumed: true } } : state;
    case "toggleComputer": {
      const open = action.open ?? !state.computerOpen;
      return {
        ...state, selectedId: action.botId !== undefined && state.bots.some((bot) => bot.id === action.botId) ? action.botId : state.selectedId,
        computerOpen: open,
        settingsOpen: open ? false : state.settingsOpen,
        inspectorOpen: open ? false : state.inspectorOpen,
        activityOpen: open ? false : state.activityOpen,
        appSettingsOpen: open ? false : state.appSettingsOpen,
        notificationsOpen: open && !state.notificationsPinned ? false : state.notificationsOpen,
      };
    }
    case "toggleInspector": {
      const open = action.open ?? !state.inspectorOpen;
      return {
        ...state,
        inspectorOpen: open,
        settingsOpen: open ? false : state.settingsOpen,
        computerOpen: open ? false : state.computerOpen,
        activityOpen: open ? false : state.activityOpen,
        appSettingsOpen: open ? false : state.appSettingsOpen,
        notificationsOpen: open && !state.notificationsPinned ? false : state.notificationsOpen,
      };
    }
    case "toggleActivity": {
      const open = action.open ?? !state.activityOpen;
      return {
        ...state,
        activityOpen: open,
        settingsOpen: open ? false : state.settingsOpen,
        computerOpen: open ? false : state.computerOpen,
        inspectorOpen: open ? false : state.inspectorOpen,
        appSettingsOpen: open ? false : state.appSettingsOpen,
        notificationsOpen: open && !state.notificationsPinned ? false : state.notificationsOpen,
      };
    }
    case "toggleNotifications": {
      const open = action.open ?? !state.notificationsOpen;
      return {
        ...state,
        notificationsOpen: open,
        settingsOpen: open ? false : state.settingsOpen,
        computerOpen: open ? false : state.computerOpen,
        inspectorOpen: open ? false : state.inspectorOpen,
        activityOpen: open ? false : state.activityOpen,
        appSettingsOpen: open ? false : state.appSettingsOpen,
      };
    }
    case "toggleNotificationsPinned":
      return { ...state, notificationsPinned: action.pinned ?? !state.notificationsPinned };
    case "toggleAppSettings": {
      const open = action.open ?? !state.appSettingsOpen;
      return {
        ...state,
        appSettingsOpen: open,
        activityOpen: open ? false : state.activityOpen,
        appSettingsSection: action.section ?? (open ? "overview" : state.appSettingsSection), appSettingsAnchor: action.anchor ?? null,
        appSettingsCloudLink: action.cloudLink && open ? state.appSettingsCloudLink + 1 : 0,
        appSettingsPhonePairing: action.phonePairing && open ? state.appSettingsPhonePairing + 1 : 0,
        settingsOpen: open ? false : state.settingsOpen,
        computerOpen: open ? false : state.computerOpen,
        inspectorOpen: open ? false : state.inspectorOpen,
        pluginsOpen: open ? false : state.pluginsOpen,
        notificationsOpen: open && !state.notificationsPinned ? false : state.notificationsOpen,
      };
    }
    case "toggleShortcuts": {
      const open = action.open ?? !state.shortcutsOpen;
      return {
        ...state,
        shortcutsOpen: open,
      };
    }
    case "openCloudAdd":
      return { ...state, cloudAdd: state.cloudAdd ?? { source: action.source, ...(action.cue && { cue: action.cue }), ...(action.signIn ? { signIn: true as const } : {}) }, cloudHowTo: false };
    case "closeCloudAdd":
      return state.cloudAdd ? { ...state, cloudAdd: null } : state;
    case "cloudHowTo":
      return state.cloudHowTo === action.open ? state : { ...state, cloudHowTo: action.open };
    case "toggleTour": {
      const open = action.open ?? !state.tourOpen;
      return { ...state, tourOpen: open, appSettingsOpen: open ? false : state.appSettingsOpen };
    }
    case "toggleWelcome": {
      const open = action.open ?? !state.welcomeOpen;
      return {
        ...state,
        welcomeOpen: open,
        appSettingsOpen: open ? false : state.appSettingsOpen,
        shortcutsOpen: open ? false : state.shortcutsOpen,
      };
    }
    case "updateBot": {
      const mascotChanged =
        Object.prototype.hasOwnProperty.call(action.patch, "color") ||
        Object.prototype.hasOwnProperty.call(action.patch, "mascotExpression");
      const animated = mascotChanged
        ? withMascotMotion(state, action.botId, "customize")
        : state;
      const target = animated.bots.find((bot) => bot.id === action.botId);
      const {
        acknowledgeLocalAuto: _localAck,
        applyToAllThreads: _allThreads,
        keepThreadModels: _keepThreadModels, threadId: _threadId, mainThreadChoice,
        computer, imageModelSelection,
        connectorTools,
        connectorScopes, phoneApps, liveOverride,
        defaultBot,
        ...rest
      } = action.patch;
      const next = action.patch.chiefOfStaff ? { ...animated, bots: withOneChief(animated.bots, { ...target, ...rest, id: action.botId }) } : animated;
      const botPatch: Partial<Bot> = { ...rest, ...(imageModelSelection !== undefined && { imageModelSelection: imageModelSelection ?? undefined }), ...(phoneApps !== undefined && { phoneApps: phoneApps ?? undefined }), ...(liveOverride !== undefined && { liveOverride: liveOverride ?? undefined }), ...(typeof mainThreadChoice === "string" && { mainThreadId: mainThreadChoice }) };
      if (computer === null) botPatch.computer = undefined;
      else if (computer !== undefined) botPatch.computer = computer;
      if (defaultBot === null) botPatch.defaultBot = undefined;
      else if (defaultBot !== undefined) botPatch.defaultBot = defaultBot;
      if (connectorTools === null) botPatch.connectorTools = undefined;
      else if (connectorTools !== undefined) botPatch.connectorTools = connectorTools;
      if (connectorScopes === null) botPatch.connectorScopes = undefined;
      else if (connectorScopes !== undefined) botPatch.connectorScopes = connectorScopes;
      return updateBot(next, action.botId, (b) => ({ ...b, ...botPatch }));
    }
    case "threadActive": {
      const bot = state.bots.find((b) => b.threadId === action.threadId);
      if (!bot) return state;
      return updateBot(bumpTranscriptGeneration(state, action.threadId), bot.id, (b) => ({
        ...b,
        activeLeafId: action.activeLeafId,
      }));
    }
    case "switchBranch": {
      const threadId = action.threadId ?? state.bots.find((bot) => bot.id === action.botId)?.threadId;
      return threadId ? switchBotBranch(bumpTranscriptGeneration(state, threadId), action.botId, threadId, action.messageId) : state;
    }
    case "patchGroup":
      return {
        ...state,
        groups: state.groups.map((g) => (g.id === action.groupId ? { ...g, ...action.patch } : g)),
      };
    case "pendingQueued": {
      if (state.consumedQueueIds[action.queueId]) {
        const consumedQueueIds = { ...state.consumedQueueIds };
        delete consumedQueueIds[action.queueId];
        return { ...state, consumedQueueIds };
      }
      const prev = state.pendingQueued[action.threadId] ?? [];
      if (prev.some((entry) => entry.queueId === action.queueId)) return state;
      return {
        ...state,
        pendingQueued: {
          ...state.pendingQueued,
          [action.threadId]: [...prev, { queueId: action.queueId, text: action.text, ...(action.reason ? { reason: action.reason } : {}) }],
        },
      };
    }
    case "consumePendingQueued": {
      const prev = state.pendingQueued[action.threadId] ?? [];
      const at = prev.findIndex((entry) => entry.queueId === action.queueId);
      if (at < 0) {
        return {
          ...state,
          consumedQueueIds: rememberConsumedQueueId(state.consumedQueueIds, action.queueId),
        };
      }
      const rest = prev.filter((_, i) => i !== at);
      const pendingQueued = { ...state.pendingQueued };
      if (rest.length) pendingQueued[action.threadId] = rest;
      else delete pendingQueued[action.threadId];
      return { ...state, pendingQueued, consumedQueueIds: rememberConsumedQueueId(state.consumedQueueIds, action.queueId) };
    }
    case "cancelQueued": {
      const bot = state.bots.find((candidate) => candidate.id === action.botId);
      if (!bot) return state;
      const threadId = action.threadId ?? bot.threadId;
      const prev = state.pendingQueued[threadId] ?? [];
      const rest = prev.filter((entry) => entry.queueId !== action.queueId);
      const pendingQueued = { ...state.pendingQueued };
      if (rest.length) pendingQueued[threadId] = rest;
      else delete pendingQueued[threadId];
      return { ...state, pendingQueued, consumedQueueIds: rememberConsumedQueueId(state.consumedQueueIds, action.queueId) };
    }
    case "steerQueued":
      return state;
    case "cancelGroupQueued": {
      const prev = state.pendingQueued[action.threadId] ?? [];
      const rest = prev.filter((entry) => entry.queueId !== action.queueId);
      if (rest.length === prev.length) return state;
      const pendingQueued = { ...state.pendingQueued };
      if (rest.length) pendingQueued[action.threadId] = rest;
      else delete pendingQueued[action.threadId];
      return { ...state, pendingQueued };
    }
    case "send": {
      const animated = addForkOptimistic(withMascotMotion(
        dismissOnboardingCard(state, action.botId),
        action.botId,
        "working",
      ), action);
      if (!action.sendId) return animated;
      const bot = animated.bots.find((candidate) => candidate.id === action.botId);
      const threadId = action.threadId ?? bot?.threadId;
      if (!bot || threadId !== bot.threadId) return animated;
      if (bot.messages.some((message) => message.sendId === action.sendId)) return animated;
      const message = optimisticUserMessage(action.text, action.sendId, action.replyToId, bot.activeLeafId);
      if (action.startedAt !== undefined) message.at = action.startedAt;
      message.optimisticThreadOrderAt = bot.tasks?.find((task) => task.threadId === threadId)?.lastThreadOrderAt;
      return bumpThreadUpdatedAt(updateBot(animated, bot.id, (current) => ({
        ...current,
        messages: [...current.messages, message],
        activeLeafId: message.id,
      })), threadId, message.at, true);
    }
    case "editMessage": {
      const animated = withMascotMotion(state, action.botId, "working");
      if (!action.sendId) return animated;
      const bot = animated.bots.find((candidate) => candidate.id === action.botId);
      const threadId = action.threadId ?? bot?.threadId;
      if (!bot || threadId !== bot.threadId) return animated;
      if (bot.messages.some((message) => message.sendId === action.sendId)) return animated;
      const source = bot.messages.find((message) => message.id === action.messageId);
      if (!source || source.role !== "user" || source.kind !== "text") return animated;
      const message = optimisticUserMessage(
        action.text.trim(),
        action.sendId,
        source.replyToId,
        source.parentId ?? null,
      );
      message.optimisticThreadOrderAt = bot.tasks?.find((task) => task.threadId === threadId)?.lastThreadOrderAt;
      return bumpThreadUpdatedAt(updateBot(animated, bot.id, (current) => ({
        ...current,
        messages: [...current.messages, message],
        activeLeafId: message.id,
      })), threadId, message.at, true);
    }
    case "switchGroupTask":
      return state.selectedId === action.groupId && state.activeView === "chat" ? { ...closeTrayUnlessShown(state, action.groupId, action.threadId), forkPanel: null } : state;
    case "newGroupTask":
      return state.selectedId === action.groupId && state.activeView === "chat" ? closeUnpinnedTray(state) : state;
    case "threadsDeleted": return withoutThreads(state, action.botId, action.threadIds);
    case "threadsLoaded": return withLoadedThreads(state, action.botId, action.threads);
    case "deleteTask": case "deleteGroupTask": case "regenerateTaskTitle": return state;
    case "newTask":
      return action.cwd !== undefined ? dropPendingSwitch(state, action.botId) : { ...closeUnpinnedTray(dropPendingSwitch(state, action.botId)), selectedId: action.botId, activeView: "chat" };
    case "switchTask":
      return updateBot(prepareThreadSwitch(state, action), action.botId,
        (bot) => ({ ...bot, switchingTo: action.threadId }));
    case "switchTaskFailed":
      return dropPendingSwitch(state.preserveFolderFor === action.threadId ? { ...state, preserveFolderFor: undefined } : state, action.botId, action.threadId);
    case "renameTask":
      return updateBot(state, action.botId, (bot) => ({
        ...bot,
        tasks: (bot.tasks ?? []).map((task) =>
          task.threadId === action.threadId ? { ...task, title: action.title } : task,
        ),
      }));
    case "renameGroupTask":
      return patchGroupTask(state, action.groupId, action.threadId, { title: action.title, titleMode: "manual" });
    case "pinGroupTask":
      return patchGroupTask(state, action.groupId, action.threadId, { pinned: action.pinned ? true : undefined });
    case "pinGroupMessage": return pinGroupMessage(state, action);
    case "archiveGroupTask":
      return patchGroupTask(state, action.groupId, action.threadId, { archivedAt: action.archivedAt ?? undefined });
    case "setConversationTurnLimit":
      if (!action.dm) return patchGroupTask(state, action.groupId, action.threadId, { turnTimeoutMinutes: action.minutes ?? undefined });
      return { ...state, groups: state.groups.map((group) => group.id === action.groupId ? { ...group, turnTimeoutMinutes: action.minutes ?? undefined } : group) };
    case "taskSwitched": {
      const current = state.bots.find((bot) => bot.id === action.bot.id)?.tasks?.find((task) => task.threadId === action.bot.threadId);
      const installed = updateBot(bumpTranscriptGeneration(state, action.bot.threadId), action.bot.id, (bot) => switchedBot(bot, action.bot));
      let switched = replaySwitchEvents(installed, action.bot, state.backgroundThreadEvents[action.bot.threadId] ?? [], reducer);
      const { [action.bot.threadId]: _settled, ...backgroundThreadEvents } = switched.backgroundThreadEvents;
      switched = { ...switched, backgroundThreadEvents };
      const opened = switched.bots.find((bot) => bot.id === action.bot.id);
      if (opened && opened.id === switched.selectedId) {
        switched = { ...switched, unreadDivider: openedUnreadDivider(switched, opened.threadId, threadOpensUnread(opened), visibleMessages(opened), threadReadCursor(opened), opened.hasMore) };
      }
      switched = updateBot(switched, action.bot.id, (bot) => reconcileSwitchRead(bot, action.taskAtStart, current, bot.id === switched.selectedId && switched.activeView === "chat"));
      return reconcileModelVariantSessions(reconcileSnapshotQueues(switched, [action.bot]));
    }
    case "newBot":
      return action.preserveSelection ? state : { ...state, settingsOpen: false, appSettingsOpen: false, pluginsOpen: false, shortcutsOpen: false };
    case "duplicateBot":
    case "createProject":
    case "updateProject":
    case "deleteProject":
    case "reorderProjects":
    case "interrupt":
    case "createGroup":
    case "deleteGroup":
    case "interruptGroup":
    case "setGroupHold":
    case "steerGroupQueued":
    case "createRoutine":
    case "updateRoutine":
    case "deleteRoutine":
    case "runRoutine":
    case "cancelRoutineRun":
    case "markRoutineRunSeen":
    case "markAllRoutineRunsSeen":
    case "refreshTaskPermissions":
    case "followBotModel":
    case "loadDataSheet": case "makeNewChat": case "prepareNewChat": case "retryNewChat": case "newChatPending":
      return state;
    case "dataSheet":
      return {
        ...state,
        dataSheets: { ...state.dataSheets, [action.sheet.botId]: action.sheet },
        ...(action.tables ? { dataTables: { ...state.dataTables, [action.sheet.botId]: action.tables } } : {}),
      };
    case "dataView":
      return { ...state, dataView: action.view };
    case "sendGroup": {
      if (!action.sendId) return state;
      const withPanel = addForkOptimistic(state, action);
      const group = withPanel.groups.find((candidate) => candidate.id === action.groupId);
      if (!group) return withPanel;
      const threadId: string = action.threadId ?? group.threadId;
      if (threadId === group.threadId && group.messages.some((message) => message.sendId === action.sendId)) return withPanel;
      const message = optimisticUserMessage(
        action.text,
        action.sendId,
        action.replyToId,
        null,
        action.mode ?? "chat",
      );
      message.optimisticThreadOrderAt = group.tasks?.find((task) => task.threadId === threadId)?.lastThreadOrderAt;
      const stamped = bumpThreadUpdatedAt(withPanel, threadId, message.at, threadId === group.threadId);
      if (threadId !== group.threadId) return stamped;
      return {
        ...stamped,
        groups: stamped.groups.map((candidate) => candidate.id === group.id
          ? { ...candidate, messages: [...candidate.messages, message] }
          : candidate),
      };
    }
  }
}

export function dataTablesFromResponse(body: unknown): DataTable[] {
  const tables = body && typeof body === "object" && "tables" in body ? (body as { tables: unknown }).tables : undefined;
  return Array.isArray(tables) ? (tables as DataTable[]).filter((table) => table && typeof table.name === "string") : [];
}

export function dataSheetFromResponse(body: unknown, botId: string): DataSheet {
  const candidate = body && typeof body === "object" && "sheet" in body ? (body as { sheet: unknown }).sheet : body;
  if (candidate && typeof candidate === "object" && Array.isArray((candidate as DataSheet).cards)) {
    const sheet = candidate as DataSheet;
    return { ...sheet, botId: sheet.botId || botId, sources: Array.isArray(sheet.sources) ? sheet.sources : [] };
  }
  return { version: 1, botId, cards: [], sources: [], updatedAt: new Date(0).toISOString() };
}

export const initialState: AppState = {
  modelVariantSessions: {},
  backgroundThreadEvents: {},
  loadingOlder: {},
  transcriptGeneration: {},
  bots: [],
  groups: [],
  sections: [], departmentMeta: EMPTY_DEPARTMENT_META,
  instances: [],
  instancesLoaded: false,
  config: null,
  liveCall: null,
  liveCallVersion: 0,
  liveCallLookupSeq: 0,
  selectedId: "",
  activeView: "chat",
  routines: [],
  routineRuns: [], routineRunsSince: null,
  routinesLoadState: "loading",
  routinesFocus: { nonce: 0 },
  filesSuggest: null,
  webhooks: [],
  webhookAttempts: [],
  webhookIngress: null,
  settingsOpen: false,
  pluginsOpen: false,
  pluginsSurface: "apps",
  botCreationPending: false,
  computerOpen: false,
  inspectorOpen: false,
  forkPanel: null,
  activityOpen: false,
  notificationsOpen: false,
  notificationsPinned: false,
  notifications: [],
  appSettingsOpen: false,
  appSettingsSection: "overview", appSettingsAnchor: null,
  appSettingsCloudLink: 0,
  appSettingsPhonePairing: 0,
  shortcutsOpen: false,
  cloudAdd: null,
  cloudHowTo: false,
  welcomeOpen: false,
  tourOpen: false,
  botSettingsSection: "overview",
  botSettingsExpandAccordion: false,
  botSettingsSectionStored: false,
  botSettingsExpandRemembered: false,
  computerStarts: {},
  deletingBots: {},
  computerControl: {},
  dataSheets: {},
  dataTables: {},
  dataResultFocus: null,
  signInFocus: null,
  dataView: null,
  focusMessage: null,
  unreadDivider: null,
  connected: false,
  error: null,
  notice: null,
  revealThread: null, revealNonce: 0,
  mascotMotion: null,
  pendingQueued: {},
  consumedQueueIds: {},
};

export { api, ApiError, liveCallFromFrame, nextLiveCallLookup };

/** Messages per snapshot thread and per scrollback page: the server's own page maximum. */
export const SWITCH_MESSAGE_COUNT = 80;

type TrustedApprovalBridge = {
  setMode(
    botId: string,
    mode: ApprovalMode,
    options?: { acknowledgeLocalAuto?: boolean; threadId?: string; threadOnly?: boolean; allThreads?: boolean; refreshPermissions?: boolean },
  ): Promise<BotAnnouncement>;
};

export function desktopApprovalBridge(botId?: string): TrustedApprovalBridge | undefined {
  if (typeof window === "undefined" || !window.ogb?.approvals || (botId !== undefined && isPlaceId(botId))) return undefined;
  return desktopCapabilitiesNow().host.packaged ? window.ogb.approvals : undefined;
}

export async function persistTaskApproval(
  botId: string, threadId: string, patch: TaskUpdatePatch,
  bridge: TrustedApprovalBridge | undefined,
  request: (path: string, init?: RequestInit) => Promise<{ bot: BotAnnouncement }> = api,
): Promise<BotAnnouncement> {
  const { approvalMode, autoApprove, acknowledgeLocalAuto, ...ordinary } = patch;
  const mode = approvalMode ?? (autoApprove === undefined ? undefined : autoApprove ? "auto" : "ask");
  if (mode === "custom" && !bridge) throw new Error(t("approvalMode.needsDesktopApp"));
  if (mode && bridge) {
    if (Object.keys(ordinary).length) await request(`/api/bots/${botId}/tasks/${threadId}`, { method: "PATCH", body: JSON.stringify(ordinary) });
    return bridge.setMode(botId, mode, { threadId, threadOnly: true, acknowledgeLocalAuto: acknowledgeLocalAuto === true });
  }
  const result = await request(`/api/bots/${botId}/tasks/${threadId}`, { method: "PATCH", body: JSON.stringify({ ...ordinary, approvalMode, autoApprove, acknowledgeLocalAuto }) });
  return result.bot;
}

/** Custom authority never goes over the bot-accessible HTTP API; entering grants it after ordinary fields, leaving revokes it first. */
export async function persistBotUpdate(
  botId: string,
  patch: BotUpdatePatch,
  signal: AbortSignal,
  request: (path: string, init?: RequestInit) => Promise<{ bot: BotAnnouncement }> = api,
  trustedApprovals: TrustedApprovalBridge | undefined = desktopApprovalBridge(),
  currentBot?: BotAnnouncement,
  leaving = false,
): Promise<BotAnnouncement> {
  const {
    approvalMode,
    applyToAllThreads,
    ...ordinaryPatch
  } = patch;
  const leavesCustom = approvalMode !== undefined && approvalMode !== "custom" &&
    (approvalModeFor(currentBot ?? {}) === "custom" ||
      (applyToAllThreads === true && threadApprovalModes(currentBot ?? {}).includes("custom")));
  const viaBridge = approvalMode === "custom" || leavesCustom ||
    (approvalMode === "full" && trustedApprovals !== undefined);

  if (!viaBridge) {
    const body = JSON.stringify(
      approvalMode === undefined ? ordinaryPatch : {
        ...ordinaryPatch,
        approvalMode,
        ...(applyToAllThreads ? { applyToAllThreads: true } : {}),
      },
    );
    const result = await request(`/api/bots/${botId}`, { method: "PATCH", body, signal, keepalive: leaving && keepaliveFits(body) });
    return result.bot;
  }

  if (!trustedApprovals || approvalMode === undefined) {
    throw new Error(t("approvalMode.levelNeedsDesktopApp"));
  }

  const trustedOptions = {
    acknowledgeLocalAuto: ordinaryPatch.acknowledgeLocalAuto === true,
    ...(applyToAllThreads ? { allThreads: true } : {}),
  };

  const rejectCancelledTrustedGrant = async () => {
    if (!signal.aborted) return;
    // IPC cannot cancel a grant already at the embedded server: revoke an aborted Full/Custom grant before reporting cancellation.
    if (approvalMode === "full" || approvalMode === "custom") {
      try {
        await trustedApprovals.setMode(botId, "ask", { acknowledgeLocalAuto: false, ...(applyToAllThreads ? { allThreads: true } : {}) });
      } catch (error) {
        throw new Error(t("approvalMode.revokeFailed", {
          mode: t(approvalMode === "full" ? "approvalMode.full.label" : "approvalMode.custom.name"),
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    }
    throw new DOMException("The bot update was cancelled", "AbortError");
  };

  if (leavesCustom) {
    const modeBot = await trustedApprovals.setMode(botId, approvalMode, trustedOptions);
    await rejectCancelledTrustedGrant();
    if (Object.keys(ordinaryPatch).length === 0) return modeBot;
    const result = await request(`/api/bots/${botId}`, {
      method: "PATCH",
      body: JSON.stringify(ordinaryPatch),
      signal,
    });
    return result.bot;
  }

  if (Object.keys(ordinaryPatch).length > 0) {
    await request(`/api/bots/${botId}`, {
      method: "PATCH",
      body: JSON.stringify(ordinaryPatch),
      signal,
    });
  }
  if (signal.aborted) throw new DOMException("The bot update was cancelled", "AbortError");
  const modeBot = await trustedApprovals.setMode(botId, approvalMode, trustedOptions);
  await rejectCancelledTrustedGrant();
  return modeBot;
}

/** Non-optimistic: local state changes only after the server removed the bot and any computer only it owned. */
const pendingBotDeletions = new Map<string, Promise<void>>();

export async function requestConfirmedBotDeletion<Answer>(
  botId: string,
  requestDelete: (botId: string) => Promise<Answer>,
  onConfirmed: (botId: string, answer: Answer) => void,
): Promise<void> {
  const existing = pendingBotDeletions.get(botId);
  if (existing) return existing;
  const deletion = (async () => {
    onConfirmed(botId, await requestDelete(botId));
  })();
  pendingBotDeletions.set(botId, deletion);
  try {
    await deletion;
  } finally {
    if (pendingBotDeletions.get(botId) === deletion) pendingBotDeletions.delete(botId);
  }
}

export { loadSnapshotBoundary, type PeripheralSnapshotLoad } from "./chat-snapshot";

export function runtimeFrameAction(event: RuntimeEvent): Action | null {
  noteRuntimeTurn(event);
  return event.type === "turn.started" || event.type === "session.model-variants" || event.type === "turn.completed"
    ? { type: "modelVariantRuntime", event }
    : null;
}

export { StoreContext } from "./store-context";

function restoreBotSettingsSection(state: AppState): AppState {
  const section = readLastBotSection();
  return section ? { ...state, botSettingsSection: section, botSettingsSectionStored: true } : state;
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const taskWrites = useRef(new Map<string, { botId: string; updatesDefault: boolean; promise: Promise<BotAnnouncement>; execution: Promise<unknown>; patch: TaskUpdatePatch }>()).current;
  const withTaskWrites = (bot: BotAnnouncement): BotAnnouncement => ({
    ...bot,
    tasks: bot.tasks?.map((task) => ({ ...task, ...taskPatchFields(taskWrites.get(task.threadId)?.patch ?? {}) })),
  });
  const [store] = useState(() => createAppStore<AppState, Action, ServerFrame>(keepNewer(reducer, (bot) => withUnsaved(bot)), withRememberedTrayPin(restoreBotSettingsSection(initialState))));
  const rawDispatch = store.dispatch, state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const stateRef = useRef(state), selectionRevision = useRef(0);
  stateRef.current = state;
  const showThreads = useShowThreads();
  const showThreadsRef = useRef(showThreads);
  showThreadsRef.current = showThreads;
  const clearChatError = useCallback(() => {
    rawDispatch({ type: "error", message: null });
  }, []);
  useChatErrorClear(state.error, clearChatError); useAwaitedChat(state, store.getState, rawDispatch);
  useEffect(() => {
    if (state.selectedId) rememberConversation(state.selectedId);
  }, [state.selectedId]);
  useEffect(() => {
    if (state.settingsOpen && state.botSettingsExpandAccordion) rememberBotSection(state.botSettingsSection);
  }, [state.settingsOpen, state.botSettingsExpandAccordion, state.botSettingsSection]);
  const botPatchQueue = useMemo(
    () =>
      createBotPatchQueue({
        send: (botId, patch, signal, currentBot, leaving) =>
          persistBotUpdate(botId, patch, signal, saveSettings, desktopApprovalBridge(botId), currentBot, leaving),
        reconcile: (botId, signal) => readOneBot(botId, MESSAGE_PAGE_SIZE, signal),
        onAuthoritative: (bot, optimisticOverlay) => {
          rawDispatch({ type: "botPatched", bot: withTaskWrites({ ...bot, ...optimisticOverlay }) });
        },
        onError: (error) => {
          rawDispatch({ type: "error", message: error.message });
        },
      }),
    [],
  );
  /** What the server said, with what this page is still saving on top. */ const withUnsaved = (bot: BotAnnouncement) => withTaskWrites({ ...bot, ...botPatchQueue.overlayFor(bot.id) });

  useEffect(() => {
    // StrictMode runs this cleanup once against the same memoized queue; revive undoes it.
    botPatchQueue.revive();
    const stopFlushing = flushWhenLeaving(botPatchQueue, window);
    return () => { stopFlushing(); botPatchQueue.dispose(); };
  }, [botPatchQueue]);

  const dispatch = useMemo(() => {
    const navigation = new Map<string, number>();
    const roomAnswer = roomAnswers(store, (groupId, threadId) => {
      api(`/api/groups/${groupId}/read`, { method: "POST", body: JSON.stringify({ threadId }) }).catch(() => {});
    });
    const olderPagesInFlight = new Set<string>();
    const newTaskOnce = createNewTaskOnce(), runNewChat = createNewChat({ state: () => store.getState(), rawDispatch, dispatch: (action) => wrapped(action), showError: (error) => showError(error),
      settled: (botId, threadId) => waitForExecutionSettings(stateRef.current.bots.filter((bot) => bot.id === botId), threadId), navigated: (botId) => navigation.set(botId, (navigation.get(botId) ?? 0) + 1), create: (botId, projectId, sendId, replacementModelSelection) => botPatchQueue.flush(botId).then(() => api<{ bot: Bot; task?: { threadId: string }; replacementApplied?: true }>(`/api/bots/${botId}/tasks`, { method: "POST", timeoutMs: 30_000, body: JSON.stringify({ projectId, sendId, requireSavedModel: true, replacementModelSelection }) })), prepare: (botId, projectId, sendId) => botPatchQueue.flush(botId).then(() => api<{ prepared?: string | null }>(`/api/bots/${botId}/tasks`, { method: "POST", timeoutMs: 30_000, body: JSON.stringify({ projectId, sendId, select: false, prepare: true, requireSavedModel: true }) })), discard: (botId, threadId) => api(`/api/bots/${botId}/prepared-tasks/${threadId}`, { method: "DELETE" }) });
    let creatingBot = false;
    let noticeTimer: ReturnType<typeof setTimeout> | undefined;
    const showError = (e: unknown) => { if (isBotLimitRefusal(e)) return; if (isNoAiRefusal(e)) wrapped({ type: "notice", notice: { kind: "note", botName: null, text: e.message } }); else rawDispatch({ type: "error", message: e instanceof Error ? e.message : String(e) }); };
    const showSavedState = (owner: SavedOwner) => (error: unknown) => {
      showError(error);
      readSavedState(owner, (saved) => rawDispatch(saved.type === "botPatched" ? { ...saved, bot: withUnsaved(saved.bot) } : saved));
    };
    const cardTarget = (action: { botId: string; messageId: string; threadId?: string; groupId?: string }) => {
      const host = action.groupId
        ? stateRef.current.groups.find((g) => g.id === action.groupId)
        : stateRef.current.bots.find((b) => b.id === action.botId);
      return { host, card: cardMessages(stateRef.current, action.botId, action.groupId, action.threadId)?.find((m) => m.id === action.messageId)?.card, inRoom: !!action.groupId };
    };
    const emitSplitCardPatch = (threadId: string | undefined, messageId: string, patch: Partial<OptionCardData>) => {
      if (!threadId) return;
      const existing = getSplitScreenMessages(threadId)?.find((m) => m.id === messageId);
      if (!existing?.card) return;
      emitSplitScreenMessage(threadId, { ...existing, card: { ...existing.card, ...patch } }, true);
    };
    const persistCard = (botId: string, messageId: string, patch: Partial<OptionCardData>, threadId?: string) => {
      serverFetch(`/api/bots/${botId}/cards/${messageId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...patch, threadId }),
      }).catch(() => {});
    };

    const waitForExecutionSettings = async (expectedBots: Bot[], threadId?: string) => {
      // Capture this send's task save before waiting on slower profile saves.
      const taskWrite = threadId ? taskWrites.get(threadId)?.execution : undefined;
      const defaultWrites = [...taskWrites.values()].filter((write) => write.updatesDefault && expectedBots.some((bot) => bot.id === write.botId));
      await Promise.all([taskWrite, mcpClicksSettled(expectedBots), ...defaultWrites.map((write) => write.execution), ...expectedBots.map(async (expected) => {
        const persisted = await botPatchQueue.flush(expected.id);
        if (!persisted) return;
        const expectedSelection = expected.modelSelection;
        if (
          approvalModeFor(persisted) !== approvalModeFor(expected) ||
          (persisted.memoryEnabled !== false) !== (expected.memoryEnabled !== false) ||
          persisted.modelSelection.instanceId !== expectedSelection.instanceId ||
          persisted.modelSelection.model !== expectedSelection.model ||
          persisted.modelSelection.effort !== expectedSelection.effort ||
          persisted.modelSelection.variant !== expectedSelection.variant
        ) {
          throw new Error(t("approvalMode.settingsNotSaved"));
        }
      })]);
      if (threadId) await taskWrites.get(threadId)?.execution;
    };

    const persistTaskPatch = (botId: string, threadId: string, patch: TaskUpdatePatch) => {
      const previous = taskWrites.get(threadId);
      const defaults = patch.updateBotDefault || patch.approvalMode !== undefined
        ? [...taskWrites.values()].filter((write) => write.botId === botId) : [];
      const promise = Promise.all([previous?.promise, ...defaults.map((write) => write.promise)].map((save) => save?.catch(() => {})))
        .then(() => saveOrChatAlone(patch, (sent) => {
          const askBridge = sent.resetApprovalToAsk && !isPlaceId(botId) ? askResetBridge() : undefined;
          return askBridge ? askBridge.setMode(botId, "ask", { threadId, modelSelection: sent.modelSelection, updateBotDefault: Boolean(sent.updateBotDefault) })
            : persistTaskApproval(botId, threadId, sent, desktopApprovalBridge(botId), saveSettings);
        }, wrapped));
      const execution = Promise.all([previous?.execution, promise]);
      void execution.catch(() => {});
      const pending = { botId, updatesDefault: Boolean(patch.updateBotDefault || previous?.updatesDefault), patch: { ...previous?.patch, ...patch }, promise, execution };
      taskWrites.set(threadId, pending);
      void pending.promise.then((bot) => {
        if (taskWrites.get(threadId) !== pending) return;
        taskWrites.delete(threadId);
        if (bot) rawDispatch({ type: "botPatched", bot: withTaskWrites(bot) });
      }).catch((error) => {
        showError(error);
        // Keep blocking sends while reconciliation fails (it is asked again) or a newer write owns this lane.
        if (taskWrites.get(threadId) === pending) {
          pending.patch = {};
          retryRequest(() => taskWrites.get(threadId) === pending, () => readOneBot(botId, MESSAGE_PAGE_SIZE).then((read) => {
            const bot = taskWrites.get(threadId) === pending ? read : null;
            if (bot) {
              rawDispatch({ type: "botPatched", bot: withTaskWrites(bot) });
              taskWrites.delete(threadId);
            }
          }));
        }
      });
    };

    /** Capture before the optimistic reducer runs, so approval/model writes cannot race a resuming response. */
    const executionBotsForThread = (threadId: string): Bot[] => {
      const snapshot = stateRef.current;
      const botIds = new Set<string>();
      for (const bot of snapshot.bots) {
        if (bot.threadId === threadId || bot.tasks?.some((task) => task.threadId === threadId)) {
          botIds.add(bot.id);
        }
      }
      for (const group of snapshot.groups) {
        if (group.threadId === threadId || group.tasks?.some((task) => task.threadId === threadId)) {
          for (const memberId of group.memberIds) botIds.add(memberId);
        }
      }
      return snapshot.bots.filter((bot) => botIds.has(bot.id));
    };

    const wrapped: React.Dispatch<Action> = (action) => {
      store.flushFrames();
      if (advancesSelection(action, store.getState())) selectionRevision.current++;
      // Pin before any await or optimistic state change.
      action = pinBotThreadAction(action, stateRef.current.bots); action = launchTagged(action); holdMarkedUnread(action, stateRef.current); const fed = feedThreadAction(action, stateRef.current); if (!fed) return; action = fed;
      if (runNewChat(action)) return;
      if (action.type === "taskSwitched") action = { ...action, bot: withTaskWrites(action.bot) as Bot };
      if (action.type === "botPatched") action = { ...action, bot: withTaskWrites(action.bot) };
      if (action.type === "openForkPanel" && !action.loadId) action = { ...action, loadId: randomUuid() };
      if ((action.type === "send" || action.type === "sendGroup" || action.type === "editMessage") && !action.sendId) action = { ...action, sendId: randomUuid() };
      const botBeforeUpdate =
        action.type === "updateBot" || action.type === "setModel"
          ? stateRef.current.bots.find((candidate) => candidate.id === action.botId)
          : undefined;
      const botBeforeSend = action.type === "send" ? store.getState().bots.find((candidate) => candidate.id === action.botId) : undefined;
      const leafBeforeEdit = action.type === "editMessage" ? store.getState().bots.find((candidate) => candidate.id === action.botId)?.activeLeafId ?? null : null;
      const executionBotsBeforeAction = (() => {
        if (action.type === "editMessage" || action.type === "answerCard") {
          const bot = store.getState().bots.find((candidate) => candidate.id === action.botId);
          return bot ? [bot] : [];
        }
        if (action.type === "decideRequest") {
          const bots = executionBotsForThread(action.threadId);
          if (!action.alwaysAllow || bots.some((bot) => bot.id === action.alwaysAllow?.botId)) {
            return bots;
          }
          const grantBot = store.getState().bots.find((bot) => bot.id === action.alwaysAllow?.botId);
          return grantBot ? [...bots, grantBot] : bots;
        }
        if (action.type === "sendGroup") {
          const memberIds = store.getState().groups.find((group) => group.id === action.groupId)?.memberIds ?? [];
          return store.getState().bots.filter((candidate) => memberIds.includes(candidate.id));
        }
        if (action.type === "runRoutine") {
          const routine = stateRef.current.routines.find((candidate) => candidate.id === action.routineId);
          if (!routine) return [];
          const ids = new Set([routine.botId]);
          if (routine.target !== "bot" && routine.groupId) {
            const group = stateRef.current.groups.find((candidate) => candidate.id === routine.groupId);
            for (const memberId of group?.memberIds ?? []) ids.add(memberId);
          }
          return stateRef.current.bots.filter((candidate) => ids.has(candidate.id));
        }
        return [];
      })();
      const quizBeforeSend = (() => {
        if (action.type !== "send") return undefined;
        return botBeforeSend ? openOnboardingCard(botBeforeSend) : undefined;
      })();
      const threadOf = (s: AppState) => { const bot = s.bots.find((b) => b.id === s.selectedId); return s.groups.find((g) => g.id === s.selectedId)?.threadId ?? bot?.switchingTo ?? bot?.threadId; }, panelThreadOf = (s: AppState) => s.forkPanel?.threadId, previousOpened = threadOf(store.getState()), previousPanelThread = panelThreadOf(store.getState());
      if (action.type === "notice" && action.notice?.threadId !== undefined && action.notice.threadId !== previousOpened && action.notice.threadId !== previousPanelThread) return;
      if (
        action.type !== "cancelQueued" &&
        action.type !== "cancelGroupQueued" &&
        action.type !== "deleteBot"
      ) rawDispatch(action);
      const cur = store.getState(), opened = threadOf(cur), panelThread = panelThreadOf(cur);
      if ((previousOpened !== opened || previousPanelThread !== panelThread) && cur.notice?.threadId && cur.notice.threadId !== opened && cur.notice.threadId !== panelThread) rawDispatch({ type: "notice", notice: null });
      switch (action.type) {
        case "loadOlderMessages": {
          loadOlderPage(action, store.getState(), olderPagesInFlight, rawDispatch, showError);
          break;
        }
        case "notice":
          if (noticeTimer !== undefined) clearTimeout(noticeTimer);
          noticeTimer = action.notice ? setTimeout((shown) => { if (store.getState().notice === shown) rawDispatch({ type: "notice", notice: null }); }, action.notice.kind === "note" ? 20_000 : 6000, action.notice) : undefined;
          break;
        case "createRoutine":
          api("/api/routines", { method: "POST", body: JSON.stringify(action.input) }).catch(showError);
          break;
        case "updateRoutine":
          api(`/api/routines/${action.routineId}`, { method: "PATCH", body: JSON.stringify(action.patch) })
            .then(({ routine }) => rawDispatch({ type: "routinePatched", routine }), showError);
          break;
        case "deleteRoutine":
          api(`/api/routines/${action.routineId}`, { method: "DELETE" }).catch(showError);
          break;
        case "runRoutine":
          void waitForExecutionSettings(executionBotsBeforeAction)
            .then(() => api(`/api/routines/${action.routineId}/run`, { method: "POST" }))
            .then(({ run }) => action.onStarted?.(run))
            .catch((error) => {
              if (action.onError) action.onError(error);
              else showError(error);
            })
            .finally(() => action.onSettled?.());
          break;
        case "cancelRoutineRun":
          api(`/api/routine-runs/${action.runId}/cancel`, { method: "POST" }).catch(showError);
          break;
        case "loadDataSheet":
          api(DATA_ROUTES.sheet(action.botId))
            .then((body) => rawDispatch({ type: "dataSheet", sheet: dataSheetFromResponse(body, action.botId), tables: dataTablesFromResponse(body) }))
            .catch((error) => (action.onError ?? showError)(error instanceof Error ? error.message : String(error)));
          break;
        case "markRoutineRunSeen":
          api(`/api/routine-runs/${action.runId}/seen`, { method: "POST" }).catch(showError);
          break;
        case "markAllRoutineRunsSeen":
          api("/api/routine-runs/seen-all", { method: "POST" }).catch(showError);
          break;
        case "cancelQueued":
          void api(`/api/bots/${action.botId}/queue/${action.queueId}`, { method: "DELETE", body: JSON.stringify({ threadId: action.threadId }) })
            .then(() => {
              rawDispatch(action);
              action.onCancelled?.();
            })
            .catch(showError);
          break;
        case "steerQueued":
          void api(`/api/bots/${action.botId}/queue/${action.queueId}/steer`, { method: "POST", body: JSON.stringify({ threadId: action.threadId }) })
            .then((body) => {
              applySteerQueuedReceipt({
                body, held: t("composer.queued.steerHeld"), dispatch: rawDispatch as never, notice: wrapped as never,
                missing: () => { showError(new Error(t("composer.error.sendMissing"))); action.onError?.(); },
              });
              action.onSettled?.();
            })
            .catch((error) => {
              showError(error);
              action.onError?.();
            });
          break;
        case "cancelGroupQueued":
          cancelGroupQueued(action, { dispatch: rawDispatch, notice: wrapped, showError });
          break;
        case "steerGroupQueued":
          steerGroupQueued(action, { dispatch: rawDispatch, notice: wrapped, showError });
          break;
        case "send": {
          if (quizBeforeSend) persistCard(action.botId, quizBeforeSend.id, { dismissed: true });
          const threadId =
            action.threadId ?? stateRef.current.bots.find((bot) => bot.id === action.botId)?.threadId;
          const sendId = action.sendId ?? randomUuid();
          const arrived = () => {
            const panel = stateRef.current.forkPanel;
            return sendArrived(panel?.kind === "bot" && panel.ownerId === action.botId && panel.threadId === threadId
              ? panel.messages : stateRef.current.bots.find((bot) => bot.id === action.botId && bot.threadId === threadId)?.messages, sendId);
          };
          void waitForExecutionSettings(botBeforeSend ? [botBeforeSend] : [], threadId)
            .then(() => sendReconciled(() => api(`/api/bots/${action.botId}/messages`, {
                method: "POST", timeoutMs: 30_000,
                body: JSON.stringify({ text: action.text, replyToId: action.replyToId, threadId, sendId, ...(action.dataContext ? { dataContext: action.dataContext } : {}), ...(action.pointed?.length ? { pointed: action.pointed } : {}), ...(action.openPage ? { openPage: action.openPage } : {}), ...(action.mode === "goal" ? { mode: "goal" } : {}), ...(action.followUp ? { followUp: action.followUp } : {}), ...(action.mentions?.length ? { mentions: action.mentions } : {}), ...(action.apps?.length ? { apps: action.apps } : {}) }),
              }), arrived))
            .then((sent) => {
              if (!("body" in sent)) return;
              applyDirectSendReceipt({
                body: sent.body, sendId, text: action.text, followUp: action.followUp, held: t("composer.queued.steerHeld"), arrived,
                dispatch: rawDispatch as never, notice: wrapped as never,
                missing: () => {
                  if (threadId) rawDispatch({ type: "optimisticMessageRemoved", threadId, sendId });
                  showError(new Error(t("composer.error.sendMissing")));
                  action.onError?.();
                },
              });
            })
            .catch((error) => {
              if (threadId) {
                rawDispatch({ type: "optimisticMessageRemoved", threadId, sendId });
              }
              showError(error);
              action.onError?.();
            });
          break;
        }
        case "editMessage": {
          const threadId =
            action.threadId ?? stateRef.current.bots.find((bot) => bot.id === action.botId)?.threadId;
          const sendId = action.sendId ?? randomUuid();
          void waitForExecutionSettings(executionBotsBeforeAction, threadId)
            .then(() => sendEdit(action, threadId, sendId, () => store.getState()))
            .then((body) => {
              if (body?.message && threadId) {
                rawDispatch({ type: "messageAdded", threadId, message: body.message });
              }
            })
            .catch((error) => {
              if (threadId) {
                rawDispatch({ type: "optimisticMessageRemoved", threadId, sendId, restoreLeafId: leafBeforeEdit });
              }
              showError(error);
            });
          break;
        }
        case "switchBranch":
          api(`/api/bots/${action.botId}/active-branch`, {
            method: "POST",
            body: JSON.stringify({ messageId: action.messageId, threadId: action.threadId }),
          }).catch(showError);
          break;
        case "decideRequest": {
          const respond = () =>
            api(`/api/threads/${action.threadId}/respond`, {
              method: "POST",
              body: JSON.stringify({
                requestId: action.requestId, notificationMessageId: action.notificationMessageId,
                behavior: action.behavior,
                message: action.message,
                reviewedSha256: action.reviewedSha256,
                ...skillDecisionFields(action),
                always: action.always,
                rememberCommand: action.rememberCommand, allowTurn: action.allowTurn,
              }),
            });
          void waitForExecutionSettings(executionBotsBeforeAction, action.threadId)
            .then(async () => {
              if (action.alwaysAllow) {
                const bot = stateRef.current.bots.find((candidate) => candidate.id === action.alwaysAllow?.botId);
                const owner = bot?.tasks?.some((task) => task.threadId === action.threadId);
                const next = [...new Set([...(bot ? currentTaskBot(bot, action.threadId).alwaysAllow ?? [] : []), action.alwaysAllow.key])];
                // Save the grant BEFORE releasing the bot: it may ask again within milliseconds. A grant that was not
                // saved leaves the request waiting (the catch below), never allowed as if it had been remembered.
                await api(owner ? `/api/bots/${action.alwaysAllow.botId}/always-allow` : `/api/bots/${action.alwaysAllow.botId}`, {
                  method: owner ? "POST" : "PATCH",
                  body: JSON.stringify(owner ? { threadId: action.threadId, allowKey: action.alwaysAllow.key } : { alwaysAllow: next }),
                });
              }
              const response = await respond();
              if (response?.settlementPending && typeof response.message === "string") {
                showError(new Error(response.message));
              }
            })
            .catch((error) => {
              // A failed settings flush or grant save stops the response so work never resumes under a stale approval level.
              showError(error);
              action.onError?.(error instanceof Error ? error.message : String(error));
            });
          break;
        }
        case "answerCard": {
          const { host, card, inRoom } = cardTarget(action);
          emitSplitCardPatch(action.threadId, action.messageId, {
            answered: action.answer,
            ...(card?.requestId ? { pendingAnswer: action.answer } : inRoom ? {} : { dismissed: true }),
          });
          void waitForExecutionSettings(executionBotsBeforeAction, action.threadId)
            .then(async () => {
              if (card?.requestId && host) {
                const response = skillAnswerResponse(card, action.answer);
                const answered = await api(`/api/threads/${action.threadId ?? host.threadId}/respond`, {
                  method: "POST",
                  body: JSON.stringify({
                    requestId: card.requestId,
                    ...response,
                    reviewedSha256: response.behavior === "allow" && card.skillRequest
                      ? reviewedSkillSha256(card.skillRequest)
                      : undefined,
                    ...skillDecisionFields(action),
                  }),
                });
                if (answered?.settlementPending && typeof answered.message === "string") showError(new Error(answered.message)); return answered;
              }
              if (inRoom) return;
              persistCard(action.botId, action.messageId, { answered: action.answer, dismissed: true }, action.threadId);
              return api(`/api/bots/${action.botId}/messages`, {
                method: "POST",
                body: JSON.stringify({ text: action.answer, threadId: action.threadId }),
              });
            })
            .catch((error) => {
              if (card?.requestId && host) {
                emitSplitCardPatch(action.threadId, action.messageId, { answered: undefined, pendingAnswer: undefined });
                rawDispatch({ type: "answerCardFailed", botId: action.botId, messageId: action.messageId, answer: action.answer, threadId: action.threadId, groupId: action.groupId });
              }
              showError(error);
            });
          break;
        }
        case "dismissCard": {
          const { host, card, inRoom } = cardTarget(action);
          emitSplitCardPatch(action.threadId, action.messageId, { dismissed: true });
          if (card?.requestId && host) {
            api(`/api/threads/${action.threadId ?? host.threadId}/respond`, {
              method: "POST",
              body: JSON.stringify({ requestId: card.requestId, ...dismissResponse(card) }),
            }).catch(() => {});
          } else if (!inRoom) {
            persistCard(action.botId, action.messageId, { dismissed: true }, action.threadId);
          }
          break;
        }
        case "newBot": { if (stoppedAtBotLimit(stateRef.current)) break;
          // A double click lands before React paints the pending state.
          if (creatingBot || stateRef.current.botCreationPending) break;
          creatingBot = true;
          rawDispatch({ type: "botCreationPending", on: true });
          void import("@/lib/new-bot")
            .then(({ makeNewBot }) => makeNewBot(action, stateRef.current.bots, wrapped, showThreadsRef.current))
            .catch(showError)
            .finally(() => {
              creatingBot = false;
              rawDispatch({ type: "botCreationPending", on: false });
            });
          break;
        }
        case "duplicateBot": { if (stoppedAtBotLimit(stateRef.current)) break;
          const source = stateRef.current.bots.find((b) => b.id === action.botId);
          if (!source) break;
          const duplicateProfile = duplicateBotProfile(source);
          // A copy of a restricted bot is restricted from its first moment.
          api("/api/bots", {
            method: "POST",
            body: JSON.stringify(restrictedCopyRequest(source)),
          })
            .then(({ bot, paused }) =>
              api(`/api/bots/${bot.id}`, {
                method: "PATCH",
                body: JSON.stringify(duplicateProfile),
              }).then(({ bot: patched }) => {
                rawDispatch({ type: "botAdded", bot: { ...bot, ...patched, messages: bot.messages } });
                if (paused) showCreatedPaused(bot.id);
              }),
            )
            .catch(showError);
          break;
        }
        case "deleteBot":
          rawDispatch({ type: "botDeletionPending", botId: action.botId, on: true });
          void requestConfirmedBotDeletion(
            action.botId,
            async (botId) => {
              // Flush first so an older debounced PATCH cannot land after a successful DELETE.
              await botPatchQueue.flush(botId);
              return api<{ notice?: string } | undefined>(`/api/bots/${botId}`, { method: "DELETE" });
            },
            (botId, answer) => {
              botPatchQueue.cancel(botId);
              rawDispatch({ type: "deleteBot", botId });
              if (answer?.notice) wrapped({ type: "notice", notice: { kind: "note", botName: null, text: answer.notice } });
            },
          )
            .catch(action.onError ?? showError)
            .finally(() => rawDispatch({ type: "botDeletionPending", botId: action.botId, on: false }));
          break;
        case "markUnread":
          api(`/api/bots/${action.botId}`, { method: "PATCH", body: JSON.stringify({ unread: true }) }).catch(() => {});
          break;
        case "openDataResult":
        case "select": {
          const id = action.type === "select" ? action.id : action.botId;
          const bot = stateRef.current.bots.find((b) => b.id === id);
          const group = stateRef.current.groups.find((g) => g.id === id);
          if (bot?.unread) {
            api(`/api/bots/${id}/read`, { method: "POST", body: JSON.stringify({ threadId: bot.threadId }) }).catch(() => {});
          } else if (!roomFeedShows(stateRef.current.config, group) && (group?.tasks?.find((task) => task.threadId === group.threadId)?.unread ?? group?.unread)) {
            api(`/api/groups/${id}/read`, { method: "POST" }).catch(() => {});
          }
          break;
        }
        case "createGroup":
          api(`/api/groups`, {
            method: "POST",
            body: JSON.stringify({ memberIds: action.memberIds, peopleOnly: action.peopleOnly, name: action.name, section: action.section, setup: action.setup }),
          })
            .then(({ group }) => {
              rawDispatch({ type: "groupPatched", group });
              rawDispatch({ type: "select", id: group.id });
            })
            .catch(showError);
          break;
        case "sendGroup": {
          const threadId =
            action.threadId ?? stateRef.current.groups.find((group) => group.id === action.groupId)?.threadId;
          const sendId = action.sendId ?? randomUuid();
          const arrived = () => {
            const panel = stateRef.current.forkPanel;
            return sendArrived(panel?.kind === "group" && panel.ownerId === action.groupId && panel.threadId === threadId
              ? panel.messages : stateRef.current.groups.find((group) => group.id === action.groupId && group.threadId === threadId)?.messages, sendId);
          };
          void waitForExecutionSettings(executionBotsBeforeAction)
            .then(() => sendReconciled(() => api(`/api/groups/${action.groupId}/messages`, {
              method: "POST", timeoutMs: 30_000,
              body: JSON.stringify({
                text: action.text,
                replyToId: action.replyToId,
                threadId,
                sendId,
                mode: action.mode ?? "chat", ...(action.mentions?.length ? { mentions: action.mentions } : {}), ...(action.pointed?.length ? { pointed: action.pointed } : {}), ...(action.meetingId ? { meetingId: action.meetingId } : {}), ...(action.cutOff ? { cutOff: action.cutOff } : {}),
              }),
            }), arrived))
            .then((sent) => {
              if (!("body" in sent)) return;
              const body = sent.body;
              if (body?.message && typeof body.threadId === "string") {
                rawDispatch({ type: "messageAdded", threadId: body.threadId, message: body.message });
                rawDispatch({ type: "forkPanelMessage", threadId: body.threadId, message: body.message });
              }
              if (
                body?.queued &&
                typeof body.threadId === "string" &&
                typeof body.queueId === "string"
              ) {
                rawDispatch({
                  type: "optimisticMessageRemoved",
                  threadId: body.threadId,
                  sendId,
                });
                rawDispatch({
                  type: "pendingQueued",
                  threadId: body.threadId,
                  queueId: body.queueId,
                  text: action.text,
                });
                // "Sending while a bot works" applies in rooms too: the server decides whether this line is the
                // queue head and can join the running turn; a steer that cannot be delivered stays queued and says why.
                if (action.followUp === "steer") {
                  wrapped({ type: "steerGroupQueued", groupId: action.groupId, threadId: body.threadId, queueId: body.queueId });
                }
              }
            })
            .catch((error) => {
              if (threadId) {
                rawDispatch({ type: "optimisticMessageRemoved", threadId, sendId });
              }
              showError(error);
              action.onError?.();
            });
          break;
        }
        case "patchGroup":
          api(`/api/groups/${action.groupId}`, {
            method: "PATCH",
            body: JSON.stringify(action.patch),
          }).catch(showSavedState({ groupId: action.groupId }));
          break;
        case "deleteGroup":
          api(`/api/groups/${action.groupId}`, { method: "DELETE" }).then(() => rawDispatch({ type: "groupDeleted", groupId: action.groupId }), action.onError ?? showError);
          break;
        case "setModel":
          if (action.threadId) {
            persistTaskPatch(action.botId, action.threadId, {
              modelSelection: action.selection,
              ...(action.updateBotDefault ? { updateBotDefault: true, orChatAlone: action.orChatAlone } : {}),
              ...(action.resetApprovalToAsk ? { resetApprovalToAsk: true } : {}),
            });
            break;
          }
          if (botBeforeUpdate) {
            botPatchQueue.enqueue(
              action.botId,
              { modelSelection: action.selection, threadId: botBeforeUpdate.switchingTo ?? botBeforeUpdate.threadId },
              botBeforeUpdate,
            );
          }
          break;
        case "updateTask":
          persistTaskPatch(action.botId, action.threadId, action.patch);
          break;
        case "refreshTaskPermissions": {
          const bot = stateRef.current.bots.find((candidate) => candidate.id === action.botId);
          const task = bot?.tasks?.find((candidate) => candidate.threadId === action.threadId);
          if (!bot || !task) {
            showError(new Error(t("task.threadGone")));
            break;
          }
          const mode = approvalModeFor(bot);
          const current = approvalModeFor(currentTaskBot(bot, action.threadId));
          const acknowledgeLocalAuto = action.acknowledgeLocalAuto === true;
          const bridge = desktopApprovalBridge(action.botId);
          const viaBridge = mode === "custom" || current === "custom" || (mode === "full" && bridge !== undefined);
          const refreshed = viaBridge
            ? bridge
              ? bridge.setMode(action.botId, mode, {
                threadId: action.threadId, threadOnly: true, refreshPermissions: true, acknowledgeLocalAuto,
              })
              : Promise.reject(new Error(t("approvalMode.needsDesktopApp")))
            : api<{ bot: BotAnnouncement }>(`/api/bots/${action.botId}/tasks/${action.threadId}`, {
              method: "PATCH",
              body: JSON.stringify({ refreshPermissions: true, ...(acknowledgeLocalAuto ? { acknowledgeLocalAuto: true } : {}) }),
            }).then((result) => result.bot);
          void refreshed.then((updated) => {
            if (updated) rawDispatch({ type: "botPatched", bot: withTaskWrites(updated) });
          }).catch(showError);
          break;
        }
        case "followBotModel":
          void api<{ bot: BotAnnouncement; busy?: number }>(`/api/bots/${action.botId}/threads/follow-model`, { method: "POST", body: "{}" })
            .then(({ bot, busy }) => { rawDispatch({ type: "botPatched", bot: withTaskWrites(bot) }); action.onSettled?.({ busy: busy ?? 0 }); })
            .catch(showError);
          break;
        case "createProject":
          api(`/api/bots/${action.botId}/projects`, { method: "POST", body: JSON.stringify({ name: action.name, emoji: action.emoji }) })
            .then(({ bot, project }) => {
              dispatch({ type: "botPatched", bot });
              action.onCreated?.(project);
            }).catch((error) => { showError(error); action.onError?.(error instanceof Error ? error.message : String(error)); });
          break;
        case "updateProject":
          api(`/api/bots/${action.botId}/projects/${action.projectId}`, { method: "PATCH", body: JSON.stringify(action.patch) })
            .then(({ bot }) => { dispatch({ type: "botPatched", bot }); action.onSaved?.(); })
            .catch((error) => { showError(error); action.onError?.(error instanceof Error ? error.message : String(error)); });
          break;
        case "deleteProject":
          api(`/api/bots/${action.botId}/projects/${action.projectId}`, { method: "DELETE" })
            .then(({ bot }) => { dispatch({ type: "botPatched", bot }); action.onDeleted?.(); })
            .catch((error) => { showError(error); action.onError?.(error instanceof Error ? error.message : String(error)); });
          break;
        case "reorderProjects":
          api(`/api/bots/${action.botId}/projects/order`, { method: "PATCH", body: JSON.stringify({ projectIds: action.projectIds }) })
            .then(({ bot }) => { dispatch({ type: "botPatched", bot }); action.onSaved?.(); })
            .catch((error) => { showError(error); action.onError?.(error instanceof Error ? error.message : String(error)); });
          break;
        case "interrupt":
          sendStop(api, action, showError);
          break;
        case "newTask":
        case "switchTask": {
          const settle: ((failure: string | null) => void) | null = action.type === "newTask" ? newTaskOnce(action, () => dispatch(action)) : () => {};
          if (!settle) break;
          const revision = (navigation.get(action.botId) ?? 0) + 1;
          navigation.set(action.botId, revision);
          const selectedAtStart = selectionRevision.current;
          const taskAtStart = action.type === "switchTask" ? cur.bots.find((bot) => bot.id === action.botId)?.tasks?.find((task) => task.threadId === action.threadId) : undefined;
          const ready = action.type === "newTask" ? botPatchQueue.flush(action.botId) : Promise.resolve();
          void ready.then(() => api<{ bot: Bot }>(action.type === "newTask"
            ? `/api/bots/${action.botId}/tasks`
            : `/api/bots/${action.botId}/tasks/${action.threadId}${action.whole ? (action.auto ? "?seen=0" : "") : `?messages=${SWITCH_MESSAGE_COUNT}${action.auto ? "&seen=0" : ""}`}`, { method: "POST", body: JSON.stringify(action.type === "newTask" ? { projectId: action.projectId, cwd: action.cwd } : {}) }))
            .then((r) => {
              if (action.type === "newTask") { settle(null); action.onCreated?.(); }
              if (navigation.get(action.botId) !== revision) return;
              if (!r?.bot) { if (action.type === "switchTask") rawDispatch({ type: "switchTaskFailed", botId: action.botId, threadId: action.threadId }); return; }
              const selectsAfterCreation = action.type === "newTask" && action.cwd !== undefined;
              if (selectsAfterCreation && selectionRevision.current !== selectedAtStart) return;
              dispatch({ type: "taskSwitched", bot: r.bot, taskAtStart });
              if (selectsAfterCreation) rawDispatch({ type: "select", id: action.botId });
              else if (action.type === "switchTask" && action.focusWait && selectionRevision.current === selectedAtStart)
                focusSwitchedWait(rawDispatch, store.getState(), action.botId, action.threadId, action.whole ? undefined : dispatch);
            })
            .catch((error) => {
              if (action.type === "switchTask" && navigation.get(action.botId) === revision) {
                rawDispatch({ type: "switchTaskFailed", botId: action.botId, threadId: action.threadId });
              }
              const message = error instanceof Error ? error.message : String(error);
              settle(message);
              if (action.type === "newTask" && action.onError) action.onError(message);
              else if (action.type === "switchTask" && error instanceof ApiError && error.status === 404) rawDispatch({ type: "notice", notice: { kind: "thread-gone", botName: taskAtStart ? null : cur.bots.find((bot) => bot.id === action.botId && leavesRunsOut(bot))?.name ?? null } }); else showError(error);
            });
          break;
        }
        case "forkMessage": case "openForkPanel": {
          runForkEffect(action, dispatch, rawDispatch, showError);
          break;
        }
        case "renameTask":
          api(`/api/bots/${action.botId}/tasks/${action.threadId}`, {
            method: "PATCH",
            body: JSON.stringify({ title: action.title }),
          }).catch(showSavedState({ botId: action.botId }));
          break;
        case "regenerateTaskTitle":
          api(`/api/bots/${action.botId}/tasks/${action.threadId}/title`, { method: "POST" })
            .then(() => action.onSettled?.(true))
            .catch((error) => { showError(error); action.onSettled?.(false); });
          break;
        case "deleteTask":
          api<{ bot?: BotAnnouncement }>(`/api/bots/${action.botId}/tasks/${action.threadId}`, { method: "DELETE" })
            .then((r) => r?.bot && dispatch({ type: "botPatched", bot: r.bot }))
            .catch(showError);
          break;
        case "newGroupTask":
          api<{ group?: Partial<Group> & { id: string } }>(`/api/groups/${action.groupId}/tasks`, { method: "POST", body: "{}" })
            .then(roomAnswer(action.groupId, true))
            .catch(showError);
          break;
        case "switchGroupTask": {
          const selectedAtStart = selectionRevision.current;
          const { selectOnSuccess, threadId, onError } = action;
          api<{ group?: Partial<Group> & { id: string } }>(`/api/groups/${action.groupId}/tasks/${action.threadId}?messages=${SWITCH_MESSAGE_COUNT}`, { method: "POST" })
            .then(roomAnswer(action.groupId, true, () => selectOnSuccess && selectedAtStart === selectionRevision.current ? threadId : undefined))
            .catch((error) => { onError?.(); return error instanceof ApiError && error.status === 404 ? rawDispatch({ type: "notice", notice: { kind: "thread-gone", botName: null } }) : showError(error); });
          break;
        }
        case "renameGroupTask":
        case "pinGroupTask":
        case "archiveGroupTask":
        case "setConversationTurnLimit": {
          const body = action.type === "renameGroupTask" ? { title: action.title }
            : action.type === "pinGroupTask" ? { pinned: action.pinned }
            : action.type === "archiveGroupTask" ? { archivedAt: action.archivedAt } : { turnTimeoutMinutes: action.minutes };
          const path = action.type === "setConversationTurnLimit" && action.dm ? `/api/groups/${action.groupId}` : `/api/groups/${action.groupId}/tasks/${action.threadId}`;
          api(path, { method: "PATCH", body: JSON.stringify(body) }).catch(showSavedState({ groupId: action.groupId }));
          break;
        }
        case "pinGroupMessage": api(pinGroupMessagePath(stateRef.current.groups, action), { method: "PATCH", body: JSON.stringify({ pinnedMessageId: action.messageId }) }).catch(showSavedState({ groupId: action.groupId })); break;
        case "deleteGroupTask":
          api<{ group?: Partial<Group> & { id: string } }>(`/api/groups/${action.groupId}/tasks/${action.threadId}`, { method: "DELETE" })
            .then(roomAnswer(action.groupId, false))
            .catch(showError);
          break;
        case "setGroupHold":
          api<{ group?: Partial<Group> & { id: string } }>(`/api/groups/${action.groupId}/holds`, {
            method: "POST",
            body: JSON.stringify({ botId: action.botId, held: action.held }),
          })
            .then(roomAnswer(action.groupId, false))
            .catch(showError);
          break;
        case "interruptGroup":
          api(`/api/groups/${action.groupId}/interrupt`, {
            method: "POST",
            body: action.threadId ? JSON.stringify({ threadId: action.threadId }) : undefined,
          }).catch((error) => {
            showError(error);
            action.onError?.();
          });
          break;
        case "updateBot": {
          if (botBeforeUpdate) {
            botPatchQueue.enqueue(action.botId, action.patch, botBeforeUpdate);
          }
          break;
        }
        default:
          break;
      }
    };
    return wrapped;
  }, [botPatchQueue]);
  useEffect(() => followHeldTails(store, dispatch), [store, dispatch]);

  const launched = useRef(false);
  useEffect(() => {
    if (!state.hydrated || !state.config || launched.current) return;
    launched.current = true;
    const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
    if (bot && state.activeView === "chat" && !state.skillsFinder && botOpensTo(bot, showThreads) !== bot.threadId) launchNavigation(() => openBot(dispatch, bot, showThreads));
  }, [state.hydrated, state.config, state.bots, state.selectedId, state.activeView, showThreads, dispatch]);

  useEffect(() => {
    let alive = true;
    type PeripheralKey = "instances" | "config" | "routines" | "webhooks" | "notifications";
    type PeripheralPart = {
      key: PeripheralKey;
      request: () => Promise<(updates: readonly Action[]) => void>;
    };
    type PeripheralRefresh = {
      attempt: number;
      generation: number;
      timer: ReturnType<typeof setTimeout> | null;
      version: number;
      updates: Action[] | null;
    };
    const peripheralRefresh = new Map<PeripheralKey, PeripheralRefresh>();
    const refreshState = (key: PeripheralKey) => {
      let current = peripheralRefresh.get(key);
      if (!current) {
        current = { attempt: 0, generation: 0, timer: null, version: 0, updates: null };
        peripheralRefresh.set(key, current);
      }
      return current;
    };
    const applyPeripheralSnapshot = (snapshot: Action, updates: readonly Action[]) =>
      rawDispatch(updates.length ? { type: "peripheralSnapshot", snapshot, updates } : snapshot);
    const peripheralParts: PeripheralPart[] = [
      {
        key: "instances",
        request: async () => {
          const answer = await unlessRefused<{ instances: InstanceInfo[]; claudeSignIn?: unknown } | null>("/api/instances", async () => snapshotArrays<{ instances: InstanceInfo[] }>(await api("/api/instances"), "instances"), null);
          return () => {
            const { instances, instancesLoaded, claudeSignIn } = store.getState(), way = claudeSignInWay(answer?.claudeSignIn);
            if (answer && (!instancesLoaded || claudeSignIn !== way || !sameJson(instances, answer.instances))) rawDispatch({ type: "instances", instances: answer.instances, claudeSignIn: way });
          };
        },
      },
      {
        key: "config",
        request: async () => {
          const config = await api("/api/config");
          return () => rawDispatch({ type: "configStatus", config });
        },
      },
      {
        key: "routines",
        request: async () => {
          const since = Date.now() - ROUTINE_RUNS_WINDOW_MS, answer = await api(`/api/routines?since=${since}`), { routines, runs } = snapshotArrays(answer, "routines", "runs");
          return updates => applyPeripheralSnapshot({ type: "routinesHydrated", routines, runs, since, runLimits: answer.runLimits }, updates);
        },
      },
      {
        key: "notifications",
        request: async () => {
          const { notifications } = await api("/api/notifications");
          return updates => applyPeripheralSnapshot({ type: "notificationsHydrated", notifications: Array.isArray(notifications) ? notifications : [] }, updates);
        },
      },
      ...(window.ogb?.remoteClient?.active ? [] : [{
        key: "webhooks",
        request: async () => {
          const { webhooks, attempts, ingress } = snapshotArrays(await api("/api/webhooks"), "webhooks");
          return updates => applyPeripheralSnapshot({ type: "webhooksHydrated", webhooks, attempts: attempts ?? [], ingress }, updates);
        },
      } satisfies PeripheralPart]),
    ];
    const partByKey = new Map(peripheralParts.map((part) => [part.key, part]));
    const schedulePeripheralRetry = (part: PeripheralPart, error?: Error) => {
      if (!alive) return;
      const refresh = refreshState(part.key);
      if (refresh.timer) return;
      if (error !== undefined) {
        if (part.key === "routines") rawDispatch({ type: "routinesLoadFailed" });
        console.warn(`snapshot: ${part.key} refresh failed; retrying`, error);
      }
      const delay = Math.min(30_000, 1_000 * 2 ** Math.min(refresh.attempt, 5));
      refresh.attempt += 1;
      refresh.timer = setTimeout(() => {
        refresh.timer = null;
        const retry = () => void loadPeripheral(part).catch((nextError) => schedulePeripheralRetry(part, nextError));
        // A Cloud home asleep: retry once it is awake again, never wake it for this.
        if (!cloudAsleep()) return retry();
        const stop = onCloudPower((asleep) => { if (!asleep) { stop(); if (alive) retry(); } });
      }, delay);
    };
    const loadPeripheral = async (part: PeripheralPart): Promise<void> => {
      const refresh = refreshState(part.key);
      if (refresh.timer) {
        clearTimeout(refresh.timer);
        refresh.timer = null;
      }
      const generation = ++refresh.generation;
      const version = refresh.version;
      refresh.updates = part.key === "config" || part.key === "instances" ? null : [];
      try {
        const apply = await part.request();
        if (!alive) return;
        store.flushFrames();
        if (!alive || refresh.generation !== generation) return;
        if (refresh.version !== version && !refresh.updates) {
          schedulePeripheralRetry(part);
          return;
        }
        apply(refresh.updates ?? []);
        refresh.attempt = 0;
      } catch (error) {
        // A newer refresh owns this lane now.
        if (!alive || refresh.generation !== generation) return;
        throw normalizeSnapshotFailure(error);
      } finally {
        if (refresh.generation === generation) refresh.updates = null;
      }
    };
    const recheckRuns = (sent: readonly BotAnnouncement[]) => recheckOpenRuns((action) => rawDispatch(action.type === "botPatched" ? { ...action, bot: withTaskWrites(action.bot) } : action), store.getState, sent); const loadAll = async (): Promise<boolean> => {
      await firstSnapshotSettled();
      if (!alive) return false;
      const navigationAtStart = selectionRevision.current;
      const navigationSince = stateRef.current.transcriptGeneration;
      const taskIdsAtStart = new Set([...stateRef.current.bots, ...stateRef.current.groups].flatMap(owner => owner.tasks?.map(task => task.threadId) ?? []));
      const since = stateRef.current.liveCallVersion;
      const seq = nextLiveCallLookup();
      void asAdmin<unknown>("/api/live/call", () => api<unknown>("/api/live/call"), null)
        .then((body) => {
          const answer = liveCallFromFrame(body);
          if (alive && answer) flushSync(() => rawDispatch({ type: "liveCallLookup", call: answer.call, since, seq }));
        })
        .catch(() => {});
      const chat = () =>
        readChatSnapshot(store.getState, readLastConversation() ?? undefined).then(({ cursor: asOf, home, bots, groups, sections, departmentMeta, computerControl, botQueuedMessages }) => {
          if (!alive) return;
          rawDispatch({
            type: "hydrate", asOf, bots,
            groups: groups ?? [],
            sections: sections ?? [], departmentMeta,
            computerControl: computerControl ?? {},
            botQueuedMessages,
            preserveNavigation: selectionRevision.current !== navigationAtStart,
            navigationSince,
            taskIdsAtStart,
            resumeId: readLastConversation() ?? undefined, home,
          });
          const hydratedState = store.getState();
          const liveOwners = new Set([
            ...hydratedState.bots.map((b) => b.id),
            ...hydratedState.groups.map((g) => g.id),
          ]);
          useSplitScreenStore.getState().reconcileOwners(liveOwners);
          for (const group of hydratedState.groups) {
            if (!Array.isArray(group.tasks)) continue;
            const liveIds = group.tasks.map((task) => task.threadId);
            if (group.threadId) liveIds.push(group.threadId);
            useSplitScreenStore.getState().retainThreads(group.id, liveIds);
          }
          recheckRuns(bots);
        });
      const peripherals = peripheralParts.map((part) => ({
        key: part.key,
        load: () => loadPeripheral(part),
      }));
      const chatReady = await loadSnapshotBoundary(chat, peripherals, (failed, error) => {
        const part = partByKey.get(failed.key);
        if (part) schedulePeripheralRetry(part, error);
      });
      return alive && chatReady;
    };

    const { hydrate, receive, forgetHeld } = createHydration<ServerFrame>({
      alive: () => alive, load: loadAll, loaded: () => holdRestoredUnread(store.getState()), enqueue: store.enqueueFrame, flush: store.flushFrames,
    });
    let handleFrame: (frame: ServerFrame) => void;
    let hydrationFallback: ReturnType<typeof setTimeout> | undefined;

    // One read per conversation at a time, covering its newest message (the task's updatedAt). An unread frame meanwhile
    // with a newer message asks for exactly one more once it finishes; one re-announcing what the read covers does not.
    const readsInFlight = new Map<string, { covers: number; again: boolean; reason: ReadReason }>();
    const sendRead = (botId: string, threadId: string | undefined, key: string, covers: number, reason: ReadReason): void => {
      readsInFlight.set(key, { covers, again: false, reason });
      void serverFetch(`/api/bots/${botId}/read`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId, reason }) }).catch(() => {}).finally(() => {
        const open = readsInFlight.get(key); readsInFlight.delete(key);
        if (open?.again && alive) sendRead(botId, threadId, key, open.covers, open.reason);
      });
    };
    const stopFrames = store.handleFrames((frame) => { handleFrame(frame); stateRef.current = store.getState(); if (frame.kind === "bot") recheckRuns([frame.bot as BotAnnouncement]); });
    handleFrame = (frame) => {
      if (frame.kind === "config") {
        refreshState("config").version++;
        refreshState("instances").version++;
      }
      const update = peripheralUpdate(frame);
      if (update) {
        const refresh = refreshState(update.key);
        refresh.version++;
        refresh.updates = appendPeripheralUpdate(refresh.updates, update.action);
        rawDispatch(update.action);
        return;
      }
      switch (frame.kind) {
        case "sections": rawDispatch({ type: "sections", sections: frame.sections }); break; case "thread.deleted": noteDeleted(frame.botId, frame.threadIds); useSplitScreenStore.getState().removeThreads(frame.botId, frame.threadIds); rawDispatch({ type: "threadsDeleted", botId: frame.botId, threadIds: frame.threadIds, asOf: frame.asOf }); break;
        case "departmentMeta": rawDispatch({ type: "departmentMeta", departmentMeta: frame.departmentMeta }); break;
        case "bots.order":
          rawDispatch({ type: "botsOrdered", botIds: frame.botIds });
          break;
        case "groups.order": rawDispatch({ type: "groupsOrdered", groupIds: frame.groupIds }); break;
        case "bot.queued":
          rawDispatch({ type: "botQueues", queues: frame.queues });
          break;
        case "message": {
          rawDispatch({ type: "messageAdded", threadId: frame.threadId, message: frame.message as Message });
          rawDispatch({ type: "forkPanelMessage", threadId: frame.threadId, message: frame.message as Message });
          emitSplitScreenMessage(frame.threadId, frame.message as Message);
          if (frame.message?.role === "user" && typeof frame.message.queueId === "string") {
            rawDispatch({
              type: "consumePendingQueued",
              threadId: frame.threadId,
              queueId: frame.message.queueId,
            });
          }
          if (frame.message?.role === "bot" && frame.message?.kind === "text") {
            const owner = speechOwner(stateRef.current, frame.threadId, stateRef.current.config?.tts?.playbackRate, frame.message);
            spokenReplyStream.completeBotText(frame.threadId, frame.message.turnId, frame.message.text ?? "", owner, frame.message.id);
          }
          break;
        }
        case "message.patch":
          rawDispatch({ type: "messagePatched", threadId: frame.threadId, message: frame.message as Message });
          rawDispatch({ type: "forkPanelMessage", threadId: frame.threadId, message: frame.message as Message, patch: true });
          emitSplitScreenMessage(frame.threadId, frame.message as Message, true);
          noteAppPagePatch(frame.threadId, frame.message as Message);
          break;
        case "thread":
          rawDispatch({ type: "threadActive", threadId: frame.threadId, activeLeafId: frame.activeLeafId });
          emitSplitScreenActive(frame.threadId, frame.activeLeafId);
          rawDispatch({ type: "forkPanelActive", threadId: frame.threadId, activeLeafId: frame.activeLeafId });
          break;
        case "bot": {
          const bot = frame.bot as BotAnnouncement, serverUnread = bot.unread;
          markVisibleBotThreadsRead(stateRef.current, bot, document.hasFocus(), (_path, threadId, newest, reason) => {
            const read = `${bot.id}:${threadId}`, open = readsInFlight.get(read);
            if (!open) sendRead(bot.id, threadId, read, newest, reason);
            else if (newest > open.covers || reason !== open.reason) readsInFlight.set(read, { covers: Math.max(newest, open.covers), again: true, reason });
          });
          if (frame.tasksPartial && serverUnread) bot.unread = unreadBeyondFrame(stateRef.current.bots.find((known) => known.id === bot.id), bot);
          rawDispatch({ type: "botPatched", bot: withUnsaved(bot), ...(frame.tasksPartial ? { tasksPartial: true as const } : {}), ...(frame.asOf ? { frame: { asOf: frame.asOf, bot } } : {}) });
          break;
        }
        case "group": {
          const group = frame.group as Partial<Group> & { id: string };
          if (Array.isArray(group.tasks)) {
            const prevGroup = stateRef.current.groups.find((candidate) => candidate.id === group.id);
            const liveIds = group.tasks.map((task) => task.threadId);
            const mainId = group.threadId ?? prevGroup?.threadId;
            if (mainId) liveIds.push(mainId);
            const liveSet = new Set(liveIds);
            const removedIds = (prevGroup?.tasks ?? []).map((task) => task.threadId).filter((id) => !liveSet.has(id));
            useSplitScreenStore.getState().retainThreads(group.id, liveIds, removedIds);
          }
          markVisibleGroupThreadsRead(stateRef.current, group, document.hasFocus());
          rawDispatch({ type: "groupPatched", group });
          break;
        }
        case "notify":
          // The wrapped dispatch: only it PATCHes unread:false back to the server.
          showNotification(
            frame.notification,
            (target) => openThread(dispatch, target, stateRef.current, showThreadsRef.current),
            stateRef.current.bots.find((bot) => bot.id === frame.notification.botId)?.avatarUrl,
            visibleNotificationThread(stateRef.current, frame.notification.threadId),
          );
          rawDispatch({ type: "notificationReceived", entry: frame.notification });
          break;
        case "group.deleted":
          useSplitScreenStore.getState().removeOwner(frame.groupId);
          rawDispatch({ type: "groupDeleted", groupId: frame.groupId });
          break;
        case "runtime": {
          spokenReplyStream.onRuntimeEvent(frame.event, speechOwner(stateRef.current, frame.event.threadId, stateRef.current.config?.tts?.playbackRate, frame.event));
          const action = runtimeFrameAction(frame.event);
          if (action) rawDispatch(action);
          break;
        }
        case "screen":
          if (stateRef.current.computerStarts[frame.botId]) {
            rawDispatch({ type: "computerStart", botId: frame.botId, start: null });
          }
          break;
        case "computer":
          rawDispatch({ type: "computerStart", botId: frame.botId,
            start: { state: frame.state, ...(frame.place ? { place: frame.place } : {}) } });
          break;
        case "computer-control":
          rawDispatch({
            type: "computerControl",
            botId: frame.botId,
            held: frame.held === true,
            helpReason: typeof frame.helpReason === "string" ? frame.helpReason : null,
            help: parseComputerHelp(frame.help),
          });
          break;
        case "data":
          rawDispatch({ type: "dataSheet", sheet: frame.sheet });
          break;
        case "bot.deleted":
          botPatchQueue.cancel(frame.botId);
          useSplitScreenStore.getState().removeOwner(frame.botId);
          rawDispatch({ type: "deleteBot", botId: frame.botId, asOf: frame.asOf });
          break;
        case "live.call": {
          const framed = liveCallFromFrame(frame);
          // Rendered at once: the next bot frame decides auto-speak from stateRef.
          if (framed) {
            spokenReplyStream.onLiveCall(framed.call);
            flushSync(() => rawDispatch({ type: "liveCall", call: framed.call }));
          }
          break;
        }
        case "window-pref": applyWindowPref(frame); break;
        case "theme": applyThemeFrame(frame); break; case "apps-catalog": appCatalogAnnounced(); break;
        case "config": forgetSharedSession();
          rawDispatch({
            type: "configStatus",
            config: configStatusFromFrame(frame as unknown as ConfigStatusFrame, store.getState().config),
          });
          {
            const instances = partByKey.get("instances");
            if (instances) {
              void loadPeripheral(instances).catch((error) =>
                schedulePeripheralRetry(instances, error),
              );
            }
          }
          break;
      }
    };
    let stopLive = () => {};
    const openLive = (since: string | null) => {
      if (!alive) return;
      stopLive();
      if (since === null) hydrationFallback = setTimeout(hydrate, 1_000);
      stopLive = openLiveEvents({
        ...(since === null ? {} : { since }),
        onOpen: () => { forgetSharedSession(); rawDispatch({ type: "connected", value: true }); },
        onError: () => { forgetSharedSession(); rawDispatch({ type: "connected", value: false }); },
        onSnapshotRequired: () => {
          forgetSharedSession(); store.flushFrames(); // the old stream's waiting frames go first, so forgetLiveTurns() below has the last word
          clearTimeout(hydrationFallback);
          publishMissedFrames();
          // Frames buffered before a non-resumable stream belong to an abandoned generation, and so do the turns they named.
          forgetHeld();
          forgetLiveTurns();
          return hydrate();
        },
        onFrame: placeFrames((frame) => { // a bot open in place feeds the store the same way (src/lib/place-chat.ts)
          publishLiveFrame(frame as ServerFrame);
          receive(withoutScreenPixels(frame as ServerFrame), frame.kind === "live.call"); // the store reads only a screen frame's botId
        }),
      });
    };
    openWithFirstSnapshot(() => alive, hydrate, openLive);
    return () => {
      alive = false;
      clearTimeout(hydrationFallback);
      for (const refresh of peripheralRefresh.values()) {
        if (refresh.timer) clearTimeout(refresh.timer);
        refresh.updates = null;
      }
      stopLive(); stopFrames();
    };
  }, []);

  const instanceProbes = useRef(new Map<string, Promise<void>>());
  const refreshInstances = useCallback(async (options?: { reportErrors?: boolean; cached?: boolean }) => {
    const path = options?.cached ? "/api/instances" : "/api/instances?fresh=1", probes = instanceProbes.current;
    const probe = probes.get(path) ?? api(path, { timeoutMs: 120_000 }).then(({ instances, claudeSignIn }) => {
      if (!Array.isArray(instances)) throw new Error(t("engineSetup.invalidStatus"));
      rawDispatch({ type: "instances", instances, claudeSignIn: claudeSignInWay(claudeSignIn) });
    });
    probes.set(path, probe);
    await probe.catch((error) => { if (options?.reportErrors) throw error; })
      .finally(() => { if (probes.get(path) === probe) probes.delete(path); });
  }, []);

  const refreshModels = useCallback(async (instanceId: string, discover = false) => {
    const { instances } = await api(`/api/instances/${encodeURIComponent(instanceId)}/refresh-models${discover ? "?discover=1" : ""}`, {
      method: "POST",
    });
    rawDispatch({ type: "instances", instances });
  }, []);

  const lastFocusProbe = useRef(0);
  useEffect(() => {
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusProbe.current < 30_000) return; // a status read can run engine CLIs, and a Keychain prompt refocuses the window
      lastFocusProbe.current = now;
      void refreshInstances({ cached: true });
    };
    window.addEventListener("focus", onFocus);
    const onVisible = () => { if (document.visibilityState === "visible") onFocus(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshInstances]);

  const flushBotPatches = useCallback(
    (botId: string) => botPatchQueue.flush(botId),
    [botPatchQueue],
  );
  const value = useMemo(
    () => ({ state, dispatch, flushBotPatches, refreshInstances, refreshModels }),
    [state, dispatch, flushBotPatches, refreshInstances, refreshModels],
  );
  const ref = useMemo(() => ({ dispatch, state: () => stateRef.current }), [dispatch]), source = useMemo(() => ({ getState: store.getState, subscribe: store.subscribe, dispatch, flushBotPatches, refreshInstances, refreshModels }), [store, dispatch, flushBotPatches, refreshInstances, refreshModels]);
  return <StoreRefContext value={ref}><StoreSourceContext value={source}><StoreContext.Provider value={value}>{children}</StoreContext.Provider></StoreSourceContext></StoreRefContext>;
}

export function useStore() {
  const ctx = use(StoreContext);
  if (!ctx) throw new Error("useStore outside provider");
  return ctx;
}

export function BotEditorStore({ value, children }: { value: ReturnType<typeof useStore>; children: ReactNode }) {
  return <StoreRefContext value={null}><StoreSourceContext value={null}><StoreContext.Provider value={value}>{children}</StoreContext.Provider></StoreSourceContext></StoreRefContext>;
}
