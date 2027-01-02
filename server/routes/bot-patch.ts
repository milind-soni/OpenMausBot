import { addsAppGrant } from "../bot-connector-access.ts";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { approvalModeFor, isApprovalMode, type ApprovalMode } from "../../shared/approval-mode.ts"; import { parseApprovalPolicy } from "../../shared/approval-policy.ts";
import { normalizeConnectorScopes, widensConnectorScopes } from "../../shared/connector-scopes.ts";
import { allowsImageInput } from "../../shared/image-input.ts";
import { isBotLiveVoice } from "../../shared/live-call.ts";
import { normalizeOutboundPolicy } from "../../shared/outbound.ts";
import { sameModelSelection } from "../../shared/thread-model.ts";
import { normalizePhoneApps } from "../../shared/phone-apps.ts";
import { parseToolScope, toolScopeWidens } from "../../shared/tool-scope.ts";
import type { MemoryModelSelection } from "../../shared/memory-model.ts";
import { parseToolsOff, TOOL_GROUPS } from "../../shared/tool-groups.ts";
import { isMausColor, MAUS_COLOR_NAMES, type BotUpdateResponse, type WireBot, type WireGroup } from "../../shared/wire.ts"; import { checkedTaskRoutingTierPatch, mergeTaskRoutingTierPatch, sameTaskRoutingTier } from "../../shared/model-routing.ts";
import { dropRemovedGrants, MAX_ALWAYS_ALLOW } from "../always-allow.ts";
import { recoveryCapabilityError } from "../automatic-recovery.ts";
import { checkBrowserProfileChange, newlyChoosesOwnChrome, OWN_CHROME_REFUSAL, settleBrowserChange } from "../bot-browser-profile.ts";
import { validateBotCwd } from "../bot-cwd.ts";
import { parseBotProfilePatch } from "../bot-profile.ts";
import { accessFromVisibility } from "../../shared/bot-access.ts";
import { parseVisibility } from "../bot-visibility.ts";
import type { BrowserLive } from "../browser-live.ts";
import type { BrowserRuntime } from "../browser-runtime.ts";
import type { CacheKeepWarm } from "../cache-keepwarm.ts";
import { cloudBackendChangeError, vpsBotAliasChangeError, vpsLeftBehindNotice, VPS_BOT_ALIAS_CHANGE_ERROR, VPS_BOT_ALIAS_LIFECYCLE_ERROR, VPS_BOT_ALIAS_RESOURCES_ERROR } from "../cloud-backend.ts";
import * as composio from "../composio.ts";
import { isValidSshAlias, type AppConfig } from "../config.ts";
import { perBotLocalVmConfigSchema } from "../local-vm-settings.ts";
import type { ModelSelection } from "../contracts.ts";
import type { createApprovalModeSupport } from "../harness-capabilities.ts";
import type { ProviderRegistry } from "../harness/registry.ts";
import type { hostedModelPolicy } from "../hosted-models.ts";
import { heldFrom } from "../host/room-reads.ts";
import { unreadTargetTask } from "../task-record.ts";
import { MAX_MCP_SERVERS_TOTAL, mcpServerNameError, storedMcpPickerServers, storedMcpSelectionFacts } from "../mcp-registry.ts";
import { mcpFirstListIsStale, mcpPickerApply, mcpSelectionWidens, parseMcpPickerAction } from "../../shared/mcp-bot-access.ts";
import { mainThreadChoicePatch } from "../main-thread.ts";
import type { MemoryUpkeep } from "../memory-upkeep.ts";
import { phoneAppsFor } from "../phones/access.ts";
import { profileSnapshot } from "../profile-revision.ts";
import { recordProfileChange } from "../profile-versions.ts";
import { fromPairedDevice, memberBotPatchViolation, ownerOrAdmin, pairedDeviceBotPatchViolation, requestSource, type RequestAuth } from "../request-auth.ts";
import { FISH_AGENT_ID } from "../live-fish.ts"; import { defaultBotPatchRefusal, ownsDefaultBot } from "../default-bot.ts";
import type { RoutineManager } from "../routines.ts";
import type { SessionRegistry } from "../sessions.ts";
import { parseConnectorTools } from "../connector-tools.ts";
import { sectionKey, type BotRecord, type GroupRecord, type Store, type TaskRecord } from "../store.ts";
import * as vps from "../vps-computer.ts";
import { vpsSshAliasForBot } from "../vps-hosts.ts";
import { refusalBody, userError } from "../user-errors.ts";
import { localComputerAllowed } from "../local-routing.ts";
import { pinnedClientThreadGuard } from "./pinned-client-thread.ts";
import type { ModelSelectionCheck } from "./bots-create.ts";
import { PASS, type RouteHandler } from "./table.ts";
import { MAX_CONCURRENT_BOT_THREADS } from "../bot-thread-limits.ts";

const MCP_CHOICES_CHANGED = "The bot's server choices changed. Review them and try again.";

export interface BotPatchRouteDeps {
  store: Store;
  cfg: AppConfig;
  registry: Pick<ProviderRegistry, "get">;
  sessions: Pick<SessionRegistry, "isLive">;
  browserRuntime: Pick<BrowserRuntime, "heldBy">;
  browserLive: Pick<BrowserLive, "closeForBot">;
  memoryUpkeep: Pick<MemoryUpkeep, "dropBot">;
  cacheKeepWarm: Pick<CacheKeepWarm, "refresh">;
  hostedModels: ReturnType<typeof hostedModelPolicy>;
  supportsApprovalMode: ReturnType<typeof createApprovalModeSupport>;
  routines(): RoutineManager | null;
  activeVpsThreads: { has(botId: string): boolean };
  /** Full access comes only from the workspace policy. */
  hostedWorkspace: boolean;
  hostedFullAccessRefusal: string;
  desktopManaged: boolean;
  broadcast(payload: Record<string, unknown>): void;
  wireBot(bot: BotRecord): WireBot;
  publicGroupState(group: GroupRecord): WireGroup;
  /** Read right before a bot's sharing is written; what it returns ends the streams of whoever that changed. */
  sharingChange(botId: string): () => void;
  storedAvatarExists(avatarUrl: string): boolean;
  requestedTaskBot(botId: string, rawThreadId: unknown): BotRecord;
  threadBusy(botId: string, threadId: string): boolean;
  activeGroupTurnForBot(botId: string): { group: GroupRecord; threadId: string } | null;
  groupTurnsForBot(botId: string): { group: GroupRecord; threadId: string }[];
  checkedModelSelection(raw: unknown, current?: { selection: ModelSelection; busy: boolean }, requireAvailableModel?: boolean): ModelSelectionCheck;
  engineSwitchNeedsAsk(mode: ApprovalMode, from: ModelSelection, to: ModelSelection): boolean;
  currentBrowserSession(botId: string, profile: string | undefined): string;
  interruptAllDirectThreads(botId: string): Promise<void>;
  cancelGroupTurnOperations(groupId: string, threadId: string): void;
  revokeInternalCapabilitiesForThread(threadId: string): void;
  runningTurnInstance(bot: BotRecord | null | undefined, threadId: string): ReturnType<ProviderRegistry["get"]>;
  closeOpenApprovals(threadId: string): void;
  assertTeamComputerChangeIdle(before: BotRecord, after: BotRecord): void;
  forgetTemporaryBrowser(botId: string): Promise<void>;
  /** What this session may do with the bot: off a Team Cloud a member chats with every bot they see. */
  levelOf(auth: RequestAuth, botId: string): "none" | "view" | "chat" | "edit";
  /** A Team Cloud, where a bot's sharing follows its visibility. */
  team: boolean;
  /** The bot's conversations the main-thread resolver may pick: a Team Cloud keeps only team-visible ones. */
  mainThreadTasks(botId: string): readonly TaskRecord[];
  /** A Team Cloud: marks a bot's shared conversation read or unread for this person alone; false for a private chat. */
  personMarkThread?(auth: RequestAuth, threadId: string, unread: boolean): boolean;
  /** The conversation this session sees the bot on (on a Team Cloud never someone else's private chat). */
  shownThread?(auth: RequestAuth, bot: BotRecord): string;
  /** The Chief of Staff of a scope changed: these bots' flags did. */
  chiefChanged?(changed: readonly BotRecord[]): void;
  /** The bots of the turns now running, each with the grants its turn reads. */
  turnBots?: { values(): Iterable<BotRecord> };
  /** A bot's model changed, from `before` to `after`, seen in `threadId` (host/no-terminal.ts says there what it takes away). */
  modelSwitched?(botId: string, threadId: string, before: ModelSelection, after: ModelSelection, routinesFollow: boolean): void;
  vpsServerSwitched?(bot: BotRecord): void;
  /** A bot's own thread limit changed: messages queued for a slot may start now. */
  threadLimitChanged?(): void;
}

export function createBotPatchRoutes(deps: BotPatchRouteDeps): RouteHandler {
  const {
    store, cfg, registry, sessions, browserRuntime, browserLive, memoryUpkeep, cacheKeepWarm, hostedModels, supportsApprovalMode, activeVpsThreads,
    hostedWorkspace: HOSTED_WORKSPACE, hostedFullAccessRefusal: HOSTED_FULL_ACCESS_REFUSAL, desktopManaged: DESKTOP_MANAGED,
    broadcast, wireBot, publicGroupState, sharingChange, storedAvatarExists, requestedTaskBot, threadBusy, activeGroupTurnForBot, groupTurnsForBot,
    checkedModelSelection, engineSwitchNeedsAsk, currentBrowserSession, interruptAllDirectThreads, cancelGroupTurnOperations,
    revokeInternalCapabilitiesForThread, runningTurnInstance, closeOpenApprovals, assertTeamComputerChangeIdle, forgetTemporaryBrowser,
  } = deps;
  const pinnedClientThread = pinnedClientThreadGuard(store);
  const liveOverrideSchema = z.discriminatedUnion("provider", [
    z.strictObject({ provider: z.literal("openai") }),
    z.strictObject({ provider: z.literal("fish"), fishAgentId: z.string().trim().regex(FISH_AGENT_ID).optional() }),
  ]).nullable();
  return async ({ req, res, path, method, auth, json, readBody }) => {
    let m: RegExpMatchArray | null = null;
    const routines = deps.routines();
    const requirePinnedClientThread = pinnedClientThread(auth, req);
    m = path.match(/^\/api\/bots\/([\w-]+)$/);
    if (m && method === "PATCH") {
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "body must be a JSON object" });
      }
      const pairedDevice = req.headers["x-openmausbot-companion"] === "1";
      if ((auth.kind === "session" && !auth.scopes.includes("admin")) || pairedDevice) {
        const session = auth.kind === "session" ? auth.session : undefined;
        const level = pairedDevice ? "chat" : deps.levelOf(auth, m[1]);
        const field = pairedDevice && ownerOrAdmin(auth) ? pairedDeviceBotPatchViolation(body)
          : memberBotPatchViolation(body, level === "none" ? "chat" : level, ownsDefaultBot(store.bot(m[1]), session?.email), session?.membershipAuthority === "team");
        if (field) {
          return json(res, 403, {
            error: pairedDevice
              ? `Set on the computer: a bot's "${field}".`
              : level === "edit" ? `forbidden: "${field}" is an admin's to change`
                : level === "view" ? `forbidden: you can view this bot, not change "${field}"`
                  : `forbidden: this session may change how a bot looks, not "${field}" (needs the admin scope)`,
          });
        }
      }
      if (body.color !== undefined && !isMausColor(body.color)) {
        return json(res, 400, { error: `color must be ${MAUS_COLOR_NAMES.slice(0, -1).join(", ")}, or ${MAUS_COLOR_NAMES.at(-1)}` });
      }
      if (body.mascotExpression !== undefined && body.mascotExpression !== null &&
        (typeof body.mascotExpression !== "string" || body.mascotExpression.length > 80)) {
        return json(res, 400, { error: "mascotExpression must be null or a state name of at most 80 characters" });
      }
      if (body.pinned !== undefined && typeof body.pinned !== "boolean") {
        return json(res, 400, { error: "pinned must be true or false" });
      }
      const existingBot = store.bot(m[1]); const defaultBotRefused = defaultBotPatchRefusal(existingBot, body);
      if (defaultBotRefused) return json(res, 400, { error: defaultBotRefused });
      if (existingBot && typeof body.unread === "boolean" && deps.shownThread && deps.personMarkThread?.(auth, deps.shownThread(auth, existingBot), body.unread)) {
        delete body.unread;
        if (!Object.keys(body).length) return json(res, 200, { bot: wireBot(existingBot) } satisfies BotUpdateResponse);
      }
      const rawSelection = (body as Record<string, unknown>).modelSelection;
      if (body.threadId !== undefined && rawSelection === undefined) {
        return json(res, 400, { error: "threadId goes with modelSelection" });
      }
      if (rawSelection !== undefined) requirePinnedClientThread(m[1], body.threadId);
      const selectedTask = existingBot ? requestedTaskBot(existingBot.id, body.threadId) : null;
      const beforeProfile = existingBot ? profileSnapshot(existingBot) : undefined;
      const beforeVisibility = existingBot?.visibility;
      if (body.requireAvailableModel !== undefined && typeof body.requireAvailableModel !== "boolean") {
        return json(res, 400, { error: "requireAvailableModel must be true or false" });
      }
      const beforeBrowserProfile = existingBot?.browserProfile;
      const beforeBrowserEnabled = existingBot?.browser;
      // Codex and Grok accept any effort string, so this is the only gate on it; an unresolved
      // instance declares no levels and is let through (startTurn refuses an unavailable instance).
      if (body.keepThreadModels !== undefined) {
        if (typeof body.keepThreadModels !== "boolean") return json(res, 400, { error: "keepThreadModels must be true or false" });
        if (body.keepThreadModels && rawSelection === undefined) return json(res, 400, { error: "keepThreadModels goes with modelSelection" });
      }
      const movedTask = selectedTask && !(body.keepThreadModels === true &&
        store.taskByThread(selectedTask.id, selectedTask.threadId)?.modelSelection !== undefined) ? selectedTask : null;
      if (
        existingBot?.approvalGrant &&
        (rawSelection !== undefined || body.approvalMode !== undefined || body.autoApprove !== undefined)
      ) {
        return json(res, 409, { error: "wait for the approval-level change to finish before changing this setting" });
      }
      if (body.requireAvailableModel === true && rawSelection === undefined) {
        return json(res, 400, { error: "requireAvailableModel requires modelSelection" });
      }
      let normalizedSelection: ModelSelection | undefined;
      if (rawSelection !== undefined) {
        const checked = checkedModelSelection(
          rawSelection,
          movedTask ? { selection: movedTask.modelSelection, busy: threadBusy(movedTask.id, movedTask.threadId) } : undefined,
          body.requireAvailableModel === true,
        );
        if (!checked.ok) return json(res, checked.status, refusalBody(checked));
        normalizedSelection = checked.selection;
        if (existingBot && activeGroupTurnForBot(existingBot.id)) {
          const groupChecked = checkedModelSelection(normalizedSelection, { selection: existingBot.modelSelection, busy: true });
          if (!groupChecked.ok) return json(res, groupChecked.status, refusalBody(groupChecked));
        }
      }
      const profile = parseBotProfilePatch(body);
      if (!profile.ok) return json(res, 400, { error: profile.error });
      if (profile.patch.avatarUrl && !storedAvatarExists(profile.patch.avatarUrl)) {
        return json(res, 400, { error: "avatarUrl must reference an existing stored image" });
      }
      const patch: Record<string, unknown> = {};
      Object.assign(patch, profile.patch);
      let section: string | undefined | null;
      if (body.section !== undefined) {
        if (body.section === null) section = null;
        else if (typeof body.section !== "string") return json(res, 400, { error: "section must be a string" });
        else {
          const trimmed = body.section.trim();
          if (!trimmed) section = null;
          else if (trimmed.length > 60) return json(res, 400, { error: "section must be at most 60 characters" });
          else section = trimmed;
        }
      }
      for (const key of ["unread", "cloudBackend", "color", "mascotExpression", "mascotBody", "pinned", "hidden", "sidebarHidden", "welcomed"] as const) {
        if (body[key] !== undefined) patch[key] = body[key];
      }
      // null clears the default-bot mark, demoting the bot to a regular (deletable) one. MausBot's Show switch goes
      // with it: a regular bot is never hidden this way, and has no switch to show it again.
      if (body.defaultBot === null && existingBot?.defaultBot) Object.assign(patch, { defaultBot: undefined, sidebarHidden: undefined });
      const computerSpecified = Object.prototype.hasOwnProperty.call(body, "computer");
      let requestedComputer = existingBot?.computer;
      if (computerSpecified) {
        if (body.computer === null) {
          // Clients send null for Auto; the durable field is then absent.
          requestedComputer = undefined;
          patch.computer = undefined;
        } else if (
          typeof body.computer === "string" &&
          ["cloud", "vm", "local", "browser", "off"].includes(body.computer)
        ) {
          requestedComputer = body.computer;
          patch.computer = body.computer;
        } else {
          return json(res, 400, { error: "computer must be null (Auto), cloud, vm, local, browser, or off" });
        }
      }
      if (normalizedSelection) patch.modelSelection = normalizedSelection;
      if (body.imageModelSelection !== undefined) {
        if (body.imageModelSelection === null) patch.imageModelSelection = undefined;
        else {
          const checked = checkedModelSelection(body.imageModelSelection);
          if (!checked.ok) return json(res, checked.status, refusalBody(checked));
          const imageInstance = registry.get(checked.selection.instanceId);
          if (!imageInstance) return json(res, 400, { error: `image engine "${checked.selection.instanceId}" is not available` });
          const imageModel = imageInstance.models?.options.find((model) => model.id === checked.selection.model);
          if (imageInstance.adapter.capabilities.images !== true || imageInstance.adapter.capabilities.nativeImageInput !== true
            || !allowsImageInput(imageModel)) {
            return json(res, 400, { error: "This AI cannot receive images." });
          }
          const primarySelection = normalizedSelection ?? existingBot?.modelSelection;
          const primaryInstance = primarySelection ? registry.get(primarySelection.instanceId) : null;
          const incompatible = primaryInstance && recoveryCapabilityError(
            { driverKind: primaryInstance.driverKind, capabilities: primaryInstance.adapter.capabilities },
            { driverKind: imageInstance.driverKind, capabilities: imageInstance.adapter.capabilities },
          );
          if (incompatible) return json(res, 400, { error: incompatible });
          if (existingBot && !supportsApprovalMode(checked.selection, approvalModeFor(existingBot))) {
            return json(res, 400, { error: "This image AI does not support this bot's approval level." });
          }
          patch.imageModelSelection = sameModelSelection(checked.selection, primarySelection) ? undefined : checked.selection;
        }
      }
      // null/"" clears; the id is not checked against the transcript.
      if (body.pinnedMessageId !== undefined) {
        if (body.pinnedMessageId === null || body.pinnedMessageId === "") patch.pinnedMessageId = undefined;
        else if (typeof body.pinnedMessageId === "string" && /^[\w-]+$/.test(body.pinnedMessageId)) {
          patch.pinnedMessageId = body.pinnedMessageId;
        } else return json(res, 400, { error: "pinnedMessageId must be a message id" });
      }
      // null clears the choice; otherwise an open conversation the main-thread resolver may pick, never a routine run or archived.
      // Same 400 for unknown and ineligible ids, so a private thread's existence is not revealed.
      if (body.mainThreadChoice !== undefined) {
        const choice = body.mainThreadChoice === null || typeof body.mainThreadChoice === "string" ? mainThreadChoicePatch(deps.mainThreadTasks(m[1]), body.mainThreadChoice) : null;
        if (!choice) return json(res, 400, { error: "mainThreadChoice must be one of this bot's conversations" });
        Object.assign(patch, choice);
      }
      if (section !== undefined) patch.section = section ?? undefined;
      if (body.chiefOfStaff === false) patch.chiefOfStaff = false;
      if (body.fallback !== undefined) {
        if (!Array.isArray(body.fallback) || body.fallback.length > 5) {
          return json(res, 400, { error: "fallback must be a list of up to five { instanceId, model } entries" });
        }
        const primarySelection = normalizedSelection ?? existingBot?.modelSelection;
        const primaryInstance = primarySelection ? registry.get(primarySelection.instanceId) : null;
        const primaryEngine = primaryInstance ? { driverKind: primaryInstance.driverKind, capabilities: primaryInstance.adapter.capabilities } : null;
        const saved = new Set((existingBot?.fallback ?? []).map((entry) => `${entry.instanceId}\u0000${entry.model}`));
        const chain: ModelSelection[] = [];
        for (const entry of body.fallback as unknown[]) {
          const row = entry && typeof entry === "object" ? (entry as Partial<Record<keyof ModelSelection, unknown>>) : null;
          if (!row || typeof row.instanceId !== "string" || !/^[\w.-]+$/.test(row.instanceId) || typeof row.model !== "string" || !row.model.trim() || row.model.length > 500) {
            return json(res, 400, { error: "fallback must be a list of up to five { instanceId, model } entries" });
          }
          const instance = registry.get(row.instanceId);
          if (!instance) return json(res, 400, { error: `fallback engine "${row.instanceId}" is not available` });
          const model = row.model.trim();
          if (chain.some((seen) => seen.instanceId === row.instanceId && seen.model === model)) continue;
          // A backup that cannot use the bot's workspace or tools can never take over automatically. An entry saved
          // before this check stays editable, so a chain can still be repaired without deleting it first.
          if (primaryEngine && !saved.has(`${row.instanceId}\u0000${model}`)) {
            const incompatible = recoveryCapabilityError(primaryEngine, { driverKind: instance.driverKind, capabilities: instance.adapter.capabilities });
            if (incompatible) return json(res, 400, { error: incompatible });
          }
          if (row.effort === undefined && row.variant === undefined) {
            chain.push({ instanceId: row.instanceId, model });
          } else {
            const checked = deps.checkedModelSelection(row);
            if (!checked.ok) return json(res, checked.status, refusalBody(checked));
            chain.push(checked.selection);
          }
        }
        patch.fallback = chain;
      }
      // null clears back to every connected app.
      if (body.connectorScopes !== undefined) {
        if (body.connectorScopes === null) patch.connectorScopes = undefined;
        else {
          const scopes = normalizeConnectorScopes(body.connectorScopes);
          if (!scopes) return json(res, 400, { error: "connectorScopes must be { apps: { <toolkit>: read | write }, accounts?: { <toolkit>: [account ids] } } or null" });
          patch.connectorScopes = scopes;
        }
      }
      if (body.phoneApps !== undefined) {
        if (body.phoneApps === null) patch.phoneApps = undefined;
        else {
          const apps = normalizePhoneApps(body.phoneApps);
          if (!apps) return json(res, 400, { error: "phoneApps must be { <calendar|reminders|contacts|location|home|messages|alarms|shortcuts|notifications>: read | write } or null" });
          patch.phoneApps = apps;
        }
      }
      if (body.outbound !== undefined) {
        const policy = normalizeOutboundPolicy(body.outbound);
        if (!policy) return json(res, 400, { error: "outbound must be { policy: ask | allow }" });
        patch.outbound = policy;
      }
      if (body.composio !== undefined) {
        if (typeof body.composio !== "boolean") return json(res, 400, { error: "composio must be true or false" });
        patch.composio = body.composio;
      }
      // An admin decision, so not on the client-writable profile surface.
      if (body.voiceNotes !== undefined) {
        if (typeof body.voiceNotes !== "boolean") return json(res, 400, { error: "voiceNotes must be true or false" });
        patch.voiceNotes = body.voiceNotes;
      }
      if (body.mayCallPhone !== undefined) {
        if (typeof body.mayCallPhone !== "boolean") return json(res, 400, { error: "mayCallPhone must be true or false" });
        patch.mayCallPhone = body.mayCallPhone;
      }
      // null: follow the Voice setting again.
      if (body.voiceNoteEveryReply !== undefined) {
        if (body.voiceNoteEveryReply !== null && typeof body.voiceNoteEveryReply !== "boolean") return json(res, 400, { error: "voiceNoteEveryReply must be true, false or null" });
        patch.voiceNoteEveryReply = body.voiceNoteEveryReply ?? undefined;
      }
      // The bot's own Live call voice; "" or null: the app's voice again.
      if (body.liveVoice !== undefined) {
        if (body.liveVoice !== null && body.liveVoice !== "" && !isBotLiveVoice(body.liveVoice)) return json(res, 400, { error: "liveVoice must be a GPT-Live, Gemini Live or Codex voice, or empty" });
        patch.liveVoice = body.liveVoice || undefined;
      }
      if (body.liveOverride !== undefined) {
        if (!ownerOrAdmin(auth)) return json(res, 403, { error: "Only a workspace admin can change a bot's Live provider." });
        const parsed = liveOverrideSchema.safeParse(body.liveOverride);
        if (!parsed.success) return json(res, 400, { error: "Select OpenAI or Fish Audio Live 3, with an optional Fish agent ID." });
        patch.liveOverride = parsed.data ?? undefined;
      }
      // Spends the Cloud plan's monthly X research calls: an admin decision too.
      if (body.xResearch !== undefined) {
        if (typeof body.xResearch !== "boolean") return json(res, 400, { error: "xResearch must be true or false" });
        patch.xResearch = body.xResearch;
      }
      if (body.taskRouting !== undefined) {
        if (body.taskRouting !== null && typeof body.taskRouting !== "boolean") return json(res, 400, { error: "taskRouting must be true, false or null" });
        patch.taskRouting = body.taskRouting ?? undefined;
      }
      if (body.taskRoutingTiers !== undefined) {
        if (body.taskRoutingTiers === null) { patch.taskRoutingTiers = undefined; }
        else if (!body.taskRoutingTiers || typeof body.taskRoutingTiers !== "object" || Array.isArray(body.taskRoutingTiers)) return json(res, 400, { error: "taskRoutingTiers must be an object of free, daily and advanced models" });
        else {
          const tiers: { free?: ModelSelection | false; daily?: ModelSelection | false; advanced?: ModelSelection | false } = { ...existingBot?.taskRoutingTiers };
          for (const name of ["free", "daily", "advanced"] as const) {
            if (!Object.hasOwn(body.taskRoutingTiers as object, name)) continue;
            const raw = (body.taskRoutingTiers as Record<string, unknown>)[name];
            if (raw === undefined || raw === null) { delete tiers[name]; continue; } if (raw === false) { tiers[name] = false; continue; } if (sameTaskRoutingTier(raw, existingBot?.taskRoutingTiers?.[name])) continue;
            const checked = checkedModelSelection(raw);
            if (!checked.ok) return json(res, checked.status, refusalBody(checked));
            if (!registry.get(checked.selection.instanceId)) return json(res, 400, { error: `task routing engine "${checked.selection.instanceId}" is not available` });
            tiers[name] = checked.selection;
          }
          patch.taskRoutingTiers = Object.keys(tiers).length ? tiers : undefined;
        }
      }
      // Lets the bot write the Team Cloud's shared folder from every chat, members' private ones too: an admin decision.
      if (body.teamFilesEdit !== undefined) {
        if (typeof body.teamFilesEdit !== "boolean") return json(res, 400, { error: "teamFilesEdit must be true or false" });
        patch.teamFilesEdit = body.teamFilesEdit || undefined;
      }
      if (body.toolsOff !== undefined) {
        const toolsOff = body.toolsOff === null ? [] : parseToolsOff(body.toolsOff);
        if (!toolsOff) return json(res, 400, { error: `toolsOff must be a list of ${TOOL_GROUPS.join(", ")}` });
        patch.toolsOff = toolsOff.length ? toolsOff : undefined;
      }
      if (body.memoryEnabled !== undefined) {
        if (typeof body.memoryEnabled !== "boolean") return json(res, 400, { error: "memoryEnabled must be true or false" });
        if (existingBot && (existingBot.busy || activeGroupTurnForBot(existingBot.id)) &&
            body.memoryEnabled !== (existingBot.memoryEnabled !== false)) {
          return json(res, 409, { error: "stop this bot's turn before changing its memory setting" });
        }
        patch.memoryEnabled = body.memoryEnabled;
      }
      // null drops the per-tool grants; {} means no tools.
      if (body.connectorTools !== undefined) {
        if (body.connectorTools === null) {
          patch.connectorTools = undefined;
        } else {
          const parsed = parseConnectorTools(body.connectorTools);
          if (!parsed.ok) return json(res, 400, { error: parsed.error });
          // A grant the bot already holds stays, so an app disconnected since then cannot block other edits.
          const changed = Object.fromEntries(Object.entries(parsed.grants)
            .filter(([slug, grant]) => !isDeepStrictEqual(existingBot?.connectorTools?.[slug], grant)));
          // An unreachable backend never blocks the patch: the call-time check stays the authority.
          const semantic = await composio.validateConnectorGrants(cfg, changed);
          if (semantic) return json(res, 400, { error: semantic });
          patch.connectorTools = parsed.grants;
        }
      }
      if (body.parkDirectMessages !== undefined) {
        if (typeof body.parkDirectMessages !== "boolean") return json(res, 400, { error: "parkDirectMessages must be true or false" });
        patch.parkDirectMessages = body.parkDirectMessages;
      }
      if (body.maxThreads !== undefined) {
        const own = body.maxThreads;
        if (own !== null && !(Number.isInteger(own) && own >= 1 && own <= MAX_CONCURRENT_BOT_THREADS)) {
          return json(res, 400, { error: `maxThreads must be a whole number from 1 to ${MAX_CONCURRENT_BOT_THREADS}, or null` });
        }
        patch.maxThreads = own ?? undefined;
      }
      const pickerSnapshot = body.mcpSwitch === undefined ? null : {
        servers: cfg.mcpServers,
        mcpServers: existingBot?.mcpServers,
        mcpOptIns: existingBot?.mcpOptIns,
      };
      if (pickerSnapshot) {
        if (body.mcpServers !== undefined || body.mcpOptIns !== undefined) return json(res, 400, { error: "Send either mcpSwitch or the lists, not both." });
        const action = parseMcpPickerAction(body.mcpSwitch);
        if (!action.ok) return json(res, 400, { error: action.error });
        if (!existingBot) return json(res, 404, userError("serverError.bot.missing"));
        const picked = mcpPickerApply(existingBot, storedMcpPickerServers(cfg.mcpServers), action.value);
        if (picked.mcpServers !== undefined) body.mcpServers = picked.mcpServers;
        if (picked.mcpOptIns !== undefined) body.mcpOptIns = picked.mcpOptIns;
      }
      // Omitted keeps the selection; null restores all enabled servers; [] mounts none.
      let requestedMcpServers = existingBot?.mcpServers;
      if (Object.hasOwn(body, "toolScope")) {
        const parsed = parseToolScope(body.toolScope === null ? undefined : body.toolScope);
        if (!parsed.ok) return json(res, 400, { error: parsed.error });
        patch.toolScope = parsed.scope;
      }
      if (body.mcpServers !== undefined) {
        if (auth.kind === "session" && !sessions.isLive(auth.session.id)) {
          return json(res, 401, userError("serverError.auth.sessionRevoked"));
        }
        if (body.mcpServers === null) {
          requestedMcpServers = undefined;
        } else if (!Array.isArray(body.mcpServers) || body.mcpServers.some((t: unknown) => typeof t !== "string" || mcpServerNameError(t) !== null)) {
          return json(res, 400, { error: "mcpServers must be a list of server names, or null" });
        } else {
          requestedMcpServers = [...new Set(body.mcpServers as string[])];
          if (requestedMcpServers.length > MAX_MCP_SERVERS_TOTAL) {
            return json(res, 400, { error: `Select at most ${MAX_MCP_SERVERS_TOTAL} MCP servers.` });
          }
          if (existingBot && fromPairedDevice(req, auth) && mcpFirstListIsStale(existingBot, storedMcpPickerServers(cfg.mcpServers), requestedMcpServers)) {
            return json(res, 409, { error: MCP_CHOICES_CHANGED });
          }
        }
        patch.mcpServers = requestedMcpServers;
      }
      let requestedMcpOptIns = existingBot?.mcpOptIns;
      if (body.mcpOptIns !== undefined) {
        if (auth.kind === "session" && !sessions.isLive(auth.session.id)) {
          return json(res, 401, userError("serverError.auth.sessionRevoked"));
        }
        if (body.mcpOptIns === null) {
          requestedMcpOptIns = undefined;
        } else if (!Array.isArray(body.mcpOptIns) || body.mcpOptIns.some((t: unknown) => typeof t !== "string" || mcpServerNameError(t) !== null)) {
          return json(res, 400, { error: "mcpOptIns must be a list of server names, or null" });
        } else {
          requestedMcpOptIns = [...new Set(body.mcpOptIns as string[])];
          if (requestedMcpOptIns.length > MAX_MCP_SERVERS_TOTAL) {
            return json(res, 400, { error: `Select at most ${MAX_MCP_SERVERS_TOTAL} MCP servers.` });
          }
        }
      }
      if (Array.isArray(requestedMcpServers) || requestedMcpOptIns?.length === 0) requestedMcpOptIns = undefined;
      if (body.mcpOptIns !== undefined || Array.isArray(patch.mcpServers)) patch.mcpOptIns = requestedMcpOptIns;
      const widensMcpSelection = (current: BotRecord | null | undefined) => current && (body.mcpServers !== undefined || body.mcpOptIns !== undefined) &&
        mcpSelectionWidens(current, {
          mcpServers: Object.hasOwn(patch, "mcpServers") ? requestedMcpServers : current.mcpServers,
          mcpOptIns: Object.hasOwn(patch, "mcpOptIns") ? requestedMcpOptIns : current.mcpOptIns,
        }, storedMcpSelectionFacts(cfg.mcpServers));
      if (body.memoryUpkeep !== undefined) {
        if (typeof body.memoryUpkeep !== "boolean") return json(res, 400, { error: "memoryUpkeep must be true or false" });
        patch.memoryUpkeep = body.memoryUpkeep;
      }
      if (body.memoryLearnAboutMe !== undefined) {
        if (typeof body.memoryLearnAboutMe !== "boolean") return json(res, 400, { error: "memoryLearnAboutMe must be true or false" });
        patch.memoryLearnAboutMe = body.memoryLearnAboutMe;
      }
      let memoryModel: MemoryModelSelection | undefined;
      if (body.memoryModel !== undefined) {
        const parsed = z.object({
          instanceId: z.string().min(1).max(200),
          model: z.string().min(1).max(500).regex(/^[A-Za-z0-9][\x21-\x7e]*$/),
        }).strict().nullable().safeParse(body.memoryModel);
        if (!parsed.success) return json(res, 400, { error: "memoryModel must name a connection and model, or be null for Automatic" });
        memoryModel = parsed.data ?? undefined;
        patch.memoryModel = memoryModel;
      }
      // true/false overrides the workspace, null follows it.
      if (body.cacheKeepWarm !== undefined) {
        if (body.cacheKeepWarm !== null && typeof body.cacheKeepWarm !== "boolean") return json(res, 400, { error: "cacheKeepWarm must be true, false or null" });
        patch.cacheKeepWarm = body.cacheKeepWarm ?? undefined;
      }
      if (body.helperModel !== undefined) {
        if (typeof body.helperModel !== "boolean") return json(res, 400, { error: "helperModel must be true or false" });
        patch.helperModel = body.helperModel;
      }
      // An object turns Check before done on, naming the bot that checks or none for a thread on another model; null turns it off.
      if (body.checkWork !== undefined) {
        const parsed = z.object({ checker: z.string().min(1).max(128).optional() }).strict().nullable().safeParse(body.checkWork);
        if (!parsed.success) return json(res, 400, { error: "checkWork must be null or an object with an optional checker bot id" });
        const checker = parsed.data?.checker;
        if (checker !== undefined && (checker === m[1] || !store.bot(checker) || deps.levelOf(auth, checker) === "none")) return json(res, 400, { error: "checkWork.checker must be another bot here that you can reach" });
        patch.checkWork = parsed.data ?? undefined;
      }
      if (body.browser !== undefined) {
        if (typeof body.browser !== "boolean") return json(res, 400, { error: "browser must be true or false" });
        if (existingBot?.busy && body.browser !== (existingBot.browser !== false)) {
          return json(res, 409, { error: "stop this bot's turn before changing its browser access" });
        }
        patch.browser = body.browser;
      }
      if (body.recordBrowserSteps !== undefined) {
        if (typeof body.recordBrowserSteps !== "boolean") return json(res, 400, { error: "recordBrowserSteps must be true or false" });
        patch.recordBrowserSteps = body.recordBrowserSteps;
      }
      if (body.browserProfile !== undefined) {
        if (pairedDevice && newlyChoosesOwnChrome(body.browserProfile, existingBot?.browserProfile, cfg.browserProfiles)) return json(res, 403, { error: OWN_CHROME_REFUSAL });
        const checked = checkBrowserProfileChange(existingBot, body.browserProfile, {
          profiles: () => cfg.browserProfiles ?? [], heldBy: (session) => browserRuntime.heldBy(session), currentBrowserSession,
        });
        if (!checked.ok) return json(res, checked.status, { error: checked.error });
        patch.browserProfile = checked.profile;
      }
      if (body.cloudBackend !== undefined && !["box", "vps"].includes(String(body.cloudBackend))) {
        return json(res, 400, { error: "cloudBackend must be box or vps" });
      }
      if (body.autoStartVps !== undefined) {
        if (typeof body.autoStartVps !== "boolean") return json(res, 400, { error: "autoStartVps must be true or false" });
        patch.autoStartVps = body.autoStartVps;
      }
      if (body.vpsAlias !== undefined) {
        if (body.vpsAlias === null || body.vpsAlias === "") {
          patch.vpsAlias = undefined;
        } else if (isValidSshAlias(body.vpsAlias)) {
          patch.vpsAlias = body.vpsAlias;
        } else {
          return json(res, 400, {
            error: "vpsAlias must be a simple SSH config alias (letters, numbers, dot, dash, or underscore), or null to use the default server",
          });
        }
      }
      if (body.chiefOfStaff !== undefined && typeof body.chiefOfStaff !== "boolean") {
        return json(res, 400, { error: "chiefOfStaff must be true or false" });
      }
      if (body.localVm !== undefined) {
        if (body.localVm === null) {
          patch.localVm = undefined;
        } else if (typeof body.localVm === "object" && body.localVm !== null) {
          const parsed = perBotLocalVmConfigSchema.safeParse(body.localVm);
          if (!parsed.success) return json(res, 400, { error: "localVm must be { keepDesktopRunning?: boolean }" });
          patch.localVm = parsed.data;
        } else {
          return json(res, 400, { error: "localVm must be an object or null" });
        }
      }
      if (body.cloudBackend !== undefined) {
        const backendError = cloudBackendChangeError(Boolean(existingBot?.busy), activeVpsThreads.has(m[1]));
        if (backendError) return json(res, 409, { error: backendError });
      }
      // Moving a bot to another server is refused while its own computer still lives on the old one.
      // Resolved hosts, not raw text: pinning a bot to the server it already uses moves nothing.
      let vpsLeftOn: string | null = null;
      if (body.vpsAlias !== undefined && existingBot &&
          vpsSshAliasForBot(cfg, { ...existingBot, vpsAlias: patch.vpsAlias as string | undefined }) !== vpsSshAliasForBot(cfg, existingBot)) {
        // The scan awaits on SSH; a turn can start or another PATCH can land mid-scan, so every attempt
        // re-reads the bot first and the scan only counts when the re-read after it is unchanged.
        const VPS_ALIAS_MOVE_ATTEMPTS = 3;
        for (let attempt = 1; attempt <= VPS_ALIAS_MOVE_ATTEMPTS; attempt++) {
          const current = store.bot(m[1]);
          if (!current) return json(res, 404, { error: "no such bot" });
          // A concurrent PATCH may have already made this move; persisting the same host moves nothing.
          if (vpsSshAliasForBot(cfg, { ...current, vpsAlias: patch.vpsAlias as string | undefined }) === vpsSshAliasForBot(cfg, current)) break;
          const aliasError = vpsBotAliasChangeError(Boolean(current.busy), activeVpsThreads.has(m[1]));
          if (aliasError) return json(res, 409, { error: aliasError });
          // A Start or Remove still running on the old host would land after the scan, like the default alias's guard.
          if (vps.vpsLifecycleBusy()) return json(res, 409, { error: VPS_BOT_ALIAS_LIFECYCLE_ERROR });
          // Primitives, not the record: the store hands out its live object and patchBot mutates it in place.
          const scannedVpsAlias = current.vpsAlias;
          const scannedBusy = current.busy;
          const scannedName = current.name;
          const currentAlias = vpsSshAliasForBot(cfg, current);
          // Scanned with this bot as the only owner: the guard only ever cares about its own container,
          // and naming the owner keeps a legacy unlabeled container visible to the check.
          const inventory = currentAlias ? await vps.listManagedVpsComputers(
            { vps: { sshAlias: currentAlias } },
            [{ botId: current.id, name: scannedName, inUse: false }],
          ) : null;
          const settled = store.bot(m[1]);
          if (!settled) return json(res, 404, { error: "no such bot" });
          if (settled.vpsAlias !== scannedVpsAlias || settled.busy !== scannedBusy || activeVpsThreads.has(m[1]) || vps.vpsLifecycleBusy()) {
            if (attempt === VPS_ALIAS_MOVE_ATTEMPTS) return json(res, 409, { error: VPS_BOT_ALIAS_CHANGE_ERROR });
            continue;
          }
          if (!inventory) break;
          // A server that cannot answer never keeps the bot: it moves, and the answer says what may be left there.
          if (!inventory.available) vpsLeftOn = currentAlias;
          else if (inventory.instances.some((instance) => instance.name === vps.vpsContainerName(current.id))) {
            return json(res, 409, { error: VPS_BOT_ALIAS_RESOURCES_ERROR });
          }
          break;
        }
      }
      if (body.cwd !== undefined) {
        const checked = validateBotCwd(body.cwd);
        if (!checked.ok) return json(res, 400, { error: checked.error });
        patch.cwd = checked.cwd ?? undefined;
      }
      if (body.hidden === true && existingBot?.chiefOfStaff && body.chiefOfStaff !== false) {
        return json(res, 400, { error: "choose another Chief of Staff before hiding this bot" });
      }
      // Type-checked, not copied: a string alwaysAllow would answer .includes() with substring matches.
      if (body.autoApprove !== undefined) {
        if (typeof body.autoApprove !== "boolean") return json(res, 400, { error: "autoApprove must be true or false" });
      }
      let requestedApprovalMode: ApprovalMode;
      if (body.approvalMode !== undefined) {
        if (!isApprovalMode(body.approvalMode)) {
          return json(res, 400, {
            error: "approvalMode must be ask, auto, full, or custom",
          });
        }
        requestedApprovalMode = body.approvalMode;
      } else if (body.autoApprove !== undefined) {
        // Older clients' boolean can choose only Auto or Ask, never Full access.
        requestedApprovalMode = body.autoApprove ? "auto" : "ask";
      } else {
        requestedApprovalMode = approvalModeFor(existingBot ?? {});
      }
      const currentApprovalMode = approvalModeFor(existingBot ?? {});
      if (body.approvalMode !== undefined || body.autoApprove !== undefined) {
        patch.approvalMode = requestedApprovalMode;
        // Older paired apps read autoApprove as exactly Auto.
        patch.autoApprove = requestedApprovalMode === "auto";
      }
      if (Object.hasOwn(body, "approvalPolicy")) { const parsed = parseApprovalPolicy(body.approvalPolicy); if (!parsed.ok) return json(res, 400, { error: parsed.error }); patch.approvalPolicy = parsed.policy; }
      const targetSelection = normalizedSelection ?? existingBot?.modelSelection;
      if (targetSelection && patch.taskRoutingTiers && body.taskRoutingTiers && typeof body.taskRoutingTiers === "object") {
        const from = registry.get(targetSelection.instanceId);
        for (const name of ["free", "daily", "advanced"] as const) { const tier = (patch.taskRoutingTiers as Record<string, ModelSelection | false | undefined>)[name]; if (!Object.hasOwn(body.taskRoutingTiers as object, name) || tier == null || tier === false || sameTaskRoutingTier(tier, existingBot?.taskRoutingTiers?.[name])) continue;
          const to = registry.get(tier.instanceId);
          if (!from || !to || to.enabled === false || recoveryCapabilityError({ driverKind: from.driverKind, capabilities: from.adapter.capabilities }, { driverKind: to.driverKind, capabilities: to.adapter.capabilities }) ||
            !supportsApprovalMode(tier, requestedApprovalMode) || engineSwitchNeedsAsk(requestedApprovalMode, targetSelection, tier))
            return json(res, 400, { error: "Choose a task routing model that supports this bot's workspace, tools and approval mode." });
        }
      }
      if (normalizedSelection && movedTask) {
        const mode = approvalModeFor(movedTask);
        if (mode === "custom" &&
          (!supportsApprovalMode(normalizedSelection, mode) || engineSwitchNeedsAsk(mode, movedTask.modelSelection, normalizedSelection))) {
          return json(res, 400, { error: "Choose Ask for the selected thread before changing providers with elevated permissions" });
        }
      }
      if (
        requestedApprovalMode === "custom" &&
        (body.approvalMode !== undefined || normalizedSelection !== undefined) &&
        (!targetSelection || !supportsApprovalMode(targetSelection, requestedApprovalMode) ||
          (existingBot && normalizedSelection && engineSwitchNeedsAsk(requestedApprovalMode, existingBot.modelSelection, normalizedSelection)))
      ) {
        return json(res, 400, {
          error: "This provider does not support the selected approval level, or changing providers requires choosing Ask first",
        });
      }
      // Full access applies from any client that can reach this API; Custom moves only through the
      // desktop's private channel because it holds restrictions the person wrote.
      const requiresPrivateApprovalTransition =
        (requestedApprovalMode === "custom" && currentApprovalMode !== "custom") ||
        (currentApprovalMode === "custom" && requestedApprovalMode !== "custom");
      if (requiresPrivateApprovalTransition) {
        return json(res, 403, {
          error: "This approval-level change can only be made from the packaged desktop app",
        });
      }
      if (HOSTED_WORKSPACE && requestedApprovalMode === "full" &&
        (currentApprovalMode !== "full" || body.applyToAllThreads === true)) {
        return json(res, 403, { error: HOSTED_FULL_ACCESS_REFUSAL });
      }
      if (body.applyToAllThreads !== undefined) {
        if (typeof body.applyToAllThreads !== "boolean") return json(res, 400, { error: "applyToAllThreads must be true or false" });
        if (body.applyToAllThreads && (body.approvalMode === undefined || requestedApprovalMode === "custom")) {
          return json(res, 400, { error: "applyToAllThreads goes with an approvalMode other than custom" });
        }
      }
      if (body.applyToAllThreads === true && existingBot) {
        const threads = store.tasks(existingBot.id);
        if (threads.some((task) => approvalModeFor(store.projectBotForTask(existingBot.id, task.threadId) ?? {}) === "custom")) {
          return json(res, 403, { error: "A thread on Custom approval can only leave it from the packaged desktop app" });
        }
        if (threads.some((task) => !supportsApprovalMode(task.modelSelection ?? targetSelection, requestedApprovalMode))) {
          return json(res, 400, { error: "Every thread's provider must support this approval level" });
        }
      }
      // Auto on this Mac hands a bot the user's real session: only the desktop's warning dialog sends
      // acknowledgeLocalAuto, so a bot curling the loopback API is refused.
      const wantsComputer = computerSpecified ? requestedComputer : existingBot?.computer;
      const wantsAuto = requestedApprovalMode === "auto";
      const alreadyGranted =
        existingBot?.computer === "local" && approvalModeFor(existingBot) === "auto" &&
        (body.applyToAllThreads !== true || store.tasks(existingBot.id).every((task) =>
          approvalModeFor(store.projectBotForTask(existingBot.id, task.threadId) ?? {}) === "auto"));
      if (wantsComputer === "local" && wantsAuto === true && !alreadyGranted && body.acknowledgeLocalAuto !== true) {
        return json(res, 400, {
          error: "Auto mode on this computer requires confirming the warning first (acknowledgeLocalAuto)",
        });
      }
      // Engines with localComputerMcp: "full-access" refuse This computer outside Full access.
      const modelOrApprovalChanged = normalizedSelection !== undefined
        || body.approvalMode !== undefined
        || body.autoApprove !== undefined;
      if (
        !computerSpecified
        && existingBot?.computer === "local"
        && modelOrApprovalChanged
        && targetSelection
      ) {
        const localCap = registry.get(targetSelection.instanceId)?.adapter.capabilities.localComputerMcp;
        if (!localComputerAllowed(localCap, requestedApprovalMode)) {
          patch.computer = undefined;
        }
      }
      if (computerSpecified && requestedComputer === "local" && targetSelection) {
        const localCap = registry.get(targetSelection.instanceId)?.adapter.capabilities.localComputerMcp;
        if (!localComputerAllowed(localCap, requestedApprovalMode)) {
          return json(res, 400, userError("serverError.computer.aiUnsupported"));
        }
      }
      if (body.managedSections !== undefined) {
        const parsed = z.array(z.string().trim().max(60)).max(100).safeParse(body.managedSections);
        if (!parsed.success) return json(res, 400, { error: "managedSections must be a list of up to 100 department names (60 characters each)" });
        const sections = [...new Set(parsed.data)];
        const newSections = sections.filter(section => !(existingBot?.managedSections ?? []).includes(section));
        if (newSections.some(section => section !== "" && !store.sections.includes(section))) {
          return json(res, 400, userError("serverError.department.createFirst"));
        }
        if (sections.length && !(body.chiefOfStaff === true || (existingBot?.chiefOfStaff && body.chiefOfStaff !== false))) {
          return json(res, 400, userError("serverError.department.chiefResponsibility"));
        }
        if (newSections.length && body.acknowledgePeerScope !== true) {
          return json(res, 400, userError("serverError.department.confirmResponsibility"));
        }
        patch.managedSections = sections;
      }
      // Losing the role revokes its grants: no dormant authority returns if it is elected again.
      if (body.chiefOfStaff === false) patch.managedSections = [];
      // "everyone" (default), "admins" or { people: [...] }; members' PATCHes never get here.
      if (Object.hasOwn(body, "visibility")) {
        const parsed = parseVisibility(body.visibility);
        if (!parsed.ok) return json(res, 400, { error: parsed.error });
        patch.visibility = parsed.visibility;
        if (deps.team) patch.access = accessFromVisibility(parsed.visibility);
      }
      if (body.alwaysAllow !== undefined) {
        if (!Array.isArray(body.alwaysAllow) || body.alwaysAllow.some((t: unknown) => typeof t !== "string")) {
          return json(res, 400, { error: "alwaysAllow must be a list of tool keys" });
        }
        const alwaysAllow = [...new Set(body.alwaysAllow as string[])];
        if (alwaysAllow.length > MAX_ALWAYS_ALLOW) {
          return json(res, 400, userError("serverError.bot.alwaysAllowFull", { max: MAX_ALWAYS_ALLOW }));
        }
        if (addsAppGrant(alwaysAllow, existingBot)) {
          return json(res, 409, userError("serverError.botDefaults.invalid"));
        }
        patch.alwaysAllow = alwaysAllow;
      }
      // Known gap: outside the packaged desktop, loopback is the owner, so these loosenings are one curl from
      // the bot they constrain. An originless, session-less loopback caller may loosen only while every bot is idle.
      const loosened: string[] = [];
      const trustPatch = patch as Pick<Partial<BotRecord>, "outbound" | "connectorScopes" | "fallback">;
      if (body.outbound !== undefined && trustPatch.outbound?.policy === "allow" && existingBot?.outbound?.policy !== "allow") loosened.push("outbound");
      if (body.connectorScopes !== undefined && widensConnectorScopes(existingBot?.connectorScopes, trustPatch.connectorScopes)) loosened.push("connectorScopes");
      if (body.phoneApps !== undefined && existingBot) {
        // Compare effective grants: clearing falls back to the default apps.
        const before = phoneAppsFor(existingBot);
        const after = phoneAppsFor({ ...existingBot, phoneApps: (patch as Pick<Partial<BotRecord>, "phoneApps">).phoneApps });
        if (Object.entries(after).some(([cap, grant]) => !before[cap as keyof typeof before] || (grant === "write" && before[cap as keyof typeof before] === "read"))) loosened.push("phoneApps");
      }
      if (body.fallback !== undefined && trustPatch.fallback?.some(candidate =>
          !existingBot?.fallback?.some(previous => previous.instanceId === candidate.instanceId && previous.model === candidate.model))) loosened.push("fallback");
      if (Array.isArray(patch.managedSections) && patch.managedSections.some(section => !(existingBot?.managedSections ?? []).includes(section))) {
        loosened.push("managedSections");
      }
      // A shell can forge an Origin header: new cross-team authority from local scripts only while every bot is idle.
      if (loosened.includes("managedSections") && auth.kind === "loopback" && !DESKTOP_MANAGED && store.bots.some(bot => bot.busy)) {
        return json(res, 409, userError("serverError.department.stopBots"));
      }
      if (section !== undefined && sectionKey(existingBot?.section) !== sectionKey(section)) loosened.push("section");
      if (Array.isArray(patch.alwaysAllow) && patch.alwaysAllow.some((key) => !(existingBot?.alwaysAllow ?? []).includes(key))) {
        loosened.push("alwaysAllow");
      }
      if (widensMcpSelection(existingBot)) loosened.push("mcpServers");
      if (Object.hasOwn(body, "toolScope") && toolScopeWidens(existingBot?.toolScope, patch.toolScope)) loosened.push("toolScope");
      if (patch.mayCallPhone === true && existingBot?.mayCallPhone === false) loosened.push("mayCallPhone");
      const browserOrigin = typeof req.headers.origin === "string" && req.headers.origin.trim() !== "";
      if (loosened.length && auth.kind === "loopback" && !DESKTOP_MANAGED && !browserOrigin) {
        if (store.bots.some((candidate) => candidate.busy)) {
          return json(res, 409, {
            error: "A bot is working right now, so this change has to come from the desktop app or a paired device. Try again once every bot is idle.",
          });
        }
        console.warn(`bot ${m[1]}: ${loosened.join(", ")} loosened by ${requestSource(req)} through the local API with no paired session`);
      }
      if (existingBot?.computer === "local" && computerSpecified && requestedComputer !== "local") {
        await interruptAllDirectThreads(existingBot.id);
        const routine = routines!.activeBotRunForBot(existingBot.id);
        if (routine) await routines!.cancelRun(routine.id);
        const groupTurns = groupTurnsForBot(existingBot.id);
        for (const groupTurn of groupTurns) {
          cancelGroupTurnOperations(groupTurn.group.id, groupTurn.threadId);
          revokeInternalCapabilitiesForThread(groupTurn.threadId);
        }
        await Promise.allSettled(groupTurns.map((groupTurn) =>
          runningTurnInstance(existingBot, groupTurn.threadId)?.adapter.interruptTurn(groupTurn.threadId)));
        for (const groupTurn of groupTurns) closeOpenApprovals(groupTurn.threadId);
      }
      const chiefMovedSections =
        Boolean(existingBot?.chiefOfStaff) &&
        body.chiefOfStaff !== false &&
        section !== undefined &&
        sectionKey(existingBot?.section) !== sectionKey(section);
      let bot: BotRecord | null;
      const freshBrowserBot = store.bot(m[1]);
      if (memoryModel && freshBrowserBot) {
        const { instanceId, model } = memoryModel;
        const instance = registry.get(instanceId);
        if (instanceId !== (normalizedSelection ?? freshBrowserBot.modelSelection).instanceId || !instance?.openRouter ||
            !instance.enabled || !instance.models.options.some((option) => option.id === model) ||
            hostedModels?.allows({ instanceId, model }) === false) {
          return json(res, 400, { error: "Choose a model from this bot's current OpenRouter connection." });
        }
      }
      // Rechecked: the awaits above can yield after the first memory check.
      if (freshBrowserBot && body.memoryEnabled !== undefined &&
          body.memoryEnabled !== (freshBrowserBot.memoryEnabled !== false) &&
          (freshBrowserBot.busy || activeGroupTurnForBot(freshBrowserBot.id))) {
        return json(res, 409, { error: "stop this bot's turn before changing its memory setting" });
      }
      if (Object.hasOwn(body, "toolScope")) {
        if (auth.kind === "session" && !sessions.isLive(auth.session.id)) {
          return json(res, 401, userError("serverError.auth.sessionRevoked"));
        }
        if (toolScopeWidens(freshBrowserBot?.toolScope, patch.toolScope) && auth.kind === "loopback" && !DESKTOP_MANAGED && !browserOrigin && store.bots.some((candidate) => candidate.busy)) {
          return json(res, 409, { error: "A bot is working right now, so this change has to come from the desktop app or a paired device. Try again once every bot is idle." });
        }
      }
      if (body.connectorScopes !== undefined && widensConnectorScopes(freshBrowserBot?.connectorScopes, trustPatch.connectorScopes) &&
          auth.kind === "loopback" && !DESKTOP_MANAGED && !browserOrigin &&
          store.bots.some((candidate) => candidate.busy || activeGroupTurnForBot(candidate.id))) {
        return json(res, 409, { error: "A bot is working right now, so this change has to come from the desktop app or a paired device. Try again once every bot is idle." });
      }
      if (pickerSnapshot && (pickerSnapshot.servers !== cfg.mcpServers ||
        pickerSnapshot.mcpServers !== freshBrowserBot?.mcpServers || pickerSnapshot.mcpOptIns !== freshBrowserBot?.mcpOptIns)) {
        return json(res, 409, { error: MCP_CHOICES_CHANGED });
      }
      if (body.mcpServers !== undefined || body.mcpOptIns !== undefined) {
        if (auth.kind === "session" && !sessions.isLive(auth.session.id)) {
          return json(res, 401, userError("serverError.auth.sessionRevoked"));
        }
        const effectiveMcpServers = Object.hasOwn(patch, "mcpServers") ? patch.mcpServers : freshBrowserBot?.mcpServers;
        if (Object.hasOwn(patch, "mcpOptIns") && Array.isArray(effectiveMcpServers)) {
          requestedMcpOptIns = undefined;
          patch.mcpOptIns = undefined;
        }
        if (widensMcpSelection(freshBrowserBot) &&
            auth.kind === "loopback" && !DESKTOP_MANAGED && !browserOrigin && store.bots.some((candidate) => candidate.busy)) {
          return json(res, 409, { error: "A bot is working right now, so this change has to come from the desktop app or a paired device. Try again once every bot is idle." });
        }
      }
      if (normalizedSelection && movedTask) {
        const current = store.projectBotForTask(movedTask.id, movedTask.threadId);
        if (!current) return json(res, 404, { error: "no such task" });
        const checked = checkedModelSelection(normalizedSelection, { selection: current.modelSelection, busy: threadBusy(current.id, current.threadId) });
        if (!checked.ok) return json(res, checked.status, refusalBody(checked));
        if (freshBrowserBot && activeGroupTurnForBot(freshBrowserBot.id)) {
          const groupChecked = checkedModelSelection(normalizedSelection, { selection: freshBrowserBot.modelSelection, busy: true });
          if (!groupChecked.ok) return json(res, groupChecked.status, refusalBody(groupChecked));
        }
      }
      if (freshBrowserBot && body.browserProfile !== undefined &&
          patch.browserProfile !== freshBrowserBot.browserProfile &&
          (freshBrowserBot.busy || browserRuntime.heldBy(currentBrowserSession(freshBrowserBot.id, freshBrowserBot.browserProfile)))) {
        return json(res, 409, { error: "Stop the bot and release browser control before changing its profile." });
      }
      const beforeVpsAlias = freshBrowserBot ? vpsSshAliasForBot(cfg, freshBrowserBot) : null;
      // Fires once the alias commits, so a later profile save that throws cannot strand the old tunnel and idle timer.
      let vpsSwitchNotified = false;
      const notifyVpsSwitch = (next: BotRecord | null | undefined) => {
        if (!existingBot || !next || vpsSwitchNotified || vpsSshAliasForBot(cfg, next) === beforeVpsAlias) return;
        vpsSwitchNotified = true;
        deps.vpsServerSwitched?.(next);
      };
      // A mark goes out with its hold in one frame, below.
      delete patch.unread;
      if (Array.isArray(patch.alwaysAllow)) {
        if (addsAppGrant(patch.alwaysAllow, freshBrowserBot)) return json(res, 409, userError("serverError.botDefaults.invalid"));
        dropRemovedGrants(store, deps.turnBots?.values() ?? [], m[1], patch.alwaysAllow);
      }
      const audienceMoved = freshBrowserBot && Object.hasOwn(patch, "visibility") ? sharingChange(freshBrowserBot.id) : null;
      if (profile.patch.soul !== undefined) {
        if (freshBrowserBot) assertTeamComputerChangeIdle(freshBrowserBot, { ...freshBrowserBot, ...patch } as BotRecord);
      // Runtime fields keep their fail-closed order; only the profile fields commit atomically.
        const runtimePatch = { ...patch };
        for (const field of Object.keys(profile.patch)) delete runtimePatch[field];
        if (Object.keys(runtimePatch).length) notifyVpsSwitch(store.patchBot(m[1], runtimePatch));
        bot = store.patchBotProfile(m[1], profile.patch);
      } else {
        if (freshBrowserBot) assertTeamComputerChangeIdle(freshBrowserBot, { ...freshBrowserBot, ...patch } as BotRecord);
        if (body.taskRoutingTiers && typeof body.taskRoutingTiers === "object" && !Array.isArray(body.taskRoutingTiers)) patch.taskRoutingTiers = mergeTaskRoutingTierPatch(store.bot(m[1])?.taskRoutingTiers, checkedTaskRoutingTierPatch(body.taskRoutingTiers as { free?: unknown; daily?: unknown; advanced?: unknown }, patch.taskRoutingTiers as { free?: ModelSelection | false; daily?: ModelSelection | false; advanced?: ModelSelection | false } | undefined)); bot = Object.keys(patch).length ? store.patchBot(m[1], patch) : store.bot(m[1]) ?? null;
      }
      if (!bot) return json(res, 404, { error: "no such bot" });
      if (typeof patch.mainThreadChoice === "string" && bot.tasks?.find((task) => task.threadId === patch.mainThreadChoice)?.projectId) store.patchTask(bot.id, patch.mainThreadChoice, { projectId: undefined });
      if (typeof body.unread === "boolean") {
        // A mark skips a routine run or an archived conversation for the open main one (task-record.ts).
        const target = unreadTargetTask(bot, store.activeTask(bot.id), body.unread);
        if (target) store.patchTask(bot.id, target.threadId, { unread: body.unread, heldUnread: body.unread ? heldFrom(store.activePath(target.threadId), store.messagesFor(target.threadId)) : undefined });
        else if (!bot.tasks?.length) bot = store.patchBot(bot.id, { unread: body.unread }) ?? bot;
      }
      if (body.applyToAllThreads === true && requestedApprovalMode !== "custom") store.setAllThreadApprovalMode(bot.id, requestedApprovalMode);
      if (body.memoryUpkeep === false || body.memoryEnabled === false) memoryUpkeep.dropBot(bot.id);
      if (body.cacheKeepWarm !== undefined) cacheKeepWarm.refresh();
      if (body.maxThreads !== undefined) deps.threadLimitChanged?.();
      if (computerSpecified && requestedComputer !== undefined) store.clearAutoSurfacePins(m[1], requestedComputer);
      if (normalizedSelection && movedTask) store.patchTask(bot.id, movedTask.threadId, { modelSelection: undefined,
        ...hostedModels?.resetTask(movedTask.modelSelection, normalizedSelection) });
      if (normalizedSelection && existingBot) deps.modelSwitched?.(bot.id, movedTask?.threadId ?? existingBot.threadId, movedTask?.modelSelection ?? existingBot.modelSelection, normalizedSelection, true);
      if (existingBot) {
        settleBrowserChange(bot, { browserProfile: beforeBrowserProfile, browser: beforeBrowserEnabled }, { closeForBot: (id) => browserLive.closeForBot(id), forgetTemporaryBrowser });
        notifyVpsSwitch(bot);
      }
      const chiefChanges =
        body.chiefOfStaff === true || chiefMovedSections
          ? store.setChiefOfStaff(bot.id)
          : [];
      if (chiefChanges === null) return json(res, 404, { error: "no such bot" });
      if (chiefChanges.length) deps.chiefChanged?.(chiefChanges);
      if (beforeProfile) {
        const now = store.bot(bot.id)!;
        recordProfileChange(bot.id, "user", "api", beforeProfile, profileSnapshot(now));
      }
      if (audienceMoved && JSON.stringify(beforeVisibility ?? "everyone") !== JSON.stringify(bot.visibility ?? "everyone")) {
        for (const group of store.groups.filter((candidate) => candidate.memberIds.includes(bot!.id))) {
          broadcast({ kind: "group", group: publicGroupState(group) });
        }
        broadcast({ kind: "sections", sections: store.sections });
        audienceMoved();
      }
      return json(res, 200, { bot: wireBot(store.bot(bot.id)!),
        ...(vpsLeftOn ? { notice: vpsLeftBehindNotice("Moved", vpsLeftOn, vps.vpsContainerName(bot.id)) } : {}) } satisfies BotUpdateResponse);
    }
    return PASS;
  };
}
