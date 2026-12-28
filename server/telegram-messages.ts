import { z } from "zod";
import type { TelegramMember } from "./telegram-store.ts";
import type { TelegramUpdate } from "./telegram-api.ts";

const sender = z.object({ id: z.number().int().positive(), is_bot: z.literal(false), username: z.string().optional() });
const message = z.object({
  chat: z.object({ type: z.enum(["private", "group", "supergroup"]), id: z.number().int(), title: z.string().optional() }),
  from: sender, date: z.number().int(), sender_chat: z.never().optional(), via_bot: z.never().optional(),
  message_thread_id: z.number().int().positive().optional(), is_topic_message: z.boolean().optional(),
  reply_to_message: z.object({ from: z.object({ id: z.number(), is_bot: z.boolean() }).optional() }).optional(),
  text: z.string().max(4096).optional(), caption: z.string().max(4096).optional(),
  photo: z.array(z.object({ file_id: z.string().min(1) })).optional(),
  voice: z.object({ file_id: z.string().min(1), duration: z.number().int().nonnegative(), file_size: z.number().optional() }).optional(),
});

export function telegramMessage(update: TelegramUpdate, username: string, ownId: number | undefined) {
  const parsed = message.safeParse(update.message);
  if (!parsed.success) return;
  const { chat, from, date, text, caption, photo, voice, reply_to_message, is_topic_message, message_thread_id } = parsed.data;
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
  return { chat, from, date, direct, topic, input, voice, photo: photo?.at(-1)?.file_id };
}

export type TelegramViewer = Pick<TelegramMember, "person" | "session"> & { manager: boolean };
export const owner: TelegramViewer = { person: "owner", manager: true };

export const help = "Send text, a photo or a voice note to chat with MausBot. Use /new for a fresh conversation, /status to check progress or /help for these commands. In private chats, /voice on or /voice off controls spoken replies. Manage access in Apps → Messaging.";
