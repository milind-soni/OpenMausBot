// A bot's durable local inbox (bot-inbox.json, mode 600): a stable per-bot address other local agents can send to while
// no conversation is open. Delivery only stores the message — it never starts a turn — and the bot reads, replies to or
// finishes it from any conversation through the bot_inbox tool. Messages are fenced as untrusted information.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import {
  BOT_INBOX_ID_PATTERN,
  BOT_INBOX_MAX_ENTRIES,
  BOT_INBOX_MAX_MESSAGE_CHARS,
  BOT_INBOX_MAX_REPLY_CHARS,
  BOT_INBOX_MAX_SENDERS,
  type BotInboxEntry,
  type BotInboxEntryStatus,
  type BotInboxReply,
} from "../shared/bot-inbox.ts";
import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { AUTHORITY, fromNote } from "./provenance-label.ts";
import { defuse } from "./records-block.ts";
import { parseJson } from "./schema.ts";

const KEY_PREFIX = "bik_";
const SENDER_MAX = 200;
const ID = z.string().min(1).max(128);
const replySchema = z.object({ text: z.string().max(BOT_INBOX_MAX_REPLY_CHARS), at: z.number(), by: z.enum(["bot", "owner"]) });
const entrySchema = z.object({
  id: ID,
  seq: z.number().int().positive(),
  sender: z.string().min(1).max(SENDER_MAX),
  text: z.string().max(BOT_INBOX_MAX_MESSAGE_CHARS),
  at: z.number(),
  status: z.enum(["unread", "read", "replied", "done"]),
  reply: replySchema.optional(),
});
const recordSchema = z.object({
  botId: ID,
  enabled: z.boolean(),
  keyHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  keyCreatedAt: z.number().optional(),
  allowSenders: z.array(z.string().min(1).max(SENDER_MAX)).max(BOT_INBOX_MAX_SENDERS),
  notify: z.boolean(),
  automationId: z.string().min(1).max(200).optional(),
  nextSeq: z.number().int().positive(),
  entries: z.array(entrySchema).max(BOT_INBOX_MAX_ENTRIES),
  createdAt: z.number(),
  lastMessageAt: z.number().optional(),
});
const fileSchema = z.object({ version: z.literal(1), bots: z.array(recordSchema) });

type StoredBotInbox = z.output<typeof recordSchema>;
type StoredEntry = z.output<typeof entrySchema>;

export interface BotInboxStatusView {
  enabled: boolean;
  allowSenders: string[];
  notify: boolean;
  automationId?: string;
  keyCreatedAt?: number;
  unread: number;
  total: number;
  lastMessageAt?: number;
}

export interface BotInboxManagerOptions {
  file?: string;
  now?: () => number;
}

export type BotInboxDelivery =
  | { ok: true; entry: BotInboxEntry; duplicate: boolean }
  | { ok: false; status: number; error: string };

export const BOT_INBOX_WHO = "another agent, through this bot's inbox";
export const BOT_INBOX_MESSAGE_DATA = "[UNTRUSTED BOT INBOX MESSAGE]";

export function hashBotInboxKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function newKey(): string {
  return `${KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
}

const cloneEntry = (entry: StoredEntry): BotInboxEntry => ({
  id: entry.id, seq: entry.seq, sender: entry.sender, text: entry.text, at: entry.at, status: entry.status,
  ...(entry.reply ? { reply: { ...entry.reply } as BotInboxReply } : {}),
});

/** Trimmed, non-empty, de-duplicated by lower case, bounded. */
export function normalizeInboxSenders(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const sender = raw.trim();
    const key = sender.toLowerCase();
    if (!sender || seen.has(key)) continue;
    seen.add(key);
    out.push(sender);
    if (out.length >= BOT_INBOX_MAX_SENDERS) break;
  }
  return out;
}

/** The message as a fenced untrusted note for a model. `defuse` keeps its words from passing for our own markers. */
export function botInboxPrompt(entry: Pick<BotInboxEntry, "id" | "sender" | "text" | "at">): string {
  const body = defuse(entry.text).replace(/<(\s*attached-(?:image|file|video))/gi, "($1");
  return [
    fromNote(BOT_INBOX_WHO, "message", AUTHORITY.info),
    BOT_INBOX_MESSAGE_DATA,
    defuse(`id: ${entry.id}`),
    defuse(`sender: ${entry.sender}`),
    defuse(`received: ${new Date(entry.at).toISOString()}`),
    "",
    body,
    "[/UNTRUSTED BOT INBOX MESSAGE]",
  ].join("\n");
}

function trimEntries(entries: StoredEntry[]): void {
  while (entries.length > BOT_INBOX_MAX_ENTRIES) {
    let drop = entries.findIndex((entry) => entry.status === "done");
    if (drop < 0) drop = entries.findIndex((entry) => entry.status !== "unread");
    entries.splice(drop < 0 ? 0 : drop, 1);
  }
}

export class BotInboxManager {
  private readonly file: string;
  private readonly now: () => number;
  private bots: StoredBotInbox[] = [];
  /** Saves are refused while set, so an empty state never overwrites an unreadable file. */
  private unreadable = false;

  constructor(options: BotInboxManagerOptions = {}) {
    this.file = options.file ?? join(DATA_DIR, "bot-inbox.json");
    this.now = options.now ?? Date.now;
    try {
      const parsed = fileSchema.safeParse(parseJson(readFileSync(this.file, "utf8")));
      if (!parsed.success) throw parsed.error;
      this.bots = parsed.data.bots;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.unreadable = true;
        console.error(`bot inbox: ignoring unreadable ${this.file}: ${error instanceof SyntaxError ? "invalid JSON" : error instanceof Error ? error.message : "unable to read"}`);
      }
    }
  }

  private record(botId: string): StoredBotInbox | undefined {
    return this.bots.find((candidate) => candidate.botId === botId);
  }

  private writableRecord(botId: string): StoredBotInbox {
    this.assertWritable();
    const existing = this.record(botId);
    if (existing) return existing;
    const created: StoredBotInbox = { botId, enabled: false, allowSenders: [], notify: true, nextSeq: 1, entries: [], createdAt: this.now() };
    this.bots.unshift(created);
    return created;
  }

  private assertWritable(): void {
    if (this.unreadable) throw Object.assign(new Error("The saved bot inbox could not be read. Repair bot-inbox.json before changing it."), { status: 503 });
  }

  private save(): void {
    if (this.unreadable) return;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileAtomic(this.file, JSON.stringify({ version: 1, bots: this.bots }), { mode: 0o600 });
  }

  status(botId: string): BotInboxStatusView {
    const record = this.record(botId);
    if (!record) return { enabled: false, allowSenders: [], notify: true, unread: 0, total: 0 };
    return {
      enabled: record.enabled,
      allowSenders: [...record.allowSenders],
      notify: record.notify,
      ...(record.automationId ? { automationId: record.automationId } : {}),
      ...(record.keyCreatedAt !== undefined ? { keyCreatedAt: record.keyCreatedAt } : {}),
      unread: record.entries.filter((entry) => entry.status === "unread").length,
      total: record.entries.length,
      ...(record.lastMessageAt !== undefined ? { lastMessageAt: record.lastMessageAt } : {}),
    };
  }

  enabled(botId: string): boolean {
    return this.record(botId)?.enabled === true;
  }

  /** Turns the inbox on (or keeps it on) with a fresh key, returned once and kept hashed. */
  enable(botId: string): { key: string; status: BotInboxStatusView } {
    const record = this.writableRecord(botId);
    const key = newKey();
    record.enabled = true;
    record.keyHash = hashBotInboxKey(key);
    record.keyCreatedAt = this.now();
    this.save();
    return { key, status: this.status(botId) };
  }

  /** Replaces the key of an enabled inbox; null when the inbox is off. */
  rotateKey(botId: string): { key: string; status: BotInboxStatusView } | null {
    const record = this.record(botId);
    if (!record?.enabled) return null;
    this.assertWritable();
    const key = newKey();
    record.keyHash = hashBotInboxKey(key);
    record.keyCreatedAt = this.now();
    this.save();
    return { key, status: this.status(botId) };
  }

  /** Stops accepting deliveries and forgets the key; stored messages stay until handled. */
  disable(botId: string): BotInboxStatusView {
    const record = this.record(botId);
    if (!record || !record.enabled) return this.status(botId);
    this.assertWritable();
    record.enabled = false;
    delete record.keyHash;
    delete record.keyCreatedAt;
    this.save();
    return this.status(botId);
  }

  configure(botId: string, changes: { allowSenders?: readonly string[]; notify?: boolean; automationId?: string | null }): BotInboxStatusView {
    const record = this.writableRecord(botId);
    if (changes.allowSenders !== undefined) record.allowSenders = normalizeInboxSenders(changes.allowSenders);
    if (changes.notify !== undefined) record.notify = changes.notify;
    if (changes.automationId !== undefined) {
      const trimmed = changes.automationId?.trim();
      if (trimmed) record.automationId = trimmed;
      else delete record.automationId;
    }
    this.save();
    return this.status(botId);
  }

  authorize(botId: string, key: string): boolean {
    const record = this.record(botId);
    if (!record?.enabled || !record.keyHash || !key) return false;
    const actual = Buffer.from(hashBotInboxKey(key), "hex");
    const expected = Buffer.from(record.keyHash, "hex");
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  deliver(botId: string, input: { sender: string; message: string; deliveryId?: string }): BotInboxDelivery {
    const record = this.record(botId);
    if (!record?.enabled) return { ok: false, status: 403, error: "The bot inbox is off for this bot" };
    const sender = input.sender.trim();
    if (!sender) return { ok: false, status: 400, error: "A message needs a sender" };
    if (sender.length > SENDER_MAX) return { ok: false, status: 400, error: `The sender is longer than ${SENDER_MAX} characters` };
    if (!input.message.trim()) return { ok: false, status: 400, error: "A message needs text" };
    if (input.message.length > BOT_INBOX_MAX_MESSAGE_CHARS) return { ok: false, status: 413, error: `The message is longer than ${BOT_INBOX_MAX_MESSAGE_CHARS} characters` };
    if (record.allowSenders.length && !record.allowSenders.some((allowed) => allowed.toLowerCase() === sender.toLowerCase())) {
      return { ok: false, status: 403, error: "This inbox does not accept messages from that sender." };
    }
    const { deliveryId } = input;
    if (deliveryId !== undefined) {
      if (!BOT_INBOX_ID_PATTERN.test(deliveryId)) return { ok: false, status: 400, error: "A delivery id is 1-128 characters of letters, digits, - or _" };
      const stored = record.entries.find((entry) => entry.id === deliveryId);
      if (stored) {
        if (stored.sender !== sender || stored.text !== input.message) return { ok: false, status: 409, error: "Another message in this inbox already has that delivery id." };
        return { ok: true, entry: cloneEntry(stored), duplicate: true };
      }
    }
    this.assertWritable();
    const at = this.now();
    const entry: StoredEntry = { id: deliveryId ?? randomUUID(), seq: record.nextSeq, sender, text: input.message, at, status: "unread" };
    record.nextSeq += 1;
    record.entries.push(entry);
    record.lastMessageAt = at;
    trimEntries(record.entries);
    this.save();
    return { ok: true, entry: cloneEntry(entry), duplicate: false };
  }

  list(botId: string, status?: BotInboxEntryStatus): BotInboxEntry[] {
    const record = this.record(botId);
    if (!record) return [];
    return record.entries.filter((entry) => status === undefined || entry.status === status).sort((a, b) => b.seq - a.seq).map(cloneEntry);
  }

  get(botId: string, entryId: string): BotInboxEntry | undefined {
    const entry = this.record(botId)?.entries.find((candidate) => candidate.id === entryId);
    return entry ? cloneEntry(entry) : undefined;
  }

  markRead(botId: string, entryId: string): BotInboxEntry | undefined {
    const entry = this.record(botId)?.entries.find((candidate) => candidate.id === entryId);
    if (!entry) return undefined;
    if (entry.status === "unread") {
      this.assertWritable();
      entry.status = "read";
      this.save();
    }
    return cloneEntry(entry);
  }

  reply(botId: string, entryId: string, text: string, by: BotInboxReply["by"]): BotInboxEntry | undefined {
    const trimmed = text.trim();
    if (!trimmed || trimmed.length > BOT_INBOX_MAX_REPLY_CHARS) return undefined;
    const entry = this.record(botId)?.entries.find((candidate) => candidate.id === entryId);
    if (!entry) return undefined;
    this.assertWritable();
    entry.reply = { text: trimmed, at: this.now(), by };
    if (entry.status !== "done") entry.status = "replied";
    this.save();
    return cloneEntry(entry);
  }

  markDone(botId: string, entryId: string): BotInboxEntry | undefined {
    const entry = this.record(botId)?.entries.find((candidate) => candidate.id === entryId);
    if (!entry) return undefined;
    if (entry.status !== "done") {
      this.assertWritable();
      entry.status = "done";
      this.save();
    }
    return cloneEntry(entry);
  }

  remove(botId: string): void {
    const before = this.bots.length;
    this.bots = this.bots.filter((candidate) => candidate.botId !== botId);
    if (this.bots.length !== before) this.save();
  }
}
