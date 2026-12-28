import { fromMarkdown } from "mdast-util-from-markdown";
import { z } from "zod";
import { IMAGE_MAX_BYTES } from "./attachments.ts";
import type { TelegramEntity } from "./telegram-format.ts";
import type { TelegramIssue } from "../shared/telegram.ts";

export const telegramToken = z.string().trim().regex(/^\d{5,16}:[a-zA-Z0-9_-]{30,80}$/);
export const telegramUser = z.string().regex(/^[a-zA-Z0-9_]{4,32}$/);
const me = z.object({ id: z.number().int().positive(), is_bot: z.literal(true), username: telegramUser });
const webhook = z.object({ url: z.string() });
const response = z.object({
  ok: z.boolean(), result: z.unknown().optional(), error_code: z.number().optional(),
  parameters: z.object({ retry_after: z.number().int().positive().optional() }).optional(),
});
const update = z.object({ update_id: z.number().int().nonnegative(), message: z.unknown().optional() });
export type TelegramUpdate = z.infer<typeof update>;

type LinkFault = "neverSent" | "brokeOff" | "timedOut";

export class TelegramError extends Error {
  issue: TelegramIssue;
  retryMs?: number;
  noAnswer?: LinkFault;
  constructor(issue: TelegramIssue, retryMs?: number, noAnswer?: LinkFault) {
    super(issue);
    this.issue = issue;
    this.retryMs = retryMs;
    this.noAnswer = noAnswer;
  }
}

function neverConnected(cause: unknown): boolean {
  if (cause instanceof AggregateError) return cause.errors.length > 0 && cause.errors.every(neverConnected);
  if (!(cause instanceof Error)) return false;
  // EHOSTUNREACH and ETIMEDOUT also end a connection that already carried the request; only the system call tells them apart.
  const { syscall, code } = cause as NodeJS.ErrnoException;
  return syscall === "connect" || syscall === "getaddrinfo" || code === "UND_ERR_CONNECT_TIMEOUT";
}

function linkFault(error: unknown): LinkFault {
  if (!(error instanceof Error)) return "brokeOff";
  if (error.name === "TimeoutError") return "timedOut";
  return neverConnected(error.cause) ? "neverSent" : "brokeOff";
}

export function telegramChunks(text: string) {
  const parts: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 4096, text.length);
    if (end < text.length) {
      const split = text.lastIndexOf("\n", end - 1);
      if (split > start + 2048) end = split + 1;
      else if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
    }
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts;
}

type MarkdownNode = { type: string; children?: MarkdownNode[]; position?: { start: { offset?: number }; end: { offset?: number } } };

/** In rich Markdown, Telegram applies the HTML tags it knows and drops the rest without an error.
 * A reply shows every tag as text everywhere else, so each tag outside code is sent as text.
 * Escaping the tag that opens an HTML block turns the rest of that block into Markdown, which is read again
 * so that code inside it stays as written. Undefined means blocks were still nested after eight reads. */
export function telegramMarkdown(text: string) {
  for (let read = 0; ; read++) {
    const pending: MarkdownNode[] = [fromMarkdown(text)];
    const tags: number[] = [];
    while (pending.length) {
      const node = pending.pop()!;
      if (node.children) pending.push(...node.children);
      const start = node.position?.start.offset;
      if (node.type === "html" && start !== undefined) tags.push(text.indexOf("<", start));
    }
    if (!tags.length) return text;
    if (read === 8) return undefined;
    const parts: string[] = [];
    let cursor = 0;
    for (const at of tags.sort((x, y) => x - y)) {
      if (at < cursor) continue;
      parts.push(text.slice(cursor, at), "&lt;");
      cursor = at + 1;
    }
    text = parts.join("") + text.slice(cursor);
  }
}

export function telegramApi(token: string, signal: AbortSignal, request = fetch) {
  async function call(method: string, body: Record<string, unknown> | FormData, timeout = 12_000, cancelled?: AbortSignal) {
    try {
      const res = await request("https://api.telegram.org/bot" + token + "/" + method, {
        method: "POST", redirect: "error", headers: body instanceof FormData ? undefined : { "content-type": "application/json" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeout), ...(cancelled ? [cancelled] : [])]), body: body instanceof FormData ? body : JSON.stringify(body),
      }).catch((error: unknown) => { throw new TelegramError("network", undefined, linkFault(error)); });
      const parsed = response.safeParse(await res.json());
      if (!parsed.success) throw new TelegramError("network");
      if (res.ok && parsed.data.ok) return parsed.data.result;
      const code = parsed.data.error_code ?? res.status;
      if (code === 429) throw new TelegramError("network", (parsed.data.parameters?.retry_after ?? 5) * 1000);
      throw new TelegramError(code === 401 || code === 404 ? "token" : code === 409 ? "conflict" : code === 403 ? "blocked" : code === 400 ? "delivery" : "network");
    } catch (error) {
      // The request URL contains the token. Never forward transport diagnostics.
      throw error instanceof TelegramError ? error : new TelegramError("network");
    }
  }
  return {
    async verify() {
      const bot = me.parse(await call("getMe", {}));
      if (webhook.parse(await call("getWebhookInfo", {})).url) throw new TelegramError("webhook");
      return bot;
    },
    async groupAdmin(chat: number, user: number) {
      const member = await call("getChatMember", { chat_id: chat, user_id: user });
      return z.object({ status: z.enum(["creator", "administrator"]) }).safeParse(member).success;
    },
    async download(fileId: string, limit = IMAGE_MAX_BYTES) {
      const info = z.object({
        file_path: z.string().regex(/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/),
        file_size: z.number().int().positive().max(limit).optional(),
      }).safeParse(await call("getFile", { file_id: fileId }));
      if (!info.success) throw new TelegramError("delivery");
      try {
        const response = await request("https://api.telegram.org/file/bot" + token + "/" + info.data.file_path, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]), redirect: "error",
        });
        if (!response.ok || !response.body) throw new TelegramError("delivery");
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          bytes += next.value.byteLength;
          if (bytes > limit) {
            await reader.cancel();
            throw new TelegramError("delivery");
          }
          chunks.push(next.value);
        }
        return Buffer.concat(chunks);
      } catch { throw new TelegramError("delivery"); }
    },
    async poll(offset: number, holdSeconds = 30) {
      return z.array(update).parse(await call("getUpdates", { offset, timeout: holdSeconds, limit: 20, allowed_updates: ["message"] }, 40_000));
    },
    async speak(chatId: number, audio: { bytes: Uint8Array; mime: string }) {
      const data = new FormData();
      data.set("chat_id", String(chatId));
      const wav = audio.mime === "audio/wav";
      data.set(wav ? "document" : "voice", new Blob([new Uint8Array(audio.bytes)], { type: audio.mime }), wav ? "MausBot.wav" : "MausBot.mp3");
      await call(wav ? "sendDocument" : "sendVoice", data, 30_000);
    },
    /** Sends Markdown as a rich message (Bot API 10.1), which Telegram renders with headings, lists and tables.
     * False means the reply cannot go out this way or Telegram refused it, so the caller can still send plain text. */
    async rich(chatId: number, reply: string, topic?: number) {
      const markdown = telegramMarkdown(reply);
      if (markdown === undefined) return false;
      try {
        await call("sendRichMessage", { chat_id: chatId, message_thread_id: topic, rich_message: { markdown } });
        return true;
      } catch (error) {
        if (error instanceof TelegramError && error.issue === "delivery") return false;
        throw error;
      }
    },
    async send(chatId: number, text: string, topic?: number, entities?: TelegramEntity[]) {
      await call("sendMessage", { chat_id: chatId, text, entities, message_thread_id: topic, link_preview_options: { is_disabled: true } });
    },
    async draft(chatId: number, id: number, text: string, entities: TelegramEntity[] | undefined, cancelled: AbortSignal) {
      await call("sendMessageDraft", { chat_id: chatId, draft_id: id, text, entities }, 4_000, cancelled);
    },
    async typing(chatId: number, topic: number | undefined, cancelled: AbortSignal) {
      await call("sendChatAction", { chat_id: chatId, message_thread_id: topic, action: "typing" }, 4_000, cancelled);
    },
  };
}
