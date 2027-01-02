import { isDeepStrictEqual } from "node:util";
import { refusalFor } from "../host/bot-access-gate.ts";
import { approvalModeFor, approvalModeWidens, isApprovalMode, type ApprovalMode } from "../../shared/approval-mode.ts";
import { threadLinkUrl } from "../../shared/thread-link.ts";
import type { ResolvedSender, TaskResponse, WireBot, WireTask } from "../../shared/wire.ts";
import { validateBotCwd } from "../bot-cwd.ts";
import type { ModelSelection, ProviderInstance } from "../contracts.ts";
import type { Coordinator } from "../coordinator.ts";
import type { Handoffs } from "../delta-context.ts";
import type { hostedModelPolicy } from "../hosted-models.ts";
import type { PhoneSecretSubmissionRegistry } from "../phone-secret.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import { mainThread } from "../main-thread.ts";
import { taskCreationKey } from "../send-idempotency.ts";
import { askedStrictModel, strictModelOf } from "../strict-model.ts";
import type { RoutineManager } from "../routines.ts";
import type { SkillReview } from "../skill-review.ts";
import type { ThreadTitleGate } from "../host/thread-titles.ts";
import { isProjectEmoji, type BotRecord, type Store, type TaskRecord } from "../store.ts";
import type { NewThreadLevel } from "../task-record.ts";
import { parseSurface } from "../surface.ts";
import type { ThreadStarters } from "../thread-starters.ts";
import { titleConversationExcerpt, type ThreadTitleSource } from "../thread-title.ts";
import type { MessagePage } from "./channels.ts";
import { bulkDeleteThreadIds, outsideClosedScope, type BulkDeleteRefusal } from "./bulk-delete.ts";
import { FORK_BUSY, FORK_NO_TEXT, parseForkRequest } from "./fork-request.ts";
import { PASS, type RouteHandler } from "./table.ts";
import { readMessage } from "../message-db.ts";
import { madeThread, sawThread } from "../thread-presence.ts";
import { refusalBody, userError } from "../user-errors.ts";
import type { PreparedThreads } from "../prepared-threads.ts";
import { sideActor, type SideConversations } from "../side-conversations.ts";
import type { ServerErrorBody } from "../../shared/server-text.ts";
import { readThreadNotifications, type NotificationListed } from "./notifications.ts";

type HostedModels = NonNullable<ReturnType<typeof hostedModelPolicy>>;

export interface TaskRouteDeps {
  mayEditFolders(auth: RequestAuth, botId: string): boolean;
  store: Pick<Store,
    | "bot" | "bots" | "taskByThread" | "project" | "projectBotForTask" | "patchTask" | "patchProject" | "tasks"
    | "switchTaskModel" | "switchTask" | "retitleTask" | "taskTitleChanges" | "reorderProjects" | "refreshTaskPermissions" | "messagesTail"
    | "deleteTasks" | "deleteProject" | "createTask" | "forkTask" | "createProject" | "appendMessage">;
  sideConversations: Pick<SideConversations, "get" | "drop">;
  /** On a Cloud home only the owner changes how a bot asks for approval. */
  cloudHome: boolean;
  /** The desktop app owns this server, so a loopback caller is its owner. */
  desktopManaged: boolean;
  /** A shared company workspace: Full access comes only from its operator. */
  hostedWorkspace: boolean;
  hostedFullAccessRefusal: string;
  hostedModels: Pick<HostedModels, "resetTask"> | null;
  routines(): Pick<RoutineManager, "isActiveThread"> | null;
  coordinator: Pick<Coordinator, "cancelDirect">;
  handoffs: Pick<Handoffs, "forget">;
  skillReview: Pick<SkillReview, "dropThread">;
  threadStarters: Pick<ThreadStarters, "set">;
  phoneSecretSubmissions: Pick<PhoneSecretSubmissionRegistry, "hasBot" | "hasThread">;
  titleRegenerations: Pick<Set<string>, "has" | "add" | "delete">;
  automaticTitles: Pick<ReturnType<typeof import("../host/thread-titles.ts").createAutomaticThreadTitles>, "generating" | "drop">;
  directTurnGenerationByThread: ReadonlyMap<string, string>;
  actorKey(auth: RequestAuth & { kind: "session" }): string;
  messageSender(auth: RequestAuth): ResolvedSender | undefined;
  cloudOwnerSession(auth: RequestAuth): boolean;
  cloudThreadRefusal(auth: RequestAuth, threadId: string): string | null;
  sharedWorkspaceFullAccessEnabled(): boolean;
  supportsApprovalMode(selection: ModelSelection, mode: ApprovalMode): boolean;
  threadBusy(botId: string, threadId: string): boolean;
  /** The bot's current main thread, which stays outside folders. */
  mainThreadId?(botId: string): string | undefined;
  /** Conversations a blank chat makes ahead of its first message, when this server starts engines ahead at all. */
  prepared?: { threads: Pick<PreparedThreads, "add" | "land" | "has" | "discard">; allowed(): boolean };
  broadcast(payload: Record<string, unknown>): void;
  notificationListed: NotificationListed;
  publicBot(bot: BotRecord): WireBot;
  wireBot(bot: BotRecord): WireBot;
  wireTask(task: TaskRecord, botModel: ModelSelection): WireTask;
  pageSize(raw: string | null): number | null | undefined;
  messagePage(threadId: string, limit: number | undefined): MessagePage;
  checkedModelSelection(raw: unknown, current?: { selection: ModelSelection; busy: boolean }, requireAvailableModel?: boolean):
    | { ok: true; selection: ModelSelection }
    | ({ ok: false; status: number } & ServerErrorBody);
  checkedTaskModelSwitch(current: BotRecord, raw: unknown, updateBotDefault: boolean, resetApprovalToAsk: boolean, requireAvailableModel?: boolean, trusted?: boolean, roomThreadToStop?: string):
    | { ok: true }
    | ({ ok: false; status: number } & ServerErrorBody);
  threadTitleGate(bot: BotRecord, ownOnly?: boolean): ThreadTitleGate;
  generateThreadTitle(provider: Pick<ProviderInstance, "generateText">, text: string, source: ThreadTitleSource): Promise<string | null>;
  settleDirectFollowup(generation: string | undefined): void;
  clearTurnDigestState(threadId: string): void;
  clearSessionCommands?(threadId: string): void;
  revokeInternalCapabilitiesForThread(threadId: string): void;
  stagedSkillCleanupsForThread(threadId: string): Array<{ botId: string; stagedId: string }>;
  rejectDeletedThreadSkillStages(cleanups: Array<{ botId: string; stagedId: string }>): void;
  prepareArchiveRead?(auth: RequestAuth, threadId: string): import("../host/archive-read.ts").ArchiveCommit | undefined;
  /** A person opened this conversation (a Team Cloud's Needs you lines for them there are done). */
  threadRead?(auth: RequestAuth, threadId: string): void;
  /** The model, and level where it is not the bot's, of a thread a person opens on `bot` (host/own-threads.ts). */
  newThreadStart(bot: BotRecord): { modelSelection?: ModelSelection; approvalMode?: NewThreadLevel };
  /** A person opened a conversation of their own: a new team bot greets its maker there, once. */
  greetMaker?(auth: RequestAuth, botId: string, threadId: string): void;
  /** A conversation's model changed (host/no-terminal.ts); `routinesFollow`: the bot's own model changed with it. */
  modelSwitched?(botId: string, threadId: string, before: ModelSelection, after: ModelSelection, routinesFollow: boolean): void;
}

/** `deleteTasks`: the same deletion for the server's own use (a person leaving a Team Cloud, host/team-member-left.ts). */
export function createTaskRoutes(deps: TaskRouteDeps): RouteHandler & { deleteTasks(botId: string, threadIds: string[]): ReturnType<TaskRouteDeps["store"]["deleteTasks"]> } {
  const {
    store, hostedModels, coordinator, handoffs, skillReview, threadStarters, phoneSecretSubmissions, titleRegenerations, automaticTitles,
    directTurnGenerationByThread, actorKey, cloudOwnerSession, cloudThreadRefusal, sharedWorkspaceFullAccessEnabled,
    supportsApprovalMode, threadBusy, broadcast, notificationListed, publicBot, wireBot, wireTask, pageSize, messagePage, checkedModelSelection,
    checkedTaskModelSwitch, threadTitleGate, generateThreadTitle, settleDirectFollowup, clearTurnDigestState,
    revokeInternalCapabilitiesForThread, stagedSkillCleanupsForThread, rejectDeletedThreadSkillStages, sideConversations,
  } = deps;
  const CLOUD_HOME = deps.cloudHome;
  const DESKTOP_MANAGED = deps.desktopManaged;
  const HOSTED_WORKSPACE = deps.hostedWorkspace;
  const HOSTED_FULL_ACCESS_REFUSAL = deps.hostedFullAccessRefusal;
  const deleteRefusal = (auth: RequestAuth, botId: string, threadId: string): { status: 403 | 404 | 409; error: string } | null => {
    if (!store.taskByThread(botId, threadId)) return { status: 404, error: "no such task" };
    const notYours = cloudThreadRefusal(auth, threadId);
    if (notYours) return { status: 403, error: notYours };
    if (phoneSecretSubmissions.hasThread(threadId)) {
      return { status: 409, error: "this task is securely saving a credential — try again when it finishes" };
    }
    if (threadBusy(botId, threadId) || deps.routines()!.isActiveThread(threadId)) {
      return { status: 409, error: "this task is running — stop it first" };
    }
    return null;
  };
  const deleteTasks = (botId: string, threadIds: string[]) => {
    const stagedSkillCleanups = new Map(threadIds.map((threadId) => [threadId, stagedSkillCleanupsForThread(threadId)]));
    for (const threadId of threadIds) coordinator.cancelDirect(threadId, "The source conversation was deleted");
    const result = store.deleteTasks(botId, threadIds);
    for (const threadId of result?.deleted ?? []) {
      clearTurnDigestState(threadId);
      deps.clearSessionCommands?.(threadId);
      skillReview.dropThread(threadId);
      revokeInternalCapabilitiesForThread(threadId);
      handoffs.forget(threadId);
      settleDirectFollowup(directTurnGenerationByThread.get(threadId));
      rejectDeletedThreadSkillStages(stagedSkillCleanups.get(threadId) ?? []);
    }
    return result;
  };
  return Object.assign(async ({ req, res, url, path, method, auth, json, readBody }: Parameters<RouteHandler>[0]) => {
    let m: RegExpMatchArray | null = null;

    // Folders never own settings, transcripts or working directories; the "project" wire names stay.
    m = path.match(/^\/api\/bots\/([\w-]+)\/projects\/order$/);
    if (m && method === "PATCH") {
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => key !== "projectIds") ||
        !Array.isArray(body.projectIds) || body.projectIds.some((id: unknown) => typeof id !== "string")) {
        return json(res, 400, { error: "projectIds must be an array of folder IDs" });
      }
      const projects = store.reorderProjects(bot.id, body.projectIds);
      if (!projects) return json(res, 400, { error: "projectIds must include each of this bot's folders exactly once" });
      return json(res, 200, { projects, bot: publicBot(bot) });
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/projects(?:\/([\w-]+))?$/);
    if (m && ((method === "POST" && !m[2]) || (method === "PATCH" && m[2]) || (method === "DELETE" && m[2]))) {
      const body = method === "DELETE" ? undefined : await readBody(req);
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      if (!deps.mayEditFolders(auth, bot.id)) {
        return json(res, 403, refusalFor(bot.name, "edit"));
      }
      if (m[2] && !store.project(bot.id, m[2])) return json(res, 404, { error: "no such folder" });
      if (method === "DELETE") {
        const updated = store.deleteProject(bot.id, m[2]!);
        return json(res, 200, { bot: publicBot(updated!) });
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "body must be a JSON object" });
      if (Object.keys(body).some((key) => key !== "name" && key !== "emoji")) {
        return json(res, 400, { error: "unsupported folder setting" });
      }
      if ((method === "POST" || body.name !== undefined) &&
        (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 80)) {
        return json(res, 400, { error: "folder name must be between 1 and 80 characters" });
      }
      if (body.emoji !== undefined && body.emoji !== null && !isProjectEmoji(body.emoji)) {
        return json(res, 400, { error: "folder emoji must be one emoji, or null to reset it" });
      }
      const patch: Parameters<typeof store.patchProject>[2] = {};
      if (body.name !== undefined) patch.name = body.name.trim();
      if (body.emoji !== undefined) patch.emoji = body.emoji;
      const project = method === "POST"
        ? store.createProject(bot.id, patch.name!, patch.emoji)
        : store.patchProject(bot.id, m[2]!, patch);
      return json(res, method === "POST" ? 201 : 200, { project, bot: publicBot(bot) });
    }

    m = path.match(/^\/api\/bots\/([\w-]+)\/tasks\/([\w-]+)\/forks$/);
    if (m && method === "POST") {
      const bot = store.bot(m[1]);
      if (!bot || !store.taskByThread(bot.id, m[2])) return json(res, 404, { error: "no such conversation" });
      const fork = parseForkRequest(await readBody(req), true);
      if (!fork) return json(res, 400, { error: "Provide a string messageId or set latest to true" });
      const notYours = cloudThreadRefusal(auth, m[2]);
      if (notYours) return json(res, 403, { error: notYours });
      if (threadBusy(bot.id, m[2])) return json(res, 409, FORK_BUSY);
      const side = fork.side === undefined ? null : sideConversations.get(fork.side, { botId: bot.id, threadId: m[2], actor: sideActor(auth, actorKey) });
      if (fork.side !== undefined && !side) return json(res, 404, userError("serverError.sideQuestion.ended"));
      const anchorId = side?.anchorId ?? fork.messageId;
      const task = store.forkTask(bot.id, m[2], anchorId, fork.branchLeafId);
      if (!task) return json(res, 404, anchorId === undefined ? FORK_NO_TEXT : { error: "no such completed message in this conversation" });
      if (side) {
        // A side conversation becomes the fork's newest turns; a fork left half-written is removed, so a retry starts clean.
        try {
          const sender = deps.messageSender(auth);
          for (const turn of side.turns) store.appendMessage(task.threadId, { role: turn.role, kind: "text", text: turn.text, ...(sender && turn.role === "user" ? { sender } : {}) });
        } catch (error) {
          store.deleteTasks(bot.id, [task.threadId]);
          throw error;
        }
        sideConversations.drop(side.id, side);
      }
      if (auth.kind === "session") threadStarters.set(task.threadId, actorKey(auth));
      return json(res, 201, { bot: publicBot(store.bot(bot.id)!), task: wireTask(task, store.bot(bot.id)!.modelSelection) } satisfies TaskResponse);
    }

    m = path.match(/^\/api\/bots\/([\w-]+)\/prepared-tasks\/([\w-]+)$/);
    if (m && method === "DELETE") return json(res, 200, { discarded: deps.prepared?.threads.discard(m[1], m[2]) ?? false });
    m = path.match(/^\/api\/bots\/([\w-]+)\/tasks$/);
    if (m && method === "POST") {
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "body must be a JSON object" });
      const asked = askedStrictModel(body.strictModel);
      if (!asked.ok) return json(res, 400, { error: asked.error });
      const strictSelection = asked.value ? checkedModelSelection(asked.value, undefined, true) : undefined;
      if (strictSelection && !strictSelection.ok) return json(res, strictSelection.status, { error: strictSelection.error });
      if (body.prepare !== undefined && (body.prepare !== true || body.select !== false || body.cwd !== undefined || body.approvalMode !== undefined)) {
        return json(res, 400, { error: "prepare takes select false and no cwd or approvalMode" });
      }
      if (body.prepare === true && !deps.prepared?.allowed()) return json(res, 200, { prepared: null });
      if (body.select !== undefined && typeof body.select !== "boolean") return json(res, 400, { error: "select must be a boolean" });
      if (body.quiet !== undefined && body.quiet !== true) return json(res, 400, { error: "quiet must be true when given" });
      if (body.requireSavedModel !== undefined && typeof body.requireSavedModel !== "boolean") return json(res, 400, { error: "requireSavedModel must be a boolean" });
      const refusesFallback = body.requireSavedModel === true || body.replacementModelSelection !== undefined;
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      // Choosing where its file tools run takes the same authority as editing the bot's folder.
      if (body.cwd !== undefined && !auth.scopes.includes("admin")) {
        return json(res, 403, { error: "Choosing a working folder requires the admin scope" });
      }
      if (body.approvalMode !== undefined && body.approvalMode !== "ask" && body.approvalMode !== "full") {
        return json(res, 400, { error: "new task approvalMode must be ask or full" });
      }
      if (body.approvalMode === "full") {
        if (auth.kind !== "loopback" || !sharedWorkspaceFullAccessEnabled()) {
          return json(res, 403, { error: "New Full tasks require the operator's dedicated shared-workspace policy" });
        }
        if (bot.approvalGrant) return json(res, 409, { error: "the bot's approval mode is still being confirmed" });
      }
      if (phoneSecretSubmissions.hasBot(bot.id)) {
        return json(res, 409, { error: "this bot is securely saving a credential — try again when it finishes" });
      }
      const creationKey = taskCreationKey(body.sendId, bot.id, auth, actorKey);
      if (body.prepare === true && !creationKey) return json(res, 400, { error: "prepare needs a sendId" });
      let key = creationKey, existing = creationKey && store.tasks(bot.id).find(task => task.creationKey === creationKey);
      // A conversation made ahead serves only a blank chat in the same folder. One moved to another folder meanwhile gets
      // a fresh conversation there, and the one made ahead goes.
      if (existing && deps.prepared?.threads.has(existing.threadId) && (existing.projectId !== body.projectId || body.cwd !== undefined)) {
        deps.prepared.threads.discard(bot.id, existing.threadId);
        if (store.taskByThread(bot.id, existing.threadId)) key = undefined;
        existing = undefined;
      }
      let replacement: ModelSelection | undefined;
      const validateStart = (selection: ModelSelection | undefined) => {
        const inherited = selection === undefined ? bot.modelSelection : selection;
        const hasSelection = inherited?.instanceId || inherited?.model || inherited?.variant !== undefined || inherited?.effort !== undefined;
        const checked = hasSelection ? checkedModelSelection(inherited) : undefined;
        if (!checked || checked.ok || body.replacementModelSelection === undefined || body.prepare === true) return checked;
        if (bot.approvalGrant) return { ok: false as const, status: 409, error: "the bot's approval mode is still being confirmed" };
        const picked = checkedModelSelection(body.replacementModelSelection);
        if (picked.ok) replacement = picked.selection;
        return picked;
      };
      if (existing) {
        if (asked.value && (existing.strictModel?.instanceId !== asked.value.instanceId || existing.strictModel?.model !== asked.value.model)) {
          return json(res, 409, { error: "that sendId already made a conversation bound to another model" });
        }
        const refusal = cloudThreadRefusal(auth, existing.threadId);
        if (refusal) return json(res, 403, { error: refusal });
        if (body.prepare === true) return json(res, 200, { prepared: deps.prepared?.threads.has(existing.threadId) ? existing.threadId : null });
        if (refusesFallback && deps.prepared?.threads.has(existing.threadId)) {
          const checked = validateStart(existing.modelSelection);
          if (checked && !checked.ok) return json(res, checked.status, refusalBody(checked));
          if (replacement) {
            deps.prepared.threads.discard(bot.id, existing.threadId);
            if (store.taskByThread(bot.id, existing.threadId)) {
              deps.prepared.threads.add(bot.id, existing.threadId);
              return json(res, 409, { error: "The prepared conversation is no longer blank" });
            }
            existing = undefined;
          }
        }
      }
      if (existing) {
        // The blank chat that made it ahead now sends into it: it opens as the new conversation.
        const landed = body.select !== false && deps.prepared?.threads.land(existing.threadId) ? store.switchTask(bot.id, existing.threadId) : null;
        return json(res, 200, { ...(existing.replacementApplied && isDeepStrictEqual(existing.replacementApplied, body.replacementModelSelection) ? { replacementApplied: true as const } : {}), bot: publicBot(landed ?? bot), task: wireTask(existing, bot.modelSelection) } satisfies TaskResponse);
      }
      let cwd: string | undefined;
      if (body.cwd !== undefined) {
        const checked = validateBotCwd(body.cwd);
        if (!checked.ok) return json(res, 400, { error: checked.error });
        if (!checked.cwd) return json(res, 400, { error: "Choose an existing working folder, or omit cwd to use the bot's default" });
        cwd = checked.cwd;
      }
      if (body.projectId !== undefined && (typeof body.projectId !== "string" || !store.project(bot.id, body.projectId))) {
        return json(res, 400, { error: "projectId must belong to this bot" });
      }
      const start = deps.newThreadStart(bot);
      const checked = strictSelection?.ok || replacement ? undefined
        : refusesFallback ? validateStart(start.modelSelection)
        : start.modelSelection && checkedModelSelection(start.modelSelection);
      if (refusesFallback && checked && !checked.ok) return json(res, checked.status, refusalBody(checked));
      const startsOn = strictSelection?.ok ? strictSelection.selection : replacement ?? (start.modelSelection && checked?.ok ? checked.selection : undefined);
      const level = replacement || (startsOn && start.approvalMode === "ask") ? "ask" : body.approvalMode;
      // Who opened it decides who may answer its cards on a shared workspace, and on a team who sees it at all.
      const task = store.createTask(bot.id, typeof body.title === "string" ? body.title : undefined, body.select !== false, body.projectId, undefined, level, startsOn, cwd,
        (created) => { if (body.prepare === true) deps.prepared?.threads.add(bot.id, created.threadId); if (auth.kind === "session") threadStarters.set(created.threadId, actorKey(auth)); }, key, Boolean(replacement));
      if (!task) return json(res, 500, { error: "couldn't create that task" });
      if (asked.value) store.patchTask(bot.id, task.threadId, { strictModel: asked.value });
      if (body.quiet === true) store.patchTask(bot.id, task.threadId, { quiet: true });
      madeThread(bot.id, task.threadId);
      if (body.prepare === true) return json(res, 201, { prepared: task.threadId });
      if (body.quiet !== true) deps.greetMaker?.(auth, bot.id, task.threadId);
      return json(res, 201, { ...(replacement ? { replacementApplied: true as const } : {}), bot: publicBot(store.bot(bot.id)!), task: wireTask(task, store.bot(bot.id)!.modelSelection) } satisfies TaskResponse);
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/tasks\/delete$/);
    if (m && method === "POST") {
      const parsed = bulkDeleteThreadIds(await readBody(req));
      if (!parsed.ok) return json(res, 400, { error: parsed.error });
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const allowed: string[] = [];
      const refused: BulkDeleteRefusal[] = [];
      for (const threadId of parsed.threadIds) {
        const refusal = deleteRefusal(auth, bot.id, threadId);
        if (refusal) refused.push({ threadId, reason: refusal.status === 409 ? "busy" : "not-found" });
        else if (parsed.scope === "closed" && outsideClosedScope(store.taskByThread(bot.id, threadId))) refused.push({ threadId, reason: "not-closed" });
        else allowed.push(threadId);
      }
      const result = deleteTasks(bot.id, allowed);
      if (!result) return json(res, 404, { error: "no such bot" });
      for (const threadId of result.missing) refused.push({ threadId, reason: "not-found" });
      return json(res, 200, { bot: publicBot(result.bot), deleted: result.deleted, refused });
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/tasks\/([\w-]+)$/);
    if (m && method === "POST") {
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      if (phoneSecretSubmissions.hasBot(bot.id)) {
        return json(res, 409, { error: "this bot is securely saving a credential — try again when it finishes" });
      }
      // Navigation only: execution owns its thread, never this selected id.
      const requestedMessages = url.searchParams.get("messages");
      const switchLimit = pageSize(requestedMessages);
      if (switchLimit === null) return json(res, 400, { error: "messages must be a non-negative whole number" });
      const switched = store.switchTask(bot.id, m[2]);
      if (!switched) return json(res, 404, { error: "no such task" });
      sawThread(m[2]);
      // "seen=0": the page showed it by itself at launch; what waits there for the person stays unseen until they open it.
      if (url.searchParams.get("seen") !== "0") { deps.threadRead?.(auth, m[2]); readThreadNotifications(m[2], broadcast, notificationListed(auth)); }
      const wiredSwitch = wireBot(switched);
      const switchedSettings = { ...wiredSwitch, tasks: wiredSwitch.tasks ?? [] };
      // "0": settings only; a positive page: that tail; omitted: the whole thread (search hits can be older than a page).
      const responseBot = requestedMessages === "0"
        ? switchedSettings
        : { ...switchedSettings, ...messagePage(switched.threadId, switchLimit) };
      return json(res, 200, { bot: responseBot });
    }
    if (m && method === "PATCH") {
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "body must be a JSON object" });
      const current = store.projectBotForTask(m[1], m[2]);
      if (!current) return json(res, 404, { error: "no such task" });
      const allowed = new Set(["title", "projectId", "modelSelection", "updateBotDefault", "resetApprovalToAsk", "approvalMode", "autoApprove", "requireAvailableModel", "pinnedMessageId", "acknowledgeLocalAuto", "archivedAt", "pinned", "snoozedUntil", "surface", "refreshPermissions", "link", "checkBeforeStopping", "strictModel"]);
      if (Object.keys(body).some((key) => !allowed.has(key))) return json(res, 400, { error: "unsupported thread setting" });
      const notYours = cloudThreadRefusal(auth, m[2]);
      if (notYours) return json(res, 403, { error: notYours });
      // On a Cloud home only the owner decides whether a bot may act without asking, even in someone else's conversation.
      if (CLOUD_HOME && !cloudOwnerSession(auth) &&
        (body.approvalMode !== undefined || body.autoApprove !== undefined || body.acknowledgeLocalAuto !== undefined || body.updateBotDefault === true || body.refreshPermissions === true)) {
        return json(res, 403, { error: "On this Cloud only its owner can change how a bot asks for approval, or its default model." });
      }
      const ownsBotModel = ownerOrAdmin(auth) && (!CLOUD_HOME || cloudOwnerSession(auth));
      if (body.updateBotDefault === true && !ownerOrAdmin(auth)) {
        return json(res, 403, userError("serverError.model.defaultAdmin"));
      }
      for (const key of ["requireAvailableModel", "acknowledgeLocalAuto", "updateBotDefault", "resetApprovalToAsk"] as const) {
        if (body[key] !== undefined && typeof body[key] !== "boolean") return json(res, 400, { error: `${key} must be a boolean` });
      }
      const bound = strictModelOf(store.taskByThread(m[1], m[2]));
      if (bound && body.modelSelection !== undefined && body.strictModel !== null) {
        return json(res, 409, { error: `This conversation is bound to ${bound.model} on ${bound.instanceId}. Clear the binding (strictModel: null) to change its model.` });
      }
      if (body.strictModel !== undefined && body.strictModel !== null) return json(res, 400, { error: "strictModel can only be cleared here; bind a conversation when it is created" });
      if (body.requireAvailableModel === true && body.modelSelection === undefined) return json(res, 400, { error: "requireAvailableModel requires modelSelection" });
      if (body.checkBeforeStopping !== undefined && (typeof body.checkBeforeStopping !== "string" || body.modelSelection === undefined)) {
        return json(res, 400, { error: "checkBeforeStopping requires a room thread id and modelSelection" });
      }
      if (body.updateBotDefault === true && body.modelSelection === undefined) return json(res, 400, { error: "updateBotDefault requires modelSelection" });
      if (body.resetApprovalToAsk === true && (body.modelSelection === undefined ||
        (body.approvalMode !== undefined && body.approvalMode !== "ask") || body.autoApprove === true)) {
        return json(res, 400, { error: "resetApprovalToAsk requires a model selection and cannot be combined with another approval mode" });
      }
      if (body.refreshPermissions !== undefined && body.refreshPermissions !== true) {
        return json(res, 400, { error: "refreshPermissions must be true" });
      }
      if (body.refreshPermissions === true) {
        const extra = Object.keys(body).filter((key) => key !== "refreshPermissions" && key !== "acknowledgeLocalAuto");
        if (extra.length) return json(res, 400, { error: "refreshPermissions cannot be combined with other thread settings" });
        const profile = store.bot(m[1]);
        if (!profile) return json(res, 404, { error: "no such bot" });
        if (profile.approvalGrant) return json(res, 409, { error: "the bot's approval mode is still being confirmed" });
        const nextMode = approvalModeFor({ ...profile, approvalGrant: undefined });
        // Custom never travels over the bot-reachable HTTP surface; only the desktop's private channel copies it.
        if (nextMode === "custom") {
          return json(res, 403, { error: "Refresh Custom access from the packaged desktop app" });
        }
        if (nextMode === "full" && HOSTED_WORKSPACE && approvalModeFor(current) !== "full") {
          return json(res, 403, { error: HOSTED_FULL_ACCESS_REFUSAL });
        }
        if (approvalModeFor(current) === "custom") {
          return json(res, 403, { error: "Leaving Custom approval requires the packaged desktop app" });
        }
        if (!supportsApprovalMode(current.modelSelection, nextMode)) {
          return json(res, 400, { error: "This provider does not support the selected approval level" });
        }
        if (nextMode === "auto" && current.computer === "local" && approvalModeFor(current) !== "auto" && body.acknowledgeLocalAuto !== true) {
          return json(res, 400, { error: "Auto mode on this computer requires confirming the warning first (acknowledgeLocalAuto)" });
        }
        const widensMode = approvalModeWidens(approvalModeFor(current), nextMode);
        const nextAllow = profile.alwaysAllow ?? [];
        const widensAllow = nextAllow.some((key) => !(current.alwaysAllow ?? []).includes(key));
        // Full has no OMB-side guard here; the narrower levels keep this one.
        if (nextMode !== "full" && (widensMode || widensAllow) && auth.kind === "loopback" && !DESKTOP_MANAGED && !req.headers.origin && store.bots.some((bot) => bot.busy)) {
          return json(res, 409, { error: "Change approval mode from the app or a paired device while bots are working." });
        }
        const task = store.refreshTaskPermissions(profile.id, m[2]);
        if (!task) return json(res, 404, { error: "no such task" });
        return json(res, 200, { task: wireTask(task, store.bot(profile.id)!.modelSelection), bot: publicBot(store.bot(profile.id)!) } satisfies TaskResponse);
      }
      const patch: Parameters<typeof store.patchTask>[2] = {};
      if (body.strictModel === null) patch.strictModel = undefined;
      if (body.projectId !== undefined) {
        if (body.projectId === null) patch.projectId = undefined;
        else if (typeof body.projectId === "string" && store.project(current.id, body.projectId)) {
          const mainId = deps.mainThreadId ? deps.mainThreadId(current.id) : mainThread(store.tasks(current.id), current.mainThreadChoice);
          if (m[2] === mainId) return json(res, 400, { error: "cannot move the main thread into a folder" });
          patch.projectId = body.projectId;
        }
        else return json(res, 400, { error: "projectId must belong to this bot, or null to ungroup the thread" });
      }
      if (body.title !== undefined) {
        if (typeof body.title !== "string") return json(res, 400, { error: "title must be a string" });
        patch.title = body.title;
      }
      if (body.archivedAt !== undefined) {
        if (body.archivedAt === null) patch.archivedAt = undefined;
        else if (typeof body.archivedAt === "number" && Number.isFinite(body.archivedAt) && body.archivedAt >= 0) patch.archivedAt = body.archivedAt;
        else return json(res, 400, { error: "archivedAt must be a timestamp, or null to unarchive" });
      }
      if (body.pinned !== undefined) {
        if (typeof body.pinned !== "boolean") return json(res, 400, { error: "pinned must be a boolean" });
        patch.pinned = body.pinned ? true : undefined;
      }
      if (body.snoozedUntil !== undefined) {
        if (body.snoozedUntil === null) patch.snoozedUntil = undefined;
        else if (typeof body.snoozedUntil === "number" && Number.isFinite(body.snoozedUntil) && body.snoozedUntil >= 0) patch.snoozedUntil = body.snoozedUntil;
        else return json(res, 400, { error: "snoozedUntil must be a timestamp, 0 to snooze until activity, or null to wake now" });
      }
      if (body.link !== undefined) {
        const link = body.link === null ? undefined : threadLinkUrl(body.link);
        if (link === null) return json(res, 400, { error: "link must be an http(s) address of at most 2048 characters, or null to remove it" });
        patch.link = link;
        patch.linkAuto = link ? undefined : false;
      }
      if (body.surface !== undefined) {
        if (threadBusy(current.id, current.threadId)) return json(res, 409, { error: "Stop this thread before changing its computer destination." });
        // Recorded as the person's, so a Works on change never sweeps it; null follows the bot's Works on again.
        if (body.surface === null) {
          patch.surface = undefined;
          patch.surfaceSource = undefined;
        } else if (parseSurface(body.surface)) {
          patch.surface = parseSurface(body.surface);
          patch.surfaceSource = "user";
        } else return json(res, 400, { error: "surface must be cloud, vm, local, browser, or null to follow the bot" });
      }
      if (body.pinnedMessageId !== undefined) {
        if (body.pinnedMessageId === null || body.pinnedMessageId === "") patch.pinnedMessageId = undefined;
        else if (typeof body.pinnedMessageId === "string" && readMessage(current.threadId, body.pinnedMessageId) !== null) patch.pinnedMessageId = body.pinnedMessageId;
        else return json(res, 400, { error: "pinnedMessageId must belong to this thread" });
      }
      if (body.modelSelection !== undefined) {
        if (current.approvalGrant) return json(res, 409, { error: "the bot's approval mode is still being confirmed" });
        const checked = checkedModelSelection(body.modelSelection, { selection: current.modelSelection, busy: threadBusy(current.id, current.threadId) }, body.requireAvailableModel === true);
        if (!checked.ok) return json(res, checked.status, refusalBody(checked));
        patch.modelSelection = checked.selection;
      }
      if (body.approvalMode !== undefined || body.autoApprove !== undefined) {
        if (body.autoApprove !== undefined && typeof body.autoApprove !== "boolean") return json(res, 400, { error: "autoApprove must be a boolean" });
        const mode: unknown = body.approvalMode ?? (body.autoApprove ? "auto" : "ask");
        if (!isApprovalMode(mode)) return json(res, 400, { error: "approvalMode must be ask, edits, auto, full, or custom" });
        // A thread PATCH cannot manufacture Custom: it needs the trusted desktop transition.
        if (mode === "custom") return json(res, 403, { error: "Custom access requires trusted desktop confirmation" });
        if (mode === "full" && HOSTED_WORKSPACE && approvalModeFor(current) !== "full") return json(res, 403, { error: HOSTED_FULL_ACCESS_REFUSAL });
        if (approvalModeFor(current) === "custom") return json(res, 403, { error: "Leaving Custom approval requires confirmation in the packaged desktop app" });
        if (!supportsApprovalMode(patch.modelSelection ?? current.modelSelection, mode)) {
          return json(res, 400, { error: "This provider does not support the selected approval level" });
        }
        if (current.approvalGrant) return json(res, 409, { error: "the bot's approval mode is still being confirmed" });
        if (mode === "auto" && approvalModeFor(current) !== "auto" && auth.kind === "loopback" && !DESKTOP_MANAGED && !req.headers.origin && store.bots.some((bot) => bot.busy)) {
          return json(res, 409, { error: "Change approval mode from the app or a paired device while bots are working." });
        }
        if (mode === "auto" && current.computer === "local" && approvalModeFor(current) !== "auto" && body.acknowledgeLocalAuto !== true) {
          return json(res, 400, { error: "Auto mode on this computer requires confirming the warning first (acknowledgeLocalAuto)" });
        }
        patch.approvalMode = mode;
        patch.autoApprove = mode === "auto";
      }
      if (patch.modelSelection) {
        const checked = checkedTaskModelSwitch({ ...current,
          ...(patch.approvalMode ? { approvalMode: patch.approvalMode, autoApprove: patch.autoApprove } : {}),
        }, patch.modelSelection, body.updateBotDefault === true, body.resetApprovalToAsk === true, body.requireAvailableModel === true, false, body.checkBeforeStopping);
        if (!checked.ok) return json(res, checked.status, refusalBody(checked));
      }
      // Would this save be taken once the bot's turn in that room thread is stopped? Nothing is saved.
      if (body.checkBeforeStopping !== undefined) return json(res, 200, { ok: true });
      const markRead = patch.archivedAt !== undefined && store.taskByThread(m[1], m[2])?.archivedAt === undefined
        ? deps.prepareArchiveRead?.(auth, m[2]) : undefined;
      if (markRead) patch.archiveReadId = markRead.archiveReadId;
      const task = patch.modelSelection
        ? store.switchTaskModel(m[1], m[2], patch.modelSelection, body.updateBotDefault === true, body.resetApprovalToAsk === true,
          { ...patch, ...hostedModels?.resetTask(current.modelSelection, patch.modelSelection) }, ownsBotModel)!
        : store.patchTask(m[1], m[2], patch)!;
      if (task) markRead?.();
      if (patch.modelSelection) deps.modelSwitched?.(m[1], m[2], current.modelSelection, patch.modelSelection, body.updateBotDefault === true);
      return json(res, 200, { task: wireTask(task, store.bot(m[1])!.modelSelection), bot: publicBot(store.bot(m[1])!) } satisfies TaskResponse);
    }
    if (m && method === "DELETE") {
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such task" });
      const refusal = deleteRefusal(auth, bot.id, m[2]);
      if (refusal) return json(res, refusal.status, { error: refusal.error });
      const updated = deleteTasks(bot.id, [m[2]]);
      if (!updated?.deleted.length) return json(res, 404, { error: "no such task" });
      return json(res, 200, { bot: publicBot(updated.bot) });
    }
    // A rename that lands while the one-shot runs wins; the late title is dropped.
    m = path.match(/^\/api\/bots\/([\w-]+)\/tasks\/([\w-]+)\/title$/);
    if (m && method === "POST") {
      const current = store.projectBotForTask(m[1], m[2]);
      if (!current) return json(res, 404, { error: "no such task" });
      const notYours = cloudThreadRefusal(auth, m[2]);
      if (notYours) return json(res, 403, { error: notYours });
      const messages = store.messagesTail(m[2], 200).messages;
      const gate = threadTitleGate(current, messages.some((message) => message.via === "call"));
      if (!gate.ok) return json(res, 409, { error: gate.refusal });
      if (titleRegenerations.has(m[2]) || automaticTitles.generating(m[2])) return json(res, 409, { error: "a new title is already being generated for this thread" });
      const excerpt = titleConversationExcerpt(messages);
      if (!excerpt) return json(res, 409, { error: "this thread has no messages to take a title from yet" });
      const started = store.taskByThread(m[1], m[2])!, startedFrom = started.title;
      const titleChange = store.taskTitleChanges.get(started);
      automaticTitles.drop(m[2]);
      titleRegenerations.add(m[2]);
      try {
        const title = await generateThreadTitle(gate.instance, excerpt, "conversation");
        if (!title) return json(res, 502, { error: "couldn't generate a title — try again, or rename the thread" });
        let task = store.taskByThread(m[1], m[2]);
        if (task === started && store.taskTitleChanges.get(task) === titleChange) {
          task = store.retitleTask(m[1], m[2], startedFrom, title, true) ?? task;
        }
        if (!task) return json(res, 404, { error: "no such task" });
        return json(res, 200, { task: wireTask(task, store.bot(m[1])!.modelSelection) });
      } finally {
        titleRegenerations.delete(m[2]);
      }
    }
    return PASS;
  }, { deleteTasks });
}
