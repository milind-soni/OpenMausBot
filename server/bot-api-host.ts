// The Bot API's two sides. Outside: `POST /hooks/api/bots/<id>/messages` on the webhook receiver, a bearer key, a
// message in, the bot's reply out; the turn it starts is outside work (the "api" trigger), so it never acts for the
// person, is told the message came from outside, and anything that needs an approval waits for the person in the thread.
// Inside: the app's routes to switch it on, mint a key and switch it off, open only to whoever may edit the bot.
// Security: the owner may mark a key as acting for them (`acts-as-owner`, off by default, owner only, never on a team's
// Cloud or a hosted workspace without the operator's policy). A thread such a key opens runs at the bot's own level with
// its saved allowances, as the owner's work, and is not outside; the never-list, the safety floor and the level's own
// holds still apply. That holds only while the key still acts as the owner and the server still allows it: otherwise the
// thread is fenced like any other API thread, and the key can't go on in it.
import { z } from "zod";
import { DATA_DIR } from "./config.ts";
import { answered, runFailure, type FailureCode } from "./platform/failure.ts";
import { createPlatformHost, type PlatformDeps } from "./platform/host.ts";
import { registerTenantSources } from "./license-tenants.ts";
import { PlatformError, refuse } from "./platform/actions.ts";
import { platformAdminReachable } from "./platform/app-admin.ts";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

import { redactSecretsInText } from "../shared/redact.ts";
import { BOT_API_UPGRADE, botApiEndpoint, type BotApiAttachment, type BotApiReply } from "../shared/bot-api.ts";
import { audienceOf } from "./department-access.ts";
import { sameAudience } from "./bot-visibility.ts";
import type { AdminActionRow } from "./admin-activity.ts";
import { BOT_API_MAX_MESSAGE_CHARS, BOT_API_MAX_PENDING, BotApiManager, botApiOwnerPrompt, botApiPrompt, withoutAttachmentTags, type BotApiAttempt, type BotApiStatus } from "./bot-api.ts";
import { personKey } from "./person-key.ts";
import type { RequestAuth } from "./request-auth.ts";
import { PASS, type RouteHandler } from "./routes/table.ts";
import { parseJson, schemaIssue } from "./schema.ts";
import type { Message, Store } from "./store.ts";
import { bearerSecret, header, json, readRawBody, type IngressDoor } from "./webhook-ingress.ts";
import { ATTACHMENTS_DIR, deleteAttachment, saveImageUpload } from "./attachments.ts";
import { sniffRaster } from "./generated-image.ts";
import { MESSAGE_FILE_DOWNLOAD_MAX_BYTES, mimeFor, openMessageFile } from "./message-file.ts";
import { retryPreservesLiveSession } from "./retry-live-session.ts";

/** How long a call waits by default before answering "working" with its thread id. Under the 60 s that Fly's proxy is reported
 * (community.fly.io, staff replies, 2022-2024) to allow a connection with no bytes: a dropped answer would lose the thread id. */
export const BOT_API_DEFAULT_WAIT_MS = 50_000;
const BOT_API_MAX_WAIT_MS = 5 * 60_000;
const POLL_MS = 250;
const BOT_API_IMAGE_LIMIT = 5 * 1024 * 1024;
const PUBLIC_PATH = /^\/hooks\/api\/bots\/([\w-]{1,128})\/messages$/;
const APP_PATH = /^\/api\/bots\/([\w-]{1,128})\/bot-api(?:\/(new-key|acts-as-owner|platform))?$/;

const INSTALLATION_CHANGE = z.strictObject({ action: z.enum(["enable", "rotate", "disable", "recover", "pause", "resume"]),
  tenant: z.string().regex(/^[A-Za-z0-9_-]{1,96}$/).optional() });

/** A misspelled `thread` would be dropped like any unknown field and silently open a new conversation. */
const misspelledThread = z.never({ error: 'is not a field: send "thread" to go on in a conversation' }).optional();
const callSchema = z.object({
  // First, so the 400 names the field even when another one is invalid too.
  thread_id: misspelledThread,
  threadId: misspelledThread,
  message: z.string().min(1).max(BOT_API_MAX_MESSAGE_CHARS),
  image: z.object({
    mime: z.enum(["image/jpeg", "image/png"]),
    base64: z.string().max(Math.ceil(BOT_API_IMAGE_LIMIT / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  }).strict().optional(),
  thread: z.string().regex(/^[\w-]{1,128}$/).optional(),
  /** Seconds to wait for the reply, for a caller that knows nothing in its path drops a quiet connection. */
  wait: z.number().min(0).max(BOT_API_MAX_WAIT_MS / 1000).optional(),
});
const handoffSchema = z.object({ handoff: callSchema }).strict().transform(value => value.handoff);
const switchSchema = z.object({ enabled: z.boolean() });

type TurnOutcome = { cap?: { note: string }; stalled?: boolean; ok: boolean; text: string; cards?: unknown };

export interface BotApiTurnOptions {
  threadId: string;
  automationSource: "api";
  unattended: true;
  userMessage: Message;
  onGoalRoot?: (id: string) => void;
  onSettled: (outcome: TurnOutcome) => void;
  onDispatchError: (message: string) => void;
}

export interface BotApiHostDeps {
  store: Pick<Store, "bot" | "botByThread" | "taskByThread" | "createTask" | "patchTask" | "appendMessage" | "messagesFor" | "onChange" | "branchMessage" | "activeLeaf" | "setActiveLeaf" | "activePath">;
  startTurn(botId: string, text: string, opts: BotApiTurnOptions): Promise<unknown>;
  threadBusy(botId: string, threadId: string): boolean;
  awaitingTeammates?(threadId: string): boolean;
  rootStatus?(id: string): string | undefined;
  /** Whether a new turn would start now, before anything is written. */
  canStart(botId: string, threadId: string): boolean;
  /** Whether a reached cap refuses this bot's turns now, as `startTurn` would. Absent: never. */
  capped?(botId: string): boolean;
  /** How many conversations this bot works on at once. */
  places(botId: string): number;
  /** For how long the bot's longest waiting run that could start now has waited; 0 when there is none. */
  runWaited?(botId: string): number;
  /** Has the scheduler look at once whether one of the runs that wait for a bot may start. */
  lookAtRuns?(): void;
  /** Something that passes by itself refuses this bot's turns now: a restart, or a change of its AI, approvals or
   * computer. While its AI changes, `canConfine` is false too. */
  settling?(botId: string, threadId?: string): boolean;
  /** This bot's AI can run a turn with no shell and no tools; one that can't doesn't take a call. */
  canConfine(botId: string): boolean;
  /** A thread the API opened whose turn never started. */
  discard?(botId: string, threadId: string): void;
  /** False on a plan that doesn't include the Bot API; asked on every call, so an upgrade counts at once. Absent: included. */
  included?(): boolean;
  /** A thread the API just opened: whose it is on a Cloud. */
  opened?(threadId: string): void;
  /** The webhook receiver's public base, as the app advertises it for webhooks. */
  hooksBaseUrl(): string;
  /** Why this person may not change the bot's API; null when they may. */
  manageRefusal(auth: RequestAuth, botId: string): string | null;
  /** The same claim a webhook delivery makes on arrival (wakes, moves, maintenance). */
  claimRequest?(): () => void;
  /** Settings → Activity on a Team Cloud. */
  record?(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
  /** Whether a key may act as the owner here. Absent: never. */
  actsAsOwner?: {
    /** This server allows it now: one person's own, or a hosted workspace under the operator's policy. Asked on every call. */
    available(): boolean;
    /** Why this person may not mark a key; null for the owner. */
    refusal(auth: RequestAuth): string | null;
  };
  manager?: BotApiManager;
  platformHome?: string;
  /** The one origin the platform admin route may arrive on through a proxy, a socket or the network
   * (`OMB_PLATFORM_ADMIN_ORIGIN`). Unset: only this machine, directly. */
  platformAdminOrigin?: string;
  stopPlatformTurn?(botId: string, threadId: string): Promise<void>;
  waitMs?: number;
}

/** `detail` is kept with the call for the person; the caller only ever gets `message`, so no engine error, path or
 * internal wording leaves through the door. */
function fail(status: number, message: string, detail?: string, code?: FailureCode): never {
  throw Object.assign(new Error(message), { status, detail, forCaller: true, code });
}

/** Words written for a caller, or the fixed ones: an unexpected error's own text could name anything. */
function callerWords(error: unknown): string {
  return z.object({ forCaller: z.literal(true), message: z.string() }).safeParse(error).data?.message ?? COULD_NOT_ANSWER;
}

const REQUEST_HISTORY_LIMIT = 64;
const COULD_NOT_ANSWER = "The bot could not answer. Open this thread in the app to see why.";
class StalledOwnerTurn extends Error {
  readonly status = 502;
  readonly thread: string;
  constructor(thread: string, detail: string) {
    super(detail);
    this.thread = thread;
  }
}
const BUSY = "The bot is busy. Try again soon.";
const CAPPED = "This bot has reached a usage cap its owner set, so it takes no new calls for now.";
const CANNOT_CONFINE = "This bot's AI can't take Bot API calls. Choose another AI for this bot.";
const NO_LONGER_OWNER = "This thread was opened with a key that acted as the bot's owner, and the key no longer does. Start a new thread.";
const ACTS_AS_OWNER_NEVER = "A key can't act as the owner here.";

function detailOf(error: unknown): string {
  const parsed = z.object({ detail: z.string() }).safeParse(error);
  return redactSecretsInText(parsed.success ? parsed.data.detail : error instanceof Error ? error.message : String(error));
}

const minter = (auth: RequestAuth) => (auth.kind === "session" ? personKey(auth.session) : undefined);

function statusOf(error: unknown): number {
  const parsed = z.object({ status: z.number().int() }).safeParse(error);
  return parsed.success ? parsed.data.status : 500;
}

/** A card the bot put to the person and nobody has answered: the call stops there. */
function pendingCard(lines: readonly Message[]): boolean {
  return lines.some((line) => line.card?.requestId !== undefined && !line.card.answered && !line.card.dismissed);
}

function replyText(lines: readonly Message[]): string {
  return redactSecretsInText(lines.filter((line) => line.role === "bot" && line.kind === "text" && typeof line.text === "string" && line.text.trim())
    .map((line) => line.text!.trim()).join("\n\n"));
}

function replyAttachments(lines: readonly Message[]): BotApiAttachment[] {
  return lines.flatMap(line => line.role !== "bot" ? [] : (line.attachments ?? []).flatMap((a, index) =>
    (a.kind === "image" && !a.fromTool) || a.kind === "file"
      ? [{ message: line.id, index, kind: a.kind, mime: a.mime, ...(a.name ? { name: a.name } : {}) }]
      : [])).slice(0, 8);
}

/** The image a caller sent with a line, read from the line's own attachment record and only from the uploads folder:
 * the words around it are the caller's, so a tag typed there is never taken for one. */
function callerImage(line: Message): { kind: "image"; path: string; mime: string } | null {
  if (line.via !== "api" || line.role !== "user") return null;
  const image = line.attachments?.find((attachment) => attachment.kind === "image");
  return image && resolve(dirname(image.path)) === resolve(ATTACHMENTS_DIR) ? { kind: "image", path: image.path, mime: image.mime } : null;
}

/** The engine's image tag for an upload; also shown under the caller's words in the app. */
const imageTag = (path: string) => `\n\n<attached-image path="${path.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}" />`;

function finishedReply(lines: readonly Message[], thread: string): Extract<BotApiReply, { reply: string }> {
  const attachments = replyAttachments(lines);
  return { reply: replyText(lines), thread, ...(attachments.length ? { attachments } : {}) };
}

function replyFingerprint(thread: string, root: string, source: Message, lines: Message[]) {
  const reply = finishedReply(lines, thread);
  const paths = reply.attachments?.map(({ message, index }) => lines.find(line => line.id === message)?.attachments?.[index]?.path);
  return createHash("sha256").update(JSON.stringify([root, source.id, source.kind, source.text, source.attachments, reply, paths])).digest("hex");
}

function replySegment(lines: readonly Message[], afterId: string): Message[] {
  const start = lines.findIndex(line => line.id === afterId);
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const next = rest.findIndex((line) => line.role === "user");
  return next === -1 ? rest : rest.slice(0, next);
}

export function createBotApiHost(deps: BotApiHostDeps) {
  const manager = deps.manager ?? new BotApiManager();
  const waitMs = deps.waitMs ?? BOT_API_DEFAULT_WAIT_MS;
  /** Turns the API started that have not settled, per bot: the pending cap counts these. */
  const running = new Map<string, Set<string>>();

  const included = () => deps.included?.() !== false;
  /** The key acts as the owner, and this server allows that now. */
  const asOwner = (botId: string) => manager.actsAsOwner(botId) && deps.actsAsOwner?.available() === true;
  const pendingFor = (botId: string) => {
    const set = running.get(botId);
    for (const threadId of set ?? []) if (!deps.threadBusy(botId, threadId)) set!.delete(threadId);
    return set?.size ?? 0;
  };
  const markRunning = (botId: string, threadId: string, on: boolean) => {
    const set = running.get(botId) ?? new Set<string>();
    if (on) set.add(threadId); else set.delete(threadId);
    if (set.size) running.set(botId, set); else running.delete(botId);
  };

  const interrupted = new WeakMap<object, string>();
  function currentRoot(task: ReturnType<typeof deps.store.taskByThread>) {
    const root = task?.botApiRoot;
    return task && root && interrupted.get(task) === root.id ? { ...root, failed: true as const } : root;
  }

  function outcome(root: { id: string; failed?: true }) {
    if (root.failed) return "failed";
    const status = deps.rootStatus?.(root.id);
    if (status === "completed") return "completed";
    if (!status || status === "failed" || status === "cancelled") return "failed";
    return "working";
  }

  function rememberReply(botId: string, threadId: string) {
    const task = deps.store.taskByThread(botId, threadId);
    const root = currentRoot(task);
    if (!task?.botApi || task.botApiPlatform || !root || root.verifiedReply || outcome(root) !== "completed") return;
    const messages = deps.store.messagesFor(threadId);
    const source = messages.find(line => line.id === root.messageId && line.role === "user" && line.via === "api");
    if (!source) return;
    const lines = replySegment(messages, source.id);
    if (pendingCard(lines) || (!replyText(lines) && !replyAttachments(lines).length)) return;
    const verifiedReply = replyFingerprint(threadId, root.id, source, lines);
    try {
      deps.store.patchTask(botId, threadId, { botApiRoot: { ...root, verifiedReply } });
    } catch {
      console.warn("Bot API could not save the verified reply reference");
    }
  }

  function working(botId: string, threadId: string) {
    if (deps.threadBusy(botId, threadId)) return true;
    const task = deps.store.taskByThread(botId, threadId);
    if (task?.botApiAsOwner && deps.awaitingTeammates?.(threadId)) return true;
    const root = currentRoot(task);
    return !!root && outcome(root) === "working";
  }

  function recordRoot(botId: string, threadId: string, messageId: string) {
    return (id: string) => {
      const last = currentRoot(deps.store.taskByThread(botId, threadId));
      const previous = last ? [{ id: last.id, messageId: last.messageId, failed: last.failed, verifiedReply: last.verifiedReply }, ...(last.previous ?? [])]
        .filter(entry => entry.messageId !== messageId).slice(0, REQUEST_HISTORY_LIMIT - 1) : [];
      deps.store.patchTask(botId, threadId, { botApiRoot: { id, messageId, previous } });
    };
  }

  function finishCall(botId: string, threadId: string, messageId: string, owned: boolean, result: TurnOutcome) {
    markRunning(botId, threadId, false);
    if (result.ok && !result.cap && !result.stalled) rememberReply(botId, threadId);
    // Caps and outside stalls leave the coordinator root open for its own cleanup.
    if (!result.cap && !(result.stalled && !owned)) return;
    const task = deps.store.taskByThread(botId, threadId);
    const root = task?.botApiRoot;
    if (!task || root?.messageId !== messageId) return;
    try {
      deps.store.patchTask(botId, threadId, { botApiRoot: { ...root, failed: true } });
    } catch {
      interrupted.set(task, root.id);
      console.warn("Bot API could not record an interrupted request");
    }
  }

  /** Whether the message would have to wait for a place. At a reached cap one would not help: the start itself is refused, and
   * says why. */
  const full = (botId: string, threadId?: string) => !deps.canStart(botId, threadId ?? "") && !deps.capped?.(botId);

  async function runCall(botId: string, call: z.output<typeof callSchema>, turnStarted: (messageId: string) => void, keyAsOwner: boolean, bind?: (thread: string, messageId: string) => void): Promise<{ status: number; body: BotApiReply }> {
    const store = deps.store;
    let threadId = call.thread;
    // A thread keeps what it was opened as: a fenced one stays fenced whatever the key does now.
    let owned = keyAsOwner;
    if (threadId !== undefined) {
      const task = store.taskByThread(botId, threadId);
      // Only a thread this API opened: the caller never writes into the person's own conversations.
      if (!task || task.botApi !== true || (!!task.botApiPlatform !== !!bind)) fail(404, "no such thread");
      owned = task.botApiAsOwner === true;
      if (owned && !keyAsOwner) fail(403, NO_LONGER_OWNER);
      if (working(botId, threadId)) return { status: 409, body: { thread: threadId, status: "working" } };
    }
    if (full(botId, threadId)) fail(409, BUSY, "The bot already had as many conversations going as it may");
    const message = withoutAttachmentTags(call.message);
    let imageLine = "";
    let imagePath: string | undefined;
    let recordedImagePath: string | undefined;
    let opened = false;
    let userMessage: Message;
    try {
      if (call.image) {
        const bytes = Buffer.from(call.image.base64, "base64");
        if (!bytes.length || bytes.length > BOT_API_IMAGE_LIMIT || sniffRaster(bytes) !== call.image.mime) {
          fail(400, "Invalid image");
        }
        const stored = await saveImageUpload(bytes, call.image.mime);
        imagePath = stored.path;
        imageLine = imageTag(stored.path);
        if (threadId !== undefined && working(botId, threadId)) return { status: 409, body: { thread: threadId, status: "working" } };
        if (full(botId, threadId)) fail(409, BUSY, "The bot already had as many conversations going as it may");
        if (pendingFor(botId) >= BOT_API_MAX_PENDING) fail(409, BUSY, `The bot is busy: ${BOT_API_MAX_PENDING} calls are still being answered`);
      }
      if (threadId === undefined) {
        // Asks from the start, with none of the bot's saved allowances: nothing may answer an approval for an outside caller.
        // A key acting as the owner opens it at the bot's own level with its saved allowances instead, as the owner's work.
        const task = store.createTask(botId, message.slice(0, 80), false, undefined, undefined, owned ? undefined : "ask", undefined, undefined, (created) => deps.opened?.(created.threadId));
        if (!task) fail(404, "no such bot");
        threadId = task.threadId;
        opened = true;
        store.patchTask(botId, threadId, owned ? { botApi: true, botApiAsOwner: true } : { botApi: true, outside: true, ...(bind ? { botApiPlatform: true } : {}) });
      }
      userMessage = store.appendMessage(threadId, { role: "user", kind: "text", text: message + imageLine, via: "api", ...(imagePath && call.image ? { attachments: [{ kind: "image" as const, path: imagePath, mime: call.image.mime }] } : {}), ...(owned ? { apiAsOwner: true as const } : {}) });
      recordedImagePath = imagePath;
      imagePath = undefined;
    } finally {
      if (imagePath) deleteAttachment(imagePath);
    }
    const receivedAt = Date.now();
    const after = () => replySegment(store.messagesFor(threadId!), userMessage.id);
    let settled: TurnOutcome | undefined;
    let dispatchError: string | undefined;
    markRunning(botId, threadId, true);
    try {
      bind?.(threadId, userMessage.id);
      await deps.startTurn(botId, (owned ? botApiOwnerPrompt(message) : botApiPrompt(message, receivedAt)) + imageLine, {
        threadId, automationSource: "api", unattended: true, userMessage,
        onGoalRoot: recordRoot(botId, threadId, userMessage.id),
        onSettled: (outcome) => {
          settled = outcome;
          finishCall(botId, threadId!, userMessage.id, owned, outcome);
          if (!bind) return;
          platform.turnEnded(botId, Date.now() - receivedAt);
          void platform.messageEnded(botId, userMessage.id);
        },
        onDispatchError: (message) => { dispatchError = message; markRunning(botId, threadId!, false); if (bind) void platform.messageEnded(botId, userMessage.id); },
      });
    } catch (error) {
      markRunning(botId, threadId, false);
      if (opened && deps.discard) { deps.discard(botId, threadId); if (recordedImagePath) deleteAttachment(recordedImagePath); }
      const capped = z.object({ code: z.literal("spend_cap"), message: z.string(), resetsAt: z.number().optional(), customer: z.literal(true).optional() }).safeParse(error);
      if (capped.success) throw Object.assign(new Error(capped.data.resetsAt === undefined ? CAPPED : `${CAPPED} Try again after ${new Date(capped.data.resetsAt).toISOString()}.`), { status: 429, forCaller: true, detail: capped.data.message, retryAt: capped.data.resetsAt, code: capped.data.customer ? "usage_limit" : capped.data.code });
      const busy = z.object({ code: z.enum(["thread_busy", "thread_limit"]) }).safeParse(error).success;
      fail(busy ? 409 : 502, busy ? BUSY : COULD_NOT_ANSWER, error instanceof Error ? error.message : String(error), busy ? "busy" : undefined);
    }
    turnStarted(userMessage.id);
    const deadline = Date.now() + (call.wait === undefined ? waitMs : call.wait * 1000);
    for (;;) {
      if (dispatchError !== undefined) fail(502, COULD_NOT_ANSWER, dispatchError);
      if (settled) break;
      if (pendingCard(after())) return { status: 202, body: { thread: threadId, status: "needs_approval" } };
      if (Date.now() >= deadline) return { status: 202, body: { thread: threadId, status: "working" } };
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    if (pendingCard(after())) return { status: 202, body: { thread: threadId, status: "needs_approval" } };
    if (!settled.ok && settled.stalled && owned && asOwner(botId)) throw new StalledOwnerTurn(threadId, settled.text);
    if (settled.cap || !settled.ok) fail(502, COULD_NOT_ANSWER, settled.text);
    return { status: 200, body: finishedReply(after(), threadId) };
  }

  /** Retry, pressed in the app, on a line a caller sent: the same words go again as the caller's, framed, fenced and counted
   * as the call was, so the thread stays the API's and a status read reports the retried turn. Null for any other line,
   * which the app retries as an ordinary edit. */
  async function retry(botId: string, threadId: string, source: Message, sendId?: string): Promise<Message | null> {
    const store = deps.store;
    const task = store.taskByThread(botId, threadId);
    if (source.via !== "api" || source.role !== "user" || typeof source.text !== "string" || task?.botApi !== true) return null;
    if (working(botId, threadId)) fail(409, BUSY);
    // Never upgraded: a thread opened as the owner's work runs as theirs only while the key still acts as the owner.
    const owned = task.botApiAsOwner === true && asOwner(botId);
    const message = source.text.trim();
    // Security: the image comes from the line's attachment record, never from its text, which holds the caller's words.
    const image = callerImage(source), imageLine = image ? imageTag(image.path) : "";
    const shown = imageLine.trim(), words = shown && message.endsWith(shown) ? message.slice(0, -shown.length).trimEnd() : message;
    const leafBefore = store.activeLeaf(threadId), rewoundBefore = task.rewound;
    const preserveSession = retryPreservesLiveSession(store.activePath(threadId), source.id);
    const userMessage = store.branchMessage(threadId, source.id, message, sendId, undefined, undefined, { via: "api", ...(image ? { attachments: [image] } : {}), ...(owned ? { apiAsOwner: true as const } : {}) });
    if (!userMessage) return null;
    if (!preserveSession) store.patchTask(botId, threadId, { rewound: true });
    markRunning(botId, threadId, true);
    try {
      await deps.startTurn(botId, (owned ? botApiOwnerPrompt(words) : botApiPrompt(words, source.at)) + imageLine, {
        threadId, automationSource: "api", unattended: true, userMessage,
        onGoalRoot: recordRoot(botId, threadId, userMessage.id),
        onSettled: result => finishCall(botId, threadId, userMessage.id, owned, result),
        onDispatchError: () => markRunning(botId, threadId, false),
      });
    } catch (error) {
      // A turn that never started leaves the conversation on the branch the person was reading. The line stays, as a
      // refused call's does, so a status read answers it with no reply.
      markRunning(botId, threadId, false);
      if (leafBefore) store.setActiveLeaf(threadId, leafBefore);
      store.patchTask(botId, threadId, { rewound: rewoundBefore });
      throw error;
    }
    return userMessage;
  }

  function inspectPlatform(botId: string, thread: string, messageId: string): ReturnType<PlatformDeps["inspect"]> {
    const task = deps.store.taskByThread(botId, thread);
    if (!task?.botApiPlatform || task.botApiAsOwner) return { status: "failed" };
    const lines = deps.store.messagesFor(thread);
    if (!lines.some(line => line.id === messageId && line.via === "api" && line.role === "user")) return { status: "failed" };
    const segment = replySegment(lines, messageId);
    if (pendingCard(segment)) return { status: "operator_required" };
    if (working(botId, thread) && lines.findLast(line => line.role === "user")?.id === messageId) return { status: "running" };
    const reply = replyText(segment) || undefined;
    const end = task.botApiRoot?.messageId === messageId ? deps.rootStatus?.(task.botApiRoot.id) : undefined;
    return answered(segment, end === "failed" || end === "cancelled") ? { status: "completed", reply } : { status: "failed", reply, failure: runFailure(segment) };
  }

  const platform = createPlatformHost({
    home: deps.platformHome ?? DATA_DIR, manager, claim: deps.claimRequest,
    sameAudience(a, b) {
      const left = deps.store.bot(a), right = deps.store.bot(b);
      return !!left && !!right && sameAudience(audienceOf(left), audienceOf(right));
    },
    available: botId => included() && !!deps.store.bot(botId) && (deps.canConfine(botId) || !!deps.settling?.(botId)),
    placeFree: (botId, thread) => !deps.settling?.(botId, thread) && !full(botId, thread) && !(thread && deps.threadBusy(botId, thread)),
    places: deps.places,
    runWaited: deps.runWaited,
    lookAtRuns: deps.lookAtRuns,
    async dispatch(botId, message, thread, bind) {
      try {
        const answer = await runCall(botId, { message, thread, wait: 0 }, () => {}, false, bind);
        if (answer.status === 409) fail(409, BUSY, undefined, "busy");
        manager.record(botId, { outcome: "accepted", statusCode: answer.status, threadId: answer.body.thread, reason: "Platform" });
      } catch (error) {
        manager.record(botId, { outcome: "rejected", statusCode: statusOf(error), reason: "Platform" });
        throw error;
      }
    },
    current(botId, thread, messageId) {
      const task = deps.store.taskByThread(botId, thread);
      return !!task?.botApiPlatform && !task.botApiAsOwner && !deps.threadBusy(botId, thread) &&
        deps.store.activePath(thread).findLast(line => line.role === "user")?.id === messageId &&
        deps.store.messagesFor(thread).findLast(line => line.role === "user")?.id === messageId;
    },
    inspect: inspectPlatform,
    async cancel(botId, thread, messageId) {
      if (!deps.stopPlatformTurn || deps.store.messagesFor(thread).findLast(line => line.role === "user")?.id !== messageId) {
        refuse(409, "not_cancellable");
      }
      await deps.stopPlatformTurn(botId, thread);
    },
  });
  function conversationChanged(botId: string | undefined, threadId: string) {
    if (botId && deps.store.taskByThread(botId, threadId)?.botApiPlatform) platform.conversationChanged(botId, threadId);
  }
  deps.store.onChange(change => {
    if (change.type === "bot.deleted") {
      try { manager.removeForBot(change.botId); } finally { platform.forget(change.botId); }
    } else if (change.type === "bot") {
      for (const threadId of change.threadId ? [change.threadId] : change.threadIds ?? []) conversationChanged(change.botId, threadId);
    } else if ((change.type === "message" || change.type === "message.patch") && change.message.card) {
      conversationChanged(deps.store.botByThread(change.threadId)?.id, change.threadId);
    }
  });

  registerTenantSources({ held: platform.tenants });

  const door: IngressDoor = async (req, res, url) => {
    if (url.pathname.startsWith("/hooks/platform/")) return platform.door(req, res, url);
    const match = PUBLIC_PATH.exec(url.pathname);
    if (!match) return false;
    const botId = match[1]!;
    if (req.method !== "POST" && req.method !== "GET") { json(res, 405, { error: "The Bot API takes POST and GET" }); return true; }
    let claim: (() => void) | undefined;
    try {
      claim = deps.claimRequest?.();
    } catch (error) {
      json(res, statusOf(error), { error: error instanceof Error ? error.message : "Try again soon" });
      return true;
    }
    // A call can wait minutes for its reply: the claim that holds off maintenance ends once the turn has started.
    const release = () => { claim?.(); claim = undefined; };
    try {
      if (manager.platform(botId)?.tenant) {
        json(res, 403, { error: "Use the tenant platform endpoint" });
        return true;
      }
      if (!manager.enabled(botId) || !deps.store.bot(botId)) {
        if (deps.store.bot(botId)) manager.recordRefused(botId, 403, "The Bot API is off for this bot");
        json(res, 403, { error: "The Bot API is off for this bot" });
        return true;
      }
      if (!manager.authorize(botId, bearerSecret(req))) {
        manager.recordRefused(botId, 401, "Invalid key");
        json(res, 401, { error: "Invalid key" });
        return true;
      }
      if (!included()) {
        manager.recordRefused(botId, 403, BOT_API_UPGRADE);
        json(res, 403, { error: BOT_API_UPGRADE });
        return true;
      }
      const keyAsOwner = asOwner(botId);
      // A key acting as the owner opens threads that run unconfined; a thread it continues that was opened fenced still
      // runs confined, and an AI that can't be is refused when its turn starts.
      if (!keyAsOwner && !deps.canConfine(botId)) {
        manager.recordRefused(botId, 403, CANNOT_CONFINE);
        json(res, 403, { error: CANNOT_CONFINE });
        return true;
      }
      if (req.method === "GET") {
        res.setHeader("x-bot-api-handoff", "request-v1");
        const threadId = url.searchParams.get("thread") ?? "";
        const task = /^[\w-]{1,128}$/.test(threadId) ? deps.store.taskByThread(botId, threadId) : undefined;
        if (!task || task.botApi !== true || task.botApiPlatform) { json(res, 404, { error: "no such thread" }); return true; }
        if (task.botApiAsOwner === true && !keyAsOwner) { json(res, 403, { error: NO_LONGER_OWNER }); return true; }
        const requested = url.searchParams.get("request_id");
        const messages = deps.store.messagesFor(threadId);
        const source = messages.findLast(line => line.role === "user" && line.via === "api" && (requested === null || line.id === requested));
        const latest = currentRoot(task);
        const root = latest?.messageId === source?.id ? latest : latest?.previous?.find(entry => entry.messageId === source?.id);
        if (requested !== null && (!source || !root || url.searchParams.getAll("request_id").length !== 1)) {
          json(res, 404, { error: "no such request" }); return true;
        }
        if (requested !== null) res.setHeader("x-bot-api-request", requested);
        const lines = source ? replySegment(messages, source.id) : [];
        const current = root && outcome(root);
        const verified = root?.verifiedReply && source && !root.failed && !deps.rootStatus?.(root.id)
          && root.verifiedReply === replyFingerprint(threadId, root.id, source, lines);
        const status = verified ? "completed" : current;
        const approval = pendingCard(lines);
        const busy = status === "working" || ((requested === null || root === latest) && working(botId, threadId));
        if (url.searchParams.has("message_id") || url.searchParams.has("attachment_index")) {
          const message = url.searchParams.get("message_id");
          const rawIndex = url.searchParams.get("attachment_index");
          const index = rawIndex !== null && /^\d{1,3}$/.test(rawIndex) ? Number(rawIndex) : -1;
          const grant = replyAttachments(lines).find(a => a.message === message && a.index === index);
          const attachment = lines.find(line => line.id === message)?.attachments?.[index];
          if (!grant || !attachment || busy || approval || status !== "completed") {
            json(res, 404, { error: "no such reply attachment" }); return true;
          }
          try {
            const file = await openMessageFile(pathToFileURL(attachment.path).href, [ATTACHMENTS_DIR], MESSAGE_FILE_DOWNLOAD_MAX_BYTES);
            try {
              const typed = mimeFor(attachment.path);
              const contentType = typed.startsWith(`${attachment.mime};`) ? typed : attachment.mime;
              res.writeHead(200, { "content-type": contentType, "content-length": file.bytes, "cache-control": "no-store", "x-content-type-options": "nosniff" });
              await pipeline(file.handle.createReadStream({ autoClose: false }), res);
            } finally { await file.handle.close(); }
          } catch {
            if (!res.headersSent) json(res, 404, { error: "no such reply attachment" });
            else res.destroy();
          }
          return true;
        }
        if (approval || busy) json(res, 202, { thread: threadId, status: approval ? "needs_approval" : "working" });
        else if (status !== "completed") json(res, 502, { error: COULD_NOT_ANSWER });
        else json(res, 200, finishedReply(lines, threadId));
        return true;
      }
      let call: z.output<typeof callSchema>;
      try {
        const raw = await readRawBody(req, Math.ceil(BOT_API_IMAGE_LIMIT / 3) * 4 + 128 * 1024);
        const contentType = header(req, "content-type")?.toLowerCase() ?? "";
        if (!contentType.includes("json")) fail(415, "Send JSON: Content-Type: application/json");
        const schema = url.searchParams.get("handoff") === "request-v1" ? handoffSchema : callSchema;
        const parsed = schema.safeParse(parseJson(raw));
        if (!parsed.success) fail(400, schemaIssue(parsed.error, "Send {\"message\": \"…\"}"));
        call = parsed.data;
      } catch (error) {
        const status = statusOf(error) === 500 ? 400 : statusOf(error);
        const message = statusOf(error) === 500 ? "The body isn't valid JSON" : callerWords(error) === COULD_NOT_ANSWER && error instanceof Error ? error.message : callerWords(error);
        manager.record(botId, { outcome: "rejected", statusCode: status, reason: message });
        json(res, status, { error: message });
        return true;
      }
      if (!manager.admit(botId)) {
        manager.record(botId, { outcome: "rejected", statusCode: 429, reason: "Rate limit exceeded", preview: call.message });
        json(res, 429, { error: "Too many calls: this key takes 10 a minute" });
        return true;
      }
      if (pendingFor(botId) >= BOT_API_MAX_PENDING) {
        manager.record(botId, { outcome: "rejected", statusCode: 409, reason: "The bot is busy", preview: call.message });
        json(res, 409, { error: `The bot is busy: ${BOT_API_MAX_PENDING} calls are still being answered` });
        return true;
      }
      let requestId: string | undefined;
      try {
        const answer = await runCall(botId, call, messageId => {
          release();
          requestId = messageId;
        }, keyAsOwner);
        if (!manager.authorize(botId, bearerSecret(req))) fail(401, "Invalid key");
        if (keyAsOwner && !asOwner(botId)) fail(403, NO_LONGER_OWNER);
        if (requestId) res.setHeader("x-bot-api-request", requestId);
        manager.record(botId, { outcome: "accepted", statusCode: answer.status, threadId: answer.body.thread, preview: call.message,
          ...(deps.store.taskByThread(botId, answer.body.thread)?.botApiAsOwner ? { asOwner: true as const } : {}),
          reason: "reply" in answer.body ? "Replied" : answer.body.status === "needs_approval" ? "Stopped at an approval" : "Still working" });
        json(res, answer.status, answer.body);
      } catch (error) {
        const recover = error instanceof StalledOwnerTurn && manager.authorize(botId, bearerSecret(req)) && asOwner(botId);
        if (recover && requestId) res.setHeader("x-bot-api-request", requestId);
        manager.record(botId, { outcome: "rejected", statusCode: statusOf(error), reason: detailOf(error), preview: call.message });
        const retryAt = z.object({ retryAt: z.number() }).safeParse(error).data?.retryAt;
        if (retryAt !== undefined) res.setHeader("retry-after", String(Math.max(1, Math.ceil((retryAt - Date.now()) / 1000))));
        json(res, statusOf(error), { error: callerWords(error), ...(recover ? { thread: error.thread } : {}) });
      }
      return true;
    } finally {
      release();
    }
  };

  /** What callers sent is for the people who manage the key, not everyone who can see the bot. */
  const ownerRefusal = (auth: RequestAuth) => deps.actsAsOwner?.refusal(auth) ?? (deps.actsAsOwner ? null : ACTS_AS_OWNER_NEVER);
  /** `actsAsOwner` is what the key does now: marked, and allowed on this server. `mayActAsOwner`: this person may change it. */
  /** `tenantBound`: an embedded platform installation owns this bot's API, managed only through its admin endpoint. */
  const view = (botId: string, auth: RequestAuth): BotApiStatus & { included: boolean; canTakeCalls: boolean; url: string; canManage: boolean; mayActAsOwner: boolean; tenantBound: boolean; calls: BotApiAttempt[] } => {
    const canManage = deps.manageRefusal(auth, botId) === null;
    return { included: included(), tenantBound: !!manager.platform(botId)?.tenant, canTakeCalls: asOwner(botId) || deps.canConfine(botId), ...manager.status(botId), actsAsOwner: asOwner(botId), url: botApiEndpoint(deps.hooksBaseUrl(), botId), canManage,
      mayActAsOwner: canManage && ownerRefusal(auth) === null, calls: canManage ? manager.callsSinceOn(botId).slice(-10).reverse() : [] };
  };

  /** One change to a bot's tenant installation, answered as the installation route answers it. The caller has settled who
   * asks and from where (platform/app-admin.ts). `evenHeld`: `disable` also ends an installation on hold. */
  function installation(auth: RequestAuth, botId: string, body: unknown, evenHeld = false): { status: number; body: Record<string, unknown> } {
    const bot = deps.store.bot(botId);
    if (!bot) return { status: 404, body: { error: "no such bot" } };
    const parsed = INSTALLATION_CHANGE.safeParse(body);
    if (!parsed.success) return { status: 400, body: { error: "invalid_request" } };
    const { action, tenant } = parsed.data;
    const ends = action === "disable" || action === "pause";
    if (!ends && !included()) return { status: 403, body: { error: "unavailable" } };
    if (!ends && !deps.canConfine(botId)) return { status: 403, body: { error: "unavailable", message: CANNOT_CONFINE } };
    try {
      const result = action === "pause" || action === "resume" ? platform.pause(botId, action === "pause", tenant)
        : platform.configure(botId, action, minter(auth), tenant, evenHeld);
      deps.record?.(auth, { category: "bot-api", action: "bot-api.platform." + action, target: { kind: "bot", id: bot.id, name: bot.name } });
      const endpoint = deps.hooksBaseUrl().replace(/\/+$/, "") + "/hooks/platform/v1/" + botId;
      return { status: 200, body: { ...result, endpoint } };
    } catch (error) {
      return { status: statusOf(error), body: error instanceof PlatformError ? { error: error.message, ...error.detail } : { error: "platform_unavailable" } };
    }
  }

  /** An admin's own message to a tenant's bot, answered the way the tenant's are: confined, as outside work, in a thread
   * the app shows, once it is its turn. It takes none of the tenant's calls a minute: its caller has a limit of its own.
   * The function it returns says how it stands. */
  function sendTest(auth: RequestAuth, botId: string, message: string) {
    const state = platform.test(botId, message);
    const bot = deps.store.bot(botId);
    if (bot) deps.record?.(auth, { category: "bot-api", action: "bot-api.platform.test", target: { kind: "bot", id: bot.id, name: bot.name } });
    return state;
  }

  const routes: RouteHandler = async ({ req, res, path, method, auth, json: answer, readBody }) => {
    const match = APP_PATH.exec(path);
    if (!match) return PASS;
    const botId = match[1]!;
    const bot = deps.store.bot(botId);
    if (!bot) return answer(res, 404, { error: "no such bot" });
    if (method === "GET" && !match[2]) return answer(res, 200, view(botId, auth));
    if (method !== "POST") return PASS;
    const refusal = deps.manageRefusal(auth, botId);
    if (refusal) return answer(res, 403, { error: refusal });
    const target = { kind: "bot", id: bot.id, name: bot.name };
    try {
      if (match[2] === "platform") {
        if (!platformAdminReachable(req, deps.platformAdminOrigin ?? process.env.OMB_PLATFORM_ADMIN_ORIGIN)) {
          return answer(res, 403, { error: "admin_origin_required" });
        }
        if (!auth.scopes.includes("admin")) return answer(res, 403, { error: "forbidden" });
        res.setHeader("Cache-Control", "no-store");
        const { status, body } = installation(auth, botId, await readBody(req));
        return answer(res, status, body);
      }
      if (manager.platform(botId)?.tenant) {
        if (!auth.scopes.includes("admin")) return answer(res, 403, { error: "forbidden" });
        if (match[2]) return answer(res, 409, { error: "tenant_bound" });
      }
      if (match[2] === "acts-as-owner") {
        const parsed = switchSchema.safeParse(await readBody(req));
        if (!parsed.success) return answer(res, 400, { error: schemaIssue(parsed.error, "Send {\"enabled\": true | false}") });
        // Switching it off is always allowed to whoever manages the key; switching it on only to the owner, where allowed.
        const refused = parsed.data.enabled ? ownerRefusal(auth) : null;
        if (refused) return answer(res, 403, { error: refused });
        if (!manager.enabled(botId)) return answer(res, 409, { error: "The Bot API is off for this bot" });
        if (manager.actsAsOwner(botId) !== parsed.data.enabled) {
          manager.setActsAsOwner(botId, parsed.data.enabled);
          deps.record?.(auth, { category: "bot-api", action: parsed.data.enabled ? "bot-api.acts-as-owner.on" : "bot-api.acts-as-owner.off", target });
        }
        return answer(res, 200, view(botId, auth));
      }
      if (match[2] === "new-key") {
        if (!included()) return answer(res, 403, { error: BOT_API_UPGRADE, upgrade: true });
        if (!manager.enabled(botId)) return answer(res, 409, { error: "The Bot API is off for this bot" });
        const wasOwner = manager.actsAsOwner(botId);
        const minted = manager.enable(botId, minter(auth));
        deps.record?.(auth, { category: "bot-api", action: "bot-api.new-key", target });
        // A new key starts without the mark: say so in Activity, as switching it off by hand would.
        if (wasOwner) deps.record?.(auth, { category: "bot-api", action: "bot-api.acts-as-owner.off", target });
        return answer(res, 200, { key: minted.key, ...view(botId, auth) });
      }
      const parsed = switchSchema.safeParse(await readBody(req));
      if (!parsed.success) return answer(res, 400, { error: schemaIssue(parsed.error, "Send {\"enabled\": true | false}") });
      if (parsed.data.enabled) {
        // Already on keeps its key: only New key replaces one an app may be using.
        if (!included()) return answer(res, 403, { error: BOT_API_UPGRADE, upgrade: true });
        if (manager.enabled(botId)) return answer(res, 200, view(botId, auth));
        const minted = manager.enable(botId, minter(auth));
        deps.record?.(auth, { category: "bot-api", action: "bot-api.on", target });
        return answer(res, 200, { key: minted.key, ...view(botId, auth) });
      }
      if (manager.platform(botId)?.tenant) return answer(res, 409, { error: "tenant_bound" });
      const wasOwner = manager.actsAsOwner(botId);
      if (manager.disable(botId)) {
        deps.record?.(auth, { category: "bot-api", action: "bot-api.off", target });
        if (wasOwner) deps.record?.(auth, { category: "bot-api", action: "bot-api.acts-as-owner.off", target });
      }
      return answer(res, 200, view(botId, auth));
    } catch (error) {
      return answer(res, statusOf(error), { error: error instanceof Error ? error.message : String(error) });
    }
  };

  return {
    manager, door, routes, installation, overview: platform.overview, sendTest, retry, working,
    /** What the coordinator still has to do in this conversation changed, or is done. */
    workChanged(botId: string, threadId: string) {
      rememberReply(botId, threadId);
      conversationChanged(botId, threadId);
    },
    messages: { goesBefore: platform.goesBefore, runStarted: platform.runStarted },
    close: platform.close,
  };
}
