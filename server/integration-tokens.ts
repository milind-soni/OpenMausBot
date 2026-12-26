import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import {
  INTEGRATION_ACTIONS,
  INTEGRATION_TOKEN_DEFAULT_RATE_LIMIT,
  INTEGRATION_TOKEN_MAX_BOTS,
  INTEGRATION_TOKEN_MAX_EXPIRY_DAYS,
  INTEGRATION_TOKEN_MAX_RATE_LIMIT,
  INTEGRATION_TOKEN_PREFIX,
  type IntegrationAction,
  type IntegrationAuditEntry,
  type IntegrationTokenSummary,
} from "../shared/integration-api.ts";
import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { redactSecretsInText } from "../shared/redact.ts";
import { parseJson } from "./schema.ts";

const BOT_ID = /^[\w-]{1,128}$/;
const RATE_WINDOW_MS = 60_000;
const SAVE_AFTER_MS = 1_000;
const MAX_AUDIT = 2_000;
const MAX_TOKEN_LENGTH = 200;
const PREFIX_CHARS = INTEGRATION_TOKEN_PREFIX.length + 6;
const DAY_MS = 24 * 60 * 60_000;

const actionSchema = z.enum(INTEGRATION_ACTIONS);
const storedTokenSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(80),
  keyHash: z.string().regex(/^[a-f0-9]{64}$/),
  prefix: z.string().min(1).max(40),
  botIds: z.array(z.string().regex(BOT_ID)).min(1).max(INTEGRATION_TOKEN_MAX_BOTS),
  actions: z.array(actionSchema).min(1).max(INTEGRATION_ACTIONS.length),
  createdAt: z.number().finite().nonnegative(),
  expiresAt: z.number().finite().nonnegative().optional(),
  revokedAt: z.number().finite().nonnegative().optional(),
  rateLimitPerMinute: z.number().int().min(1).max(INTEGRATION_TOKEN_MAX_RATE_LIMIT),
  useCount: z.number().int().nonnegative(),
  lastUsedAt: z.number().finite().nonnegative().optional(),
});
const auditSchema = z.object({
  id: z.string().uuid(),
  tokenId: z.string().uuid(),
  at: z.number().finite().nonnegative(),
  method: z.string().min(1).max(16),
  path: z.string().min(1).max(300),
  botId: z.string().regex(BOT_ID).optional(),
  action: actionSchema.optional(),
  statusCode: z.number().int().min(100).max(599),
  outcome: z.enum(["accepted", "rejected"]),
  reason: z.string().max(200).optional(),
});
const fileSchema = z.object({
  version: z.literal(1),
  enabled: z.boolean().default(false),
  tokens: z.array(storedTokenSchema),
  audit: z.array(auditSchema).optional(),
});

type StoredToken = z.output<typeof storedTokenSchema>;

export interface IntegrationTokenManagerOptions {
  file?: string;
  now?: () => number;
}

export interface IntegrationTokenCreateInput {
  name: string;
  botIds: readonly string[];
  actions: readonly IntegrationAction[];
  expiresAt?: number;
  rateLimitPerMinute?: number;
}

export interface IntegrationTokenCreated {
  secret: string;
  token: IntegrationTokenSummary;
}

export interface IntegrationScopeRequirement {
  botId?: string;
  action?: IntegrationAction;
}

export interface IntegrationAuditLocation {
  method: string;
  path: string;
}

export type IntegrationAuthErrorCode =
  | "integration_api_disabled"
  | "invalid_token"
  | "token_expired"
  | "token_revoked"
  | "forbidden_scope"
  | "rate_limited"
  | "storage_unreadable";

export type IntegrationAuthorization =
  | {
    ok: true;
    token: IntegrationTokenSummary;
    complete(statusCode: number, options?: { reason?: string }): void;
  }
  | {
    ok: false;
    status: 401 | 403 | 429 | 503;
    code: IntegrationAuthErrorCode;
    error: string;
    retryAfterSeconds?: number;
  };

export interface IntegrationUseDetails extends IntegrationAuditLocation {
  botId?: string;
  action?: IntegrationAction;
  statusCode: number;
  outcome: "accepted" | "rejected";
  reason?: string;
}

export function hashIntegrationToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function newSecret(): string {
  return `${INTEGRATION_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

function requestError(message: string, code = "invalid_request"): Error {
  return Object.assign(new Error(message), { status: 400, code });
}

function publicToken(record: StoredToken): IntegrationTokenSummary {
  return {
    id: record.id,
    name: record.name,
    prefix: record.prefix,
    botIds: [...record.botIds],
    actions: [...record.actions],
    createdAt: record.createdAt,
    ...(record.expiresAt === undefined ? {} : { expiresAt: record.expiresAt }),
    ...(record.revokedAt === undefined ? {} : { revokedAt: record.revokedAt }),
    rateLimitPerMinute: record.rateLimitPerMinute,
    useCount: record.useCount,
    ...(record.lastUsedAt === undefined ? {} : { lastUsedAt: record.lastUsedAt }),
  };
}

function cleanPath(path: string): string {
  const withoutQuery = path.split("?")[0] ?? "/";
  const clean = withoutQuery.replace(/[\p{Cc}\p{Cf}]/gu, "");
  return (clean.startsWith("/") ? clean : `/${clean}`).slice(0, 300) || "/";
}

function cleanMethod(method: string): string {
  return method.toUpperCase().replace(/[^A-Z]/g, "").slice(0, 16) || "GET";
}

function cleanReason(reason: string): string {
  return redactSecretsInText(reason).replace(/\s+/g, " ").trim().slice(0, 200);
}

function normalizedBotIds(raw: readonly string[]): string[] {
  const ids = [...new Set(raw.map((id) => id.trim()))];
  if (!ids.length) throw requestError("Choose at least one bot for this token.");
  if (ids.length > INTEGRATION_TOKEN_MAX_BOTS) throw requestError(`A token can cover at most ${INTEGRATION_TOKEN_MAX_BOTS} bots.`);
  if (ids.some((id) => !BOT_ID.test(id))) throw requestError("Bot ids may contain only letters, digits, underscores and hyphens.");
  return ids;
}

function normalizedActions(raw: readonly IntegrationAction[]): IntegrationAction[] {
  const actions = [...new Set(raw)];
  if (!actions.length) throw requestError("Choose at least one action for this token.");
  if (actions.some((action) => !(INTEGRATION_ACTIONS as readonly string[]).includes(action))) throw requestError("Unknown integration action.");
  return actions;
}

export function integrationTokenAllows(
  token: Pick<IntegrationTokenSummary, "botIds" | "actions">,
  requirement: IntegrationScopeRequirement,
): boolean {
  if (requirement.botId !== undefined && !token.botIds.includes(requirement.botId)) return false;
  if (requirement.action !== undefined && !token.actions.includes(requirement.action)) return false;
  return true;
}

export function authorizeIntegrationRequest(
  manager: IntegrationTokenManager,
  authorization: string | string[] | undefined,
  requirement: IntegrationScopeRequirement,
  location: IntegrationAuditLocation,
): IntegrationAuthorization {
  const raw = Array.isArray(authorization) ? authorization[0] : authorization;
  const match = typeof raw === "string" ? /^Bearer\s+(\S+)$/i.exec(raw.trim()) : null;
  const secret = match?.[1];
  if (!secret) return { ok: false, status: 401, code: "invalid_token", error: "Send Authorization: Bearer <token>." };
  return manager.authorize(secret, requirement, location);
}

export class IntegrationTokenManager {
  private readonly file: string;
  private readonly now: () => number;
  private enabled = false;
  private tokens: StoredToken[] = [];
  private audit: IntegrationAuditEntry[] = [];
  private readonly rate = new Map<string, number[]>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private unreadable = false;

  constructor(options: IntegrationTokenManagerOptions = {}) {
    this.file = options.file ?? join(DATA_DIR, "integration-tokens.json");
    this.now = options.now ?? Date.now;
    try {
      const parsed = fileSchema.safeParse(parseJson(readFileSync(this.file, "utf8")));
      if (!parsed.success) throw parsed.error;
      this.enabled = parsed.data.enabled;
      this.tokens = parsed.data.tokens;
      this.audit = parsed.data.audit ?? [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.unreadable = true;
        console.error(`integration tokens: ignoring unreadable ${this.file}: ${error instanceof SyntaxError ? "invalid JSON" : error instanceof Error ? error.message : "unable to read"}`);
      }
    }
  }

  status(): { enabled: boolean; tokens: IntegrationTokenSummary[] } {
    return { enabled: this.enabled, tokens: this.list() };
  }

  list(): IntegrationTokenSummary[] {
    return this.tokens.map(publicToken);
  }

  setEnabled(enabled: boolean): boolean {
    if (typeof enabled !== "boolean") throw requestError("enabled must be true or false.");
    this.assertWritable();
    if (this.enabled === enabled) return this.enabled;
    const previous = this.enabled;
    this.enabled = enabled;
    try {
      this.save();
      return this.enabled;
    } catch (error) {
      this.enabled = previous;
      throw error;
    }
  }

  create(input: IntegrationTokenCreateInput): IntegrationTokenCreated {
    this.assertWritable();
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 80 || /[\p{Cc}\p{Cf}]/u.test(name)) throw requestError("Give the token a name of 1 to 80 characters.");
    const botIds = normalizedBotIds(Array.isArray(input.botIds) ? input.botIds : []);
    const actions = normalizedActions(Array.isArray(input.actions) ? input.actions : []);
    const now = this.now();
    let expiresAt: number | undefined;
    if (input.expiresAt !== undefined) {
      if (!Number.isFinite(input.expiresAt) || input.expiresAt <= now || input.expiresAt > now + INTEGRATION_TOKEN_MAX_EXPIRY_DAYS * DAY_MS) {
        throw requestError(`The token expiry must be in the future and no more than ${INTEGRATION_TOKEN_MAX_EXPIRY_DAYS} days away.`);
      }
      expiresAt = input.expiresAt;
    }
    const rateLimitPerMinute = input.rateLimitPerMinute ?? INTEGRATION_TOKEN_DEFAULT_RATE_LIMIT;
    if (!Number.isInteger(rateLimitPerMinute) || rateLimitPerMinute < 1 || rateLimitPerMinute > INTEGRATION_TOKEN_MAX_RATE_LIMIT) {
      throw requestError(`The rate limit must be between 1 and ${INTEGRATION_TOKEN_MAX_RATE_LIMIT} calls per minute.`);
    }
    const secret = newSecret();
    const record: StoredToken = {
      id: randomUUID(),
      name,
      keyHash: hashIntegrationToken(secret),
      prefix: secret.slice(0, PREFIX_CHARS),
      botIds,
      actions,
      createdAt: now,
      ...(expiresAt === undefined ? {} : { expiresAt }),
      rateLimitPerMinute,
      useCount: 0,
    };
    this.tokens.unshift(record);
    try {
      this.save();
      return { secret, token: publicToken(record) };
    } catch (error) {
      this.tokens = this.tokens.filter((candidate) => candidate.id !== record.id);
      throw error;
    }
  }

  revoke(id: string): IntegrationTokenSummary | undefined {
    const record = this.tokens.find((candidate) => candidate.id === id);
    if (!record) return undefined;
    if (record.revokedAt !== undefined) return publicToken(record);
    this.assertWritable();
    const previous = record.revokedAt;
    record.revokedAt = this.now();
    try {
      this.save();
    } catch (error) {
      if (previous === undefined) delete record.revokedAt; else record.revokedAt = previous;
      throw error;
    }
    this.rate.delete(record.id);
    return publicToken(record);
  }

  removeBot(botId: string): IntegrationTokenSummary[] {
    const affected = this.tokens.filter((candidate) => candidate.botIds.includes(botId) && candidate.revokedAt === undefined);
    if (!affected.length) return [];
    this.assertWritable();
    const previous = this.tokens.map((candidate) => ({ ...candidate, botIds: [...candidate.botIds], actions: [...candidate.actions] }));
    const now = this.now();
    for (const record of affected) {
      record.botIds = record.botIds.filter((id) => id !== botId);
      if (!record.botIds.length) {
        record.revokedAt = now;
        this.rate.delete(record.id);
      }
    }
    try {
      this.save();
    } catch (error) {
      this.tokens = previous;
      throw error;
    }
    return affected.map(publicToken);
  }

  authorize(
    secret: string | undefined,
    requirement: IntegrationScopeRequirement = {},
    location: IntegrationAuditLocation = { method: "GET", path: "/" },
  ): IntegrationAuthorization {
    if (this.unreadable) {
      return { ok: false, status: 503, code: "storage_unreadable", error: "The saved integration token settings could not be read." };
    }
    if (!this.enabled) {
      return { ok: false, status: 403, code: "integration_api_disabled", error: "The integration API is disabled." };
    }
    const record = this.findToken(secret);
    if (!record) return { ok: false, status: 401, code: "invalid_token", error: "Invalid API token." };
    const reject = (status: 401 | 403 | 429, code: IntegrationAuthErrorCode, error: string, retryAfterSeconds?: number): IntegrationAuthorization => {
      this.recordUse(record.id, {
        ...location,
        ...(requirement.botId === undefined ? {} : { botId: requirement.botId }),
        ...(requirement.action === undefined ? {} : { action: requirement.action }),
        statusCode: status,
        outcome: "rejected",
        reason: code,
      });
      return { ok: false, status, code, error, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) };
    };
    if (record.revokedAt !== undefined) return reject(401, "token_revoked", "This API token has been revoked.");
    if (record.expiresAt !== undefined && record.expiresAt <= this.now()) return reject(401, "token_expired", "This API token has expired.");
    if (!integrationTokenAllows(record, requirement)) {
      return reject(403, "forbidden_scope", "This API token is not allowed to perform that action for this bot.");
    }
    const admission = this.admit(record);
    if (!admission.ok) {
      return reject(429, "rate_limited", "Too many requests for this API token. Try again soon.", admission.retryAfterSeconds);
    }
    const token = publicToken(record);
    let finished = false;
    return {
      ok: true,
      token,
      complete: (statusCode, options = {}) => {
        if (finished) return;
        finished = true;
        this.recordUse(token.id, {
          ...location,
          ...(requirement.botId === undefined ? {} : { botId: requirement.botId }),
          ...(requirement.action === undefined ? {} : { action: requirement.action }),
          statusCode,
          outcome: statusCode < 400 ? "accepted" : "rejected",
          ...(options.reason === undefined ? {} : { reason: options.reason }),
        });
      },
    };
  }

  recordUse(tokenId: string, details: IntegrationUseDetails): IntegrationAuditEntry | undefined {
    const record = this.tokens.find((candidate) => candidate.id === tokenId);
    if (!record) return undefined;
    const at = this.now();
    const statusCode = Number.isInteger(details.statusCode) && details.statusCode >= 100 && details.statusCode <= 599 ? details.statusCode : 500;
    const outcome = details.outcome === "accepted" ? "accepted" : "rejected";
    const entry: IntegrationAuditEntry = {
      id: randomUUID(),
      tokenId,
      at,
      method: cleanMethod(details.method),
      path: cleanPath(details.path),
      ...(details.botId && BOT_ID.test(details.botId) ? { botId: details.botId } : {}),
      ...(details.action && INTEGRATION_ACTIONS.includes(details.action) ? { action: details.action } : {}),
      statusCode,
      outcome,
      ...(details.reason ? { reason: cleanReason(details.reason) } : {}),
    };
    if (outcome === "accepted") {
      record.useCount += 1;
      record.lastUsedAt = at;
    }
    this.audit.push(entry);
    if (this.audit.length > MAX_AUDIT) this.audit.splice(0, this.audit.length - MAX_AUDIT);
    this.saveSoon();
    return { ...entry };
  }

  listAudit(options: { tokenId?: string; limit?: number } = {}): IntegrationAuditEntry[] {
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    return this.audit
      .filter((entry) => options.tokenId === undefined || entry.tokenId === options.tokenId)
      .slice(-limit)
      .reverse()
      .map((entry) => ({ ...entry }));
  }

  flush(): void {
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.save();
  }

  close(): void {
    this.flush();
  }

  private findToken(secret: string | undefined): StoredToken | undefined {
    if (typeof secret !== "string" || secret.length > MAX_TOKEN_LENGTH || !secret.startsWith(INTEGRATION_TOKEN_PREFIX)) return undefined;
    const digest = createHash("sha256").update(secret).digest();
    let matched: StoredToken | undefined;
    for (const token of this.tokens) {
      const stored = Buffer.from(token.keyHash, "hex");
      if (stored.length === digest.length && timingSafeEqual(stored, digest)) matched = token;
    }
    return matched;
  }

  private admit(record: StoredToken): { ok: true } | { ok: false; retryAfterSeconds: number } {
    const now = this.now();
    const recent = (this.rate.get(record.id) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
    if (recent.length >= record.rateLimitPerMinute) {
      this.rate.set(record.id, recent);
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((recent[0]! + RATE_WINDOW_MS - now) / 1000)) };
    }
    recent.push(now);
    this.rate.set(record.id, recent);
    return { ok: true };
  }

  private saveSoon(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.save(); }, SAVE_AFTER_MS);
    this.saveTimer.unref?.();
  }

  private assertWritable(): void {
    if (this.unreadable) {
      throw Object.assign(new Error("The saved integration token settings could not be read. Repair integration-tokens.json before changing them."), { status: 503 });
    }
  }

  private save(): void {
    if (this.unreadable) return;
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileAtomic(this.file, JSON.stringify({ version: 1, enabled: this.enabled, tokens: this.tokens, audit: this.audit }, null, 2), { mode: 0o600 });
  }
}
