import { z } from "zod";
import type { TelegramMember } from "./telegram-store.ts";
import type { TelegramUpdate } from "./telegram-api.ts";

const sender = z.object({ id: z.number().int().positive(), is_bot: z.literal(false), username: z.string().optional() });
const message = z.object({
  chat: z.object({ type: z.enum(["private", "group", "supergroup"]), id: z.number().int(), title: z.string().optional() }),
  from: sender, date: z.number().int(), sender_chat: z.never().optional(), via_bot: z.never().optional(),
  message_thread_id: z.number().int().positive().optional(), is_topic_message: z.boolean().optional(),
  reply_to_message: z.object({
    from: z.object({ id: z.number(), is_bot: z.boolean() }).optional(),
    text: z.unknown().optional(), caption: z.unknown().optional(), rich_message: z.unknown().optional(),
  }).optional(),
  quote: z.object({ text: z.unknown().optional(), rich_texts: z.unknown().optional() }).optional().catch(undefined),
  external_reply: z.unknown().optional(),
  text: z.string().max(4096).optional(), caption: z.string().max(4096).optional(),
  photo: z.array(z.object({ file_id: z.string().min(1) })).optional(),
  voice: z.object({ file_id: z.string().min(1), duration: z.number().int().nonnegative(), file_size: z.number().optional() }).optional(),
});

const MAX_REPLY_CONTEXT = 4096;

function clipContext(text: string) {
  if (text.length <= MAX_REPLY_CONTEXT) return text;
  // Leave room for the ellipsis without splitting a surrogate pair.
  let end = MAX_REPLY_CONTEXT - 1;
  if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
  return text.slice(0, end) + "…";
}

const plain = (value: unknown) => typeof value === "string" && value.trim() ? clipContext(value.trim()) : undefined;

/** Extract only user-visible rich text, never URLs, file IDs, or nested message metadata.
 * Bound the walk as well as the returned reference, even for deeply nested rich blocks. */
function richContext(value: unknown) {
  let nodes = 512, shortened = false;
  function read(value: unknown, separator = "", depth = 0): string {
    if (value == null) return "";
    if (nodes-- <= 0 || depth > 24) { shortened = true; return ""; }
    if (typeof value === "string") return clipContext(value);
    if (Array.isArray(value)) {
      const parts: string[] = [];
      for (const item of value) {
        if (nodes <= 0) { shortened = true; break; }
        const text = read(item, separator, depth + 1);
        if (text) parts.push(text);
      }
      return clipContext(parts.join(separator));
    }
    if (typeof value !== "object") return "";
    const node = value as Record<string, unknown>;
    return clipContext([
      read(node.text, "", depth + 1), read(node.alternative_text, "", depth + 1),
      read(node.expression, "", depth + 1), read(node.summary, "", depth + 1),
      read(node.blocks, "\n", depth + 1), read(node.items, "\n", depth + 1),
      read(node.cells, "\n", depth + 1), read(node.caption, "", depth + 1), read(node.credit, "", depth + 1),
    ].filter(Boolean).join("\n"));
  }
  const text = read(value).trim();
  return text ? clipContext(text + (shortened ? "…" : "")) : undefined;
}

export function telegramMessage(update: TelegramUpdate, username: string, ownId: number | undefined) {
  const parsed = message.safeParse(update.message);
  if (!parsed.success) return;
  const { chat, from, date, text, caption, photo, voice, reply_to_message, quote, external_reply, is_topic_message, message_thread_id } = parsed.data;
  const direct = chat.type === "private";
  if (direct ? chat.id !== from.id : chat.id >= 0) return;
  if (is_topic_message && !message_thread_id) return;
  const topic = is_topic_message ? message_thread_id : undefined;
  let input = (text ?? caption ?? "").trim();
  if (!direct) {
    const target = new RegExp("^(/\\w+)?@" + username + "(?=\\s|$)", "i");
    const author = reply_to_message?.from;
    if (!target.test(input)) {
      if (!author?.is_bot || author.id !== ownId || /^\/\w+@/.test(input)) return;
    }
    input = input.replace(target, "$1").trim().replace(/^\/ask(?:\s+|$)/i, "");
  }
  // Telegram supplies reply_to_message only for this chat and topic. Do not import
  // cross-chat external replies. A selected quote takes precedence over the whole message.
  const replyContext = external_reply != null ? undefined :
    plain(quote?.text) ?? richContext(quote?.rich_texts) ??
    plain(reply_to_message?.text) ?? plain(reply_to_message?.caption) ?? richContext(reply_to_message?.rich_message);
  return { chat, from, date, direct, topic, input, replyContext, voice, photo: photo?.at(-1)?.file_id };
}

export type TelegramViewer = Pick<TelegramMember, "person" | "session"> & { manager: boolean };
export const owner: TelegramViewer = { person: "owner", manager: true };

export const help = "Send text, a photo or a voice note to chat with MausBot. Use /new for a fresh conversation, /status to check progress or /help for these commands. In private chats, /voice on or /voice off controls spoken replies. Manage access in Apps → Messaging.";
