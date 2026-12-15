import { z } from "zod";
import { IMAGE_MAX_BYTES } from "./attachments.ts";
import type { TelegramIssue } from "../shared/telegram.ts";

export const telegramToken = z.string().trim().regex(/^\d{5,16}:[a-zA-Z0-9_-]{30,80}$/);
export const telegramUser = z.string().regex(/^[a-zA-Z0-9_]{4,32}$/);
const me = z.object({ is_bot: z.literal(true), username: telegramUser });
const webhook = z.object({ url: z.string() });
const response = z.object({
  ok: z.boolean(), result: z.unknown().optional(), error_code: z.number().optional(),
  parameters: z.object({ retry_after: z.number().int().positive().optional() }).optional(),
});
const update = z.object({ update_id: z.number().int().nonnegative(), message: z.unknown().optional() });
export type TelegramUpdate = z.infer<typeof update>;

export class TelegramError extends Error {
  issue: TelegramIssue;
  retryMs?: number;
  constructor(issue: TelegramIssue, retryMs?: number) {
    super(issue);
    this.issue = issue;
    this.retryMs = retryMs;
  }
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

export function telegramApi(token: string, signal: AbortSignal, request = fetch) {
  async function call(method: string, body: Record<string, unknown>, timeout = 12_000) {
    try {
      const res = await request("https://api.telegram.org/bot" + token + "/" + method, {
        method: "POST", redirect: "error", headers: { "content-type": "application/json" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]), body: JSON.stringify(body),
      });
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
      return bot.username;
    },
    async photo(fileId: string) {
      const info = z.object({
        file_path: z.string().regex(/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/),
        file_size: z.number().int().positive().max(IMAGE_MAX_BYTES).optional(),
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
          if (bytes > IMAGE_MAX_BYTES) {
            await reader.cancel();
            throw new TelegramError("delivery");
          }
          chunks.push(next.value);
        }
        return Buffer.concat(chunks);
      } catch { throw new TelegramError("delivery"); }
    },
    async poll(offset: number) {
      return z.array(update).parse(await call("getUpdates", { offset, timeout: 30, limit: 20, allowed_updates: ["message"] }, 40_000));
    },
    async send(chatId: number, text: string) {
      await call("sendMessage", { chat_id: chatId, text, link_preview_options: { is_disabled: true } });
    },
    async typing(chatId: number) {
      await call("sendChatAction", { chat_id: chatId, action: "typing" });
    },
  };
}
