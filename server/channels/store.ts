// External chat credentials and per-bot channel state. The whole file is sealed with AES-256-GCM under a 0600 key
// file of its own, so backups, exports and partial reads of channels.json.enc never reveal bot tokens.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import type { ChannelAllowlist, ChannelIdentity, ChannelPlatform } from "./adapter.ts";
import { writeFileAtomic } from "../atomic.ts";
import { decryptBrowserState, encryptBrowserState } from "../browser-sites.ts";
import { HELD_SECRET_MASK, redactSecretsInText } from "../redact.ts";
import { normalizeAllowlist } from "./policy.ts";

export const CHANNELS_FILE = "channels.json.enc";
export const CHANNELS_KEY_FILE = "channels-key";
export const MAX_SEEN_KEYS = 2000;
export const MAX_CONVERSATIONS = 500;

const platformSchema = z.enum(["discord"]);

const identitySchema = z.object({
  platform: platformSchema,
  id: z.string().min(1).max(128),
  username: z.string().max(128).optional(),
  displayName: z.string().max(200).optional(),
});

const allowlistSchema = z.object({
  chats: z.array(z.string().min(1).max(128)).max(500).default([]),
  users: z.array(z.string().min(1).max(128)).max(500).optional(),
  guilds: z.array(z.string().min(1).max(128)).max(500).optional(),
});

const conversationSchema = z.object({
  conversationId: z.string().min(1).max(128),
  topicId: z.string().min(1).max(128).optional(),
  title: z.string().max(200).optional(),
  threadId: z.string().min(1).max(128).optional(),
  lastInboundMessageId: z.string().min(1).max(128).optional(),
  lastInboundAt: z.number().finite().optional(),
  lastSentMessageId: z.string().max(128).optional(),
  updatedAt: z.number().finite().optional(),
});

const accountSchema = z.object({
  token: z.string().min(1).max(512).optional(),
  identity: identitySchema.optional(),
  allowlist: allowlistSchema.default({ chats: [] }),
  requireMention: z.boolean().default(true),
  cursor: z.unknown().optional(),
  seen: z.array(z.string().max(300)).max(MAX_SEEN_KEYS).default([]),
  conversations: z.record(z.string(), conversationSchema).default({}),
  connectedAt: z.number().finite().optional(),
  lastError: z.object({ at: z.number().finite(), message: z.string().max(400) }).optional(),
});

const fileSchema = z.object({
  version: z.literal(1),
  bots: z.record(z.string(), z.object({
    discord: accountSchema.optional(),
  })),
});

export type StoredChannelAccount = z.output<typeof accountSchema>;
export type StoredChannelConversation = z.output<typeof conversationSchema>;

export interface ChannelAccountView {
  platform: ChannelPlatform;
  connected: boolean;
  identity?: ChannelIdentity;
  allowlist: ChannelAllowlist;
  requireMention: boolean;
  connectedAt?: number;
  conversations: number;
  lastError?: { at: number; message: string };
}

export interface ChannelPolicyPatch {
  allowlist?: Partial<ChannelAllowlist>;
  requireMention?: boolean;
}

const EMPTY: z.output<typeof fileSchema> = { version: 1, bots: {} };
const BOT_ID = /^[\w-]{1,128}$/u;

function validateBotId(botId: string): string {
  const trimmed = botId.trim();
  if (!BOT_ID.test(trimmed)) throw new Error("invalid bot id");
  return trimmed;
}

function publicAccount(platform: ChannelPlatform, account: StoredChannelAccount | null | undefined): ChannelAccountView {
  return {
    platform,
    connected: Boolean(account?.token),
    ...(account?.identity ? { identity: { ...account.identity } } : {}),
    allowlist: normalizeAllowlist(account?.allowlist),
    requireMention: account?.requireMention ?? true,
    ...(account?.connectedAt === undefined ? {} : { connectedAt: account.connectedAt }),
    conversations: Object.keys(account?.conversations ?? {}).length,
    ...(account?.lastError ? { lastError: { ...account.lastError } } : {}),
  };
}

function actualPlatform(platform: ChannelPlatform): ChannelPlatform {
  return platformSchema.parse(platform);
}

function pruneConversations(state: StoredChannelAccount, keepKey?: string): void {
  const entries = Object.entries(state.conversations);
  if (entries.length <= MAX_CONVERSATIONS) return;
  entries.sort(([keyA, a], [keyB, b]) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0) || Number(keyA === keepKey) - Number(keyB === keepKey));
  for (const [key] of entries.slice(0, entries.length - MAX_CONVERSATIONS)) delete state.conversations[key];
}

function sanitizeErrorText(message: string, secrets: readonly string[]): string {
  let text = message;
  for (const secret of [...secrets].filter((value) => value.length >= 8).sort((a, b) => b.length - a.length)) {
    if (text.includes(secret)) text = text.split(secret).join(HELD_SECRET_MASK);
  }
  return redactSecretsInText(text).trim().slice(0, 300) || "The channel request failed.";
}

export class ChannelStore {
  private readonly file: string;
  private readonly keyFile: string;
  private readonly now: () => number;
  private cache: z.output<typeof fileSchema> | null = null;
  private unreadable: string | null = null;
  private warned = false;
  version = 0;

  constructor(dataDir: string, options: { now?: () => number } = {}) {
    this.file = join(dataDir, CHANNELS_FILE);
    this.keyFile = join(dataDir, CHANNELS_KEY_FILE);
    this.now = options.now ?? Date.now;
  }

  private key(create: boolean): string | null {
    try {
      const existing = readFileSync(this.keyFile, "utf8").trim();
      if (/^[0-9a-f]{64}$/u.test(existing)) return existing;
    } catch {}
    if (!create) return null;
    const key = randomBytes(32).toString("hex");
    mkdirSync(dirname(this.keyFile), { recursive: true, mode: 0o700 });
    writeFileAtomic(this.keyFile, `${key}\n`, { mode: 0o600 });
    return key;
  }

  private read(): z.output<typeof fileSchema> {
    if (this.cache) return this.cache;
    this.unreadable = null;
    let data = EMPTY;
    if (existsSync(this.file)) {
      try {
        const key = this.key(false);
        if (!key) throw new Error("missing key");
        data = fileSchema.parse(JSON.parse(decryptBrowserState(readFileSync(this.file), key)));
      } catch {
        // Never log the file's contents: they are credentials.
        this.unreadable = CHANNELS_FILE;
        if (!this.warned) console.warn("channels: the saved channel credentials could not be opened; nothing is written over them until they are repaired");
        this.warned = true;
        return EMPTY;
      }
    }
    this.cache = data;
    this.version += 1;
    return data;
  }

  private write(data: z.output<typeof fileSchema>): void {
    if (this.unreadable) throw new Error(`The channel credential store (${this.unreadable}) exists but could not be opened, so nothing was written over it.`);
    const parsed = fileSchema.parse(data);
    const key = this.key(true)!;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileAtomic(this.file, encryptBrowserState(JSON.stringify(parsed), key), { mode: 0o600 });
    this.cache = parsed;
    this.version += 1;
  }

  private mutate(botId: string, platform: ChannelPlatform, create: boolean, change: (state: StoredChannelAccount) => void): StoredChannelAccount | null {
    const id = validateBotId(botId);
    const kind = actualPlatform(platform);
    const data = structuredClone(this.read());
    const slots = data.bots[id] ?? {};
    const current = slots[kind];
    if (!current && !create) return null;
    const state = current ?? accountSchema.parse({});
    change(state);
    slots[kind] = state;
    data.bots[id] = slots;
    this.write(data);
    return structuredClone(state);
  }

  /** Server-only account state, including the token. Client-facing callers must use `view`. */
  get(botId: string, platform: ChannelPlatform): StoredChannelAccount | null {
    const id = validateBotId(botId);
    const kind = actualPlatform(platform);
    const account = this.read().bots[id]?.[kind];
    return account ? structuredClone(account) : null;
  }

  token(botId: string, platform: ChannelPlatform): string {
    return this.get(botId, platform)?.token ?? "";
  }

  listConnected(): Array<{ botId: string; platform: ChannelPlatform }> {
    const connected: Array<{ botId: string; platform: ChannelPlatform }> = [];
    for (const [botId, slots] of Object.entries(this.read().bots)) {
      for (const platform of ["discord"] as const) {
        if (slots[platform]?.token) connected.push({ botId, platform });
      }
    }
    return connected;
  }

  /** Client-safe summary: identity, policy, connection metadata and last error, never a token. */
  view(botId: string, platform: ChannelPlatform): ChannelAccountView {
    return publicAccount(actualPlatform(platform), this.get(botId, platform));
  }

  setCredentials(botId: string, platform: ChannelPlatform, input: { token: string; identity: ChannelIdentity }): ChannelAccountView {
    const kind = actualPlatform(platform);
    const token = input.token.trim();
    if (!token || token.length > 512) throw new Error("invalid channel token");
    const identity = identitySchema.parse({ ...input.identity, platform: kind });
    const updated = this.mutate(botId, kind, true, (state) => {
      const sameIdentity = state.identity?.platform === identity.platform && state.identity.id === identity.id;
      if (!sameIdentity) {
        delete state.cursor;
        state.conversations = {};
        state.seen = [];
      }
      state.token = token;
      state.identity = identity;
      state.connectedAt = this.now();
      delete state.lastError;
    });
    return publicAccount(kind, updated);
  }

  configure(botId: string, platform: ChannelPlatform, patch: ChannelPolicyPatch): ChannelAccountView {
    const kind = actualPlatform(platform);
    if (patch.requireMention !== undefined && typeof patch.requireMention !== "boolean") throw new Error("requireMention must be true or false");
    const updated = this.mutate(botId, kind, true, (state) => {
      if (patch.allowlist) {
        const current = normalizeAllowlist(state.allowlist);
        state.allowlist = normalizeAllowlist({
          chats: patch.allowlist.chats ?? current.chats,
          ...(patch.allowlist.users !== undefined ? { users: patch.allowlist.users } : current.users !== undefined ? { users: current.users } : {}),
          ...(patch.allowlist.guilds !== undefined ? { guilds: patch.allowlist.guilds } : current.guilds !== undefined ? { guilds: current.guilds } : {}),
        });
      }
      if (patch.requireMention !== undefined) state.requireMention = patch.requireMention;
      state.conversations = state.conversations ?? {};
      state.seen = state.seen ?? [];
    });
    return publicAccount(kind, updated);
  }

  hasSeen(botId: string, platform: ChannelPlatform, keys: readonly string[]): boolean {
    const seen = this.get(botId, platform)?.seen ?? [];
    if (!seen.length || !keys.length) return false;
    const held = new Set(seen);
    return keys.some((key) => held.has(key));
  }

  remember(
    botId: string,
    platform: ChannelPlatform,
    keys: readonly string[],
    conversation?: { key: string; patch: Partial<StoredChannelConversation> },
  ): void {
    const accepted = [...new Set(keys.map((key) => key.trim()).filter((key) => key.length > 0 && key.length <= 300))];
    if (!accepted.length && !conversation) return;
    this.mutate(botId, platform, false, (state) => {
      const fresh = accepted.filter((key) => !state.seen.includes(key));
      if (fresh.length) state.seen = [...state.seen, ...fresh].slice(-MAX_SEEN_KEYS);
      if (conversation) {
        const previous = state.conversations[conversation.key] ?? {};
        state.conversations[conversation.key] = conversationSchema.parse({
          ...previous,
          ...conversation.patch,
          updatedAt: conversation.patch.updatedAt ?? this.now(),
        });
        pruneConversations(state, conversation.key);
      }
    });
  }

  setCursor(botId: string, platform: ChannelPlatform, cursor: unknown): void {
    this.mutate(botId, platform, false, (state) => {
      state.cursor = cursor;
    });
  }

  setConversation(botId: string, platform: ChannelPlatform, key: string, patch: Partial<StoredChannelConversation>): void {
    this.mutate(botId, platform, false, (state) => {
      const previous = state.conversations[key] ?? {};
      state.conversations[key] = conversationSchema.parse({ ...previous, ...patch, updatedAt: patch.updatedAt ?? this.now() });
      pruneConversations(state, key);
    });
  }

  conversationForThread(botId: string, threadId: string): { platform: ChannelPlatform; key: string; conversation: StoredChannelConversation } | null {
    const account = this.read().bots[validateBotId(botId)];
    if (!account) return null;
    for (const platform of ["discord"] as const) {
      for (const [key, conversation] of Object.entries(account[platform]?.conversations ?? {})) {
        if (conversation.threadId === threadId) return { platform, key, conversation: structuredClone(conversation) };
      }
    }
    return null;
  }

  recordError(botId: string, platform: ChannelPlatform, message: string, at = this.now()): void {
    const clean = sanitizeErrorText(message, this.secretValues());
    this.mutate(botId, platform, true, (state) => {
      state.lastError = { at, message: clean };
    });
  }

  clearError(botId: string, platform: ChannelPlatform): void {
    const current = this.get(botId, platform);
    if (!current?.lastError) return;
    this.mutate(botId, platform, false, (state) => {
      delete state.lastError;
    });
  }

  remove(botId: string, platform: ChannelPlatform): void {
    const id = validateBotId(botId);
    const kind = actualPlatform(platform);
    const data = structuredClone(this.read());
    const slots = data.bots[id];
    if (!slots || !slots[kind]) return;
    delete slots[kind];
    if (slots.discord) data.bots[id] = slots;
    else delete data.bots[id];
    this.write(data);
  }

  forgetBot(botId: string): void {
    const id = validateBotId(botId);
    const data = structuredClone(this.read());
    if (!data.bots[id]) return;
    delete data.bots[id];
    this.write(data);
  }

  secretValues(): string[] {
    const values: string[] = [];
    for (const slots of Object.values(this.read().bots)) {
      for (const account of [slots.discord]) if (account?.token) values.push(account.token);
    }
    return values;
  }

  scrub(text: string): string {
    let clean = text;
    for (const token of this.secretValues().filter((value) => value.length >= 8).sort((a, b) => b.length - a.length)) {
      if (clean.includes(token)) clean = clean.split(token).join(HELD_SECRET_MASK);
    }
    return clean;
  }
}

export function createChannelStore(dataDir: string, options: { now?: () => number } = {}): ChannelStore {
  return new ChannelStore(dataDir, options);
}
