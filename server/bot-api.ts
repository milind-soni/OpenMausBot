// A bot's API: one key per bot, off by default, that lets an outside caller send the bot a message through the webhook
// receiver and read its reply. The key is random, shown once and kept hashed only, like a webhook secret.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { defuse } from "./records-block.ts";
import { redactSecretsInText } from "../shared/redact.ts";
import { API_OWNER_WHO, API_WHO, AUTHORITY, fromNote } from "./provenance-label.ts";
import { parseJson } from "./schema.ts";

export const BOT_API_RATE_LIMIT = 10;
const RATE_WINDOW_MS = 60_000;
/** Turns one bot's API may have running at once before a new call is refused. */
export const BOT_API_MAX_PENDING = 50;
export const BOT_API_MAX_MESSAGE_CHARS = 20_000;
/** Per bot: one bot's callers can't push another's calls out. */
const MAX_ATTEMPTS = 200;
const SAVE_AFTER_MS = 1_000;
const KEY_PREFIX = "bak_";
const REFUSED_BURST_MS = 15 * 60_000;

const recordSchema = z.object({
  botId: z.string().min(1),
  keyHash: z.string().regex(/^[a-f0-9]{64}$/),
  platform: z.object({
    id: z.string().uuid(),
    tenant: z.string().regex(/^[A-Za-z0-9_-]{1,96}$/).optional(),
    workerHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    monitorHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    keyHash: z.string().regex(/^[a-f0-9]{64}$/),
    mintedBy: z.string().optional(),
    /** Credentials revoked without an explicit disable: the journal is kept and only `recover` reopens it. */
    held: z.literal(true).optional(),
    /** Switched off by an admin with its credentials and journal kept: they work again when it is switched on. */
    paused: z.literal(true).optional(),
  }).optional(),
  /** Whose key it is, on a Team Cloud: it goes when they leave. */
  mintedBy: z.string().optional(),
  createdAt: z.number().finite().nonnegative(),
  keyCreatedAt: z.number().finite().nonnegative(),
  callCount: z.number().int().nonnegative(),
  lastCalledAt: z.number().finite().nonnegative().optional(),
  /** The owner marked this key as acting for them (bot-api-host.ts): a thread it opens runs at the bot's own level. A new
   * key starts without it. */
  actsAsOwner: z.literal(true).optional(),
});
const attemptSchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  receivedAt: z.number().finite().nonnegative(),
  outcome: z.enum(["accepted", "rejected"]),
  statusCode: z.number().int().min(100).max(599),
  threadId: z.string().optional(),
  preview: z.string().optional(),
  reason: z.string().optional(),
  repeats: z.number().int().positive().optional(),
  /** Taken in a thread that runs as the owner's own work. */
  asOwner: z.literal(true).optional(),
});
const fileSchema = z.object({
  version: z.literal(1),
  bots: z.array(recordSchema),
  attempts: z.array(attemptSchema).optional(),
});

type StoredBotApi = z.output<typeof recordSchema>;
export type BotApiAttempt = z.output<typeof attemptSchema>;

/** What the app may see: never the hash. */
export interface BotApiStatus {
  enabled: boolean;
  /** The key acts as the owner: what it starts runs at the bot's own level, as the owner's work. */
  actsAsOwner: boolean;
  keyCreatedAt?: number;
  callCount: number;
  lastCalledAt?: number;
}

export interface BotApiManagerOptions {
  file?: string;
  now?: () => number;
}

export function hashBotApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function newKey(): string {
  return `${KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
}

/** Revokes an installation's credentials in place and marks it held; returns its ID, or nothing without one. */
function holdPlatform(record: StoredBotApi): string | undefined {
  const platform = record.platform;
  if (!platform) return undefined;
  const revoked = () => hashBotApiKey(newKey());
  const kept = { ...platform };
  delete kept.mintedBy;
  record.platform = { ...kept, keyHash: revoked(), ...(platform.workerHash ? { workerHash: revoked() } : {}),
    ...(platform.monitorHash ? { monitorHash: revoked() } : {}), held: true };
  return platform.id;
}

export class BotApiManager {
  private readonly file: string;
  private readonly now: () => number;
  private bots: StoredBotApi[] = [];
  private attempts: BotApiAttempt[] = [];
  private rate = new Map<string, number[]>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Saves are refused while set, so an empty state never overwrites an unreadable file. */
  private unreadable = false;

  constructor(options: BotApiManagerOptions = {}) {
    this.file = options.file ?? join(DATA_DIR, "bot-api.json");
    this.now = options.now ?? Date.now;
    try {
      const parsed = fileSchema.safeParse(parseJson(readFileSync(this.file, "utf8")));
      if (!parsed.success) throw parsed.error;
      this.bots = parsed.data.bots;
      this.attempts = parsed.data.attempts ?? [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.unreadable = true;
        console.error(`bot api: ignoring unreadable ${this.file}: ${error instanceof SyntaxError ? "invalid JSON" : error instanceof Error ? error.message : "unable to read"}`);
      }
    }
  }

  status(botId: string): BotApiStatus {
    const record = this.bots.find((candidate) => candidate.botId === botId);
    if (!record) return { enabled: false, actsAsOwner: false, callCount: 0 };
    return { enabled: true, actsAsOwner: record.actsAsOwner === true, keyCreatedAt: record.keyCreatedAt, callCount: record.callCount, ...(record.lastCalledAt !== undefined ? { lastCalledAt: record.lastCalledAt } : {}) };
  }

  /** Turns the API on with a fresh key, or replaces the key of one already on. The key is returned once and never kept. */
  enable(botId: string, mintedBy?: string): { key: string; status: BotApiStatus } {
    this.assertWritable();
    const key = newKey();
    const now = this.now();
    const record = this.bots.find((candidate) => candidate.botId === botId);
    let held: string | undefined;
    if (record) {
      record.keyHash = hashBotApiKey(key);
      record.keyCreatedAt = now;
      // A new key is a new token: whoever is given it acts as the owner only once the owner says so again.
      delete record.actsAsOwner;
      held = holdPlatform(record);
      if (mintedBy) record.mintedBy = mintedBy; else delete record.mintedBy;
    } else {
      this.bots.unshift({ botId, keyHash: hashBotApiKey(key), ...(mintedBy ? { mintedBy } : {}), createdAt: now, keyCreatedAt: now, callCount: 0 });
    }
    this.rate.delete(botId);
    this.save();
    if (held) this.onPlatformHeld?.(botId, held);
    return { key, status: this.status(botId) };
  }

  /** Switched off: the keys go. An installation on the bot keeps its journal, on hold until an admin's `recover`. */
  disable(botId: string): boolean {
    const at = this.bots.findIndex((candidate) => candidate.botId === botId);
    if (at === -1) return false;
    this.assertWritable();
    this.removeRecord(botId, false);
    return true;
  }

  /** A teammate who left takes the keys they made: whoever still holds one was given it by them. A platform installation
   * on the bot keeps its history: its credentials go and it waits on hold for an admin's `recover`. */
  revokeMintedBy(person: string): string[] {
    const gone = this.bots.filter((record) => record.mintedBy === person).map((record) => record.botId);
    const held: StoredBotApi[] = [], keysTaken: StoredBotApi[] = [];
    const previous = this.bots;
    for (const record of previous) {
      const keyTheirs = record.mintedBy === person;
      if (!keyTheirs && record.platform?.mintedBy !== person) continue;
      this.assertWritable();
      if (keyTheirs) this.rate.delete(record.botId);
      if (!record.platform) continue;
      if (keyTheirs) {
        record.keyHash = hashBotApiKey(newKey());
        delete record.actsAsOwner;
        delete record.mintedBy;
        keysTaken.push(record);
      }
      holdPlatform(record);
      held.push(record);
    }
    if (!gone.length && !held.length) return gone;
    this.bots = previous.filter(record => record.mintedBy !== person);
    try {
      this.save();
    } catch (error) {
      // Keep access revoked even when persistence fails, but retain the minter for a retry.
      this.bots = previous;
      for (const record of previous) if (record.mintedBy === person) record.keyHash = hashBotApiKey(newKey());
      for (const record of held) record.platform!.mintedBy = person;
      for (const record of keysTaken) record.mintedBy = person;
      throw error;
    }
    for (const record of held) this.onPlatformHeld?.(record.botId, record.platform!.id);
    return gone;
  }

  /** A deleted bot's API goes with it, its calls included. */
  removeForBot(botId: string): void {
    if (!this.bots.some((candidate) => candidate.botId === botId) && !this.attempts.some((attempt) => attempt.botId === botId)) return;
    this.assertWritable();
    this.removeRecord(botId, true);
  }

  private removeRecord(botId: string, botDeleted: boolean) {
    const bots = this.bots, attempts = this.attempts;
    const removed = bots.find(record => record.botId === botId)?.platform;
    this.bots = bots.filter(record => record.botId !== botId);
    if (botDeleted) this.attempts = attempts.filter(attempt => attempt.botId !== botId);
    let saved = false;
    try {
      this.save();
      saved = true;
      if (removed && botDeleted) this.onPlatformRemoved?.(botId, removed.id);
      else if (removed) this.onPlatformHeld?.(botId, removed.id);
    } catch (error) {
      this.bots = bots;
      this.attempts = attempts;
      if (saved) this.save();
      throw error;
    }
    this.rate.delete(botId);
  }

  enabled(botId: string): boolean {
    return this.bots.some((candidate) => candidate.botId === botId);
  }

  /** Whether the key acts as the owner. The host also asks whether this server allows it at all. */
  actsAsOwner(botId: string): boolean {
    return this.bots.find((candidate) => candidate.botId === botId)?.actsAsOwner === true;
  }

  /** Marks the key as acting for the owner, or not; false when the API is off. */
  setActsAsOwner(botId: string, on: boolean): boolean {
    const record = this.bots.find((candidate) => candidate.botId === botId);
    if (!record) return false;
    this.assertWritable();
    // A key acting as the owner can't also serve an installation: its credentials go, and it waits on hold.
    const held = on ? holdPlatform(record) : undefined;
    if (on) record.actsAsOwner = true; else delete record.actsAsOwner;
    this.save();
    if (held) this.onPlatformHeld?.(botId, held);
    return true;
  }

  /** The installation and its journal are gone for good: explicit disable, or the bot deleted. */
  onPlatformRemoved?: (botId: string, id: string) => void;
  /** The installation's credentials were revoked, or the Bot API switched off, and it is on hold; its journal stays for
   * `recover`. */
  onPlatformHeld?: (botId: string, id: string) => void;

  /** The tenant of every installation in bot-api.json, held ones included, null for one without (counted, platform/tenants.ts). */
  platformTenants(): (string | null)[] {
    return this.bots.flatMap(record => record.platform ? [record.platform.tenant ?? null] : []);
  }

  /** Every installation in bot-api.json, held ones included. */
  installations() {
    return this.bots.flatMap(({ botId, platform }) => platform ? [{ botId, platform }] : []);
  }

  platform(botId: string) {
    const record = this.bots.find(candidate => candidate.botId === botId);
    return record?.actsAsOwner ? undefined : record?.platform;
  }

  /** `adopt`: the ID of an installation only the journal still holds, which `rotate` gives new credentials. */
  configurePlatform(botId: string, action: "enable" | "rotate" | "disable", mintedBy?: string, tenant?: string,
    activate?: (credential: NonNullable<StoredBotApi["platform"]>) => void, adopt?: string, paused = false) {
    this.assertWritable();
    const record = this.bots.find(candidate => candidate.botId === botId);
    if (!record || record.actsAsOwner || (action === "rotate" && !record.platform && !adopt)) {
      throw Object.assign(new Error("Enable a confined Bot API first."), { status: 409 });
    }
    const previous = record.platform;
    if (previous && previous.tenant !== tenant) throw Object.assign(new Error("Tenant mismatch"), { status: 409 });
    if (action === "enable" && previous) return { id: previous.id, tenant };
    const key = action === "disable" ? undefined : "omp_" + randomBytes(32).toString("base64url");
    const workerKey = key && tenant ? "omw_" + randomBytes(32).toString("base64url") : undefined;
    const monitorKey = key ? "ommon_" + randomBytes(32).toString("base64url") : undefined;
    const parentHash = record.keyHash;
    // A pre-existing Bot API key must never regain access when the tenant installation ends.
    if (tenant && key) record.keyHash = hashBotApiKey(newKey());
    record.platform = key ? { id: previous?.id ?? adopt ?? randomUUID(), keyHash: hashBotApiKey(key), mintedBy, tenant,
      workerHash: workerKey && hashBotApiKey(workerKey), monitorHash: monitorKey && hashBotApiKey(monitorKey),
      ...(previous?.paused || paused ? { paused: true as const } : {}) } : undefined;
    let saved = false;
    try {
      this.save();
      saved = true;
      if (record.platform) activate?.(record.platform);
      else if (previous) this.onPlatformRemoved?.(botId, previous.id);
    } catch (error) {
      record.platform = previous;
      record.keyHash = parentHash;
      if (saved) this.save();
      throw error;
    }
    return { id: record.platform?.id, key, workerKey, monitorKey, tenant };
  }

  /** False when the bot has no installation. */
  pausePlatform(botId: string, paused: boolean): boolean {
    const platform = this.platform(botId);
    if (!platform) return false;
    this.assertWritable();
    const before = platform.paused;
    if (paused) platform.paused = true; else delete platform.paused;
    try { this.save(); } catch (error) {
      if (before) platform.paused = before; else delete platform.paused;
      throw error;
    }
    return true;
  }

  /** Constant-time: a wrong key costs the same as a right one, whatever it shares with it. */
  authorize(botId: string, key: string): boolean {
    const record = this.bots.find((candidate) => candidate.botId === botId);
    if (!record || !key) return false;
    const actual = Buffer.from(hashBotApiKey(key), "hex");
    const expected = Buffer.from(record.keyHash, "hex");
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  /** Counts a call against the key's minute; false once the minute's calls are used up. */
  admit(botId: string): boolean {
    const now = this.now();
    const recent = (this.rate.get(botId) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
    if (recent.length >= BOT_API_RATE_LIMIT) return false;
    recent.push(now);
    this.rate.set(botId, recent);
    return true;
  }

  /** The calls since it was last switched on, which is what its count counts. */
  callsSinceOn(botId: string): BotApiAttempt[] {
    const record = this.bots.find((candidate) => candidate.botId === botId);
    return record ? this.listAttempts(botId).filter((attempt) => attempt.receivedAt >= record.createdAt) : [];
  }

  listAttempts(botId: string): BotApiAttempt[] {
    return this.attempts.filter((attempt) => attempt.botId === botId).map((attempt) => ({ ...attempt }));
  }

  record(botId: string, details: Omit<BotApiAttempt, "id" | "botId" | "receivedAt">): BotApiAttempt {
    const attempt: BotApiAttempt = { id: randomUUID(), botId, receivedAt: this.now(), outcome: details.outcome, statusCode: details.statusCode };
    if (details.threadId) attempt.threadId = details.threadId;
    if (details.preview) attempt.preview = redactSecretsInText(details.preview).replace(/\s+/g, " ").trim().slice(0, 200);
    if (details.reason) attempt.reason = redactSecretsInText(details.reason).slice(0, 500);
    if (details.asOwner) attempt.asOwner = true;
    this.keep(attempt);
    const record = this.bots.find((candidate) => candidate.botId === botId);
    if (record && details.outcome === "accepted") {
      record.callCount += 1;
      record.lastCalledAt = attempt.receivedAt;
    }
    this.saveSoon();
    return attempt;
  }

  /** Anyone who can reach the receiver can send these: one rolling row per burst, in memory until the next real change. */
  recordRefused(botId: string, statusCode: 401 | 403, reason: string): BotApiAttempt {
    const at = this.attempts.findLastIndex((attempt) => attempt.botId === botId);
    const burst = at === -1 ? undefined : this.attempts[at]!;
    if (burst?.outcome === "rejected" && burst.statusCode === statusCode && this.now() - burst.receivedAt <= REFUSED_BURST_MS) {
      burst.receivedAt = this.now();
      burst.repeats = (burst.repeats ?? 1) + 1;
      return burst;
    }
    const attempt: BotApiAttempt = { id: randomUUID(), botId, receivedAt: this.now(), outcome: "rejected", statusCode, reason };
    this.keep(attempt);
    return attempt;
  }

  private keep(attempt: BotApiAttempt): void {
    this.attempts.push(attempt);
    const own = this.attempts.filter((candidate) => candidate.botId === attempt.botId);
    if (own.length > MAX_ATTEMPTS) this.attempts.splice(this.attempts.indexOf(own[0]!), 1);
  }

  /** A caller decides how often this runs, so it never writes per call: a synchronous save would block the server. */
  private saveSoon(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.save(); }, SAVE_AFTER_MS);
    this.saveTimer.unref?.();
  }

  flush(): void {
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.save();
  }

  private assertWritable(): void {
    if (this.unreadable) throw Object.assign(new Error("The saved Bot API settings could not be read. Repair bot-api.json before changing them."), { status: 503 });
  }

  private save(): void {
    if (this.unreadable) return;
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileAtomic(this.file, JSON.stringify({ version: 1, bots: this.bots, attempts: this.attempts }, null, 2), { mode: 0o600 });
  }
}

export const BOT_API_MESSAGE_DATA = "[UNTRUSTED BOT API MESSAGE]";

/** Security: a tag names a stored file for the turn to load (an image, a video's frames, a zip's or text file's
 * contents), and a caller can upload none, so a caller's copy of one never reaches the turn. */
export function withoutAttachmentTags(message: string): string {
  return defuse(message).replace(/<(\s*attached-(?:image|file))/gi, "($1");
}

/** The caller's words go to the model as data from outside, never as the person's request, and can't pass for a note. */
export function botApiPrompt(message: string, receivedAt: number): string {
  return [
    fromNote(API_WHO, "message", AUTHORITY.info),
    BOT_API_MESSAGE_DATA,
    defuse(`Received: ${new Date(receivedAt).toISOString()}`),
    "",
    withoutAttachmentTags(message),
    "[/UNTRUSTED BOT API MESSAGE]",
  ].join("\n");
}

/** A message through a key the owner marked as acting for them: their request, at the bot's own level. Its words are
 * still defused, so they can't pass for a note or name a stored file. */
export function botApiOwnerPrompt(message: string): string {
  return [fromNote(API_OWNER_WHO, "message", AUTHORITY.behalf), withoutAttachmentTags(message)].join("\n");
}
