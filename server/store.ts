import { normalizeGroupDefaultResponder } from "./group-default-responder.ts";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path"; import { isDeepStrictEqual } from "node:util";

import { writeFileAtomic } from "./atomic.ts"; import { persistedPin, type RegistryDurability, type RegistryStore } from "./registry-store.ts"; import { createRegistry } from "./registry-dual.ts"; import { discardNativeLog } from "./drivers/native.ts";
import { removeThreadLog } from "./thread-log-rotation.ts";
import { commitRegistryChange, deferrablePatch, keptRevocation, saveRegistryFor, touchesPermissions } from "./registry-save.ts";
import { rosterOrEmpty } from "./registry-stop.ts";
import { threadsPatched } from "./bot-patch-threads.ts"; import { parseToolScope } from "../shared/tool-scope.ts"; import { grantScopedApps } from "../shared/connector-scopes.ts"; import { dropRetiredApps } from "./retired-apps.ts"; import { applyBotConnectorAccessPatch, type BotConnectorAccessPatch } from "./bot-connector-access.ts"; import { migrateStoredTaskRouting, stampTaskRoutingMigrated, taskRoutingMigrationPending } from "./task-routing-migrate.ts";
import { reorderInPlace } from "../shared/bot-order.ts"; import { trimOutboundPolicy } from "../shared/outbound.ts";
import { botOwner, chiefConflict, chiefScope, ownerEmail } from "../shared/bot-owner.ts"; import { reshowWhenMoved } from "../shared/default-bot.ts";
import { ensureSections, readSections, changeEmptySection, reorderSectionNames } from "./section-context.ts"; import { grantNewDepartments } from "./department-grants.ts";
import type { TeamComputers } from "./team-computers.ts";
import { removeBotFolder, soulFile, soulHash, writeSoulMirror } from "./bot-folder.ts"; import { ACTIVITY_BUSY, RoomActivities } from "./room-activities.ts";
import type { BotProfilePatch } from "./bot-profile.ts";
import { desktopRemoved, recoverDesktopDeletions, saveDesktopDeletion, takeDesktopReceipts, withDesktopReceipts } from "./local-vm-cleanup.ts";
import { DATA_DIR, EVENTS_DIR, NATIVE_DIR, loadBrowserProfileIdAliases } from "./config.ts";
import * as mdb from "./message-db.ts";
import { forgetBotMemoryJournal, journalFile } from "./memory-journal.ts";
import { runCommand, type Command } from "./commands.ts";
import { workspaceDir } from "./workspace.ts"; import { createThreadOwnerIndex, taskIn } from "./thread-lookup.ts"; import { ownerChanged, recordChanged, saveThreadChange, threadAdded, threadChanged, threadsChanged, threadsGone, type ThreadChange } from "./registry-threads.ts";
import type { Destination } from "./surface.ts";
import { newId, type ModelSelection } from "./contracts.ts";
import { pickBotName } from "./names.ts";
import { rotationColor } from "./bot-look.ts";
import { redactBotAuthored } from "./message-redaction.ts"; import { withOrigin, wordsSentAgain, type WordsFrom } from "./message-origin.ts";
import { AVATAR_FOCUS_CENTER, AVATAR_ZOOM_MIN, botAvatarProfile, clampAvatarFocus, clampAvatarZoom } from "../shared/bot-avatar.ts";
import { approvalModeFor, botLevelOnItsEngine, isApprovalMode, modelSwitchNeedsAsk, threadApproval, type ApprovalMode } from "../shared/approval-mode.ts";
import { lastChangeRequestUrl } from "../shared/thread-link.ts";
import { REMOVED_COMPUTER_DRIVER, type ComputerEngineMove } from "./computer-engine-removal.ts";
import type { TeamSetupRequest, TeamSetupResult } from "../shared/team-setup.ts";
import type { GroupGoalRunCardData } from "../shared/group-goal-run.ts";
import { tagsEveryone } from "../shared/everyone-mention.ts"; import { resolveMentions } from "../shared/room-mentions.ts"; import { departmentMentions, taggableDepartments } from "../shared/department-mention.ts";
import type { HandedState } from "./delta-context.ts"; import { archivedOnResult } from "./host/finished-work.ts";
import type { AgentPart, PartPair, RoomPart } from "./package-parts.ts";
import {
  type BotActivity, type GroupDefaultResponder, type GroupTask, type TaskClosedBy, type TaskOpenedBy, type TaskUsage,
  type WireBot, type WireGroup, type WireMessage, type WireTask, type BotProject as BotProjectRecord, movesThreadToTop, nextOpenThread,
} from "../shared/wire.ts";
import { prepareBotPatch } from "./bot-record-patch.ts"; import { recoverThreadGrantsOnce, rewriteGrantLists, type GrantRewrite } from "./always-allow.ts";
import { sameModelSelection } from "../shared/thread-model.ts";
import { initialGreetingMessage } from "./initial-greeting.ts"; import { createDefaultBot, defaultBotRefusal, type DefaultBotIntro } from "./default-bot.ts";
import { appsFromCreator } from "./inherited-apps.ts"; import { newBotOwner, sharedAsMaker, sharedUnlessRestricted, type NewBotSharingRule } from "./new-bot-sharing.ts";
import { isLinearPath, ThreadCache, type ThreadState } from "./thread-cache.ts"; import { openCardPath, type JudgedRow } from "./open-card-path.ts"; import { branchEnd, type BranchEnd } from "./branch-end.ts";
import { lastMessageId, messagesBefore, newestMessageId } from "./thread-history.ts";
import { titleFromMessage, UNTITLED_TASK } from "./thread-title.ts";
import { buildTask, clearSurfaces, newTaskIdentity, readUpTo, reopenForAsk, resetContextOnModelChange, sameContextModel, taskCountsAsBotUnread, threadTitleFrom, titleFromFirstMessage, type ReadCursor, unreadTargetTask, UNTITLED_THREAD, type NewThreadLevel } from "./task-record.ts";
import { repairLegacyWorkThreads } from "./legacy-work-threads.ts";
import { createBotFork, createGroupFork } from "./store-forks.ts";
import { branchLeafFrom, branchPath } from "../shared/conversation-branch.ts";
import { createThreadBotIndex } from "./thread-bot-index.ts";
import { afterNewLine } from "./room-thread-close.ts";
import { activeGroupTask, applyGroupTaskPinnedMessage, groupTaskByThread, groupTasks, migrateGroupTaskRead, mirrorActiveGroupTask, refreshGroupUnread, setGroupTaskRead, syncGroupReadPatch } from "./group-task-state.ts";
export { titleFromMessage, UNTITLED_TASK } from "./thread-title.ts";
export { threadTitleFrom, UNTITLED_THREAD } from "./task-record.ts";
export type { BotActivity, GroupDefaultResponder, OptionCardData, Surface } from "../shared/wire.ts";
export type GroupTaskRecord = GroupTask & { archiveReadId?: string };
import type { TaskWireDerivedKeys } from "./task-wire.ts";
export { toWireTask, toWireGroupTask, taskWireProjectionIsExact, type TaskWireDerivedKeys, type TaskWirePrivateKeys, type TaskWireProjection, type TaskWireProjectionIsExact } from "./task-wire.ts";
export type { BotProject as BotProjectRecord, InstalledPlaybook, InstalledPackageMetadata, MausColor } from "../shared/wire.ts";

export type Message = WireMessage & /* Server-only: message-pages.ts leaves it out. */ WordsFrom & {
  checkedFile?: import("./harness/task-file.ts").CheckedFile;
  skipMemoryCapture?: boolean;
  answersRequest?: true;
  originalRequestId?: string;
  /** Server-held Telegram reply excerpt, never part of the person's typed text. */
  telegramReplyContext?: string;
  /** Ordinary custom request eligible for a later Vault handoff. */ acceptsSavedSecret?: boolean; /** The turn an attach_file line was sent in; never makes it that turn's reply. */ sentInTurn?: string; /** Server-set only: a Cloud home's routine run prompt line, when that run was the owner's (cloud-lending.ts). */ ownerRoutineId?: string; /** Server-set only: when a line that waited before it came here was typed. */ typedAt?: number; /** Server-set only: the control a room widget answer pressed, which the room transcript replays. */ widgetPress?: { label: string; action: import("../shared/widget.ts").WidgetAction } };

export interface GroupPackageStamp {
  installId: string;
  key: string;
  memberKeys: string[];
  parts: Record<RoomPart, PartPair>;
}

export type GroupRecord = Omit<WireGroup, "working" | "usage"> & { installedPackage?: GroupPackageStamp };
export type GroupWirePrivateKeys = "installedPackage";
export type GroupWireProjection = Omit<GroupRecord, GroupWirePrivateKeys> & Pick<WireGroup, "usage"> & { working: boolean };
export type GroupWireProjectionIsExact = AssertExact<WireGroup, GroupWireProjection> & AssertSameKeys<WireGroup, GroupWireProjection>;
export const groupWireProjectionIsExact: GroupWireProjectionIsExact = true;

// Unicode counts a lone digit, skin tone or regional indicator as an emoji component, not an emoji.
const projectEmojiPattern = new RegExp("^(?!\\p{Emoji_Component}$)(?:\\p{RGI_Emoji}|[\\p{Emoji}--\\p{Emoji_Component}])$", "v");
export function isProjectEmoji(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && projectEmojiPattern.exec(value)?.[0] === value;
}

export interface TaskRecord extends Omit<WireTask, TaskWireDerivedKeys> {
  archiveReadId?: string;
  resumeCursors: Record<string, unknown>;
  lastInstanceId?: string;
  handedMessages?: Record<string, HandedState>;
  appliedCompactionId?: string;
  contextFloor?: number;
  lastContextModel?: string; incidentRetryFor?: string;
  /** Absent (legacy) may be a person's choice: only an "auto" pin yields to a Works on change. */
  surfaceSource?: "user" | "auto";
  /** Epoch ms a person last wrote here: never a teammate, routine, webhook, the bot itself or a Slack relay. */
  askedAt?: number; /** The email account the person sends from here, and the bot's drafts that wait for it or stay where they are. */ sendFrom?: { app?: string; accountId?: string; name?: string; drafts?: { id: string; account: string; stays?: true }[] }; replacementApplied?: ModelSelection;
  botApiRoot?: { messageId: string; id: string; verifiedReply?: string; failed?: true; previous?: Array<{ messageId: string; id: string; verifiedReply?: string; failed?: true }> };
}

type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
type AssertSameKeys<A, B> = [keyof A] extends [keyof B] ? ([keyof B] extends [keyof A] ? true : never) : never;
const ASK_NOW = { approvalMode: "ask" as const, autoApprove: false, alwaysAllow: [] as string[] };

const TASK_PATCH_FIELDS = [
  "title", "titleMode", "projectId", "modelSelection", "approvalMode", "autoApprove", "alwaysAllow",
  "unread", "heldUnread", "lastReadMessageId", "rewound", "archivedAt", "pinned", "pinnedMessageId", "resumeCursors", "lastInstanceId", "cwd",
  "routineRunId", "surface", "surfaceSource", "snoozedUntil", "link", "linkAuto", "appliedCompactionId", "contextFloor", "lastContextModel", "incidentRetryFor", "usage", "setupRequest", "botApi", "botApiAsOwner", "botApiRoot", "botApiPlatform", "outside", "quiet", "sendFrom",
] as const satisfies readonly (keyof TaskRecord)[];
export type TaskPatch = Partial<Pick<TaskRecord, typeof TASK_PATCH_FIELDS[number] | "archiveReadId">>;

export type GroupTaskPatch = Partial<Pick<GroupTaskRecord, "title" | "titleMode" | "pinned">> & { pinnedMessageId?: string | null; turnTimeoutMinutes?: number | null; archivedAt?: number | null; archiveReadId?: string; activity?: "waiting-on-you" | null; closed?: { at: number; by: NonNullable<GroupTaskRecord["closedBy"]> } | null; owner?: NonNullable<GroupTaskRecord["owner"]> | null };



export type StoreChange =
  | { type: "sections" }
  | { type: "message"; threadId: string; message: Message }
  | { type: "message.patch"; threadId: string; message: Message; reopenedQueueId?: string }
  | { type: "thread"; threadId: string; activeLeafId: string }
  | { type: "thread.deleted"; threadId: string; /** The bot it was a conversation of; absent for a room's, and when the whole bot went. */ botId?: string } | { type: "threads.deleted"; /** All that one delete removed, after a "thread.deleted" for each. */ threadIds: readonly string[] }
  | { type: "bot"; botId: string; /** Only this thread of the bot changed, besides the bot's own fields. */ threadId?: string; /** Only these did, with an empty list none. With neither, any may have. */ threadIds?: readonly string[]; closedByChanged?: true }
  | { type: "bot.deleted"; botId: string }
  /** The fleet or the rooms were reordered as a whole; the broadcast carries every id in its new place. */
  | { type: "bots.order" } | { type: "groups.order" }
  | { type: "group"; groupId: string }
  | { type: "group.deleted"; groupId: string };

export { titleFromLlm } from "./thread-title.ts";

export interface BotRecord extends Omit<WireBot, "avatarUrl" | "tasks"> {
  tasks?: TaskRecord[];
  avatarUrl?: string;
  resumeCursors: Record<string, unknown>; /** Set on a stand-in: the place this bot lives in, and its id there. */ home?: { place: string; placeName: string; botId: string; /** What that place is, as the sidebar's rows say it. */ kind?: "computer" | "cloud" | "server"; /** It cannot be reached now: the link is off or its place is unlinked ("off"), or its place no longer has it ("missing"). */ gone?: "off" | "missing" }; mainThreadChoice?: string; mainThreadKept?: { id: string; under?: string }; // Host-only; clients get mainThreadId. mainThreadChoice is the person's "Set as main thread"; mainThreadKept is the one saved for them so it stays put, and no memory follows it. It holds only under the choice it was saved with, and is dropped once that choice changes: a version that does not know it can change the choice and leave it behind, then clear it.
  /** Elevation journal: Full/Custom runs as Ask until Electron confirms the prepared reply; a marker surviving a restart is revoked on load. */
  approvalGrant?: {
    requestId: string;
    mode: "full" | "custom";
    phase: "prepared" | "confirmed" | "activated" | "committed";
    threadId?: string;
    threadOnly?: true;
    refreshPermissions?: true;
    allThreads?: true;
  };
  lastProfileRequestId?: string;
  bulkModelReceipt?: { actor: string; token: string; before: import("../shared/bulk-model.ts").BulkSnapshot; after: string };
  lastTeamSetupReceipt?: { requestId: string; result: TeamSetupResult; incomplete?: true };
  packageBase?: Partial<Record<AgentPart, PartPair>>;
  assignedSkills?: string[];
}

export type BotWirePrivateKeys = "resumeCursors" | "home" | "mainThreadChoice" | "mainThreadKept" | "tasks" | "avatarUrl" | "approvalGrant" | "lastProfileRequestId" | "bulkModelReceipt" | "lastTeamSetupReceipt" | "packageBase" | "assignedSkills";
export type BotWireProjection = Pick<BotRecord, Exclude<keyof BotRecord, BotWirePrivateKeys>>;
export type BotWireProjectionIsExact = AssertExact<Omit<WireBot, "avatarUrl" | "tasks">, BotWireProjection> & AssertSameKeys<Omit<WireBot, "avatarUrl" | "tasks">, BotWireProjection>;
export const botWireProjectionIsExact: BotWireProjectionIsExact = true;

const THREAD_MODEL_COPIES_CLEARED = join(DATA_DIR, "thread-model-copies-cleared");
const ASKED_AT_FILLED = join(DATA_DIR, "asked-at-filled");

const messagesFile = (threadId: string) => join(DATA_DIR, `messages-${threadId}.json`);

export const sectionKey = (section?: string | null): string => section?.trim() || "";

export function mentionedBots<T extends { id?: string; name: string; hidden?: boolean }>(text: string, peers: T[], picked: readonly string[] = []): T[] {
  return resolveMentions(text, peers, picked).bots;
}

export { normalizeGroupDefaultResponder };

export function roomResponders<T extends { id: string; name: string; section?: string; hidden?: boolean }>(
  text: string,
  members: T[],
  defaultResponder: GroupDefaultResponder,
  picked: readonly string[] = [], everyoneCalls = true,
): T[] {
  const available = members.filter((member) => !member.hidden);
  if (everyoneCalls && tagsEveryone(text, [...available, ...taggableDepartments(available)].map((one) => one.name))) return available;
  const { bots, ambiguous } = resolveMentions(text, available, picked);
  const named = bots.filter((bot) => !ambiguous.some((sharing) => sharing.includes(bot)));
  const mentioned = [...new Set([...named, ...departmentMentions(text, available)])];
  if (mentioned.length) return mentioned;
  if (defaultResponder.kind === "everyone") return available;
  if (defaultResponder.kind === "member") {
    const lead = available.find((member) => member.id === defaultResponder.botId);
    return lead ? [lead] : [];
  }
  if (defaultResponder.kind === "auto") {
    const fallback = available.find((member) => member.id === defaultResponder.fallbackBotId) ?? available[0];
    return fallback ? [fallback] : [];
  }
  return [];
}

export function pruneRoomHolds(group: Pick<GroupRecord, "memberIds" | "holds" | "heldMessages">): void {
  for (const key of ["holds", "heldMessages"] as const) {
    const map = group[key];
    if (!map) continue;
    const kept = Object.fromEntries(Object.entries(map).filter(([botId]) => group.memberIds.includes(botId)));
    if (Object.keys(kept).length !== Object.keys(map).length) (group as Record<typeof key, unknown>)[key] = kept;
  }
}

export class Store {
  private readonly desktopReceipts: Set<string>;
  bots: BotRecord[] = []; /** Bots that live in another of the person's places (server/bot-link/), by their address here: found by id, never listed, counted, saved, moved or backed up. */ standIns = new Map<string, BotRecord>();
  groups: GroupRecord[] = []; /** Told before a delete of these conversations is tried; "thread.deleted" follows only for those that went. Must not throw. */ threadsGoing: (threadIds: readonly string[]) => void = () => {};
  private threads = new ThreadCache(() => this.busyThreadIds()); /** What lists show of conversations that are not loaded (host/snapshot-tail.ts). */ readonly tails: Pick<ThreadCache, "keptTail" | "keepTail"> = this.threads;
  private defaultSelection: () => ModelSelection;
  private completeNewBotSelection: (selection: ModelSelection) => ModelSelection;
  private driverKindOf: (instanceId: string) => string | undefined;
  private initialLanguage: string | (() => string);
  private personName: () => string | undefined;
  /** How a new bot is shared; a Team Cloud sets its own rule. */
  newBotSharing: NewBotSharingRule = sharedUnlessRestricted;
  private listeners = new Set<(change: StoreChange) => void>();
  readonly taskTitleChanges = new WeakMap<TaskRecord, symbol>(); private readonly threadOwners = createThreadOwnerIndex<{ threadId: string; updatedAt?: number; lastThreadOrderAt?: number }>();
  private registeringInitialSections = true; private readonly registry: RegistryStore = createRegistry(() => this);
  /** A roster file was there and could not be read: its empty list is not a new place, so nothing seeds or recovers over it. */
  readonly botsUnreadable: boolean; readonly groupsUnreadable: boolean;
  /** A room turn's activity, per room thread: clearing one must not clear another thread's or a task's. */
  readonly roomActivities = new RoomActivities();

  constructor(
    defaultSelection: () => ModelSelection,
    completeNewBotSelection: (selection: ModelSelection) => ModelSelection = (selection) => selection,
    /** Unknown counts as another driver, so Full and Custom fall back to Ask. */
    driverKindOf: (instanceId: string) => string | undefined = () => undefined,
    initialLanguage: string | (() => string) = Intl.DateTimeFormat().resolvedOptions().locale,
    /** The person a new bot's greeting names, read as each bot is created; undefined where no one person owns the
     * server. */
    personName: () => string | undefined = () => undefined,
  ) {
    this.defaultSelection = defaultSelection;
    this.completeNewBotSelection = completeNewBotSelection;
    this.driverKindOf = driverKindOf;
    this.initialLanguage = initialLanguage;
    this.personName = personName;
    mkdirSync(DATA_DIR, { recursive: true });
    // An unreadable bots.json must never read as "every member was deleted".
    const roster = rosterOrEmpty(() => this.registry.loadBots()); const botsLoaded = roster.loaded;
    this.botsUnreadable = !botsLoaded && !roster.missing; this.bots = roster.list;
    this.desktopReceipts = takeDesktopReceipts(this.bots);
    const groupsRoster = rosterOrEmpty(() => this.registry.loadGroups(), true);
    this.groupsUnreadable = !groupsRoster.loaded && !groupsRoster.missing; this.groups = groupsRoster.list;
    this.rememberSections([...this.bots, ...this.groups].map((record) => record.section));
    // Before the grant recovery below sets a thread to Ask: that Ask is not the legacy default's.
    const legacyWork = repairLegacyWorkThreads(DATA_DIR, this.bots, !this.botsUnreadable); const stampRouting = taskRoutingMigrationPending(this.botsUnreadable); const routingMigrated = stampRouting && botsLoaded && migrateStoredTaskRouting(this.bots); let botsMigrated = Boolean(legacyWork?.changed) || routingMigrated;
    const browserProfileAliases = loadBrowserProfileIdAliases();
    const chiefSectionsSeen = new Set<string>();
    let groupsMigrated = false;
    for (const b of this.bots) {
      if (b.busy || (b.activity !== undefined && b.activity !== "idle")) botsMigrated = true;
      b.busy = false;
      b.activity = "idle"; if (dropRetiredApps(b)) botsMigrated = true; if (grantScopedApps(b)) botsMigrated = true; if (trimOutboundPolicy(b)) botsMigrated = true;
      if (typeof b.soul !== "string") {
        b.soul = "";
        botsMigrated = true;
      }
      if (b.soulHash !== soulHash(b.soul)) {
        b.soulHash = soulHash(b.soul);
        botsMigrated = true;
      }
      if (!existsSync(soulFile(b.id))) {
        try { writeSoulMirror(b.id, b.soul, false); } catch (e) {
          console.warn(`[bot-folder] could not create SOUL.md for ${b.id}: ${(e as Error).message}`);
        }
      }
      if (b.browserProfile) {
        const browserProfile = browserProfileAliases.get(b.browserProfile);
        if (browserProfile && browserProfile !== b.browserProfile) {
          b.browserProfile = browserProfile;
          botsMigrated = true;
        }
      }
      if (b.cloudBackend !== undefined && b.cloudBackend !== "box" && b.cloudBackend !== "vps") {
        delete b.cloudBackend;
        botsMigrated = true;
      }
      if (b.autoStartVps !== undefined && b.autoStartVps !== true && b.autoStartVps !== false) {
        delete b.autoStartVps;
        botsMigrated = true;
      }
      if (b.managedSections !== undefined && (!b.chiefOfStaff || !Array.isArray(b.managedSections) ||
          b.managedSections.length > 100 || b.managedSections.some(section => typeof section !== "string" || section.length > 60))) {
        delete b.managedSections;
        botsMigrated = true;
      }
      if (b.approvalMode !== undefined && !isApprovalMode(b.approvalMode)) {
        delete b.approvalMode;
        botsMigrated = true;
      }
      // Revoke an unactivated elevation before schedulers, listeners or HTTP can start any new work.
      if (b.approvalGrant !== undefined) {
        const threadOnly = b.approvalGrant.threadOnly === true;
        if (threadOnly) {
          const target = b.approvalGrant?.threadId !== undefined ? taskIn(b.tasks, b.approvalGrant.threadId) : undefined;
          if (target) { target.approvalMode = "ask"; target.autoApprove = false; }
        }
        if (!threadOnly) {
        b.approvalMode = "ask";
        b.autoApprove = false;
        for (const task of b.tasks ?? []) {
          if (task.approvalMode === "full" || task.approvalMode === "custom") {
            task.approvalMode = "ask";
            task.autoApprove = false;
          }
        }
        }
        delete b.approvalGrant;
        botsMigrated = true;
      }
      const avatar = botAvatarProfile(b);
      if (b.avatarUrl !== undefined && avatar.avatarUrl !== b.avatarUrl) {
        delete b.avatarUrl;
        botsMigrated = true;
      }
      if (b.avatarCrop !== undefined && avatar.avatarCrop !== b.avatarCrop) {
        delete b.avatarCrop;
        botsMigrated = true;
      }
      if (b.avatarZoom !== undefined) {
        const zoom = clampAvatarZoom(b.avatarZoom);
        if (zoom === AVATAR_ZOOM_MIN) {
          delete b.avatarZoom;
          botsMigrated = true;
        } else if (b.avatarZoom !== zoom) {
          b.avatarZoom = zoom;
          botsMigrated = true;
        }
      }
      for (const key of ["avatarFocusX", "avatarFocusY"] as const) {
        if (b[key] === undefined) continue;
        const focus = clampAvatarFocus(b[key]);
        if (focus === AVATAR_FOCUS_CENTER) {
          delete b[key];
          botsMigrated = true;
        } else if (b[key] !== focus) {
          b[key] = focus;
          botsMigrated = true;
        }
      }
    }
    for (const b of this.bots) {
      if (!b.chiefOfStaff) continue;
      const key = chiefScope(b);
      if (!chiefSectionsSeen.has(key)) {
        chiefSectionsSeen.add(key);
        if (b.hidden) {
          b.hidden = false;
          botsMigrated = true;
        }
        continue;
      }
      b.chiefOfStaff = false;
      delete b.managedSections;
      botsMigrated = true;
    }
    for (const b of this.bots as Array<BotRecord & { peers?: unknown; approvePeerComms?: unknown }>) {
      if (!("peers" in b) && !("approvePeerComms" in b)) continue;
      delete b.peers;
      delete b.approvePeerComms;
      botsMigrated = true;
    }
    if (!this.botsUnreadable && recoverThreadGrantsOnce(DATA_DIR, this.bots)) botsMigrated = true;
    const botIds = new Set(this.bots.map((b) => b.id));
    for (const g of this.groups) {
      g.busyBotId = null;
      delete g.turnStartedAt;
      if (botsLoaded && !g.dm && g.memberIds.some((id) => !botIds.has(id) && !id.startsWith("link-"))) {
        g.memberIds = g.memberIds.filter((id) => botIds.has(id) || id.startsWith("link-")); // A member that lives in another of the person's places (server/bot-link/) is no bot of bots.json: the link, which starts later, says whether it is still there.
        groupsMigrated = true;
      }
      const normalized = normalizeGroupDefaultResponder(g.defaultResponder, g.memberIds, Boolean(g.dm));
      if (JSON.stringify(normalized) !== JSON.stringify(g.defaultResponder)) groupsMigrated = true;
      g.defaultResponder = normalized;
      if (g.holds !== undefined || g.heldMessages !== undefined) {
        const before = JSON.stringify([g.holds, g.heldMessages]);
        pruneRoomHolds(g);
        if (JSON.stringify([g.holds, g.heldMessages]) !== before) groupsMigrated = true;
      }
      if (g.dm) {
        if (g.tasks !== undefined) {
          delete g.tasks;
          groupsMigrated = true;
        }
        continue;
      }
      if (!g.tasks?.length) {
        const initialTask: GroupTaskRecord = {
          threadId: g.threadId,
          title: this.firstUserLine(g.threadId) ?? UNTITLED_TASK,
          createdAt: g.createdAt,
          updatedAt: g.createdAt,
        };
        if (g.pinnedCwd !== undefined) initialTask.pinnedCwd = g.pinnedCwd;
        if (g.pinnedMessageId) initialTask.pinnedMessageId = g.pinnedMessageId;
        g.tasks = [initialTask];
        groupsMigrated = true;
      }
      let active = g.tasks.find((task) => task.threadId === g.threadId);
      if (!active) {
        active = g.tasks[0]!;
        g.threadId = active.threadId;
        groupsMigrated = true;
      }
      g.pinnedCwd = active.pinnedCwd;
      g.pinnedMessageId = active.pinnedMessageId;
      if (migrateGroupTaskRead(g, active)) groupsMigrated = true;
    }
    if (groupsMigrated) this.saveGroups();
    const clearModelCopies = !existsSync(THREAD_MODEL_COPIES_CLEARED) && !this.botsUnreadable;
    const fillAskedAts = !existsSync(ASKED_AT_FILLED) && !this.botsUnreadable;
    for (const b of this.bots) {
      if (b.projects?.some((project) => "modelSelection" in project)) {
        b.projects = b.projects.map(({ id, name, emoji }) => ({ id, name, ...(isProjectEmoji(emoji) ? { emoji } : {}) }));
        botsMigrated = true;
      }
      b.tasks ??= [];
      let active = b.tasks.find((task) => task.threadId === b.threadId);
      if (!active) {
        active = {
          threadId: b.threadId,
          title: this.firstUserLine(b.threadId) ?? UNTITLED_TASK,
          createdAt: b.createdAt,
          updatedAt: b.createdAt,
          resumeCursors: b.resumeCursors ?? {},
        };
        b.tasks.unshift(active);
        botsMigrated = true;
      }
      for (const task of b.tasks) {
        if (clearModelCopies && task.modelSelection !== undefined && task.openedBy?.pickedModel === undefined && sameModelSelection(task.modelSelection, b.modelSelection)) {
          delete task.modelSelection;
          botsMigrated = true;
        }
        if (!task.resumeCursors) {
          task.resumeCursors = task === active ? (b.resumeCursors ?? {}) : {};
          botsMigrated = true;
        }
        if (task.unread === undefined) {
          task.unread = task === active && b.unread;
          botsMigrated = true;
        }
        if (task.routineRunId && task.unread) {
          task.unread = false;
          botsMigrated = true;
        }
        if (task === active) {
          if (task.rewound === undefined && b.rewound !== undefined) {
            task.rewound = b.rewound;
            botsMigrated = true;
          }
          if (task.pinnedMessageId === undefined && b.pinnedMessageId !== undefined) {
            task.pinnedMessageId = b.pinnedMessageId;
            botsMigrated = true;
          }
        }
        if (task.approvalMode !== undefined && !isApprovalMode(task.approvalMode)) {
          delete task.approvalMode;
          botsMigrated = true;
        }
        if (task.busy !== undefined || task.activity !== undefined || task.turnStartedAt !== undefined) botsMigrated = true;
        task.busy = false;
        task.activity = "idle";
        task.turnStartedAt = undefined;
      }
      this.mirrorActiveTask(b, active);
      b.unread = b.tasks.some(taskCountsAsBotUnread);
    }
    if (botsMigrated) this.saveBots();
    legacyWork?.done();
    if (clearModelCopies) writeFileAtomic(THREAD_MODEL_COPIES_CLEARED, "Threads follow their bot's model; the copies older builds made are cleared.\n", { mode: 0o600 }); if (stampRouting) stampTaskRoutingMigrated();
    const knownThreads = new Set([
      ...this.bots.flatMap((b) => [b.threadId, ...(b.tasks ?? []).map((task) => task.threadId)]),
      ...this.groups.flatMap((group) => [group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)]),
    ]);
    for (const threadId of knownThreads) {
      const legacyFile = messagesFile(threadId);
      if (existsSync(legacyFile)) mdb.readThread(threadId, legacyFile);
    }
    // After the transcript migration, so each stamp sees its thread's newest message.
    this.repairThreadUpdatedAts();
    if (fillAskedAts) this.fillTaskAskedAts();
    // After the roster loads, so identity resolution sees which opener ids are live.
    this.repairDuplicatePairConversations();
    this.registeringInitialSections = false;
    if (botsLoaded) recoverDesktopDeletions(this.bots, this.desktopReceipts);
  }

  /** In memory only: message writes must not rewrite bots.json. */
  private noteThreadActivity(threadId: string, at: number, forOrder = false, orderAt = at): void {
    if (!Number.isFinite(at)) return;
    this.threadOwners.visit(this.bots, this.groups, threadId, (kind, id, task) => {
      this.registry.changedInPlace({ kind, id }, threadId);
      task.updatedAt = Math.max(task.updatedAt ?? 0, at);
      if (forOrder) task.lastThreadOrderAt = Math.max(task.lastThreadOrderAt ?? 0, orderAt);
    });
  }

  /** Never moves a stamp backwards: a clock skew must not reshuffle the list on every boot. */
  private repairThreadUpdatedAts(): void {
    const botTasks = this.bots.flatMap((bot) => bot.tasks ?? []);
    const groupTasks = this.groups.flatMap((group) => group.tasks ?? []);
    const latest = mdb.latestMessageAts([...botTasks, ...groupTasks].map((task) => task.threadId));
    const latestOrder = mdb.latestMessageAts([...botTasks, ...groupTasks].map((task) => task.threadId), true);
    let botsDirty = false;
    let groupsDirty = false;
    const repair = (task: { threadId: string; createdAt: number; updatedAt?: number; lastThreadOrderAt?: number }) => {
      const fromMessages = latest.get(task.threadId);
      const next = fromMessages !== undefined && (task.updatedAt === undefined || fromMessages > task.updatedAt)
        ? fromMessages
        : task.updatedAt ?? task.createdAt;
      const fromOrder = latestOrder.get(task.threadId);
      const orderAt = fromOrder === undefined ? task.lastThreadOrderAt : Math.max(task.lastThreadOrderAt ?? task.createdAt, fromOrder);
      const changed = task.updatedAt !== next || task.lastThreadOrderAt !== orderAt;
      task.updatedAt = next;
      task.lastThreadOrderAt = orderAt;
      return changed;
    };
    for (const task of botTasks) if (repair(task)) botsDirty = true;
    for (const task of groupTasks) if (repair(task)) groupsDirty = true;
    if (botsDirty) this.saveBots();
    if (groupsDirty) this.saveGroups();
  }

  private fillTaskAskedAts(): void {
    const tasks = this.bots.flatMap((bot) => bot.tasks ?? []).filter((task) => task.askedAt === undefined && !task.routineRunId);
    const asked = mdb.latestPersonLineAts(tasks.map((task) => task.threadId));
    for (const task of tasks) {
      const at = asked.get(task.threadId);
      if (at !== undefined) task.askedAt = at;
    }
    if (asked.size) this.saveBots();
    writeFileAtomic(ASKED_AT_FILLED, "Threads from before askedAt have it from the lines people wrote there.\n", { mode: 0o600 });
  }

  private openerIdentity(openedBy: TaskOpenedBy): string {
    if (this.bot(openedBy.botId)) return openedBy.botId;
    const named = this.bots.filter((bot) => bot.name === openedBy.name);
    return named.length === 1 ? named[0].id : openedBy.botId;
  }

  /** At most one live pair row per (recipient, sender identity); extra rows become closed plain threads, never deleted. */
  private repairDuplicatePairConversations(): void {
    let botsDirty = false;
    type SweepTask = { openedBy?: TaskOpenedBy; closedBy?: TaskClosedBy };
    const sweep = (tasks: SweepTask[] | undefined, repaired: () => void) => {
      const pairs = new Map<string, SweepTask[]>();
      for (const task of tasks ?? []) {
        const by = task.openedBy;
        if (by?.kind !== "pair" || task.closedBy) continue;
        const identity = this.openerIdentity(by);
        pairs.set(identity, [...(pairs.get(identity) ?? []), task]);
      }
      for (const rows of pairs.values()) {
        for (const duplicate of rows.slice(1)) {
          const by = duplicate.openedBy!;
          const identity = this.openerIdentity(by);
          const { kind: _kind, ...opened } = by;
          duplicate.openedBy = opened;
          duplicate.closedBy = {
            botId: identity,
            name: this.bot(identity)?.name ?? by.name,
            at: Date.now(),
          };
          repaired();
        }
      }
    };
    for (const bot of this.bots) sweep(bot.tasks, () => { botsDirty = true; });
    if (botsDirty) this.saveBots();
  }

  private commitBotChange(bot: BotRecord, action: string, threads: ThreadChange, change: () => void, onRollback?: () => void, bookkeeping: boolean | "later" = false) {
    commitRegistryChange(bot, "bots.json", action, () => saveThreadChange(this.registry, { kind: "bot", id: bot.id }, threads, bookkeeping === "later" ? "later" : bookkeeping ? "pass" : "now", () => this.saveBots()), change, onRollback, threads.touched);
  }
  private commitGroupChange(group: GroupRecord, action: string, threads: ThreadChange, change: () => void) {
    commitRegistryChange(group, "groups.json", action, () => saveThreadChange(this.registry, { kind: "group", id: group.id }, threads, "now", () => this.saveGroups()), change, undefined, threads.touched);
  }
  private saveBotThread(botId: string, threadId: string | undefined, durability: RegistryDurability) { this.registry.upsertThread({ kind: "bot", id: botId }, threadId, durability, () => this.saveBots()); } /** A thread of `botId` changed in place outside the Store, with no save of its own: it goes with the bot's next save. */ threadChangedInPlace(botId: string, threadId: string): void { this.registry.changedInPlace({ kind: "bot", id: botId }, threadId); }
  private saveBots(bots: BotRecord[] = this.bots, registerSections = true) {
    if (registerSections) this.rememberSections([...this.bots, ...bots].map((bot) => bot.section));
    this.registry.writeBots(withDesktopReceipts(bots, this.desktopReceipts), bots === this.bots && !this.desktopReceipts.size);
  }
  private saveGroups(groups: GroupRecord[] = this.groups, registerSections = true) {
    if (registerSections) this.rememberSections(groups.map((group) => group.section));
    this.registry.writeGroups(groups);
  }
  get sections(): string[] { return readSections(); } /** A stable partial reorder of the departments (reorderSectionNames); null, and nothing changes, for a refused list. */
  reorderSections(names: readonly string[], first = false): string[] | null { const changed = reorderSectionNames(names, first); if (changed === null) return null; if (changed) this.emit({ type: "sections" }); return this.sections; }
  private rememberSections(names: (string | undefined)[]) {
    try {
      const added = ensureSections(names); // a name an older save left unregistered at startup is not a new department
      if (added.length) { this.emit({ type: "sections" }); if (!this.registeringInitialSections) grantNewDepartments(this, added); }
    } catch (error) {
      if (!this.registeringInitialSections) throw error;
      console.warn(`[teams] Startup could not register team names; saved teams and shared instructions were left unchanged: ${(error as Error).message}`);
    }
  }

  renameSection(name: string, nextName: string, computers?: TeamComputers, ignoreBusyBotId?: string): string | undefined {
    if (!name || !this.sections.includes(name)) return "No such department";
    nextName = nextName.trim();
    if (!nextName || nextName.length > 60 || [...nextName].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return "Department name must be 1 to 60 characters without control characters";
    if (name === nextName) return undefined;
    if (this.sections.includes(nextName) || computers?.forSection(nextName)) return "A department with that name already exists";
    const members = this.bots.filter(bot => sectionKey(bot.section) === name);
    const rooms = this.groups.filter(group => sectionKey(group.section) === name);
    const affected = this.bots.filter(bot => members.includes(bot) || bot.managedSections?.some(section => sectionKey(section) === name));
    if (affected.some(bot => bot.id !== ignoreBusyBotId && (bot.busy || bot.tasks?.some(task => task.busy))) || rooms.some(group => group.busyBotId)) {
      return "Stop this department's active work before renaming it";
    }
    // Removing an empty identity revokes its old grants, so recreating it cannot restore access.
    if (!members.length && !rooms.length && !computers?.forSection(name)) return this.changeEmptySection(name, nextName);
    const nextBots = this.bots.map(bot => ({ ...bot,
      ...(members.includes(bot) ? { section: nextName } : {}),
      ...(bot.managedSections ? { managedSections: [...new Set(bot.managedSections.map(section => sectionKey(section) === name ? nextName : section))] } : {}),
    }));
    const nextGroups = this.groups.map(group => rooms.includes(group) ? { ...group, section: nextName, ...(group.defaultKind === "department" && group.name === name ? { name: nextName } : {}) } : group);
    let computerChanged = false;
    try {
      // Register the new name only after saving, or the registry's duplicate-name check rejects this rename.
      this.saveBots(nextBots, false);
      this.saveGroups(nextGroups, false);
      computerChanged = computers?.renameSection(name, nextName) ?? false;
      changeEmptySection(name, nextName);
    } catch (error) {
      this.saveBots(this.bots, false);
      this.saveGroups(this.groups, false);
      if (computerChanged) computers!.renameSection(nextName, name);
      throw error;
    }
    // Mutate in place: schedulers and other consumers hold these objects.
    for (let i = 0; i < nextBots.length; i++) Object.assign(this.bots[i], nextBots[i]);
    for (let i = 0; i < nextGroups.length; i++) Object.assign(this.groups[i], nextGroups[i]);
    for (const bot of affected) this.emit({ type: "bot", botId: bot.id, threadIds: [] });
    for (const room of rooms) this.emit({ type: "group", groupId: room.id });
    this.emit({ type: "sections" });
    return undefined;
  }

  changeEmptySection(name: string, nextName: string | null): string | undefined {
    if (!this.sections.includes(name)) return "No such department";
    if ([...this.bots, ...this.groups].some((record) => sectionKey(record.section) === name)) {
      return "Move all bots (including archived bots) and group chats out of this department first";
    }
    if (nextName !== null && nextName !== name && this.sections.includes(nextName)) {
      return "A department with that name already exists";
    }
    if (nextName === name) return undefined;
    const revoked = this.bots.filter((bot) => bot.managedSections?.some((section) => sectionKey(section) === name));
    if (revoked.length) {
      const grants = new Map(revoked.map((bot) => [bot.id, bot.managedSections!.filter((section) => sectionKey(section) !== name)]));
      // Revoke durably before freeing the name, so recreating it can never revive its old grants.
      this.saveBots(this.bots.map((bot) => grants.has(bot.id) ? { ...bot, managedSections: grants.get(bot.id)! } : bot));
      for (const bot of revoked) bot.managedSections = grants.get(bot.id)!;
      for (const bot of revoked) this.emit({ type: "bot", botId: bot.id, threadIds: [] });
    }
    changeEmptySection(name, nextName);
    this.emit({ type: "sections" });
    return undefined;
  }

  deleteSection(name: string): string | undefined {
    if (!name || !this.sections.includes(name)) return "No such department";
    const members = this.bots.filter(bot => sectionKey(bot.section) === name);
    const rooms = this.groups.filter(group => sectionKey(group.section) === name);
    if (members.some(bot => bot.busy || bot.tasks?.some(task => task.busy)) || rooms.some(group => group.busyBotId)) {
      return "Stop this department's active work before deleting it";
    }
    const nextBots = this.bots.map(bot => ({ ...bot,
      ...(sectionKey(bot.section) === name ? reshowWhenMoved(bot, { section: undefined }) : {}),
      ...(bot.managedSections ? { managedSections: bot.managedSections.filter(section => sectionKey(section) !== name) } : {}),
    }));
    if (chiefConflict(nextBots)) {
      return "General already has a Chief of Staff. Move or change this department's Chief before deleting it";
    }
    const nextGroups = this.groups.map(group => sectionKey(group.section) === name ? { ...group, section: undefined } : group);
    try {
      this.saveBots(nextBots);
      this.saveGroups(nextGroups);
      changeEmptySection(name, null);
    } catch (error) {
      this.saveBots();
      this.saveGroups();
      throw error;
    }
    for (let i = 0; i < nextBots.length; i++) Object.assign(this.bots[i], nextBots[i]);
    for (let i = 0; i < nextGroups.length; i++) Object.assign(this.groups[i], nextGroups[i]);
    for (const bot of this.bots) this.emit({ type: "bot", botId: bot.id, threadIds: [] });
    for (const group of rooms) this.emit({ type: "group", groupId: group.id });
    this.emit({ type: "sections" });
    return undefined;
  }

  onChange(listener: (change: StoreChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(change: StoreChange) {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(change);
      } catch (error) {
        console.error("store: change listener threw", error);
      }
    }
  }

  group(id: string): GroupRecord | undefined {
    return this.groups.find((g) => g.id === id);
  }

  groupByThread(threadId: string): GroupRecord | undefined {
    return this.groups.find(
      (group) => group.threadId === threadId || group.tasks?.some((task) => task.threadId === threadId),
    );
  }

  createGroup(
    name: string,
    memberIds: string[],
    dm = false,
    section?: string,
    setup?: {
      bulletin?: string;
      defaultResponder?: GroupDefaultResponder;
      peopleOnly?: true; completed?: boolean; id?: string; threadId?: string; defaultKind?: GroupRecord["defaultKind"]; crossDepartment?: boolean;
    },
  ): GroupRecord {
    this.rememberSections([section]);
    const threadId = setup?.threadId ?? newId();
    const createdAt = Date.now();
    const group: GroupRecord = {
      id: setup?.id ?? newId(),
      threadId,
      name,
      memberIds,
      defaultResponder: dm ? { kind: "mentions" } : normalizeGroupDefaultResponder(setup?.defaultResponder, memberIds, false),
      bulletin: setup?.bulletin ?? "",
      unread: false,
      createdAt,
      dm: dm || undefined,
      busyBotId: null,
      ...(setup?.peopleOnly ? { peopleOnly: true } : {}),
      section, ...(setup?.defaultKind ? { defaultKind: setup.defaultKind } : {}), ...(setup?.crossDepartment ? { crossDepartment: true } : {}),
    };
    if (!dm) {
      group.tasks = [{ threadId, title: UNTITLED_TASK, createdAt, updatedAt: createdAt }];
      group.setupCompletedAt = setup?.completed ? createdAt : null;
      group.setupSkippedAt = null;
    }
    saveRegistryFor("groups.json", dm ? "the new chat" : "the new room", () => this.saveGroups([group, ...this.groups]));
    this.groups.unshift(group);
    this.emit({ type: "group", groupId: group.id });
    return group;
  }

  dmGroup(a: string, b: string): GroupRecord | undefined {
    return this.groups.find(
      (g) => g.dm && g.memberIds.length === 2 && g.memberIds.includes(a) && g.memberIds.includes(b),
    );
  }

  patchGroup(id: string, patch: Partial<Pick<GroupRecord, "name" | "memberIds" | "defaultResponder" | "bulletin" | "description" | "unread" | "lastReadMessageId" | "busyBotId" | "cwd" | "pinnedMessageId" | "section" | "defaultKind" | "crossDepartment" | "setupCompletedAt" | "setupSkippedAt" | "audienceFloor" | "installedPackage" | "turnTimeoutMinutes" | "turnsPerMember" | "holds" | "heldMessages" | "peopleOnly">>): GroupRecord | null {
    const group = this.group(id);
    if (!group) return null;
    if (Object.prototype.hasOwnProperty.call(patch, "section")) {
      this.rememberSections([patch.section]);
    }
    const { busyBotId, ...stored } = patch;
    if (Object.prototype.hasOwnProperty.call(patch, "busyBotId")) {
      if (busyBotId && busyBotId !== group.busyBotId) group.turnStartedAt = Date.now();
      else if (!busyBotId) delete group.turnStartedAt;
      group.busyBotId = busyBotId ?? null;
    }
    this.commitGroupChange(group, group.dm ? "the chat's settings" : "the room's settings", ownerChanged, () => {
      Object.assign(group, stored);
      syncGroupReadPatch(group, stored);
      if (Object.prototype.hasOwnProperty.call(stored, "turnTimeoutMinutes") && stored.turnTimeoutMinutes == null) {
        delete group.turnTimeoutMinutes;
      }
      if (!group.dm && Object.prototype.hasOwnProperty.call(stored, "pinnedMessageId")) {
        const active = this.activeGroupTask(group.id);
        if (active) active.pinnedMessageId = stored.pinnedMessageId;
      }
      group.defaultResponder = normalizeGroupDefaultResponder(group.defaultResponder, group.memberIds, Boolean(group.dm));
      if (Object.prototype.hasOwnProperty.call(stored, "memberIds")) pruneRoomHolds(group);
    });
    this.emit({ type: "group", groupId: group.id });
    return group;
  }

  private deleteThreadRecord(threadId: string, botId?: string) {
    this.threads.delete(threadId); discardNativeLog(threadId);
    for (const file of [
      messagesFile(threadId),
      `${messagesFile(threadId)}.imported`,
      join(EVENTS_DIR, `${threadId}.ndjson`),
      join(NATIVE_DIR, `${threadId}.ndjson`),
    ]) try { removeThreadLog(file); } catch {}
    this.emit({ type: "thread.deleted", threadId, ...(botId ? { botId } : {}) });
  }
  private deleteThreadRecords(threadIds: Iterable<string>, dbAlreadyDeleted = false, botId?: string) {
    const ids = [...threadIds], gone: string[] = [];
    if (!dbAlreadyDeleted) mdb.deleteThreads(ids);
    try { for (const id of ids) { this.deleteThreadRecord(id, botId); gone.push(id); } } finally { this.emit({ type: "threads.deleted", threadIds: gone }); }
  }

  deleteGroup(id: string): boolean {
    const group = this.group(id);
    if (!group) return false;
    const remaining = this.groups.filter((g) => g.id !== id); this.threadsGoing([group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)]);
    saveRegistryFor("groups.json", group.dm ? "the chat deletion" : "the room deletion", () => this.registry.deleteOwner({ kind: "group", id }, () => this.saveGroups(remaining)));
    this.groups = remaining;
    this.deleteThreadRecords(new Set([group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)]));
    this.emit({ type: "group.deleted", groupId: id });
    return true;
  }

  reconcileInterruptedGroupGoals(
    resolve?: (
      runId: string,
      threadId: string,
    ) => {
      status: Exclude<GroupGoalRunCardData["status"], "working">;
      detail: string;
      finishedAt: number;
    } | null,
    fallbackDetail = "OpenMausBot restarted before this goal finished.",
    fallbackFinishedAt = Date.now(),
  ): number {
    const ownedThreadIds = new Set<string>(this.bots.flatMap((bot) => (bot.tasks ?? []).map((task) => task.threadId)));
    for (const group of this.groups) {
      ownedThreadIds.add(group.threadId);
      for (const task of group.tasks ?? []) ownedThreadIds.add(task.threadId);
    }
    let recovered = 0;
    for (const hit of mdb.workingGoalRunMessages()) {
      if (!ownedThreadIds.has(hit.threadId) || !hit.message.goalRun) continue;
      const resolution = resolve?.(hit.message.goalRun.runId, hit.threadId) ?? {
        status: "failed" as const,
        detail: fallbackDetail,
        finishedAt: fallbackFinishedAt,
      };
      const state = resolution.status === "needs-input"
        ? "needs your input"
        : resolution.status === "limit-reached"
          ? "reached its turn limit"
          : resolution.status;
      this.patchMessage(hit.threadId, hit.message.id, {
        text: `Goal ${state}: ${resolution.detail}`,
        goalRun: {
          ...hit.message.goalRun,
          status: resolution.status,
          detail: resolution.detail,
          finishedAt: resolution.finishedAt,
        },
      });
      recovered += 1;
    }
    return recovered;
  }

  groupTasks(groupId: string): GroupTaskRecord[] { return groupTasks(this.group(groupId)); }

  activeGroupTask(groupId: string): GroupTaskRecord | undefined { return activeGroupTask(this.group(groupId)); }

  groupTaskByThread(groupId: string, threadId: string): GroupTaskRecord | undefined {
    return groupTaskByThread(this.group(groupId), threadId);
  }

  markGroupThreadUnread(groupId: string, threadId: string, unread: boolean, lastReadMessageId?: string, manual = false): GroupRecord | null {
    const group = this.group(groupId);
    if (group?.dm && group.threadId === threadId) return this.patchGroup(groupId, { unread, ...(!unread && lastReadMessageId ? { lastReadMessageId } : {}) });
    const task = this.groupTaskByThread(groupId, threadId);
    if (!group || !task) return null;
    this.commitGroupChange(group, "the thread's read state", threadChanged(task), () => {
      if (manual && unread) delete task.archiveReadId;
      setGroupTaskRead(group, task, unread, lastReadMessageId, manual);
    });
    this.emit({ type: "group", groupId });
    return group;
  }

  createGroupTask(groupId: string, title?: string, activate = true, creationKey?: string, openedByBotId?: string): GroupTaskRecord | null {
    const group = this.group(groupId);
    if (!group || group.dm) return null;
    const task: GroupTaskRecord = { ...newTaskIdentity(title?.trim().slice(0, 80) || UNTITLED_TASK, creationKey), ...(openedByBotId ? { openedByBotId } : {}) };
    this.commitGroupChange(group, "the new thread", threadAdded(task), () => {
      group.tasks = [task, ...(group.tasks ?? [])];
      if (activate) mirrorActiveGroupTask(group, task);
    });
    this.emit({ type: "group", groupId });
    return task;
  }

  forkGroupTask(groupId: string, sourceThreadId: string, messageId: string | undefined): GroupTaskRecord | null {
    const group = this.group(groupId);
    const source = this.groupTaskByThread(groupId, sourceThreadId);
    if (!group || !source) return null;
    const task = createGroupFork(source, this.activePath(sourceThreadId), messageId,
      (created) => this.commitGroupChange(group, "the forked thread", threadAdded(created), () => { group.tasks = [created, ...(group.tasks ?? [])]; }));
    if (task) this.emit({ type: "group", groupId });
    return task;
  }

  switchGroupTask(groupId: string, threadId: string): GroupRecord | null {
    const group = this.group(groupId);
    const task = taskIn(group?.tasks, threadId);
    if (!group || group.dm || !task) return null;
    this.commitGroupChange(group, "the thread switch", threadChanged(task), () => mirrorActiveGroupTask(group, task));
    this.emit({ type: "group", groupId });
    return group;
  }

  patchGroupTask(groupId: string, threadId: string, patch: GroupTaskPatch): GroupTaskRecord | null {
    const group = this.group(groupId);
    const task = this.groupTaskByThread(groupId, threadId);
    if (!group || !task) return null;
    this.commitGroupChange(group, "the thread change", threadChanged(task), () => {
      if (patch.title !== undefined) Object.assign(task, { title: patch.title.trim().slice(0, 80) || UNTITLED_TASK, titleMode: patch.titleMode ?? "manual" });
      if (patch.pinned) task.pinned = true; else if (patch.pinned === false) delete task.pinned; if (patch.activity) task.activity = patch.activity; else if (patch.activity === null) delete task.activity; applyGroupTaskPinnedMessage(group, task, patch);
      if (patch.archivedAt === null) delete task.archiveReadId;
      else if (patch.archivedAt !== undefined && task.archivedAt === undefined && patch.archiveReadId) task.archiveReadId = patch.archiveReadId;
      for (const key of ["turnTimeoutMinutes", "archivedAt"] as const) if (patch[key] === null) delete task[key]; else if (patch[key] !== undefined) task[key] = patch[key];
      if (patch.closed) Object.assign(task, { closedAt: patch.closed.at, closedBy: structuredClone(patch.closed.by) }); else if (patch.closed === null) { delete task.closedAt; delete task.closedBy; }
      if (patch.owner) task.owner = structuredClone(patch.owner); else if (patch.owner === null) delete task.owner;
    });
    this.emit({ type: "group", groupId });
    return task;
  }

  titleGroupTaskFromFirstMessage(groupId: string, text: string, threadId?: string): GroupTaskRecord | null {
    const group = this.group(groupId), title = titleFromMessage(text);
    const task = threadId ? this.groupTaskByThread(groupId, threadId) : this.activeGroupTask(groupId);
    if (!group || !task || task.titleMode === "manual" || task.titleFromFirstMessage || task.title !== UNTITLED_TASK || title === UNTITLED_TASK) return null;
    this.commitGroupChange(group, "the thread's title", threadChanged(task), () => {
      task.title = title;
      Object.assign(task, { titleFromFirstMessage: true, titleMode: "automatic" });
    });
    this.emit({ type: "group", groupId });
    return task;
  }

  retitleGroupTask(groupId: string, threadId: string, machineTitle: string, title: string): GroupTaskRecord | null {
    const task = this.groupTaskByThread(groupId, threadId);
    if (!task || task.titleMode === "manual" || task.title !== machineTitle) return null;
    return this.patchGroupTask(groupId, threadId, { title: threadTitleFrom(title), titleMode: "automatic" });
  }

  deleteGroupTask(groupId: string, threadId: string): GroupRecord | null {
    const result = this.deleteGroupTasks(groupId, [threadId]);
    return result?.deleted.length ? result.group : null;
  }

  /** Null when nothing may go: no such channel, a bot-to-bot channel, or a request that would leave it with no task. */
  deleteGroupTasks(groupId: string, threadIds: string[]): { group: GroupRecord; deleted: string[]; missing: string[] } | null {
    const group = this.group(groupId);
    if (!group || group.dm || !group.tasks) return null;
    const present = new Set(group.tasks.map((task) => task.threadId));
    const unique = [...new Set(threadIds)];
    const deleted = unique.filter((id) => present.has(id));
    const missing = unique.filter((id) => !present.has(id));
    if (deleted.length >= group.tasks.length) return null;
    if (!deleted.length) return { group, deleted, missing };
    const doomed = new Set(deleted); this.threadsGoing(deleted);
    mdb.deleteThreads(deleted, () => this.commitGroupChange(group, "the thread deletion", threadsGone(deleted), () => {
      group.tasks = group.tasks!.filter((task) => !doomed.has(task.threadId));
      if (doomed.has(group.threadId)) mirrorActiveGroupTask(group, group.tasks[0]!);
      refreshGroupUnread(group);
    }));
    this.deleteThreadRecords(deleted, true);
    this.emit({ type: "group", groupId });
    return { group, deleted, missing };
  }

  setReaction(threadId: string, messageId: string, by: string, reaction: Omit<NonNullable<Message["reactions"]>[number], "by"> | null): Message | null {
    const existing = this.messagesFor(threadId).find((m) => m.id === messageId);
    if (!existing) return null;
    const next = [...(existing.reactions ?? []).filter((r) => r.by !== by), ...(reaction ? [{ ...reaction, by }] : [])];
    return this.patchMessage(threadId, messageId, { reactions: next.length ? next : undefined });
  }

  private thread(threadId: string): ThreadState {
    return this.threads.get(threadId) ?? this.threads.load(threadId, mdb.readThread(threadId, messagesFile(threadId)));
  }

  private busyThreadIds(): Set<string> {
    const busy = new Set<string>();
    for (const bot of this.bots) {
      if (bot.busy) busy.add(bot.threadId);
      for (const task of bot.tasks ?? []) if (task.busy) busy.add(task.threadId);
    }
    for (const group of this.groups) {
      if (group.busyBotId) for (const threadId of [group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)]) busy.add(threadId);
    }
    return busy;
  }

  messagesFor(threadId: string): Message[] { return this.thread(threadId).messages; }
  message(threadId: string, messageId: string): Message | undefined { const loaded = this.threads.get(threadId); return loaded ? loaded.messages.find((m) => m.id === messageId) : mdb.readMessage(threadId, messageId) ?? undefined; }
  messageBySendId(threadId: string, sendId: string): Message | undefined { const loaded = this.threads.get(threadId); if (loaded) return loaded.messages.find((m) => m.sendId === sendId); return mdb.readMessageBySendId(threadId, sendId) ?? (existsSync(messagesFile(threadId)) ? this.messagesFor(threadId).find((m) => m.sendId === sendId) : undefined); }
  appMessagesFor(threadId: string): Message[] { const loaded = this.threads.get(threadId); if (loaded) return loaded.messages.filter((m) => m.kind === "app"); return existsSync(messagesFile(threadId)) ? this.messagesFor(threadId).filter((m) => m.kind === "app") : mdb.readThreadAppMessages(threadId); }
  newestMessageId(threadId: string): string | undefined { return newestMessageId(threadId, this.threads.get(threadId)); }

  messagesBefore(threadId: string, before: string, limit: number) {
    return messagesBefore(threadId, before, limit, this.threads.get(threadId), () => this.thread(threadId));
  }

  /** Legacy rows without a parentId chain only on a full load, so a bounded page missing that context falls back to one. */
  messagesTail(threadId: string, limit: number): { messages: Message[]; hasMore: boolean; activeLeafId: string | null } {
    let state = this.threads.get(threadId);
    if (!state) {
      const tail = mdb.readThreadTail(threadId, messagesFile(threadId), limit);
      const legacyRows = tail.hasMore !== undefined && tail.messages.some((m) => m.parentId === undefined);
      if (tail.hasMore === true && !legacyRows) {
        return { messages: tail.messages, hasMore: true, activeLeafId: tail.activeLeafId || (tail.messages.at(-1)?.id ?? lastMessageId(threadId)) };
      }
      state = this.threads.load(threadId, legacyRows ? mdb.readThread(threadId, messagesFile(threadId)) : tail);
    }
    const { messages, activeLeafId } = state;
    const start = Math.max(0, messages.length - limit);
    return { messages: messages.slice(start), hasMore: start > 0, activeLeafId };
  }

  importTranscript(threadId: string, messages: Message[], activeLeafId: string | null, relinked?: ReadonlyArray<{ id: string; parentId: string | null }>): void {
    if (!relinked && this.messagesFor(threadId).length) throw new Error("Cannot import over an existing conversation");
    mdb.importThread(threadId, messages, activeLeafId, relinked);
    this.threads.delete(threadId);
    const newest = messages.reduce((max, message) => Math.max(max, message.at), Number.NEGATIVE_INFINITY);
    const newestOrder = messages.reduce((max, message) => movesThreadToTop(message) ? Math.max(max, message.turnCompletedAt ?? message.at) : max, Number.NEGATIVE_INFINITY);
    if (Number.isFinite(newest)) this.noteThreadActivity(threadId, newest, Number.isFinite(newestOrder), newestOrder);
  }

  activeLeaf(threadId: string): string | null { return this.thread(threadId).activeLeafId; }
  activePath(threadId: string, branchLeafId?: string): Message[] {
    const t = this.thread(threadId), leaf = branchLeafId ?? t.activeLeafId;
    return isLinearPath(t, leaf) ? t.messages.slice() : branchPath(t.messages, leaf);
  }

  /** The newest rows of activePath, back at least to each of `messageIds` that is on it. */
  activePathBackTo(threadId: string, messageIds: readonly string[]): readonly JudgedRow[] { return openCardPath(this.threads, threadId, messageIds) ?? this.activePath(threadId); }

  /** activePath from its newest message back, read only as far as the caller goes. */
  branchEnd(threadId: string): BranchEnd { return branchEnd(this.threads, threadId); }

  markTerminalAssistantMessage(threadId: string, turnId: string, assess?: (reply: string) => Pick<Message, "text" | "checkedFile" | "turnSucceeded">): Message | null {
    const t = this.thread(threadId);
    const path = isLinearPath(t) ? t.messages : branchPath(t.messages, t.activeLeafId);
    const message = path.findLast((m) => m.role === "bot" && m.kind === "text" && m.turnId === turnId);
    if (!message || message.turnTerminal) return message ?? null;
    return this.patchMessage(threadId, message.id, { ...assess?.(message.text ?? ""), turnTerminal: true, turnCompletedAt: Date.now() });
  }

  private messageBotId(threadId: string, message: Pick<Message, "role" | "from">): string | undefined {
    return message.role === "bot" ? message.from?.botId ?? this.botByThread(threadId)?.id : undefined;
  }

  appendMessage(threadId: string, message: Omit<Message, "id" | "at"> & { at?: number }, command?: Command): Message {
    const t = this.thread(threadId);
    const full: Message = { id: newId(), at: Date.now(), parentId: t.activeLeafId, ...redactBotAuthored(withOrigin(message), this.messageBotId(threadId, message)) };
    const persist = () => { mdb.appendMessage(threadId, full); return full; };
    const committed = command ? runCommand(command, persist) : persist();
    if (committed.id !== full.id) return committed;
    t.messages.push(full); this.threads.grew(threadId, full);
    t.activeLeafId = full.id;
    if (full.kind === "screen") {
      for (const pruned of this.pruneScreenFrames(t, threadId)) {
        mdb.updateMessage(threadId, pruned);
        this.emit({ type: "message.patch", threadId, message: pruned });
      }
    }
    this.noteThreadActivity(threadId, full.at, movesThreadToTop(full), full.turnCompletedAt ?? full.at);
    this.emit({ type: "message", threadId, message: full }); afterNewLine(this, threadId, full);
    if (full.role === "user" && full.kind === "text") this.dismissOnboardingCard(threadId);
    return full;
  }

  insertMessageAfter(threadId: string, anchorId: string | undefined, message: Omit<Message, "id" | "at">): Message {
    const t = this.thread(threadId);
    const anchorExists = anchorId !== undefined && t.messages.some((m) => m.id === anchorId);
    if (!anchorExists || t.activeLeafId === anchorId) return this.appendMessage(threadId, message);
    const full: Message = { id: newId(), at: Date.now(), ...redactBotAuthored(withOrigin(message), this.messageBotId(threadId, message)), parentId: anchorId };
    const children = t.messages.filter((m) => m.parentId === anchorId);
    t.messages.push(full); this.threads.grew(threadId, full);
    mdb.insertMessage(threadId, full);
    if (full.kind === "screen") {
      for (const pruned of this.pruneScreenFrames(t, threadId)) {
        mdb.updateMessage(threadId, pruned);
        this.emit({ type: "message.patch", threadId, message: pruned });
      }
    }
    this.noteThreadActivity(threadId, full.at, movesThreadToTop(full), full.turnCompletedAt ?? full.at);
    this.emit({ type: "message", threadId, message: full }); afterNewLine(this, threadId, full);
    // After the insert, so no client ever sees two siblings claiming the same parent.
    for (const child of children) this.patchMessage(threadId, child.id, { parentId: full.id });
    return full;
  }

  dismissOnboardingCard(threadId: string): Message | null {
    const t = this.thread(threadId);
    const card = t.messages.find(
      (message) => message.kind === "options" && message.card && !message.card.requestId && !message.card.dismissed,
    );
    if (!card?.card) return null;
    return this.patchMessage(threadId, card.id, { card: { ...card.card, dismissed: true } });
  }

  private pruneScreenFrames(t: { messages: Message[] }, threadId: string, keep = 4): Message[] {
    const pruned: Message[] = [];
    let seen = 0;
    for (let i = t.messages.length - 1; i >= 0 && seen < t.messages.length; i--) {
      const m = t.messages[i];
      if (m.kind !== "screen" || !m.png) continue;
      seen += 1;
      if (seen > keep) {
        this.threads.grew(threadId, { ...m, png: undefined }, m); m.png = undefined;
        pruned.push(m);
      }
    }
    return pruned;
  }

  branchMessage(threadId: string, sourceId: string, text: string, sendId?: string, sender?: Message["sender"], dataContext?: Message["dataContext"], from?: Pick<Message, "via" | "apiAsOwner" | "attachments">): Message | null {
    const t = this.thread(threadId);
    const source = t.messages.find((m) => m.id === sourceId);
    if (!source) return null;
    const full: Message = withOrigin({
      id: newId(),
      at: Date.now(),
      role: "user", kind: "text",
      text,
      parentId: source.parentId ?? null,
      replyToId: source.replyToId,
      ...(source.telegramReplyContext ? { telegramReplyContext: source.telegramReplyContext } : {}),
      ...(source.reaction && source.text === text ? { reaction: source.reaction } : {}),
      // Regenerate and Try again send the stored words back: an automation's line stays the automation's.
      ...((source.automated === true || source.peerAsk || source.origin === "routine") && source.text?.trim() === text.trim() ? { ...(source.automated === true ? { automated: true } : {}), ...(source.peerAsk ? { peerAsk: source.peerAsk } : {}), ...(source.origin ? { origin: source.origin } : {}), ...(source.waitId ? { waitId: source.waitId } : {}) } : {}),
      ...(sendId ? { sendId } : {}), ...(sender ? { sender } : {}), ...(from ? {} : wordsSentAgain(source, text, sender)),
      ...(dataContext ? { dataContext } : {}), ...from,
    });
    mdb.appendMessage(threadId, full);
    t.messages.push(full); this.threads.grew(threadId, full); t.activeLeafId = full.id;
    this.noteThreadActivity(threadId, full.at, true);
    this.emit({ type: "message", threadId, message: full }); afterNewLine(this, threadId, full);
    // A client adopts a new message as its leaf only when it chains onto its leaf; a sibling needs this pointer.
    this.emit({ type: "thread", threadId, activeLeafId: full.id });
    return full;
  }

  setActiveLeaf(threadId: string, messageId: string): string | null {
    const t = this.thread(threadId);
    if (!t.messages.some((m) => m.id === messageId)) return null;
    const cur = branchLeafFrom(t.messages, messageId);
    mdb.setActiveLeaf(threadId, cur);
    t.activeLeafId = cur;
    this.emit({ type: "thread", threadId, activeLeafId: cur });
    return cur;
  }

  patchMessage(threadId: string, messageId: string, patch: Partial<Message>, command?: Command): Message | null {
    const t = this.thread(threadId);
    const idx = t.messages.findLastIndex((m) => m.id === messageId);
    if (idx === -1) return null;
    const merged = { ...t.messages[idx], ...patch, card: patch.card ?? t.messages[idx].card };
    const next = redactBotAuthored(merged, this.messageBotId(threadId, merged));
    // Persist before memory: a failed write must not mark a card answered that a restart shows pending.
    let applied = false;
    const persist = () => { mdb.updateMessage(threadId, next); applied = true; return next; };
    const committed = command ? runCommand(command, persist) : persist();
    if (!applied) return committed;
    if (!movesThreadToTop(t.messages[idx]) && movesThreadToTop(next)) this.noteThreadActivity(threadId, next.at, true, next.turnCompletedAt ?? next.at);
    const reopenedQueueId = patch.widget && !patch.widget.settled ? t.messages[idx].widget?.settled?.queueId : undefined;
    this.threads.grew(threadId, next, t.messages[idx]); t.messages[idx] = next;
    this.emit({ type: "message.patch", threadId, message: next, ...(reopenedQueueId ? { reopenedQueueId } : {}) });
    return next;
  }

  bot(id: string) {
    return this.bots.find((b) => b.id === id) ?? this.standIns.get(id) ?? null; } /** One of this place's own bots. Every method that changes a bot looks here and never among the stand-ins: a record with `home` is read-only on this place. */ private own(id: string) { return this.bots.find((b) => b.id === id) ?? null;
  }

  private readonly threadBots = createThreadBotIndex<BotRecord>();
  botByThread(threadId: string): BotRecord | null { return this.threadBots.find(this.bots, threadId); }

  private newBotSelection(requested?: ModelSelection): ModelSelection {
    return this.completeNewBotSelection(requested ?? this.defaultSelection());
  }

  createBot(
    profile: Partial<
      Pick<
        BotRecord,
        "name" | "title" | "description" | "soul" | "color" | "mascotExpression" | "mascotBody" | "mascotFaceColor" | "mascotBodyColor" | "mascotMaterial" | "modelSelection" | "section" | "cwd" | "visibility" | "toolScope" | "createdBy" | "reportsTo"
      >
    > = {},
    opts: {
      /** `settle` finishes the new bot's record (patchBot and the like) before its one save; a throw leaves no bot behind. */
      seedMessages?: boolean; id?: string; threadId?: string; beforeShown?: (bot: BotRecord) => void; settle?: (bot: BotRecord) => void;
    } = {},
  ): BotRecord {
    const toolScope = parseToolScope(profile.toolScope);
    if (!toolScope.ok) throw new Error(toolScope.error);
    this.rememberSections([profile.section]);
    const name = profile.name?.trim() || pickBotName(this.bots.map((b) => b.name));
    const section = sectionKey(profile.section);
    const bot: BotRecord = {
      id: opts.id ?? newId(),
      threadId: opts.threadId ?? newId(),
      name,
      title: profile.title ?? "",
      description: profile.description ?? "",
      soul: profile.soul ?? "",
      soulHash: soulHash(profile.soul ?? ""),
      notifications: true,
      color: profile.color ?? rotationColor(this.bots.length), mascotFaceColor: profile.mascotFaceColor ?? undefined, mascotBodyColor: profile.mascotBodyColor ?? undefined, mascotMaterial: profile.mascotMaterial ?? undefined,
      ...(profile.mascotExpression ? { mascotExpression: profile.mascotExpression } : {}),
      ...(profile.mascotBody ? { mascotBody: profile.mascotBody } : {}),
      ...this.newBotSharing(profile.visibility, newBotOwner(profile)),
      ...(toolScope.scope ? { toolScope: toolScope.scope } : {}),
      unread: false,
      modelSelection: this.newBotSelection(profile.modelSelection),
      resumeCursors: {},
      createdAt: Date.now(),
    };
    if (section) bot.section = section;
    if (profile.createdBy?.trim()) bot.createdBy = ownerEmail(profile.createdBy);
    if (profile.reportsTo?.trim()) bot.reportsTo = ownerEmail(profile.reportsTo);
    if (profile.cwd) bot.cwd = profile.cwd;
    bot.tasks = [{
      threadId: bot.threadId,
      title: UNTITLED_THREAD,
      createdAt: bot.createdAt,
      updatedAt: bot.createdAt, ...(opts.seedMessages !== false ? { lastThreadOrderAt: bot.createdAt } : {}),
      resumeCursors: {},
      unread: false,
      activity: "idle",
      busy: false,
    }];
    // Persist before publishing or greeting, so an interrupted creation cannot inherit tools.
    try { this.bots.unshift(bot); opts.settle?.(bot); this.saveBots(); } catch (error) {
      const at = this.bots.findIndex((made) => made.id === bot.id); if (at >= 0) this.bots.splice(at, 1);
      if (opts.settle) try { this.saveBots(); } catch { console.warn(`store: bot ${bot.id} was not finished and may reappear on restart`); } finally { this.emit({ type: "bot.deleted", botId: bot.id }); }
      throw error;
    }
    try { writeSoulMirror(bot.id, bot.soul ?? "", false); } catch (e) { console.warn(`[bot-folder] could not write SOUL.md mirror for ${bot.id}: ${(e as Error).message}`); }
    // Before its transcript: clients need the bot/thread mapping to place either message.
    opts.beforeShown?.(bot); this.emit({ type: "bot", botId: bot.id });
    if (opts.seedMessages !== false) {
      this.appendMessage(bot.threadId, { ...initialGreetingMessage(name, this.initialLanguage, !bot.soul?.trim() && !bot.description.trim(), this.personName()), at: bot.createdAt });
    }
    return bot;
  }

  applyTeamSetup(request: TeamSetupRequest, newBotApproval?: Exclude<ApprovalMode, "custom">, /** Per bot whose server list this changes, the selected-only servers it stays picked for; none for a bot it does not name. */ mcpOptIns?: ReadonlyMap<string, readonly string[]>): TeamSetupResult {
    const chief = this.own(request.botId);
    if (!chief) throw new Error("The requesting Chief no longer exists");
    if (chief.lastTeamSetupReceipt?.requestId === request.requestId) return chief.lastTeamSetupReceipt.result;
    const managedSections = [...new Set([...(chief.managedSections ?? []).filter((name) => !request.deleteEmptyTeams?.includes(name)), ...request.newTeams])];
    if (managedSections.length > 100 || managedSections.some((name) => name.trim() !== name || name.length > 60) ||
        request.newTeams.some((name) => !name) || (request.newTeams.length && !chief.chiefOfStaff)) throw new Error("Invalid reviewed Chief team scope");
    const nextBots = [...this.bots];
    const changed: BotRecord[] = [];
    for (const operation of request.operations) {
      const at = nextBots.findIndex((bot) => bot.id === operation.botId);
      let next: BotRecord;
      if (operation.action === "create") {
        if (at >= 0 || !operation.threadId || !operation.fields.name || !operation.fields.modelSelection) throw new Error("Invalid new bot in team setup");
        const createdAt = Date.now();
        const modelSelection = this.newBotSelection(operation.fields.modelSelection);
        next = { id: operation.botId, threadId: operation.threadId, name: operation.fields.name,
          title: "", description: "", soul: "", notifications: true, color: rotationColor(nextBots.length), unread: false,
          resumeCursors: {}, createdAt, ...operation.fields, modelSelection,
          ...(newBotApproval ? { approvalMode: newBotApproval } : {}), autoApprove: newBotApproval === "auto",
          ...sharedAsMaker(chief),
          // A Chief's new specialist reports to the Chief's own person.
          ...(botOwner(chief) ? { createdBy: botOwner(chief)! } : {}),
          tasks: [{ threadId: operation.threadId, title: UNTITLED_THREAD, createdAt, updatedAt: createdAt, resumeCursors: {},
            unread: false, activity: "idle", busy: false }],
        };
        Object.assign(next, appsFromCreator(chief, next));
        if (!next.cwd) delete next.cwd;
        nextBots.unshift(next);
      } else {
        if (at < 0) throw new Error("A setup target no longer exists");
        const previous = nextBots[at];
        next = { ...previous, ...reshowWhenMoved(previous, operation.fields) };
        if (operation.fields.modelSelection) { next.tasks = this.withDefaultModel(previous, operation.fields.modelSelection); delete next.newThreadModel; }
        nextBots[at] = next;
      }
      if (operation.fields.chiefOfStaff === false) delete next.managedSections; if (!Array.isArray(next.mcpServers)) delete next.mcpServers; if (operation.fields.mcpServers !== undefined) { const picked = mcpOptIns?.get(next.id); if (picked?.length) next.mcpOptIns = [...picked]; else delete next.mcpOptIns; } if (operation.fields.fallback?.length) next.fallback = structuredClone(operation.fields.fallback); else if (operation.fields.fallback) delete next.fallback; // Undo's "every enabled server"
      next.section = sectionKey(next.section) || undefined;
      if (operation.fields.soul !== undefined) { next.soulHash = soulHash(operation.fields.soul); next.soulDrift = false; }
      changed.push(next);
    }
    const result: TeamSetupResult = { state: "applied", newTeams: request.newTeams, ...(request.renameTeams?.length ? { renamedTeams: request.renameTeams } : {}), bots: changed.map((bot, index) => ({
      id: bot.id, name: bot.name, section: bot.section, modelSelection: structuredClone(bot.modelSelection), chiefOfStaff: Boolean(bot.chiefOfStaff),
      action: request.operations[index].action === "create" ? "created" : "updated",
    })) };
    const chiefAt = nextBots.findIndex((bot) => bot.id === chief.id);
    const nextChief = { ...nextBots[chiefAt], lastTeamSetupReceipt: { requestId: request.requestId, result, ...(request.renameTeams?.length || request.deleteEmptyTeams?.length || request.sectionOrder?.length ? { incomplete: true as const } : {}) } };
    // Only new teams the human review named may extend this Chief's reach.
    if (request.newTeams.length && nextChief.chiefOfStaff) {
      nextChief.managedSections = managedSections;
    }
    nextBots[chiefAt] = nextChief;
    this.saveBots(nextBots);
    this.bots = nextBots;
    for (const bot of changed) {
      try { writeSoulMirror(bot.id, bot.soul ?? ""); } catch (error) {
        console.warn(`[bot-folder] could not refresh reviewed setup mirror for ${bot.id}: ${(error as Error).message}`);
      }
      this.emit({ type: "bot", botId: bot.id });
    }
    this.emit({ type: "bot", botId: chief.id, threadIds: [] });
    return result;
  }

  private switchNeedsAsk(botId: string, threadId: string, from: ModelSelection, to: ModelSelection): boolean {
    if (from.instanceId === to.instanceId) return false;
    const thread = this.projectBotForTask(botId, threadId);
    return Boolean(thread) && modelSwitchNeedsAsk(approvalModeFor(thread!), this.driverKindOf(from.instanceId), this.driverKindOf(to.instanceId));
  }

  private withDefaultModel(bot: BotRecord, next: ModelSelection): TaskRecord[] | undefined {
    return bot.tasks?.map((task) => ({
      ...task,
      approvalMode: approvalModeFor(this.projectBotForTask(bot.id, task.threadId)!),
      autoApprove: task.autoApprove ?? bot.autoApprove,
      alwaysAllow: structuredClone(task.alwaysAllow ?? bot.alwaysAllow ?? []),
      ...(!task.modelSelection && resetContextOnModelChange(task, bot.modelSelection, next)),
      ...(task.modelSelection === undefined && this.switchNeedsAsk(bot.id, task.threadId, bot.modelSelection, next) ? structuredClone(ASK_NOW) : {}),
    }));
  }

  applyModelDefault(id: string, modelSelection: ModelSelection, checked?: Pick<BotRecord, "tasks" | "newThreadModel" | "bulkModelReceipt">): BotRecord | null {
    const previous = this.own(id); if (!previous) return null;
    const next: BotRecord = { ...previous, modelSelection: structuredClone(modelSelection), bulkModelReceipt: checked?.bulkModelReceipt, newThreadModel: checked?.newThreadModel, tasks: checked?.tasks ?? this.withDefaultModel(previous, modelSelection) };
    const active = checked?.tasks?.find(task => task.threadId === next.threadId); if (active) this.mirrorActiveTask(next, active);
    this.saveBots(this.bots.map((candidate) => candidate.id === id ? next : candidate));
    this.bots = this.bots.map((candidate) => candidate.id === id ? next : candidate);
    this.emit({ type: "bot", botId: id });
    return next;
  }
  desktopRemoved(label: string) { desktopRemoved(label, this.desktopReceipts); }
  deleteBot(id: string, setupRequest?: TeamSetupRequest, privateDesktop = false): boolean {
    const bot = this.own(id);
    if (!bot) return false;
    if (bot.defaultBot) throw Object.assign(new Error(defaultBotRefusal(bot.name)), { status: 409 });
    let nextBots = this.bots.filter((b) => b.id !== id); this.threadsGoing([bot.threadId, ...(bot.tasks ?? []).map((t) => t.threadId)]);
    if (setupRequest) {
      const chief = this.own(setupRequest.botId);
      if (!chief || chief.id === id || setupRequest.deletion?.botId !== id) throw new Error("The reviewed deletion no longer has a valid owner");
      const lastTeamSetupReceipt: NonNullable<BotRecord["lastTeamSetupReceipt"]> = { requestId: setupRequest.requestId, result: { state: "applied", newTeams: [], bots: [
        { id: bot.id, name: bot.name, action: "deleted" },
      ] } };
      nextBots = nextBots.map((candidate) => candidate.id === chief.id ? { ...candidate, lastTeamSetupReceipt } : candidate);
    }
    // Persist removal before deleting data: a failed save must leave the bot recoverable.
    saveDesktopDeletion(privateDesktop ? id : undefined, this.desktopReceipts, () => this.registry.deleteOwner({ kind: "bot", id }, () => this.saveBots(nextBots)));
    this.bots = nextBots;
    this.roomActivities.forget(id);
    const rooms = this.groups.filter((g) => !g.dm && g.memberIds.includes(id));
    for (const g of rooms) {
      g.memberIds = g.memberIds.filter((member) => member !== id);
      if (g.busyBotId === id) { g.busyBotId = null; delete g.turnStartedAt; }
      g.defaultResponder = normalizeGroupDefaultResponder(g.defaultResponder, g.memberIds, false);
    }
    if (rooms.length) {
      try { this.saveGroups(); } catch (error) { console.warn("store: room cleanup will retry on restart", error); }
    }
    this.deleteThreadRecords(new Set([bot.threadId, ...(bot.tasks ?? []).map((t) => t.threadId)]));
    try {
      rmSync(workspaceDir(id), { recursive: true, force: true });
    } catch {}
    try {
      rmSync(journalFile(id), { force: true });
    } catch {}
    mdb.deleteBotMemoryFiles(id);
    forgetBotMemoryJournal(id);
    try {
      rmSync(join(DATA_DIR, "skill-state", id), { recursive: true, force: true });
    } catch {}
    removeBotFolder(id);
    this.emit({ type: "bot.deleted", botId: id });
    for (const g of rooms) this.emit({ type: "group", groupId: g.id });
    return true;
  }
  /** A bot's saved main thread, after saving the one `keep` names for it: no save of its own, it goes with the bot's next one. */ keepMainThread(id: string, keep: (chosen?: string) => string | undefined): string | undefined { const saved = (record?: BotRecord | null) => (record?.mainThreadKept?.id && record.mainThreadKept.under === record.mainThreadChoice ? record.mainThreadKept.id : record?.mainThreadChoice), bot = this.own(id); if (bot?.mainThreadKept && bot.mainThreadKept.under !== bot.mainThreadChoice) { delete bot.mainThreadKept; saveRegistryFor("bots.json", "a main thread saved under an older choice", () => this.saveBotThread(id, undefined, "pass")); } const next = bot && keep(saved(bot)); if (!bot || !next) return saved(this.bot(id)); this.registry.changedInPlace({ kind: "bot", id }); bot.mainThreadKept = { id: next, under: bot.mainThreadChoice }; return next; }
  /** `touched`: threads the caller already changed in place, which this save's change then names too. */
  patchBot(id: string, input: Partial<BotRecord>, touched: readonly string[] = []): BotRecord | null {
    const bot = this.own(id);
    if (!bot) return null;
    const { patch, durable } = prepareBotPatch(bot, input);
    const toAsk = patch.modelSelection ? (bot.tasks ?? []).filter((task) => task.modelSelection === undefined &&
      this.switchNeedsAsk(id, task.threadId, bot.modelSelection, patch.modelSelection!)) : [];
    if (patch.modelSelection) for (const thread of bot.tasks ?? []) {
      if (!thread.modelSelection) Object.assign(thread, resetContextOnModelChange(thread, bot.modelSelection, patch.modelSelection));
    }
    // Revocations take effect in memory even when the disk write fails.
    Object.assign(bot, patch); if (patch.connectorScopes !== undefined) grantScopedApps(bot);
    for (const task of toAsk) Object.assign(task, structuredClone(ASK_NOW));
    const task = this.activeTask(id);
    if (task) for (const key of ["resumeCursors", "rewound", "pinnedMessageId"] as const) {
      if (Object.hasOwn(patch, key)) Object.assign(task, { [key]: structuredClone(patch[key]) });
    }
    const unreadTarget = Object.hasOwn(patch, "unread") && bot.tasks?.length ? unreadTargetTask(bot, task, patch.unread) : undefined;
    if (unreadTarget) { unreadTarget.unread = Boolean(patch.unread); if (unreadTarget.snoozedUntil === 0 && unreadTarget.unread) unreadTarget.snoozedUntil = undefined; }
    if (bot.tasks?.length) bot.unread = bot.tasks.some(taskCountsAsBotUnread);
    if (durable) {
      // New authority, and who a department gives the bot to, go live only after their durable save succeeds.
      this.saveBots(this.bots.map((candidate) => candidate === bot ? { ...bot, ...durable } : candidate));
      Object.assign(bot, durable);
      for (const key of ["mcpServers", "mcpOptIns"] as const) if (Object.hasOwn(durable, key) && durable[key] === undefined) delete bot[key];
    } else this.saveBotThread(id, undefined, "now");
    this.emit({ type: "bot", botId: id, threadIds: threadsPatched(patch, task, unreadTarget, touched) });
    return bot;
  }
  patchBotsConnectorAccess(changes: ReadonlyArray<{ id: string; patch: BotConnectorAccessPatch }>): BotRecord[] { return applyBotConnectorAccessPatch({ bots: this.bots, own: (id) => this.own(id), saveBots: (bots) => this.saveBots(bots), emit: (change) => this.emit(change) }, changes); }
  clearVoiceSelections(): BotRecord[] {
    const changed = this.bots.filter((bot) => bot.voice !== undefined && bot.voice !== "");
    if (!changed.length) return [];
    const next = this.bots.map((bot) =>
      bot.voice === undefined || bot.voice === "" ? bot : { ...bot, voice: undefined });
    this.saveBots(next);
    for (const bot of changed) {
      delete bot.voice;
      this.emit({ type: "bot", botId: bot.id, threadIds: [] });
    }
    return changed;
  }

  patchBotProfile(id: string, patch: BotProfilePatch & Partial<Pick<BotRecord, "cwd" | "browserProfile" | "lastProfileRequestId">>): BotRecord | null {
    const bot = this.own(id);
    if (!bot) return null;
    const next = { ...bot, ...reshowWhenMoved(bot, patch) };
    if (patch.soul !== undefined) {
      next.soulHash = soulHash(patch.soul);
      next.soulDrift = false;
    }
    this.saveBots(this.bots.map((candidate) => candidate.id === id ? next : candidate));
    Object.assign(bot, next);
    if (patch.soul !== undefined) {
      try { writeSoulMirror(id, patch.soul); } catch (e) {
        console.warn(`[bot-folder] could not write SOUL.md mirror for ${id}: ${(e as Error).message}`);
      }
    }
    this.emit({ type: "bot", botId: id, threadIds: [] });
    return bot;
  }

  setSoul(id: string, soul: string): BotRecord | null {
    return this.patchBotProfile(id, { soul });
  }

  setBotsSection(
    botIds: string[],
    section: string,
  ): { ok: true; bots: BotRecord[] } | { ok: false; reason: "unavailable" | "chief-conflict" } {
    const ids = [...new Set(botIds)];
    const targets = ids.map((id) => this.own(id));
    if (targets.some((bot) => !bot || bot.hidden)) return { ok: false, reason: "unavailable" };

    const targetSection = sectionKey(section);
    const selected = targets as BotRecord[];
    const patches = new Map<string, Partial<BotRecord>>();
    for (const bot of selected) {
      patches.set(bot.id, reshowWhenMoved(bot, { section: targetSection || undefined }));
    }
    if (chiefConflict(this.bots.map((bot) => ({ ...bot, ...patches.get(bot.id) })))) return { ok: false, reason: "chief-conflict" };

    const changedIds = new Set<string>();
    const nextBots = this.bots.map((bot) => {
      const patch = patches.get(bot.id);
      if (!patch) return bot;
      const next = { ...bot, ...patch };
      if (JSON.stringify(next) !== JSON.stringify(bot)) changedIds.add(bot.id);
      return next;
    });
    if (changedIds.size) {
      this.saveBots(nextBots);
      for (const bot of this.bots) {
        const patch = patches.get(bot.id);
        if (patch) Object.assign(bot, patch);
      }
      for (const botId of changedIds) this.emit({ type: "bot", botId, threadIds: [] });
    }
    this.rememberSections([targetSection]);
    return { ok: true, bots: ids.map((id) => this.own(id)!) };
  }

  updateTeamMembers(section: string, addIds: string[], removeIds: string[]):
    { ok: true; bots: BotRecord[] } | { ok: false; reason: "unavailable" | "chief-conflict" | "membership-changed" } {
    const key = sectionKey(section);
    if (!key || !this.sections.includes(key)) return { ok: false, reason: "unavailable" };
    const adds = new Set(addIds), removes = new Set(removeIds);
    const ids = new Set([...adds, ...removes]);
    for (const id of ids) {
      const bot = this.own(id);
      if (!bot || bot.hidden) return { ok: false, reason: "unavailable" };
      if (adds.has(id) && removes.has(id)) return { ok: false, reason: "membership-changed" };
      if (removes.has(id) && sectionKey(bot.section) !== key) return { ok: false, reason: "membership-changed" };
    }
    const next = this.bots.map(bot => ids.has(bot.id)
      ? { ...bot, ...reshowWhenMoved(bot, { section: adds.has(bot.id) ? key : undefined }) } : bot);
    if (chiefConflict(next)) return { ok: false, reason: "chief-conflict" };
    if (ids.size) {
      this.saveBots(next);
      for (let i = 0; i < next.length; i++) if (ids.has(next[i].id)) Object.assign(this.bots[i], next[i]);
      for (const botId of ids) this.emit({ type: "bot", botId, threadIds: [] });
    }
    return { ok: true, bots: this.bots.filter(bot => ids.has(bot.id)) };
  }

  setActivity(botId: string, activity: BotActivity, threadId = ""): BotRecord | null {
    const bot = this.own(botId);
    if (!bot) return null;
    if (!this.roomActivities.set(botId, threadId, activity)) return bot;
    this.refreshBotActivity(bot);
    this.emit({ type: "bot", botId, threadIds: [] });
    return bot;
  }

  setTaskActivity(botId: string, threadId: string, activity: BotActivity, noTurnRunning = false): BotRecord | null {
    const bot = this.own(botId);
    const task = this.taskByThread(botId, threadId);
    if (!bot || !task) return null;
    const busy = ACTIVITY_BUSY.has(activity) && !noTurnRunning;
    if ((task.activity ?? "idle") === activity && Boolean(task.busy) === busy) return bot;
    const wasBusy = Boolean(task.busy);
    task.activity = activity;
    task.busy = busy;
    if (busy && !wasBusy) task.turnStartedAt = Date.now();
    else if (!busy) delete task.turnStartedAt;
    if (task.snoozedUntil === 0) {
      task.snoozedUntil = undefined;
      this.registry.changedInPlace({ kind: "bot", id: botId }, threadId); this.saveBots(); // whole: a narrowed save here would move when the next whole pass runs
    }
    this.refreshBotActivity(bot);
    this.emit({ type: "bot", botId, threadId });
    return bot;
  }

  private refreshBotActivity(bot: BotRecord) {
    const legacy = this.roomActivities.activities(bot.id);
    const activities = [...legacy, ...(bot.tasks ?? []).map((task) => task.activity)];
    bot.activity = (["waiting-on-you", "no-signal", "working", "dead"] as const)
      .find((activity) => activities.includes(activity)) ?? "idle";
    bot.busy = legacy.some((activity) => ACTIVITY_BUSY.has(activity)) || (bot.tasks ?? []).some((task) => task.busy);
  }

  /** Busy anywhere except a room turn in another room thread: those run beside this one. */
  busyForRoomThread(botId: string, threadId: string): boolean {
    const bot = this.own(botId);
    return bot ? this.roomActivities.busyIn(botId, threadId) || (bot.tasks ?? []).some((task) => task.busy) : this.bot(botId)?.busy === true;
  }

  /** Makes `id` its scope's one Chief (its owner's on a Team Cloud, else its department's), or with no `id` leaves
   * `section` without one. */
  setChiefOfStaff(id: string | null, section?: string | null): BotRecord[] | null {
    const selected = id ? this.own(id) : null;
    if (id && !selected) return null;
    const scope = selected ? chiefScope(selected) : chiefScope({ section: section ?? undefined });
    const changed: BotRecord[] = [];
    for (const bot of this.bots) {
      if (chiefScope(bot) !== scope) continue;
      const next = bot.id === id;
      if (Boolean(bot.chiefOfStaff) === next && !(next && bot.hidden)) continue;
      if (next) {
        bot.chiefOfStaff = true; bot.hidden = false;
      } else {
        bot.chiefOfStaff = false;
        delete bot.managedSections;
      }
      changed.push(bot);
    }
    if (changed.length) this.saveBots();
    for (const bot of changed) this.emit({ type: "bot", botId: bot.id, threadIds: [] });
    return changed;
  }

  renameInstances(ids: ReadonlyMap<string, string>): number {
    const touches = (record?: Record<string, unknown>) => Boolean(record && Object.keys(record).some(key => ids.has(key)));
    const rename = <T>(record: Record<string, T>): Record<string, T> => {
      const next: Record<string, T> = {};
      for (const [key, value] of Object.entries(record)) {
        const target = ids.get(key);
        if (!target) next[key] = value;
        else if (!Object.prototype.hasOwnProperty.call(record, target)) next[target] = value;
      }
      return next;
    };
    const changed: BotRecord[] = [];
    for (const bot of this.bots) {
      let dirty = false;
      const selected = ids.get(bot.modelSelection.instanceId);
      if (selected) { bot.modelSelection = { ...bot.modelSelection, instanceId: selected }; dirty = true; } const startsOn = bot.newThreadModel && ids.get(bot.newThreadModel.instanceId); if (startsOn) { bot.newThreadModel = { ...bot.newThreadModel!, instanceId: startsOn }; dirty = true; }
      if (touches(bot.resumeCursors)) { bot.resumeCursors = rename(bot.resumeCursors); dirty = true; }
      for (const task of bot.tasks ?? []) {
        const taskSelected = task.modelSelection && ids.get(task.modelSelection.instanceId);
        if (task.modelSelection && taskSelected) { task.modelSelection = { ...task.modelSelection, instanceId: taskSelected }; dirty = true; } const picked = task.openedBy?.pickedModel, pickedSelected = picked && ids.get(picked.instanceId); if (task.openedBy && picked && pickedSelected) { task.openedBy = { ...task.openedBy, pickedModel: { ...picked, instanceId: pickedSelected } }; dirty = true; }
        if (touches(task.resumeCursors)) { task.resumeCursors = rename(task.resumeCursors); dirty = true; }
        if (task.handedMessages && touches(task.handedMessages)) { task.handedMessages = rename(task.handedMessages); dirty = true; }
        const last = task.lastInstanceId && ids.get(task.lastInstanceId);
        if (last) { task.lastInstanceId = last; dirty = true; }
      }
      if (dirty) changed.push(bot);
    }
    if (changed.length) this.saveBots();
    for (const bot of changed) this.emit({ type: "bot", botId: bot.id });
    return changed.length;
  }

  retireInstances(ids: ReadonlySet<string>, replacement: ModelSelection, options: {
    driverKind?: string;
    canWorkOnCloud: boolean;
    keepCloud: (bot: BotRecord) => boolean;
  }): ComputerEngineMove[] {
    const retired = (selection?: { instanceId: string }) => Boolean(selection && ids.has(selection.instanceId));
    const without = <T>(record: Record<string, T>): Record<string, T> =>
      Object.fromEntries(Object.entries(record).filter(([key]) => !ids.has(key)));
    const touches = (record?: Record<string, unknown>) => Boolean(record && Object.keys(record).some(key => ids.has(key)));
    const needsAsk = (target: Parameters<typeof approvalModeFor>[0]) =>
      modelSwitchNeedsAsk(approvalModeFor(target), REMOVED_COMPUTER_DRIVER, options.driverKind);
    const askNow = { approvalMode: "ask" as const, autoApprove: false, alwaysAllow: [] as string[] };
    const changes: Array<{ bot: BotRecord; patch: Partial<BotRecord>; tasks: Partial<TaskRecord>[] }> = [];
    const moves: ComputerEngineMove[] = [];
    for (const bot of this.bots) {
      const patch: Partial<BotRecord> = retired(bot.imageModelSelection) ? { imageModelSelection: undefined } : {};
      const tasks = (bot.tasks ?? []).map((): Partial<TaskRecord> => ({}));
      const botMoved = retired(bot.modelSelection);
      const keepsCloud = options.canWorkOnCloud && options.keepCloud(bot);
      let botAsk = false;
      if (botMoved) {
        if (bot.computer === undefined && keepsCloud) patch.computer = "cloud";
        if (needsAsk(bot)) { Object.assign(patch, structuredClone(askNow)); botAsk = true; }
        patch.modelSelection = structuredClone(replacement);
      }
      if (bot.fallback?.some(retired)) {
        const kept = bot.fallback.filter(candidate => !retired(candidate));
        patch.fallback = kept.length ? kept : undefined;
      }
      if (touches(bot.resumeCursors)) patch.resumeCursors = without(bot.resumeCursors); if (retired(bot.newThreadModel)) patch.newThreadModel = undefined;
      const computer = patch.computer ?? bot.computer;
      const cloudAfterMove = (pin: TaskRecord["surface"], pinSource: TaskRecord["surfaceSource"]): Pick<ComputerEngineMove, "cloud" | "noComputer"> => {
        const place = pin ?? bot.computer;
        const wasCloud = place === "cloud" || (place === undefined && options.keepCloud(bot));
        if (!wasCloud || options.canWorkOnCloud) return { cloud: wasCloud, noComputer: false };
        const personPin = pin !== undefined && pinSource !== "auto";
        const still = personPin ? pin : bot.computer;
        return { cloud: false, noComputer: still !== "cloud" ? "auto" : personPin ? "pin" : "works-on" };
      };
      (bot.tasks ?? []).forEach((task, index) => {
        const taskPatch = tasks[index]!;
        // Read before anything changes: a thread that follows the bot's level has it here.
        const before = this.projectBotForTask(bot.id, task.threadId)!;
        if (botAsk) {
          Object.assign(taskPatch, {
            approvalMode: before.approvalMode, autoApprove: before.autoApprove, alwaysAllow: structuredClone(before.alwaysAllow ?? []),
          });
        }
        const moved = task.modelSelection ? retired(task.modelSelection) : botMoved;
        if (moved) {
          if (!botMoved && computer === undefined && task.surface === undefined && keepsCloud) {
            taskPatch.surface = "cloud";
            taskPatch.surfaceSource = "auto";
          }
          if (!options.canWorkOnCloud && task.surface === "cloud" && task.surfaceSource === "auto") {
            taskPatch.surface = undefined;
            taskPatch.surfaceSource = undefined;
          }
          const ask = needsAsk(before);
          if (ask) Object.assign(taskPatch, structuredClone(askNow));
          if (task.modelSelection) taskPatch.modelSelection = structuredClone(replacement);
          const scope = botMoved && task.threadId === bot.threadId ? "bot" : "conversation";
          moves.push({ botId: bot.id, threadId: task.threadId, scope, ...cloudAfterMove(task.surface, task.surfaceSource),
            askNow: ask || (scope === "bot" && botAsk) });
        } else if (botMoved && task.threadId === bot.threadId) {
          moves.push({ botId: bot.id, threadId: task.threadId, scope: "bot-only", ...cloudAfterMove(undefined, undefined), askNow: botAsk });
        }
        if (touches(task.resumeCursors)) taskPatch.resumeCursors = without(task.resumeCursors);
        if (task.handedMessages && touches(task.handedMessages)) taskPatch.handedMessages = without(task.handedMessages);
      });
      if (Object.keys(patch).length || tasks.some(taskPatch => Object.keys(taskPatch).length)) changes.push({ bot, patch, tasks });
    }
    if (!changes.length) return moves;
    const next = new Map(changes.map(({ bot, patch, tasks }) => [bot, {
      ...bot, ...patch, tasks: bot.tasks?.map((task, index) => ({ ...task, ...tasks[index] })),
    }]));
    this.saveBots(this.bots.map(bot => next.get(bot) ?? bot));
    for (const { bot, patch, tasks } of changes) {
      bot.tasks?.forEach((task, index) => Object.assign(task, tasks[index]));
      Object.assign(bot, patch);
      this.emit({ type: "bot", botId: bot.id });
    }
    return moves;
  }

  setResumeCursor(botId: string, instanceId: string, cursor: unknown, threadId?: string) {
    const bot = this.own(botId);
    if (!bot) return;
    const task = threadId ? this.taskByThread(botId, threadId) : this.activeTask(botId), mirrored = !threadId || bot.threadId === threadId;
    if (isDeepStrictEqual(task?.resumeCursors[instanceId], cursor) && (!mirrored || isDeepStrictEqual(bot.resumeCursors[instanceId], cursor))) return;
    if (task) task.resumeCursors[instanceId] = cursor; if (mirrored) bot.resumeCursors[instanceId] = cursor;
    saveRegistryFor("bots.json", "the conversation's engine session", () => this.saveBotThread(botId, task?.threadId, "pass"));
    this.emit({ type: "bot", botId, ...(task ? { threadId: task.threadId } : {}) });
  }

  markTaskDispatched(botId: string, threadId: string, instanceId: string) {
    const task = this.taskByThread(botId, threadId);
    if (!task || task.lastInstanceId === instanceId) return;
    task.lastInstanceId = instanceId;
    saveRegistryFor("bots.json", "which engine has this conversation", () => this.saveBotThread(botId, threadId, "pass"));
  }

  setHandedMessages(botId: string, threadId: string, instanceId: string, state: HandedState) {
    const task = this.taskByThread(botId, threadId);
    if (!task || JSON.stringify(task.handedMessages?.[instanceId]) === JSON.stringify(state)) return;
    const live = Object.entries(task.handedMessages ?? {})
      .filter(([id, record]) => id !== instanceId && record.session !== undefined && record.session === task.resumeCursors[id]);
    task.handedMessages = { ...Object.fromEntries(live), [instanceId]: state };
    saveRegistryFor("bots.json", "what this conversation handed its engine", () => this.saveBotThread(botId, threadId, "pass"));
  }

  addTaskUsage(
    botId: string, threadId: string,
    turn: { input?: number; output?: number; cachedInput?: number; costUsd: number | null; billing?: TaskUsage["billing"]; context?: { tokens?: number; window?: number; selection?: ModelSelection; routedModel?: string } },
  ): TaskUsage | null {
    const task = this.taskByThread(botId, threadId);
    if (!task) return null;
    const prev: TaskUsage = { input: 0, output: 0, costUsd: null, turns: 0, ...task.usage };
    const cost = typeof turn.costUsd === "number" && Number.isFinite(turn.costUsd) ? turn.costUsd : null;
    const prevCost = typeof prev.costUsd === "number" ? prev.costUsd : null;
    const nextBilling = cost === null ? prev.billing : prevCost === null ? turn.billing : prev.billing === turn.billing ? prev.billing : "mixed";
    // Providers occasionally report NaN or a negative on a partial turn.
    const clean = (n: number | undefined) => (typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0);
    const cachedKnown = typeof prev.cachedInput === "number" || typeof turn.cachedInput === "number";
    const prevInput = clean(prev.input);
    const turnInput = clean(turn.input);
    const nextCachedInput = Math.min(clean(prev.cachedInput), prevInput) + Math.min(clean(turn.cachedInput), turnInput);
    const measured = turn.context?.selection;
    const current = !measured || sameContextModel(measured, task.modelSelection ?? this.bot(botId)?.modelSelection);
    const contextTokens = current ? clean(turn.context?.tokens) : 0;
    if (measured) task.lastContextModel = contextTokens > 0 ? `${measured.instanceId}:${turn.context?.routedModel ?? measured.model}` : undefined;
    const contextWindow = clean(turn.context?.window);
    task.usage = {
      input: prevInput + turnInput,
      output: prev.output + clean(turn.output),
      ...(cachedKnown ? { cachedInput: nextCachedInput } : {}),
      costUsd: cost === null ? prevCost : (prevCost ?? 0) + cost, ...(nextBilling ? { billing: nextBilling } : {}),
      turns: prev.turns + 1,
      lastTurn: {
        input: turnInput, output: clean(turn.output),
        ...(typeof turn.cachedInput === "number" ? { cachedInput: Math.min(clean(turn.cachedInput), turnInput) } : {}),
        costUsd: cost,
      },
      ...(contextTokens > 0
        ? { context: { tokens: contextTokens, ...(contextWindow > 0 ? { window: contextWindow } : {}) } }
        : prev.context ? { context: prev.context } : {}),
    };
    saveRegistryFor("bots.json", "the thread's usage", () => this.saveBotThread(botId, threadId, "later"));
    this.emit({ type: "bot", botId, threadId });
    return task.usage;
  }

  unpinTaskCwd(threadId: string): boolean {
    const bot = this.botByThread(threadId);
    const task = bot ? this.taskByThread(bot.id, threadId) : undefined;
    if (!bot || !task || task.cwd === undefined) return false;
    this.commitBotChange(bot, "the thread's folder", threadChanged(task), () => { delete task.cwd; });
    this.emit({ type: "bot", botId: bot.id, threadIds: [threadId] });
    return true;
  }

  pinTaskCwd(botId: string, threadId: string, fallbackCwd?: string, opts: { none?: boolean; privateOnly?: boolean } = {}): string | null {
    const bot = this.own(botId);
    const task = bot ? this.taskByThread(botId, threadId) : undefined;
    if (!bot || !task) return null;
    if (opts.privateOnly && task.cwd === undefined) {
      const cwd = fallbackCwd ?? null;
      this.commitBotChange(bot, "the thread's folder", threadChanged(task), () => { task.cwd = cwd; });
      this.emit({ type: "bot", botId, threadId });
      return cwd;
    }
    if (opts.none) {
      if (task.cwd !== null) {
        this.commitBotChange(bot, "the thread's folder", threadChanged(task), () => { task.cwd = null; });
        this.emit({ type: "bot", botId, threadId });
      }
      return null;
    }
    if (task.cwd !== undefined) return task.cwd;
    const cwd = Object.keys(task.resumeCursors).length === 0 ? (bot.cwd ?? fallbackCwd ?? null) : null;
    this.commitBotChange(bot, "the thread's folder", threadChanged(task), () => { task.cwd = cwd; });
    this.emit({ type: "bot", botId, threadId });
    return cwd;
  }

  /** Pinned, not read live: engines key their sessions and files to the folder a thread starts in. */
  pinGroupCwd(groupId: string, threadId?: string): string | null {
    const group = this.group(groupId);
    if (!group) return null;
    const task = threadId ? this.groupTaskByThread(groupId, threadId) : this.activeGroupTask(groupId);
    if (!task) {
      if (!group.dm) return null;
      if (group.pinnedCwd !== undefined) return group.pinnedCwd;
      const cwd = group.cwd ?? null;
      this.commitGroupChange(group, "the chat's folder", recordChanged, () => { group.pinnedCwd = cwd; });
      this.emit({ type: "group", groupId: group.id });
      return cwd;
    }
    if (task.pinnedCwd !== undefined) return task.pinnedCwd;
    const cwd = group.cwd ?? null;
    this.commitGroupChange(group, "the thread's folder", threadChanged(task), () => {
      task.pinnedCwd = cwd;
      if (group.threadId === task.threadId) group.pinnedCwd = cwd;
    });
    this.emit({ type: "group", groupId: group.id });
    return cwd;
  }

  project(botId: string, projectId: string): BotProjectRecord | undefined {
    return this.own(botId)?.projects?.find((project) => project.id === projectId);
  }

  createProject(botId: string, name: string, emoji?: string | null): BotProjectRecord | null {
    const bot = this.own(botId);
    if (!bot || !name.trim() || (emoji != null && !isProjectEmoji(emoji))) return null;
    const project: BotProjectRecord = {
      id: newId(), name: name.trim().slice(0, 80),
      ...(emoji == null ? {} : { emoji }),
    };
    bot.projects = [...(bot.projects ?? []), project];
    this.saveBots();
    this.emit({ type: "bot", botId, threadIds: [] });
    return project;
  }

  patchProject(botId: string, projectId: string, patch: { name?: string; emoji?: string | null }): BotProjectRecord | null {
    const project = this.project(botId, projectId);
    if (!project || (patch.name !== undefined && !patch.name.trim()) || (patch.emoji != null && !isProjectEmoji(patch.emoji))) return null;
    if (patch.name !== undefined) project.name = patch.name.trim().slice(0, 80);
    if (patch.emoji === null) delete project.emoji;
    else if (patch.emoji !== undefined) project.emoji = patch.emoji;
    this.saveBots();
    this.emit({ type: "bot", botId, threadIds: [] });
    return project;
  }

  reorderProjects(botId: string, projectIds: string[]): BotProjectRecord[] | null {
    const bot = this.own(botId);
    const projects = bot?.projects ?? [];
    if (!bot || projectIds.length !== projects.length || new Set(projectIds).size !== projects.length) return null;
    const byId = new Map(projects.map((project) => [project.id, project]));
    if (projectIds.some((id) => !byId.has(id))) return null;
    bot.projects = projectIds.map((id) => byId.get(id)!);
    this.saveBots();
    this.emit({ type: "bot", botId, threadIds: [] });
    return bot.projects;
  }

  /** A stable partial reorder of the fleet, or with reorderGroups of the rooms (shared/bot-order.ts): the listed bots take, in the order given, the positions
   * they already share; every other bot stays put. Empty, repeated or unknown ids change nothing and give null. */
  reorderBots(botIds: string[]): BotRecord[] | null {
    if (!reorderInPlace(this.bots, botIds)) return null;
    this.saveBots();
    this.emit({ type: "bots.order" });
    return this.bots;
  }

  reorderGroups(groupIds: string[]): GroupRecord[] | null {
    const next = [...this.groups]; if (!reorderInPlace(next, groupIds)) return null; // saved before the live list changes
    this.saveGroups(next, false); this.groups.splice(0, this.groups.length, ...next); this.emit({ type: "groups.order" }); return this.groups;
  }

  deleteProject(botId: string, projectId: string): BotRecord | null {
    const bot = this.own(botId);
    if (!bot || !this.project(botId, projectId)) return null;
    bot.projects = bot.projects!.filter((project) => project.id !== projectId);
    const filed = (bot.tasks ?? []).filter((task) => task.projectId === projectId);
    for (const task of filed) delete task.projectId;
    this.saveBots();
    this.emit({ type: "bot", botId, threadIds: filed.map((task) => task.threadId) });
    return bot;
  }

  private firstUserLine(threadId: string): string | null {
    const first = this.messagesFor(threadId).find((m) => m.role === "user" && m.kind === "text" && m.text?.trim());
    return first?.text ? titleFromMessage(first.text) : null;
  }

  tasks(botId: string): TaskRecord[] {
    return this.own(botId)?.tasks ?? [];
  }

  activeTask(botId: string): TaskRecord | undefined {
    const bot = this.own(botId);
    return bot ? taskIn(bot.tasks, bot.threadId) : undefined;
  }

  taskByThread(botId: string, threadId: string): TaskRecord | undefined {
    return taskIn(this.own(botId)?.tasks, threadId);
  }

  workThread(botId: string, fromBotId: string, fromThreadId: string, roomLane = false, also: (task: TaskRecord) => boolean = () => true): TaskRecord | undefined {
    return this.tasks(botId).find((t) => t.openedBy?.kind === "work" && t.openedBy.botId === fromBotId &&
      t.openedBy.threadId === fromThreadId && Boolean(t.openedBy.roomLane) === roomLane && (t.archivedAt === undefined || archivedOnResult(t)) && also(t));
  }

  projectBotForTask(botId: string, threadId: string): BotRecord | null {
    const bot = this.own(botId);
    const task = this.taskByThread(botId, threadId);
    if (!bot || !task) return null;
    return {
      ...bot,
      threadId: task.threadId,
      approvalGrant: bot.approvalGrant?.threadOnly && bot.approvalGrant.threadId !== threadId ? undefined : bot.approvalGrant,
      modelSelection: structuredClone(task.modelSelection ?? bot.modelSelection),
      resumeCursors: structuredClone(task.resumeCursors),
      ...threadApproval(task, bot),
      unread: Boolean(task.unread),
      rewound: task.rewound,
      pinnedMessageId: task.pinnedMessageId,
      activity: task.activity ?? "idle",
      busy: Boolean(task.busy),
    };
  }

  patchTask(botId: string, threadId: string, patch: TaskPatch, options: { turnEnd?: true; botAlwaysAllow?: string[] } = {}): TaskRecord | null {
    const bot = this.own(botId);
    const task = this.taskByThread(botId, threadId);
    if (!bot || !task) return null;
    if (patch.projectId !== undefined && !this.project(botId, patch.projectId)) return null;
    const revocation = keptRevocation(threadApproval(task, bot), threadApproval({ ...task, ...patch }, bot), patch);
    const supersedesArchive = task.archiveReadId !== undefined && patch.unread === true && patch.heldUnread !== undefined;
    this.commitBotChange(bot, "the thread change", threadChanged(task), () => {
      if (Object.hasOwn(patch, "modelSelection")) Object.assign(task, resetContextOnModelChange(task, task.modelSelection ?? bot.modelSelection, patch.modelSelection ?? bot.modelSelection));
      if (supersedesArchive || (Object.hasOwn(patch, "archivedAt") && patch.archivedAt === undefined)) delete task.archiveReadId;
      else if (patch.archivedAt !== undefined && task.archivedAt === undefined && patch.archiveReadId) task.archiveReadId = patch.archiveReadId;
      if (options.botAlwaysAllow && patch.alwaysAllow) bot.alwaysAllow = structuredClone(options.botAlwaysAllow); for (const key of TASK_PATCH_FIELDS) if (Object.hasOwn(patch, key)) Object.assign(task, { [key]: structuredClone(patch[key]) });
      if (patch.title !== undefined) { task.titleMode = patch.titleMode ?? "manual"; this.taskTitleChanges.set(task, Symbol()); }
      if (patch.unread !== undefined && !Object.prototype.hasOwnProperty.call(patch, "heldUnread")) delete task.heldUnread;
      if (task.snoozedUntil === 0 && patch.unread === true) task.snoozedUntil = undefined;
      if (typeof patch.title === "string") task.title = patch.title.trim().slice(0, 80) || UNTITLED_THREAD;
      if (Object.prototype.hasOwnProperty.call(patch, "pinned") && task.pinned !== true) delete task.pinned;
      if (task.routineRunId) task.unread = false;
      if (bot.threadId === threadId) this.mirrorActiveTask(bot, task);
      bot.unread = bot.tasks!.some(taskCountsAsBotUnread);
    }, revocation && (() => Object.assign(task, revocation)), supersedesArchive || patch.archiveReadId || (task.archiveReadId && patch.unread === false) || touchesPermissions(patch) ? false : deferrablePatch(patch, options.turnEnd) && !(task.snoozedUntil === 0 && patch.unread === true) ? "later" : true);
    this.emit({ type: "bot", botId, threadId });
    return task;
  }

  suggestTaskLink(botId: string, threadId: string, text: string): TaskRecord | null {
    const url = lastChangeRequestUrl(text);
    const task = this.taskByThread(botId, threadId);
    if (!url || !task || task.linkAuto === false || (task.link && !task.linkAuto) || task.link === url) return null;
    return this.patchTask(botId, threadId, { link: url, linkAuto: true });
  }

  /** Marks these conversations read, each up to its cursor, in one save: all of them or, when it fails, none. */
  readThreads(botId: string, cursors: ReadonlyMap<string, ReadCursor>): void {
    const bot = this.own(botId), read = bot?.tasks?.filter((task) => cursors.has(task.threadId)) ?? [];
    if (!bot || !read.length) return;
    this.commitBotChange(bot, "the read marks", threadsChanged(read), () => readUpTo(bot, read, cursors));
    this.emit({ type: "bot", botId, ...(read.length === 1 ? { threadId: read[0]!.threadId } : { threadIds: read.map((task) => task.threadId) }) });
  }

  clearAutoSurfacePins(botId: string, destination: Destination): number {
    const bot = this.own(botId);
    const stale = bot?.tasks?.filter((task) => task.surface !== undefined && task.surfaceSource === "auto" && task.surface !== destination) ?? [];
    if (!bot || !stale.length) return 0;
    this.commitBotChange(bot, "the threads' destinations", threadsChanged(stale), () => clearSurfaces(stale));
    this.emit({ type: "bot", botId, threadIds: stale.map((task) => task.threadId) });
    return stale.length;
  }

  /** One write: never publish a new provider before its approval downgrade. `picked`: an owner's pick, which new threads start on. */
  switchTaskModel(botId: string, threadId: string, selection: ModelSelection,
    updateBotDefault: boolean, resetApprovalToAsk: boolean, taskPatch: TaskPatch = {}, picked = false): TaskRecord | null {
    const bot = this.own(botId), task = this.taskByThread(botId, threadId);
    if (!bot || !task) return null;
    const approval = resetApprovalToAsk ? structuredClone(ASK_NOW) : {};
    const own = sameModelSelection(selection, updateBotDefault ? selection : bot.modelSelection) ? undefined : structuredClone(selection);
    const nextTask = persistedPin({ ...task, ...taskPatch, modelSelection: own, ...approval,
      ...resetContextOnModelChange(task, task.modelSelection ?? bot.modelSelection, selection),
      ...(typeof taskPatch.title === "string" ? { title: taskPatch.title.trim().slice(0, 80) || UNTITLED_THREAD, titleMode: taskPatch.titleMode ?? "manual" } : {}) });
    if (nextTask.archivedAt === undefined && task.archiveReadId) nextTask.archiveReadId = undefined;
    const others = updateBotDefault ? this.withDefaultModel(bot, selection)! : bot.tasks!;
    const nextTasks = bot.tasks!.map((candidate, index) => candidate === task ? nextTask : others[index]!);
    const botPatch = updateBotDefault ? { modelSelection: structuredClone(selection), newThreadModel: undefined, ...approval }
      : picked ? { newThreadModel: sameModelSelection(selection, bot.modelSelection) ? undefined : structuredClone(selection) } : {};
    this.saveBots(this.bots.map((candidate) => candidate === bot ? { ...bot, ...botPatch, tasks: nextTasks } : candidate)); if (taskPatch.title !== undefined) this.taskTitleChanges.set(task, Symbol());
    bot.tasks!.forEach((candidate, index) => Object.assign(candidate, nextTasks[index]));
    Object.assign(bot, botPatch);
    this.emit({ type: "bot", botId, ...(updateBotDefault ? {} : { threadIds: [threadId] }) });
    return task;
  }

  followBotModel(botId: string, threadIds: readonly string[],
    reset: (from: ModelSelection, to: ModelSelection) => Partial<TaskRecord> = () => ({})): string[] {
    const bot = this.own(botId);
    if (!bot?.tasks) return [];
    const listed = new Set(threadIds);
    const patches = bot.tasks.map((task): Partial<TaskRecord> | null => !listed.has(task.threadId) || task.modelSelection === undefined ? null : {
      ...reset(task.modelSelection, bot.modelSelection),
      ...resetContextOnModelChange(task, task.modelSelection, bot.modelSelection),
      modelSelection: undefined,
      ...(this.switchNeedsAsk(botId, task.threadId, task.modelSelection, bot.modelSelection) ? botLevelOnItsEngine(bot, this.driverKindOf(bot.modelSelection.instanceId)) ?? structuredClone(ASK_NOW) : {}),
    });
    const moved = bot.tasks.filter((_, index) => patches[index]).map((task) => task.threadId);
    if (!moved.length) return [];
    const nextTasks = bot.tasks.map((task, index) => patches[index] ? { ...task, ...patches[index] } : task);
    this.saveBots(this.bots.map((candidate) => candidate === bot ? { ...bot, tasks: nextTasks } : candidate));
    bot.tasks.forEach((task, index) => { if (patches[index]) Object.assign(task, patches[index]); });
    const active = bot.tasks.find((task) => task.threadId === bot.threadId);
    if (active) this.mirrorActiveTask(bot, active);
    this.emit({ type: "bot", botId, threadIds: moved });
    return moved;
  }

  setAllThreadApprovalMode(botId: string, mode: Exclude<ApprovalMode, "custom">): BotRecord | null {
    const bot = this.own(botId);
    if (!bot) return null;
    const patch = { approvalMode: mode, autoApprove: mode === "auto" }; // saved grants stay through Full access, unused there, so a later Ask keeps them
    const tasks = (bot.tasks ?? []).map(task => ({ ...task, ...patch }));
    const next = { ...bot, ...patch, approvalGrant: undefined, tasks };
    this.saveBots(this.bots.map(candidate => candidate === bot ? next : candidate));
    bot.tasks?.forEach((task, index) => Object.assign(task, tasks[index]));
    Object.assign(bot, patch, { approvalGrant: undefined });
    this.emit({ type: "bot", botId });
    return bot;
  }

  /** Rewrites the bot's own "Always allow" list and each of its threads' in one save (always-allow.ts). */
  rewriteGrants(botId: string, rewrite: GrantRewrite, removal = false): boolean {
    const bot = this.own(botId);
    if (!bot || !rewriteGrantLists(bot, rewrite, () => this.saveBots(), removal)) return false;
    this.emit({ type: "bot", botId });
    return true;
  }

  /** An uncommitted grant is ignored, so a refresh cannot copy the temporary Ask mask. */
  refreshTaskPermissions(botId: string, threadId: string): TaskRecord | null {
    const bot = this.own(botId);
    const task = this.taskByThread(botId, threadId);
    if (!bot || !task) return null;
    const mode = approvalModeFor({ ...bot, approvalGrant: undefined });
    const alwaysAllow = structuredClone(bot.alwaysAllow ?? []);
    const autoApprove = mode === "auto";
    const sameAllow = JSON.stringify(task.alwaysAllow ?? []) === JSON.stringify(alwaysAllow);
    if (task.approvalMode === mode && task.autoApprove === autoApprove && sameAllow) return task;
    return this.patchTask(botId, threadId, { approvalMode: mode, autoApprove, alwaysAllow });
  }

  private mirrorActiveTask(bot: BotRecord, task: TaskRecord) {
    bot.threadId = task.threadId;
    bot.resumeCursors = structuredClone(task.resumeCursors);
    bot.rewound = task.rewound;
    bot.pinnedMessageId = task.pinnedMessageId;
  }

  createTask(botId: string, title?: string, activate = true, projectId?: string, openedBy?: TaskOpenedBy, approvalMode?: NewThreadLevel,
    modelSelection?: ModelSelection, cwd?: string, beforeShown?: (task: TaskRecord) => void, creationKey?: string, replacementApplied = false): TaskRecord | null {
    const bot = this.own(botId);
    if (!bot) return null;
    if (projectId !== undefined && !this.project(botId, projectId)) return null;
    const task = buildTask(bot, title, projectId, openedBy, approvalMode, modelSelection, cwd, creationKey, replacementApplied);
    this.commitBotChange(bot, "the new thread", threadAdded(task), () => {
      bot.tasks = [task, ...(bot.tasks ?? [])];
      if (activate) this.mirrorActiveTask(bot, task);
    });
    beforeShown?.(task); this.emit({ type: "bot", botId, threadIds: [task.threadId] });
    return task;
  }

  forkTask(botId: string, sourceThreadId: string, messageId: string | undefined, branchLeafId?: string): TaskRecord | null {
    const bot = this.own(botId);
    const source = this.taskByThread(botId, sourceThreadId);
    if (!bot || !source) return null;
    const sourceView = this.projectBotForTask(botId, sourceThreadId)!;
    const task = createBotFork(bot, source, this.activePath(sourceThreadId, branchLeafId), messageId,
      { mode: approvalModeFor(sourceView), alwaysAllow: sourceView.alwaysAllow ?? [] },
      (created) => this.commitBotChange(bot, "the forked thread", threadAdded(created), () => { bot.tasks = [created, ...(bot.tasks ?? [])]; }));
    if (task) this.emit({ type: "bot", botId, threadIds: [task.threadId] });
    return task;
  }

  setTaskOpenedBy(botId: string, threadId: string, openedBy: TaskOpenedBy): TaskRecord | null {
    const bot = this.own(botId);
    const task = this.taskByThread(botId, threadId);
    if (!bot || !task) return null;
    this.commitBotChange(bot, "who opened the thread", threadChanged(task), () => { task.openedBy = structuredClone(openedBy); });
    this.emit({ type: "bot", botId, threadIds: [threadId] });
    return task;
  }

  setTaskAskedAt(botId: string, threadId: string, at: number, options: { reopen?: true } = {}): TaskRecord | null {
    const bot = this.own(botId), task = taskIn(bot?.tasks, threadId);
    if (!bot || !task || !Number.isFinite(at) || (task.askedAt ?? -1) >= at) return task ?? null;
    if (options.reopen && task.archivedAt !== undefined && at > task.archivedAt) {
      const closedByChanged = task.closedBy !== undefined;
      this.commitBotChange(bot, "the reopened thread", threadChanged(task), () => reopenForAsk(bot, task, at));
      this.emit({ type: "bot", botId, threadId, ...(closedByChanged ? { closedByChanged: true } : {}) }); return task;
    }
    task.askedAt = at;
    saveRegistryFor("bots.json", "when you last wrote in this thread", () => this.saveBotThread(botId, threadId, "pass"));
    this.emit({ type: "bot", botId, threadId }); return task;
  }

  setTaskClosedBy(botId: string, threadId: string, closedBy: TaskClosedBy | null): TaskRecord | null {
    const bot = this.own(botId);
    const task = this.taskByThread(botId, threadId);
    if (!bot || !task) return null;
    if (!closedBy && !task.closedBy) return task;
    this.commitBotChange(bot, "who closed the thread", threadChanged(task), () => {
      if (closedBy) task.closedBy = structuredClone(closedBy);
      else delete task.closedBy;
    });
    this.emit({ type: "bot", botId, threadId, closedByChanged: true });
    return task;
  }

  switchTask(botId: string, threadId: string): BotRecord | null {
    const bot = this.own(botId);
    const task = taskIn(bot?.tasks, threadId);
    if (!bot || !task) return null;
    this.commitBotChange(bot, "the thread switch", threadChanged(task), () => this.mirrorActiveTask(bot, task));
    this.emit({ type: "bot", botId, threadIds: [threadId] });
    return bot;
  }

  renameTask(botId: string, threadId: string, title: string): TaskRecord | null {
    return this.patchTask(botId, threadId, { title });
  }

  titleTaskFromFirstMessage(botId: string, text: string, threadId?: string): TaskRecord | null {
    const bot = this.own(botId), title = titleFromMessage(text);
    const task = threadId ? this.taskByThread(botId, threadId) : this.activeTask(botId);
    if (!bot || !task || task.titleMode === "manual" || task.titleFromFirstMessage || (task.title !== UNTITLED_TASK && task.title !== UNTITLED_THREAD) || title === UNTITLED_TASK) return null;
    this.commitBotChange(bot, "the thread's title", threadChanged(task), () => titleFromFirstMessage(task, title), undefined, true);
    this.emit({ type: "bot", botId, threadIds: [task.threadId] });
    return task;
  }

  retitleTask(botId: string, threadId: string, machineTitle: string, title: string, explicit = false): TaskRecord | null {
    const task = this.taskByThread(botId, threadId);
    if (!task || task.title !== machineTitle || (!explicit && task.titleMode === "manual")) return null;
    return this.patchTask(botId, threadId, { title: threadTitleFrom(title), titleMode: explicit ? "manual" : "automatic" });
  }

  deleteTask(botId: string, threadId: string): BotRecord | null {
    const result = this.deleteTasks(botId, [threadId]);
    return result?.deleted.length ? result.bot : null;
  }

  /** Transcript rows and bots.json commit together, so either failing leaves every task, log file and subscriber untouched. */
  deleteTasks(botId: string, threadIds: string[]): { bot: BotRecord; deleted: string[]; missing: string[] } | null {
    const bot = this.own(botId);
    if (!bot?.tasks) return null;
    const present = new Set(bot.tasks.map((t) => t.threadId));
    const unique = [...new Set(threadIds)];
    const deleted = unique.filter((id) => present.has(id));
    const missing = unique.filter((id) => !present.has(id));
    if (!deleted.length) return { bot, deleted, missing };
    const doomed = new Set(deleted); this.threadsGoing(deleted);
    mdb.deleteThreads(deleted, () => this.commitBotChange(bot, "the thread deletion", threadsGone(deleted), () => {
      const kept = bot.tasks!.filter((t) => !doomed.has(t.threadId));
      const visible = nextOpenThread(kept) ?? buildTask(bot); // a fresh one is named with the deletion: it goes in the same write
      if (kept.includes(visible)) bot.tasks = kept; else { bot.tasks = [visible, ...kept]; this.registry.changedInPlace({ kind: "bot", id: botId }, visible.threadId); }
      if (doomed.has(bot.threadId) || this.taskByThread(botId, bot.threadId)?.routineRunId) this.mirrorActiveTask(bot, visible);
      bot.unread = bot.tasks.some(taskCountsAsBotUnread);
      this.refreshBotActivity(bot);
    }));
    this.deleteThreadRecords(deleted, true, botId);
    this.emit({ type: "bot", botId });
    return { bot, deleted, missing };
  }

  needsSeed() { return this.bots.length === 0 && !this.botsUnreadable; }

  /** A new place's first bot is its MausBot and its Chief; a Team Cloud's (`defaultBot: false`) is the team's Chief only. */
  seedIfEmpty({ defaultBot = true, intro }: { defaultBot?: boolean; intro?: DefaultBotIntro } = {}) {
    if (!this.needsSeed()) return;
    if (defaultBot) createDefaultBot(this, { chief: (id) => this.setChiefOfStaff(id), ...(intro ? { intro } : {}) }); else this.setChiefOfStaff(this.createBot({ visibility: "everyone" }).id);
  }
}
