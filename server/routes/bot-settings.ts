import { bulkModelChange } from "./bulk-model.ts";
import { approvalModeFor, type ApprovalMode } from "../../shared/approval-mode.ts";
import { botAvatarUrlFromStoredPath } from "../../shared/bot-avatar.ts";
import type { CommandAllowlistResponse } from "../../shared/command-allowlist.ts";
import type { WireBot } from "../../shared/wire.ts";
import { MAX_READ_THREADS } from "../../shared/read-threads.ts";
import { deleteAttachment, saveImage } from "../attachments.ts";
import { MAX_ALWAYS_ALLOW, withAlwaysAllowKey } from "../always-allow.ts";
import { avatarGenerationRequestSchema, avatarGenerationStateMatches, generateAvatarImage, snapshotAvatarGenerationState } from "../avatar-image.ts";
import { parseBotProfilePatch } from "../bot-profile.ts";
import { commandAllowlistCandidate, type CommandAllowlistStore } from "../command-allowlist.ts";
import type { AppConfig } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import type { createApprovalModeSupport } from "../harness-capabilities.ts";
import type { ProviderRegistry } from "../harness/registry.ts";
import type { hostedModelPolicy } from "../hosted-models.ts";
import { profileSnapshot } from "../profile-revision.ts";
import { recordProfileChange } from "../profile-versions.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord, GroupRecord, Store } from "../store.ts";
import type { ModelSelectionCheck } from "./bots-create.ts";
import { PASS, type RouteHandler } from "./table.ts";
import { pinnedClientThreadGuard } from "./pinned-client-thread.ts";
import { sawThread } from "../thread-presence.ts";
import { stillHeldUnread } from "../host/room-reads.ts";
import { refusalBody, refusalText, userError } from "../user-errors.ts";
import { readThreadsNotifications, type NotificationListed } from "./notifications.ts";

export interface BotSettingsRouteDeps {
  store: Store;
  cfg: AppConfig;
  registry: Pick<ProviderRegistry, "get">;
  commandAllowlist: Pick<CommandAllowlistStore, "add" | "remove">;
  commandAllowlistDrivers: ReadonlySet<string>;
  cloudHome: boolean;
  cloudOwnerProfileFields: readonly ("name" | "title" | "description" | "soul" | "notifications")[];
  hostedModels: ReturnType<typeof hostedModelPolicy>;
  supportsApprovalMode: ReturnType<typeof createApprovalModeSupport>;
  directTurnBots: { get(threadId: string): BotRecord | undefined };
  broadcast(payload: Record<string, unknown>): void;
  /** The bot changed, and of its conversations only these. */
  botChanged(bot: BotRecord, threadIds: readonly string[]): void;
  notificationListed: NotificationListed;
  visibleFor(auth: RequestAuth): { thread(id: string): boolean };
  wireBot(bot: BotRecord): WireBot;
  cloudOwnerSession(auth: RequestAuth): boolean;
  /** On a Team Cloud a member who can edit the bot changes its profile as its owner would. */
  levelOf?(auth: RequestAuth, botId: string): string;
  storedAvatarExists(avatarUrl: string): boolean;
  requestedTaskBot(botId: string, rawThreadId: unknown): BotRecord;
  threadBusy(botId: string, threadId: string): boolean;
  activeGroupTurnForBot(botId: string): { group: GroupRecord; threadId: string } | null;
  checkedModelSelection(raw: unknown, current?: { selection: ModelSelection; busy: boolean }, requireAvailableModel?: boolean): ModelSelectionCheck;
  engineSwitchNeedsAsk(mode: ApprovalMode, from: ModelSelection, to: ModelSelection): boolean;
  readCursor(threadId: string): { lastReadMessageId?: string };
  pendingOutbound?: (threadId: string) => string[];
  canManageCommandAllowlist(auth: RequestAuth): boolean;
  commandAllowlistResponse(bot: BotRecord): CommandAllowlistResponse;
  cardAnswerRefusal(auth: RequestAuth, threadId: string, requestId: string, behavior: string): string | null;
  /** A person opened this conversation (a Team Cloud's Needs you lines for them there are done). */
  threadRead?(auth: RequestAuth, threadId: string): void;
  /** A Team Cloud: reads this bot's shared conversations for this person alone (host/room-reads.ts); returns the private
   * chats among them, which keep their one mark. */
  personReadThreads?(auth: RequestAuth, threadIds: readonly string[]): readonly string[];
  /** A Team Cloud: whether this person's unread mark on a bot's shared conversation still holds; null for a private chat. */
  personHeldUnread?(auth: RequestAuth, threadId: string): boolean | null;
  /** A bot's model changed (host/no-terminal.ts). */
  modelSwitched?(botId: string, threadId: string, before: ModelSelection, after: ModelSelection, routinesFollow: boolean): void;
  defaultModelSwitched?: BotSettingsRouteDeps["modelSwitched"];
}

export function createBotSettingsRoutes(deps: BotSettingsRouteDeps): RouteHandler {
  const {
    store, cfg, registry, commandAllowlist,
    commandAllowlistDrivers: COMMAND_ALLOWLIST_DRIVERS, cloudHome: CLOUD_HOME, cloudOwnerProfileFields: CLOUD_OWNER_PROFILE_FIELDS,
    hostedModels, supportsApprovalMode, directTurnBots, broadcast, botChanged, notificationListed, wireBot, cloudOwnerSession, storedAvatarExists,
    requestedTaskBot, threadBusy, activeGroupTurnForBot, checkedModelSelection, engineSwitchNeedsAsk, readCursor,
    canManageCommandAllowlist, commandAllowlistResponse, cardAnswerRefusal,
  } = deps;
  const pinnedClientThread = pinnedClientThreadGuard(store);
  const bulk = bulkModelChange(deps);
  return async (context) => {
    const { req, res, url, path, method, auth, json, readBody } = context;
    const batch = path.match(/^\/api\/bots\/([\w-]+)\/bulk-model$/);
    if (batch && method === "POST") return bulk(batch[1]!, context);
    let m: RegExpMatchArray | null = null;
    const requirePinnedClientThread = pinnedClientThread(auth, req);
    m = path.match(/^\/api\/bots\/([\w-]+)\/avatar\/generate$/);
    if (m && method === "POST") {
      const existing = store.bot(m[1]);
      if (!existing) return json(res, 404, { error: "no such bot" });
      // Snapshot the fields this request owns before the first await, so a late result cannot win.
      const initialAvatar = snapshotAvatarGenerationState(existing);
      const parsed = avatarGenerationRequestSchema.safeParse(await readBody(req));
      if (!parsed.success) {
        return json(res, 400, { error: `prompt must be at most 400 characters` });
      }
      const generated = await generateAvatarImage(cfg, existing, parsed.data.prompt);
      const current = store.bot(existing.id);
      if (!current) return json(res, 404, { error: "no such bot" });
      if (!avatarGenerationStateMatches(initialAvatar, current)) {
        return json(res, 409, { error: "avatar changed while generation was in progress" });
      }
      const saved = saveImage(generated.bytes, generated.mime);
      const avatarUrl = botAvatarUrlFromStoredPath(saved.path);
      if (!avatarUrl) throw Object.assign(new Error("Could not store the generated avatar"), { status: 500 });
      const avatarCrop = initialAvatar.avatarCrop && initialAvatar.avatarCrop !== "mascot"
        ? initialAvatar.avatarCrop
        : "circle";
      const bot = store.patchBot(current.id, { avatarUrl, avatarCrop });
      if (!bot) {
        deleteAttachment(saved.path);
        return json(res, 404, { error: "no such bot" });
      }
      const visible = wireBot(bot);
      botChanged(bot, []);
      return json(res, 201, { avatarUrl, bot: visible });
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/profile$/);
    if (m && method === "PATCH") {
      const parsed = parseBotProfilePatch(await readBody(req), true);
      if (!parsed.ok) return json(res, 400, { error: parsed.error });
      if (parsed.patch.avatarUrl && !storedAvatarExists(parsed.patch.avatarUrl)) {
        return json(res, 400, { error: "avatarUrl must reference an existing stored image" });
      }
      const existingBot = store.bot(m[1]);
      // On a Cloud home these fields ride every owner turn: only the owner's own devices change them.
      if (CLOUD_HOME && existingBot && !cloudOwnerSession(auth) && deps.levelOf?.(auth, existingBot.id) !== "edit") {
        const changed = CLOUD_OWNER_PROFILE_FIELDS.find((field) => parsed.patch[field] !== undefined && (field === "notifications"
          ? (parsed.patch.notifications !== false) !== (existingBot.notifications !== false)
          : parsed.patch[field] !== (existingBot[field] ?? "")));
        if (changed) return json(res, 403, { error: "On this Cloud only its owner can change a bot's name, title, description, instructions or notifications." });
      }
      const beforeProfile = existingBot ? profileSnapshot(existingBot) : undefined;
      const bot = store.patchBotProfile(m[1], parsed.patch);
      if (!bot) return json(res, 404, { error: "no such bot" });
      if (beforeProfile) recordProfileChange(bot.id, "user", "api", beforeProfile, profileSnapshot(bot));
      const visible = wireBot(bot);
      botChanged(bot, []);
      return json(res, 200, { bot: visible });
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/model$/);
    if (m && method === "PATCH") {
      const body = await readBody(req);
      if (body && typeof body === "object" && !Array.isArray(body)) {
        const unsupported = Object.keys(body).find(
          (key) => key !== "instanceId" && key !== "model" && key !== "effort" && key !== "variant",
        );
        if (unsupported) return json(res, 400, { error: `unsupported model field: ${unsupported}` });
      }
      const existing = store.bot(m[1]);
      if (!existing) return json(res, 404, { error: "no such bot" });
      requirePinnedClientThread(existing.id, undefined);
      const selected = requestedTaskBot(existing.id, undefined);
      if (existing.approvalGrant) {
        return json(res, 409, { error: "wait for the approval-level change to finish before changing models" });
      }
      const checked = checkedModelSelection(
        body,
        { selection: selected.modelSelection, busy: threadBusy(selected.id, selected.threadId) },
        true,
      );
      if (!checked.ok) return json(res, checked.status, refusalBody(checked));
      if (activeGroupTurnForBot(existing.id)) {
        const groupChecked = checkedModelSelection(checked.selection, { selection: existing.modelSelection, busy: true });
        if (!groupChecked.ok) return json(res, groupChecked.status, refusalBody(groupChecked));
      }
      if ([existing, selected].some((owner) => {
        const mode = approvalModeFor(owner);
        return mode === "custom" &&
          (!supportsApprovalMode(checked.selection, mode) || engineSwitchNeedsAsk(mode, owner.modelSelection, checked.selection));
      })) {
        return json(res, 400, {
          error: "Changing providers with elevated permissions requires choosing Ask first",
        });
      }
      const bot = store.patchBot(existing.id, { modelSelection: checked.selection });
      if (!bot) return json(res, 404, { error: "no such bot" });
      store.patchTask(bot.id, selected.threadId, { modelSelection: undefined,
        ...hostedModels?.resetTask(selected.modelSelection, checked.selection) });
      deps.modelSwitched?.(bot.id, selected.threadId, selected.modelSelection, checked.selection, true);
      return json(res, 200, { bot: wireBot(bot) });
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/read$/);
    if (m && method === "POST") {
      const body = await readBody(req);
      const botId = m[1], several: unknown = body?.threadIds;
      const markRead = (threadIds: string[]): void => {
        // "seen": the conversation is only on screen. A mark the person made with it open holds against that.
        const reading = body?.reason !== "seen" ? threadIds : threadIds.filter((threadId) => !(deps.personHeldUnread?.(auth, threadId) ??
          stillHeldUnread(store.branchEnd(threadId), store.taskByThread(botId, threadId)?.heldUnread)));
        const cursors = new Map<string, ReturnType<typeof readCursor>>();
        for (const threadId of reading) {
          sawThread(threadId);
          deps.threadRead?.(auth, threadId);
        }
        for (const threadId of deps.personReadThreads?.(auth, reading) ?? reading) {
          const task = store.taskByThread(botId, threadId), cursor = readCursor(threadId);
          const changed = Boolean(task?.unread) || task?.heldUnread !== undefined || (cursor.lastReadMessageId !== undefined && task?.lastReadMessageId !== cursor.lastReadMessageId);
          if (changed) cursors.set(threadId, cursor);
        }
        store.readThreads(botId, cursors);
        readThreadsNotifications(reading, broadcast, notificationListed(auth));
      };
      if (several !== undefined) {
        if (!Array.isArray(several) || !several.length || several.length > MAX_READ_THREADS) return json(res, 400, { error: `threadIds must be 1 to ${MAX_READ_THREADS} of the bot's conversations` });
        const threadIds = [...new Set(several.map((threadId: unknown) => requestedTaskBot(botId, threadId).threadId))];
        markRead(threadIds);
        return json(res, 200, { bot: wireBot(store.bot(botId)!), read: threadIds.length });
      }
      requirePinnedClientThread(botId, body?.threadId);
      markRead([requestedTaskBot(botId, body?.threadId).threadId]);
      return json(res, 200, { bot: wireBot(store.bot(botId)!) });
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/command-allowlist(?:\/([\w-]+))?$/);
    if (m && ["GET", "POST", "DELETE"].includes(method)) {
      if (!canManageCommandAllowlist(auth)) return json(res, 403, { error: "Only the owner or an admin can manage command permissions." });
      const bot = requestedTaskBot(m[1], url.searchParams.get("threadId") ?? undefined);
      if (method === "GET" && !m[2]) return json(res, 200, commandAllowlistResponse(bot));
      if (method === "POST" && !m[2]) {
        const candidate = commandAllowlistCandidate(await readBody(req));
        if (!candidate) return json(res, 400, { error: "Enter an exact command without secret values, an absolute working folder, and a provider." });
        const instance = registry.get(candidate.providerInstanceId);
        if (!instance || !COMMAND_ALLOWLIST_DRIVERS.has(instance.driverKind)) {
          return json(res, 400, { error: "This provider does not supply structured command approvals." });
        }
        commandAllowlist.add(bot.id, candidate);
        return json(res, 200, commandAllowlistResponse(bot));
      }
      if (method === "DELETE" && m[2]) {
        commandAllowlist.remove(bot.id, m[2]);
        return json(res, 200, commandAllowlistResponse(bot));
      }
      return json(res, 405, { error: "Unsupported command allowlist operation" });
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/always-allow$/);
    if (m && method === "POST") {
      const body = await readBody(req);
      requirePinnedClientThread(m[1], body?.threadId);
      const allowKey = typeof body.allowKey === "string" ? body.allowKey : "";
      const bot = requestedTaskBot(m[1], body.threadId);
      if (!allowKey) return json(res, 400, { error: "allowKey required" });
      const appGrant = allowKey.startsWith("app-tool:");
      if (appGrant && !canManageCommandAllowlist(auth)) return json(res, 403, userError("serverError.chat.ownerOrAdmin"));
      const liveRequests = appGrant ? new Set(deps.pendingOutbound?.(bot.threadId)) : null;
      const pending = store.messagesFor(bot.threadId).find((message) =>
        message.card?.requestId &&
        !message.card.answered &&
        message.card.dismissed !== true &&
        message.card.allowKey === allowKey &&
        (!liveRequests || (message.card.outboundRequest && liveRequests.has(message.card.requestId)))
      );
      if (!pending) {
        return json(res, 409, appGrant ? userError("serverError.chat.questionGone") : { error: "that grant is not on a pending approval for this bot" });
      }
      // A standing grant is an approval: only those who may approve the card may remember it.
      const refusal = cardAnswerRefusal(auth, bot.threadId, pending.card!.requestId!, "allow");
      if (refusal) return json(res, 403, refusalText(refusal));
      const live = directTurnBots.get(bot.threadId);
      const botAllow = withAlwaysAllowKey(store.bot(bot.id)!.alwaysAllow, allowKey);
      const taskAllow = withAlwaysAllowKey(bot.alwaysAllow, allowKey);
      const liveAllow = live ? withAlwaysAllowKey(live.alwaysAllow, allowKey) : null;
      if (!botAllow || !taskAllow || (live && !liveAllow)) {
        return json(res, 400, userError("serverError.bot.alwaysAllowFull", { max: MAX_ALWAYS_ALLOW }));
      }
      if (appGrant) {
        const saved = store.patchTask(bot.id, bot.threadId, { alwaysAllow: taskAllow }, { botAlwaysAllow: botAllow });
        if (!saved) return json(res, 409, userError("serverError.chat.questionGone"));
      } else {
        store.patchBot(bot.id, { alwaysAllow: botAllow });
        store.patchTask(bot.id, bot.threadId, { alwaysAllow: taskAllow });
      }
      if (live && liveAllow) live.alwaysAllow = liveAllow;
      const updated = store.bot(bot.id)!;
      const visible = wireBot(updated);
      botChanged(updated, [bot.threadId]);
      return json(res, 200, { bot: visible });
    }
    return PASS;
  };
}
