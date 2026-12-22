// A bot's durable local inbox: app settings routes under /api/bots/<id>/bot-inbox, a local ingress door under
// /hooks/bot-inbox/<id>/messages for other local agents, and the bot_inbox tool route inside index.ts's /api/internal/
// block. Delivery stores only; nothing here starts a model turn. Messages are shown to a bot as untrusted information.
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { z } from "zod";

import {
  BOT_INBOX_ID_PATTERN,
  BOT_INBOX_MAX_MESSAGE_CHARS,
  BOT_INBOX_MAX_SENDERS,
  BOT_INBOX_RATE_LIMIT,
  botInboxAddress,
  botInboxEndpoint,
  type BotInboxEntry,
  type BotInboxView,
} from "../../shared/bot-inbox.ts";
import type { Notification } from "../../shared/notification.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import { BotInboxManager, botInboxPrompt, type BotInboxStatusView } from "../bot-inbox.ts";
import { clip } from "../host/text-clip.ts";
import { summarize } from "../notify.ts";
import { redactSecretsInText } from "../../shared/redact.ts";
import type { RequestAuth } from "../request-auth.ts";
import { conversationLanguage, serverLine } from "../server-lines.ts";
import { parseJson } from "../schema.ts";
import type { Store } from "../store.ts";
import { bearerSecret, header, json, readRawBody, type IngressDoor } from "../webhook-ingress.ts";
import { PASS, type RouteHandler } from "./table.ts";

const ID = BOT_INBOX_ID_PATTERN;
const APP_PATH = /^\/api\/bots\/([\w-]{1,128})\/bot-inbox(?:\/(new-key))?$/;
const ENTRY_PATH = /^\/api\/bots\/([\w-]{1,128})\/bot-inbox\/entries\/([\w-]{1,128})\/(read|done|reply)$/;
const INGRESS_PATH = /^\/hooks\/bot-inbox\/([\w-]{1,128})\/messages(?:\/([\w-]{1,128}))?$/;
const TOOL_PATH = "/api/internal/bot-inbox";
const LIST_MAX = 50;
const RATE_WINDOW_MS = 60_000;
const NOTIFY_TEXT_MAX = 200;
const AUTOMATION_TEXT_MAX = 4_000;

const toggleSchema = z.object({ enabled: z.boolean() }).strict();
const configSchema = z.object({
  allowSenders: z.array(z.string().trim().min(1).max(200)).max(BOT_INBOX_MAX_SENDERS).optional(),
  notify: z.boolean().optional(),
  automationId: z.string().trim().max(200).nullable().optional(),
}).strict().refine((value) => value.allowSenders !== undefined || value.notify !== undefined || value.automationId !== undefined, "Send allowSenders, notify or automationId");
const replySchema = z.object({ text: z.string().trim().min(1).max(BOT_INBOX_MAX_MESSAGE_CHARS) }).strict();
const deliverySchema = z.object({
  sender: z.string().trim().min(1).max(200),
  message: z.string().min(1).max(BOT_INBOX_MAX_MESSAGE_CHARS),
  deliveryId: z.string().regex(BOT_INBOX_ID_PATTERN).optional(),
}).strict();
const toolSchema = z.object({
  action: z.enum(["list", "read", "reply", "done"]),
  id: z.string().trim().min(1).max(128).optional(),
  text: z.string().max(BOT_INBOX_MAX_MESSAGE_CHARS).optional(),
}).strict();

export interface BotInboxToolContext {
  method: string;
  path: string;
  res: ServerResponse;
  json: (res: ServerResponse, status: number, body: Record<string, unknown>) => void;
  botId: string;
  readBody: () => Promise<unknown>;
  requireActive: () => void;
}

export type BotInboxToolRoute = (ctx: BotInboxToolContext) => Promise<typeof PASS | void>;

export interface BotInboxHostDeps {
  store: Pick<Store, "bot" | "onChange">;
  dataDir: string;
  hooksBaseUrl(): string;
  /** Why this person may not change the bot's inbox; null when they may. */
  manageRefusal(auth: RequestAuth, botId: string): string | null;
  notify(notification: Notification | null): void;
  /** Whether this bot has an enabled event automation with that id. */
  automationAllowed?(botId: string, automationId: string): boolean;
  /** Enqueues one message event on that automation; false when it could not. */
  queueAutomation?(botId: string, automationId: string, event: { id: string; type: string; data: Record<string, unknown> }): boolean;
  record?(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
  manager?: BotInboxManager;
  now?: () => number;
  rateLimit?: number;
}

const senderLine = (sender: string): string => sender.replace(/\s+/g, " ").trim().slice(0, 120);

export function createBotInboxHost(deps: BotInboxHostDeps) {
  const manager = deps.manager ?? new BotInboxManager({ file: join(deps.dataDir, "bot-inbox.json") });
  const now = deps.now ?? Date.now;
  const rateLimit = deps.rateLimit ?? BOT_INBOX_RATE_LIMIT;
  const deliveries = new Map<string, number[]>();

  const unsubscribe = deps.store.onChange((change) => {
    if (change.type === "bot.deleted") manager.remove(change.botId);
  });

  function view(botId: string, auth: RequestAuth): BotInboxView {
    const status = manager.status(botId);
    const canManage = deps.manageRefusal(auth, botId) === null;
    return {
      enabled: status.enabled,
      address: botInboxAddress(botId),
      url: botInboxEndpoint(deps.hooksBaseUrl(), botId),
      allowSenders: canManage ? status.allowSenders : [],
      notify: status.notify,
      ...(canManage && status.automationId ? { automationId: status.automationId } : {}),
      canManage,
      unread: status.unread,
      entries: canManage ? manager.list(botId).slice(0, 100) : [],
    };
  }

  function audit(auth: RequestAuth, bot: { id: string; name: string }, action: string, changed?: string[]): void {
    deps.record?.(auth, { category: "bot-inbox", action, target: { kind: "bot", id: bot.id, name: bot.name }, ...(changed?.length ? { changed } : {}) });
  }

  function announce(bot: NonNullable<ReturnType<Store["bot"]>>, entry: BotInboxEntry, notify: boolean): void {
    if (!notify || bot.notifications === false) return;
    deps.notify({
      kind: "notice",
      botId: bot.id,
      botName: bot.name,
      threadId: bot.threadId,
      title: serverLine(conversationLanguage(bot.threadId), "server.notify.message", { who: `${senderLine(entry.sender)} → ${bot.name}` }),
      body: summarize(redactSecretsInText(entry.text), NOTIFY_TEXT_MAX),
      ...(bot.avatarUrl ? { avatarUrl: bot.avatarUrl } : {}),
    });
  }

  function automations(botId: string, entry: BotInboxEntry, automationId: string | undefined): void {
    if (!automationId || !deps.queueAutomation || deps.automationAllowed?.(botId, automationId) === false) return;
    try {
      deps.queueAutomation(botId, automationId, {
        id: entry.id,
        type: "bot.inbox.message",
        data: { entryId: entry.id, sender: entry.sender, at: entry.at, text: clip(entry.text, AUTOMATION_TEXT_MAX) },
      });
    } catch (error) {
      console.warn(`bot inbox: could not queue automation ${automationId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const routes: RouteHandler = async ({ req, res, path, method, auth, json: answer, readBody }) => {
    const entryMatch = ENTRY_PATH.exec(path);
    const appMatch = entryMatch ? null : APP_PATH.exec(path);
    if (!entryMatch && !appMatch) return PASS;
    const botId = (entryMatch ?? appMatch)![1]!;
    const bot = deps.store.bot(botId);
    if (!bot) return answer(res, 404, { error: "no such bot" });
    const entryAction = entryMatch?.[3] as "read" | "done" | "reply" | undefined;
    if (method === "GET" && !appMatch?.[2] && !entryAction) return answer(res, 200, view(botId, auth));
    const refusal = deps.manageRefusal(auth, botId);
    if (refusal) return answer(res, 403, { error: refusal });

    if (entryAction) {
      if (method !== "POST") return answer(res, 405, { error: "method not allowed" });
      const entryId = entryMatch![2]!;
      if (entryAction === "reply") {
        const parsed = replySchema.safeParse(await readBody(req));
        if (!parsed.success) return answer(res, 400, { error: "Send the reply as {\"text\": \"…\"}" });
        if (!manager.reply(botId, entryId, parsed.data.text, "owner")) return answer(res, 404, { error: "No inbox message has that id." });
      } else if (entryAction === "read") {
        if (!manager.markRead(botId, entryId)) return answer(res, 404, { error: "No inbox message has that id." });
      } else if (!manager.markDone(botId, entryId)) return answer(res, 404, { error: "No inbox message has that id." });
      return answer(res, 200, view(botId, auth));
    }

    if (appMatch![2] === "new-key") {
      if (method !== "POST") return answer(res, 405, { error: "method not allowed" });
      const rotated = manager.rotateKey(botId);
      if (!rotated) return answer(res, 409, { error: "The bot inbox is off for this bot" });
      audit(auth, bot, "bot-inbox.new-key");
      return answer(res, 200, { ...view(botId, auth), key: rotated.key });
    }
    if (method === "PATCH") {
      const parsed = configSchema.safeParse(await readBody(req));
      if (!parsed.success) return answer(res, 400, { error: "Send allowSenders, notify or automationId" });
      if (parsed.data.automationId && deps.automationAllowed && !deps.automationAllowed(botId, parsed.data.automationId)) {
        return answer(res, 400, { error: "No enabled event automation of this bot has that id." });
      }
      manager.configure(botId, parsed.data);
      audit(auth, bot, "bot-inbox.update", Object.keys(parsed.data));
      return answer(res, 200, view(botId, auth));
    }
    if (method !== "POST") return answer(res, 405, { error: "method not allowed" });
    const parsed = toggleSchema.safeParse(await readBody(req));
    if (!parsed.success) return answer(res, 400, { error: "Send {\"enabled\": true | false}" });
    if (parsed.data.enabled) {
      const enabled = manager.enable(botId);
      audit(auth, bot, "bot-inbox.on");
      return answer(res, 200, { ...view(botId, auth), key: enabled.key });
    }
    manager.disable(botId);
    audit(auth, bot, "bot-inbox.off");
    return answer(res, 200, view(botId, auth));
  };

  const door: IngressDoor = async (req, res, url) => {
    const match = INGRESS_PATH.exec(url.pathname);
    if (!match) return false;
    const botId = match[1]!;
    if (req.method !== "POST" && req.method !== "GET") {
      json(res, 405, { error: "The bot inbox takes POST and GET" });
      return true;
    }
    const bot = deps.store.bot(botId);
    if (!bot || !manager.enabled(botId)) {
      json(res, 403, { error: "The bot inbox is off for this bot" });
      return true;
    }
    if (!manager.authorize(botId, bearerSecret(req))) {
      json(res, 401, { error: "Invalid key" });
      return true;
    }
    const entryId = match[2];
    if (req.method === "GET") {
      if (!entryId) {
        json(res, 400, { error: "Pass a message id: /messages/<id>" });
        return true;
      }
      const entry = manager.get(botId, entryId);
      if (!entry) {
        json(res, 404, { error: "no such message" });
        return true;
      }
      json(res, 200, { id: entry.id, sender: entry.sender, at: entry.at, status: entry.status, ...(entry.reply ? { reply: { text: entry.reply.text, at: entry.reply.at, by: entry.reply.by } } : {}) });
      return true;
    }
    if (entryId) {
      json(res, 404, { error: "Post to /messages, not to a message id" });
      return true;
    }
    if (!(header(req, "content-type") ?? "").toLowerCase().includes("json")) {
      json(res, 415, { error: "Send JSON: Content-Type: application/json" });
      return true;
    }
    let raw: string;
    try {
      raw = await readRawBody(req);
    } catch (error) {
      const status = z.object({ status: z.number().int() }).safeParse(error).data?.status ?? 400;
      json(res, status === 413 ? 413 : 400, { error: status === 413 ? "The message is too large" : "The body isn't valid JSON" });
      return true;
    }
    let parsed: z.output<typeof deliverySchema>;
    try {
      parsed = deliverySchema.parse(parseJson(raw));
    } catch {
      json(res, 400, { error: 'Send {"sender": "…", "message": "…"}; an optional "deliveryId" is letters, digits, - or _' });
      return true;
    }
    const recent = (deliveries.get(botId) ?? []).filter((at) => now() - at < RATE_WINDOW_MS);
    if (recent.length >= rateLimit) {
      res.setHeader("retry-after", String(Math.max(1, Math.ceil((recent[0]! + RATE_WINDOW_MS - now()) / 1000))));
      json(res, 429, { error: `Too many messages: this bot's inbox takes ${rateLimit} a minute` });
      return true;
    }
    let delivered: ReturnType<BotInboxManager["deliver"]>;
    try {
      delivered = manager.deliver(botId, parsed);
    } catch (error) {
      json(res, z.object({ status: z.number().int() }).safeParse(error).data?.status ?? 503, { error: "The bot inbox is unavailable right now." });
      return true;
    }
    if (!delivered.ok) {
      json(res, delivered.status, { error: delivered.error });
      return true;
    }
    if (!delivered.duplicate) {
      deliveries.set(botId, [...recent, now()]);
      const status: BotInboxStatusView = manager.status(botId);
      announce(bot, delivered.entry, status.notify);
      automations(botId, delivered.entry, status.automationId);
    }
    json(res, 202, { id: delivered.entry.id, at: delivered.entry.at, status: "stored" });
    return true;
  };

  const toolRoute: BotInboxToolRoute = async (ctx) => {
    if (ctx.path !== TOOL_PATH) return PASS;
    if (ctx.method !== "POST") return ctx.json(ctx.res, 405, { error: "method not allowed" });
    ctx.requireActive();
    const parsed = toolSchema.safeParse(await ctx.readBody());
    if (!parsed.success) {
      return ctx.json(ctx.res, 400, { error: 'bot_inbox takes action: "list", "read", "reply" or "done" (read/reply/done need id; reply needs text).' });
    }
    const { action, id, text } = parsed.data;
    const status = manager.status(ctx.botId);
    if (action === "list") {
      const entries = manager.list(ctx.botId).slice(0, LIST_MAX).map((entry) => ({
        id: entry.id, sender: entry.sender, at: new Date(entry.at).toISOString(), status: entry.status,
        ...(entry.reply ? { replied: true } : {}), text: clip(entry.text, 600),
      }));
      return ctx.json(ctx.res, 200, { text: JSON.stringify({ enabled: status.enabled, address: botInboxAddress(ctx.botId), unread: status.unread, entries }) });
    }
    if (!id || !ID.test(id)) return ctx.json(ctx.res, 400, { error: "bot_inbox needs the message id from action=list." });
    if (action === "read") {
      const entry = manager.markRead(ctx.botId, id);
      if (!entry) return ctx.json(ctx.res, 404, { error: "No message in this bot's inbox has that id. Use bot_inbox action=list to see ids." });
      return ctx.json(ctx.res, 200, { text: `${botInboxPrompt(entry)}\n\nReply with bot_inbox action="reply" id="${entry.id}" and text; mark it done with action="done" when handled.` });
    }
    if (action === "reply") {
      if (!text?.trim() || text.length > BOT_INBOX_MAX_MESSAGE_CHARS) {
        return ctx.json(ctx.res, 400, { error: `bot_inbox action=reply needs id and text, up to ${BOT_INBOX_MAX_MESSAGE_CHARS} characters.` });
      }
      const entry = manager.reply(ctx.botId, id, text, "bot");
      if (!entry) return ctx.json(ctx.res, 404, { error: "No message in this bot's inbox has that id. Use bot_inbox action=list to see ids." });
      return ctx.json(ctx.res, 200, { text: `Reply saved on inbox message ${entry.id} for ${entry.sender}. The sender reads it through the inbox address; it is not posted in this conversation.` });
    }
    const entry = manager.markDone(ctx.botId, id);
    if (!entry) return ctx.json(ctx.res, 404, { error: "No message in this bot's inbox has that id. Use bot_inbox action=list to see ids." });
    return ctx.json(ctx.res, 200, { text: `Inbox message ${entry.id} is marked done.` });
  };

  return { manager, routes, door, toolRoute, stop: unsubscribe };
}

export type BotInboxHost = ReturnType<typeof createBotInboxHost>;
