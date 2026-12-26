import { z } from "zod";

import type { ChannelAllowlist, ChannelInboundMessage } from "./adapter.ts";

export const MAX_ALLOWLIST_ENTRIES = 500;
const ID = z.string().trim().min(1).max(128);

const allowlistSchema = z.object({
  chats: z.array(ID).max(MAX_ALLOWLIST_ENTRIES).default([]),
  users: z.array(ID).max(MAX_ALLOWLIST_ENTRIES).optional(),
  guilds: z.array(ID).max(MAX_ALLOWLIST_ENTRIES).optional(),
});

function uniqueIds(ids: readonly string[] | undefined): string[] | undefined {
  if (ids === undefined) return undefined;
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))].slice(0, MAX_ALLOWLIST_ENTRIES);
}

export function normalizeAllowlist(input: Partial<ChannelAllowlist> | undefined): ChannelAllowlist {
  const parsed = allowlistSchema.parse({ chats: input?.chats ?? [], ...(input?.users === undefined ? {} : { users: input.users }), ...(input?.guilds === undefined ? {} : { guilds: input.guilds }) });
  const chats = uniqueIds(parsed.chats) ?? [];
  const users = uniqueIds(parsed.users);
  const guilds = uniqueIds(parsed.guilds);
  return {
    chats,
    ...(users?.length ? { users } : {}),
    ...(guilds?.length ? { guilds } : {}),
  };
}

/**
 * Direct messages match an allowed sender or DM chat id. Group and channel messages must match an allowed
 * conversation id, and Discord guild messages must also match the guild allowlist when one is configured.
 */
export function isConversationAllowed(allowlist: ChannelAllowlist, message: Pick<ChannelInboundMessage, "conversation" | "sender">): boolean {
  const chats = new Set(allowlist.chats);
  if (message.conversation.kind === "direct") {
    const users = new Set(allowlist.users ?? []);
    return users.has(message.sender.id) || chats.has(message.conversation.id);
  }
  if (!chats.has(message.conversation.id)) return false;
  if (allowlist.guilds?.length) {
    return Boolean(message.conversation.guildId && allowlist.guilds.includes(message.conversation.guildId));
  }
  return true;
}

export function passesMentionGate(
  policy: { allowlist: ChannelAllowlist; requireMention: boolean },
  message: Pick<ChannelInboundMessage, "conversation" | "sender" | "mentionsBot">,
): boolean {
  if (!isConversationAllowed(policy.allowlist, message)) return false;
  return message.conversation.kind === "direct" || !policy.requireMention || message.mentionsBot;
}
