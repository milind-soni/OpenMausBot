import { createHash } from "node:crypto";

import { HELD_SECRET_MASK, redactSecretsInText } from "../redact.ts";
import type { ChannelFailure, ChannelPlatform } from "./adapter.ts";

const MAX_ERROR_CHARS = 300;

export function channelFailure(
  message: string,
  options: { code?: number | string; retryable?: boolean; retryAfterMs?: number; secrets?: readonly string[] } = {},
): ChannelFailure {
  let text = message;
  for (const secret of [...(options.secrets ?? [])].filter((value) => value.length >= 8).sort((a, b) => b.length - a.length)) {
    if (text.includes(secret)) text = text.split(secret).join(HELD_SECRET_MASK);
  }
  text = redactSecretsInText(text).trim().slice(0, MAX_ERROR_CHARS) || "The chat service request failed.";
  return {
    message: text,
    ...(options.code === undefined ? {} : { code: options.code }),
    retryable: options.retryable ?? false,
    ...(options.retryAfterMs === undefined ? {} : { retryAfterMs: Math.max(0, Math.round(options.retryAfterMs)) }),
  };
}

export function unexpectedChannelFailure(error: unknown, secrets: readonly string[] = []): ChannelFailure {
  const message = error instanceof Error && error.message ? error.message : "The chat service request failed.";
  return channelFailure(message, { retryable: true, secrets });
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Splits text into platform-sized parts without cutting a UTF-16 surrogate pair. */
export function splitMessage(text: string, maxLength: number): string[] {
  const limit = Math.max(2, Math.floor(maxLength));
  let rest = text.trim();
  const parts: string[] = [];
  while (rest.length > limit) {
    let cut = Math.max(rest.lastIndexOf("\n\n", limit), rest.lastIndexOf("\n", limit), rest.lastIndexOf(" ", limit));
    if (cut <= Math.floor(limit / 2)) cut = limit;
    if (cut > 0 && cut < rest.length) {
      const before = rest.charCodeAt(cut - 1);
      const after = rest.charCodeAt(cut);
      if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) cut -= 1;
    }
    const part = rest.slice(0, cut).trimEnd();
    if (part) parts.push(part);
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

/** Deterministic synthetic send id: retrying the same platform message cannot start a second turn. */
export function channelSendId(platform: ChannelPlatform, botId: string, conversationKey: string, messageId: string): string {
  const digest = createHash("sha256").update(JSON.stringify([platform, botId, conversationKey, messageId])).digest("hex");
  return `channel_${digest.slice(0, 48)}`;
}

export function conversationKey(conversationId: string, topicId?: string): string {
  return topicId ? `${conversationId}:${topicId}` : conversationId;
}

export function dedupKeys(message: { eventId: string; messageId: string; conversation: { id: string; topicId?: string } }): string[] {
  const messageKey = `message:${conversationKey(message.conversation.id, message.conversation.topicId)}:${message.messageId}`;
  return message.eventId === message.messageId
    ? [messageKey]
    : [`event:${message.eventId}`, messageKey];
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export function stringOf(value: unknown, max = 128): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

export function integerOf(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
  return Number.isFinite(number) && Number.isInteger(number) ? number : undefined;
}
