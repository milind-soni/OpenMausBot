// Pairing codes (60-bit, single use, 10 min unless asked for up to a day), sessions (256-bit, only the sha256 stored) and stream tickets (EventSource cannot set headers).
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import { teamSessionExpiresAt, type TeamMember, type TeamRole } from "./cloud-team.ts";
import {
  formatPairingCode,
  normalizePairingCode,
  PAIRING_CODE_ALPHABET,
  PAIRING_CODE_LENGTH,
  PAIRING_CREDENTIAL_PREFIX,
  PAIRING_INPUT_PROBLEM_CODE,
  PAIRING_INPUT_PROBLEM_KEY,
  readPairingInput,
  type PairingErrorCode,
} from "../shared/pairing-code.ts";
import { userError, type UserError } from "./user-errors.ts";
import { inferSessionDeviceKind, type SessionClientPlatform, type SessionDeviceKind } from "../shared/session-device.ts";
import { INSTALLATION_PATTERN, isInstallation, SESSION_END_REASONS, type SessionEndCode, type SessionEndReason } from "../shared/session-end.ts";
import { LINK_LIMITS } from "../shared/browser-link.ts";

export type Scope = "admin" | "client";
export const SCOPES: readonly Scope[] = ["admin", "client"];

export { formatPairingCode, normalizePairingCode, PAIRING_CODE_ALPHABET, PAIRING_CODE_LENGTH, PAIRING_CREDENTIAL_PREFIX };
export const PAIRING_CODE_TTL_MS = 10 * 60_000;
export const PAIRING_CODE_MAX_TTL_MS = 24 * 3_600_000;
/** Not clamped: an invalid value falls back to the default, so a typo never becomes a policy. */
export function daysMs(value: string | undefined, fallbackDays: number): number {
  const days = Number(value);
  const ok = Number.isInteger(days) && days >= 1 && days <= 3650;
  return (ok ? days : fallbackDays) * 24 * 60 * 60_000;
}
/** OMB_SESSION_TTL_DAYS (default 30): a session used with half its term or less left renews for the full term. */
export const SESSION_TTL_MS = daysMs(process.env.OMB_SESSION_TTL_DAYS, 30);
/** OMB_SESSION_MAX_DAYS (default 180): renewal never passes this, so a stolen cookie has a bounded life. */
export const SESSION_MAX_AGE_MS = daysMs(process.env.OMB_SESSION_MAX_DAYS, 180);
export const SESSION_RENEW_WHEN_LEFT_MS = SESSION_TTL_MS / 2;
/** A team session the roster check keeps alive was used within this long. */
const TEAM_ACTIVE_MS = 60 * 60_000;

export function cookieMaxAgeSeconds(session: { expiresAt: number }, now = Date.now()): number {
  return Math.max(1, Math.floor((session.expiresAt - now) / 1000));
}
export const STREAM_TICKET_TTL_MS = 5 * 60_000;
type Lockout = { readonly failures: number; readonly windowMs: number; readonly lockMs: number };
/** Slow-down only: a 60-bit code cannot be guessed online in a day, and sources are shared (NAT), so the lock stays short. */
export const PAIRING_LOCKOUT: Lockout = { failures: 5, windowMs: 5 * 60_000, lockMs: 5 * 60_000 };
/** Everything else a source can get wrong here: an email sign-in, a Cloud home's request signature. */
export const LOCKOUT: Lockout = { failures: 10, windowMs: 60_000, lockMs: 60_000 };
type Failures = Map<string, { count: number; windowStart: number; lockedUntil: number }>;
/** Behind a proxy that names no client, every visitor arrives as loopback (or over IPC, "unknown"). Locking that address
 * would let a stranger lock the owner out, so their wrong codes burn the open codes instead and a new one is made. */
const UNNAMED_SOURCES = "unnamed sources";
function unnamedSource(source: string): boolean {
  return source === "unknown" || source === "::1" || /^(?:::ffff:)?127\./.test(source);
}
/** A consumed code re-presented with the same client-made attempt id gets the same answer; sharing an address is not enough. */
export const EXCHANGE_REPLAY_MS = 60_000;
export const MAX_STREAM_TICKETS_PER_SESSION = 5;

/** A ticket opens one connection a browser can't send a bearer to: the event stream, or MausBot's browser link. The gate
 * redeems each only on its own path. */
export type TicketPurpose = "events" | "extension-link";
const TICKETS: Record<TicketPurpose, { prefix: string; ttlMs: number; perSession: number }> = {
  events: { prefix: "omb_tick_", ttlMs: STREAM_TICKET_TTL_MS, perSession: MAX_STREAM_TICKETS_PER_SESSION },
  "extension-link": { prefix: "omb_link_", ttlMs: LINK_LIMITS.ticketMs, perSession: LINK_LIMITS.ticketsPerSession },
};
type Ticket = { sessionId: string; purpose: TicketPurpose; tokenHash: string; installation?: string; expiresAt: number };
const LAST_SEEN_WRITE_INTERVAL_MS = 60_000;
/** How long, and how many, ended sessions are remembered by digest, so their credential's 401 can say why. */
export const ENDED_KEEP_MS = 30 * 24 * 3_600_000;
export const ENDED_MAX = 10_000;

const scopeSchema = z.enum(["admin", "client"]);

const sessionSchema = z.object({
  id: z.string().min(1),
  tokenHash: z.string().length(64),
  label: z.string().max(80),
  scopes: z.array(scopeSchema).min(1),
  createdAt: z.number(),
  lastSeenAt: z.number(),
  expiresAt: z.number(),
  userId: z.string().max(256).optional(),
  email: z.string().max(320).optional(),
  /** `portal`: set only by the internal verified-portal issuance path. `team`: the Admin's signed member claim on a
   * Team Cloud. Never by email or pairing input. */
  membershipAuthority: z.enum(["portal", "team"]).optional(),
  /** A Team Cloud session's role in the team, from the Admin's claim. */
  teamRole: z.enum(["owner", "admin", "member"]).optional(),
  /** A team session opened with a code its member made (their phone): when the Admin last vouched for that member. The
   * session ends within the hour of it; each new Admin-signed pairing of the same member, in the same role, moves it. */
  memberCheckedAt: z.number().optional(),
  /** A team session the Admin's roster check (cloud-team-roster.ts) last found its member in the team, at this role: it ends
   * within the hour of that, so a browser or app in use stays signed in with no new pairing. */
  vouchedAt: z.number().optional(),
  /** A browser sign-in (PairingCode `browser`): accepted only as its browser's cookie, never as a bearer token. */
  cookieOnly: z.literal(true).optional(),
  owner: z.string().max(254).optional(),
  /** A Team Cloud's sign-in for moving one bot in (server/team-move-in.ts): it reaches that bot's move routes only. */
  moveIn: z.string().regex(/^[\w-]{1,128}$/).optional(),
  /** An access token for a script (`openmausbot token create`): it ends at expiresAt and never renews. */
  token: z.literal(true).optional(),
  /** Issued for a few minutes (`issue`'s `expiresInMs`): it ends at expiresAt and never renews. */
  fixedTerm: z.literal(true).optional(),
  /** Chosen at pairing from platform, user agent, or label heuristics — not from an arbitrary display name alone. Display
   * only (the device list's icon and group): a kind this version doesn't know reads as none, so the file still loads. */
  deviceKind: z.enum(["phone", "laptop", "desktop"]).optional().catch(undefined),
  /** Opened with a link made for this home network address: while any such session lives, this computer answers there. */
  homeAddress: z.string().max(64).optional().catch(undefined),
  /** Who the link that opened it was made for when sharing this computer: the person's own computer or browser, or
   * someone else. Security: a `guest` session never holds admin, and while one lives this server is no single-owner
   * home (own-home.ts `guests`). */
  audience: z.enum(["own", "guest"]).optional().catch(undefined),
  /** The same device paired again (it presented its previous session's cookie): that session ended for this one. */
  pairedAgainAt: z.number().optional(),
  /** The copy of MausBot this session belongs to, from the code it redeemed. */
  installation: z.string().regex(INSTALLATION_PATTERN).optional().catch(undefined),
});

const endedSchema = z.object({ tokenHash: z.string().length(64), reason: z.enum(SESSION_END_REASONS), at: z.number() });
/** Security: an installation removed here stays removed for renewal codes until a code issued without renewal pairs it again. */
const removedSchema = z.object({ installation: z.string().regex(INSTALLATION_PATTERN), at: z.number() });
const fileSchema = z.object({
  version: z.literal(1), sessions: z.array(sessionSchema),
  ended: z.array(endedSchema).optional().catch(undefined), removedInstallations: z.array(removedSchema).optional().catch(undefined),
});

export type SessionRecord = z.infer<typeof sessionSchema>;

/** What the UI may see: never the hash. */
export interface PublicSession {
  id: string;
  label: string;
  scopes: Scope[];
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  email?: string;
  owner?: string;
  teamRole?: TeamRole;
  token?: true;
  /** Who this device belongs to, when the server can tell and it is not just the device's own label. */
  person?: string;
  deviceKind?: SessionDeviceKind;
  reach?: ShareReach;
  audience?: ShareAudience;
  pairedAgainAt?: number;
  /** The copy of MausBot it belongs to: the Devices list shows and removes one installation as one device. */
  installation?: string;
}

/** Made for the home network: the listener stays open on its address while the link or its device lives. */
export type ShareReach = "lan";
export type ShareAudience = "own" | "guest";

export interface PairingCode {
  id: string;
  codeHash: string;
  credentialHash: string;
  scopes: Scope[];
  label: string;
  createdAt: number;
  expiresAt: number;
  /** Only a browser sign-in redeems it, only by its credential, and a browser sign-in redeems no other window. */
  browser?: true;
  owner?: string;
  /** A Team Cloud's pairing: the Admin's signed member claim, bound to the session it opens. */
  member?: TeamMember;
  /** A code a member made from their own session: when the Admin last vouched for them. Absent on the Admin's own. */
  memberCheckedAt?: number;
  /** The session it opens is an access token that lasts exactly this long. */
  tokenTtlMs?: number;
  /** The home network address the link names, which this computer answers on while the link or its device lives. */
  homeAddress?: string;
  audience?: ShareAudience;
  /** Only an exchange that presents this installation redeems it; any other is a wrong code. */
  installation?: string;
  /** Issued to renew a copy of MausBot's access without a click: refused while that installation is removed here. */
  renewal?: true;
  /** A member's own code (from their email session): the session it opens is that member's, under the live sign-in list. */
  account?: { email: string; userId?: string };
  /** The one-click page's S256 PKCE challenge: only an exchange that presents its verifier redeems the code. */
  challenge?: string;
}

export interface PublicPairing {
  id: string;
  label: string;
  scopes: Scope[];
  createdAt: number;
  expiresAt: number;
  reach?: ShareReach;
  audience?: ShareAudience;
}

export type ExchangeResult =
  | { ok: true; token: string; session: PublicSession }
  | ({ ok: false; status: 400 | 401 | 403 | 429; code: PairingErrorCode } & UserError);

/** What the listeners hear about a session just opened. `pairingLabel`: the label the admin gave the code it redeemed
 * (empty for a sign-in and a script token), never the device's own label. */
export type IssuedSession = Pick<SessionRecord, "id" | "scopes" | "email" | "teamRole" | "membershipAuthority"> & { pairingLabel: string };

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const PKCE = /^[A-Za-z0-9_-]{43}$/;
const pkceChallengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
/** The English fallback's clock; a client words `until` in its own time zone. */
const utcClock = (at: number) => `${new Date(at).toISOString().slice(11, 16)} UTC`;

function deviceLabel(value: string | undefined): string {
  return (value ?? "").replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "").trim();
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function sameDigest(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** 12 symbols, rejection-sampled so every symbol is equally likely. */
export function generatePairingCode(): string {
  const limit = Math.floor(256 / PAIRING_CODE_ALPHABET.length) * PAIRING_CODE_ALPHABET.length;
  let code = "";
  while (code.length < PAIRING_CODE_LENGTH) {
    for (const byte of randomBytes(PAIRING_CODE_LENGTH)) {
      if (byte >= limit) continue;
      code += PAIRING_CODE_ALPHABET[byte % PAIRING_CODE_ALPHABET.length];
      if (code.length === PAIRING_CODE_LENGTH) break;
    }
  }
  return code;
}

/** 9 + 43 characters: the Android companion checks that length exactly. */
export function generatePairingCredential(): string {
  return `${PAIRING_CREDENTIAL_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function isPairingCredential(value: string): boolean {
  return value.startsWith(PAIRING_CREDENTIAL_PREFIX);
}

function publicSession(record: SessionRecord, personName?: (record: SessionRecord) => string): PublicSession {
  const view: PublicSession = {
    id: record.id,
    label: record.label,
    scopes: [...record.scopes],
    createdAt: record.createdAt,
    lastSeenAt: record.lastSeenAt,
    expiresAt: record.expiresAt,
  };
  if (record.email) view.email = record.email;
  if (record.owner) view.owner = record.owner;
  if (record.teamRole) view.teamRole = record.teamRole;
  if (record.token) view.token = true;
  if (record.deviceKind) view.deviceKind = record.deviceKind;
  if (record.homeAddress) view.reach = "lan";
  if (record.audience) view.audience = record.audience;
  if (record.pairedAgainAt) view.pairedAgainAt = record.pairedAgainAt;
  if (record.installation) view.installation = record.installation;
  const person = personName?.(record).trim();
  if (person && person !== record.label) view.person = person;
  return view;
}

export interface PairingRequest {
  label?: string;
  scopes?: Scope[];
  ttlMs?: number;
  tokenTtlMs?: number;
  installation?: string;
  renewal?: true;
}

const DAY_MS = 24 * 3_600_000;
const within = (value: unknown, min: number, max: number): number | null | undefined =>
  value === undefined ? undefined : typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : null;

/** POST /api/auth/pairing's body: `ttlMs` keeps the code open up to a day; `tokenTtlMs` makes the session it opens an
 * access token, bounded by OMB_SESSION_MAX_DAYS like every session. */
export function pairingRequest(body: unknown): PairingRequest | { error: string } {
  const record: Record<string, unknown> = body && typeof body === "object" && !Array.isArray(body) ? Object(body) : {};
  const ttlMs = within(record.ttlMs, 60_000, PAIRING_CODE_MAX_TTL_MS);
  if (ttlMs === null) return { error: "ttlMs must be a whole number of milliseconds, from one minute to 24 hours" };
  const tokenTtlMs = within(record.tokenTtlMs, 60_000, SESSION_MAX_AGE_MS);
  if (tokenTtlMs === null) return { error: `a token lasts from one minute to ${Math.floor(SESSION_MAX_AGE_MS / DAY_MS)} days on this server (OMB_SESSION_MAX_DAYS)` };
  const scopes = Array.isArray(record.scopes) ? record.scopes.filter((v): v is Scope => v === "admin" || v === "client") : undefined;
  if (record.installation !== undefined && !isInstallation(record.installation)) return { error: "installation must be a MausBot installation ID: mbx_ and 22 base64url characters" };
  if (record.renewal !== undefined && (record.renewal !== true || record.installation === undefined)) return { error: "renewal is true or absent, and only with an installation" };
  return {
    ...(typeof record.label === "string" ? { label: record.label } : {}), ...(scopes ? { scopes } : {}),
    ...(ttlMs !== undefined ? { ttlMs } : {}), ...(tokenTtlMs !== undefined ? { tokenTtlMs } : {}),
    ...(record.installation !== undefined ? { installation: record.installation as string } : {}), ...(record.renewal === true ? { renewal: true as const } : {}),
  };
}

export type EmailScopesResolver = (email: string) => readonly Scope[] | null;
export interface SessionStoreOptions {
  file: string;
  now?: () => number;
  emailScopes?: EmailScopesResolver;
  emailScopesSnapshot?: () => EmailScopesResolver;
  portalMembership?: boolean;
  /** Between membershipChanged() calls, the hot paths (each request, stream frame and liveness check) recheck email
   * membership at most this often. Default 0: every call. */
  recheckMs?: number;
}

export class SessionRegistry {
  private sessions: SessionRecord[] = [];
  /** Ended sessions by token digest (digests only, never a token): what a dead credential's 401 says. */
  private ended = new Map<string, { reason: SessionEndReason; at: number }>();
  private removedInstallations = new Map<string, number>();
  private pairings: PairingCode[] = [];
  private tickets = new Map<string, Ticket>();
  private failures: Failures = new Map();
  private codeFailures: Failures = new Map();
  private replays: Array<{ codeHash: string; attemptId: string; browser: boolean; result: ExchangeResult; expiresAt: number }> = [];
  private readonly onRevoked = new Set<(sessionId: string, reason: SessionEndReason) => void>();
  private readonly onIssued = new Set<(session: IssuedSession) => void>();
  private lastSeenWrites = new Map<string, number>();
  private readonly now: () => number;
  private readonly options: SessionStoreOptions;
  private readonly openMarker: string;
  private closed = false;
  private adminOnly: UserError | null = null;
  private membershipCheckedAt = -Infinity;

  // No parameter properties: Node's strip-only TypeScript mode only erases types.
  constructor(options: SessionStoreOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.openMarker = `${options.file}.open`;
    const unclean = existsSync(this.openMarker);
    try {
      mkdirSync(dirname(options.file), { recursive: true, mode: 0o700 });
      // Write the guard before accepting any persisted bearer, so an unclean restart sees it.
      writeFileAtomic(this.openMarker, "Session registry is open.\n", { mode: 0o600 });
      this.syncDirectory();
    } catch {
      throw new Error("Could not establish safe session storage.");
    }
    this.load(!unclean);
    this.revalidateEmailSessions();
  }

  private load(restoreAccounts: boolean): void {
    if (!existsSync(this.options.file)) return;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.options.file, "utf8"));
    } catch {
      return;
    }
    const parsed = fileSchema.safeParse(raw);
    if (!parsed.success) return;
    this.sessions = parsed.data.sessions.filter(session => restoreAccounts || (session.email === undefined && session.userId === undefined));
    for (const { tokenHash, reason, at } of parsed.data.ended ?? []) this.ended.set(tokenHash, { reason, at });
    for (const { installation, at } of parsed.data.removedInstallations ?? []) this.removedInstallations.set(installation, at);
  }

  private syncDirectory(): void {
    // Windows exposes no directory fsync: no power-loss guarantee is claimed there.
    if (process.platform === "win32") return;
    const fd = openSync(dirname(this.options.file), "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  /** Atomic write, owner-only, directory owner-only. */
  private persist(): void {
    if (this.closed) throw new Error("Session registry is closed.");
    const dir = dirname(this.options.file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.forgetOldEnds();
    const ended = [...this.ended].map(([tokenHash, end]) => ({ tokenHash, ...end }));
    const removedInstallations = [...this.removedInstallations].map(([installation, at]) => ({ installation, at }));
    writeFileAtomic(this.options.file, JSON.stringify({ version: 1, sessions: this.sessions, ended, removedInstallations }, null, 2) + "\n", { mode: 0o600 });
    this.syncDirectory();
  }

  /** Call after HTTP/stream shutdown. Never remove the open marker before the reduced set is saved. */
  close(): void {
    if (this.closed) return;
    try {
      this.revalidateEmailSessions();
      this.persist();
      unlinkSync(this.openMarker);
      this.closed = true;
    } catch {
      throw new Error("Could not safely close session storage.");
    }
  }

  private prune(): void {
    this.recheckMembership();
    const now = this.now();
    this.pairings = this.pairings.filter((p) => p.expiresAt > now);
    this.replays = this.replays.filter((r) => r.expiresAt > now);
    for (const [hash, ticket] of this.tickets) if (ticket.expiresAt <= now) this.tickets.delete(hash);
    for (const [failures, policy] of [[this.failures, LOCKOUT], [this.codeFailures, PAIRING_LOCKOUT]] as const) {
      for (const [source, entry] of failures) {
        if (entry.lockedUntil <= now && now - entry.windowStart > policy.windowMs) failures.delete(source);
      }
    }
    const expired = this.sessions.filter((s) => s.expiresAt <= now);
    if (expired.length) {
      this.sessions = this.sessions.filter((s) => s.expiresAt > now);
      for (const s of expired) this.end(s, "session_expired");
      try {
        this.persist();
      } catch {
        // The heartbeat reaches prune() through isLive(), where an escaping write failure would exit the process.
        console.error("Could not persist session pruning.");
      }
    }
  }

  /** Every session opened from now on, by pairing or sign-in. `pairingLabel` is the label the admin gave the code it
   * redeemed, never the device's own (an app always sends "iPhone"). */
  onSessionIssued(listener: (session: IssuedSession) => void): () => void {
    this.onIssued.add(listener);
    return () => this.onIssued.delete(listener);
  }

  /** `reason`: why it ended, as its credential's 401 then says. */
  onSessionRevoked(listener: (sessionId: string, reason: SessionEndReason) => void): () => void {
    this.onRevoked.add(listener);
    return () => this.onRevoked.delete(listener);
  }

  /** Remembers why this session ended, by its token's digest, then forgets it. The caller removes it and persists. */
  private end(record: SessionRecord, reason: SessionEndReason): void {
    this.ended.delete(record.tokenHash);
    this.ended.set(record.tokenHash, { reason, at: this.now() });
    this.forget(record.id, reason);
  }

  private forgetOldEnds(): void {
    const oldest = this.now() - ENDED_KEEP_MS;
    for (const [hash, { at }] of this.ended) if (at <= oldest) this.ended.delete(hash);
    for (const hash of [...this.ended.keys()].slice(0, Math.max(0, this.ended.size - ENDED_MAX))) this.ended.delete(hash);
  }

  /** Why this credential no longer authenticates. Call only after `authenticate` refused it. */
  sessionEnd(token: string): SessionEndCode {
    const hash = sha256(token), now = this.now();
    const live = this.sessions.find((s) => sameDigest(s.tokenHash, hash));
    if (live) return live.expiresAt <= now ? "session_expired" : "session_revoked";
    const ended = this.ended.get(hash);
    if (ended && now - ended.at < ENDED_KEEP_MS) return ended.reason;
    return this.leftTeam(token) ? "team_left" : "session_unknown";
  }

  /** A link ticket outlives its session until it expires, so presenting it can still say why the session ended. */
  private forget(sessionId: string, reason: SessionEndReason): void {
    this.lastSeenWrites.delete(sessionId);
    for (const [hash, ticket] of this.tickets) if (ticket.sessionId === sessionId && ticket.purpose === "events") this.tickets.delete(hash);
    for (const listener of this.onRevoked) listener(sessionId, reason);
  }

  /** From now on nothing without admin scope is opened, redeemed, issued or accepted; the caller revokes stored sessions. */
  requireAdmin(refusal: UserError): void {
    this.adminOnly = refusal;
  }

  private personal(scopes: readonly Scope[]): boolean {
    return this.adminOnly !== null && !scopes.includes("admin");
  }

  private refusePersonal(scopes: readonly Scope[]): void {
    if (this.personal(scopes)) {
      const { error, ...fields } = this.adminOnly!;
      throw Object.assign(new Error(error), { status: 403, code: "cloud_personal", ...fields });
    }
  }

  openPairing(input: { scopes?: Scope[]; label?: string; ttlMs?: number; tokenTtlMs?: number; browser?: boolean; owner?: string; member?: TeamMember; memberCheckedAt?: number; homeAddress?: string; audience?: ShareAudience; installation?: string; renewal?: true; account?: { email: string; userId?: string }; challenge?: string } = {}): { id: string; code: string; credential: string; expiresAt: number } {
    this.prune();
    const now = this.now();
    const code = generatePairingCode();
    const credential = generatePairingCredential();
    const scopes = input.scopes?.length ? [...new Set(input.scopes)] : [...SCOPES];
    this.refusePersonal(scopes);
    const pairing: PairingCode = {
      id: randomUUID(),
      codeHash: sha256(code),
      credentialHash: sha256(credential),
      scopes,
      label: (input.label ?? "").trim().slice(0, 80),
      createdAt: now,
      expiresAt: now + (input.ttlMs ?? PAIRING_CODE_TTL_MS),
      ...(input.browser ? { browser: true as const, ...(input.owner ? { owner: input.owner } : {}) } : {}),
      ...(input.member ? { member: input.member, ...(input.memberCheckedAt !== undefined ? { memberCheckedAt: input.memberCheckedAt } : {}) } : {}),
      ...(input.tokenTtlMs !== undefined && !input.browser && !input.member ? { tokenTtlMs: input.tokenTtlMs } : {}),
      ...(input.homeAddress ? { homeAddress: input.homeAddress } : {}), ...(input.audience ? { audience: input.audience } : {}),
      ...(isInstallation(input.installation) && !input.browser ? { installation: input.installation, ...(input.renewal ? { renewal: true as const } : {}) } : {}),
      ...(input.challenge && PKCE.test(input.challenge) && !input.browser ? { challenge: input.challenge } : {}),
      ...(input.account?.email && !input.browser && !input.member ? { account: { email: input.account.email, ...(input.account.userId ? { userId: input.account.userId } : {}) } } : {}),
    };
    this.pairings.push(pairing);
    return { id: pairing.id, code, credential, expiresAt: pairing.expiresAt };
  }

  openPairings(): PublicPairing[] {
    this.prune();
    return this.pairings.map((p) => ({ id: p.id, label: p.label, scopes: [...p.scopes], createdAt: p.createdAt, expiresAt: p.expiresAt,
      ...(p.homeAddress ? { reach: "lan" as const } : {}), ...(p.audience ? { audience: p.audience } : {}) }));
  }

  /** Someone else signs in here: a session that can still sign in was opened with a link made for someone else. */
  hasGuests(): boolean {
    this.prune();
    return this.sessions.some((session) => session.audience === "guest");
  }

  /** The home network addresses an open link or a session that can still sign in was made for. */
  homeAddresses(): string[] {
    this.prune();
    return [...new Set([...this.pairings, ...this.sessions].flatMap((one) => (one.homeAddress ? [one.homeAddress] : [])))];
  }

  /** `previous` was the same device's session (it sent that session's cookie while pairing again): it ends, and
   * `id` says it was paired again. */
  pairedAgain(previous: string, id: string): void {
    const record = this.sessions.find((s) => s.id === id);
    if (!record || previous === id || !this.revoke(previous)) return;
    record.pairedAgainAt = this.now();
    this.persist();
  }

  hasChatOnlyAccess(): boolean {
    this.prune();
    const chatOnly = ({ scopes }: Pick<SessionRecord, "scopes">) => !scopes.includes("admin");
    return this.sessions.some(chatOnly) || this.pairings.some(chatOnly);
  }

  /** Someone other than the server's own person has signed in: a guest, or a device paired to chat only that was not
   * shared to the person's own devices. An open code or link counts for nobody until it is redeemed. */
  hasOtherPeople(): boolean {
    this.prune();
    return this.sessions.some((session) => session.audience === "guest" || (!session.scopes.includes("admin") && session.audience !== "own"));
  }

  /** Only a browser sign-in's 256-bit credential matches, so this consumes nothing and counts toward no lockout. */
  previewBrowserSignIn(credential: string): { owner: string | null; expiresAt: number } | null {
    this.prune();
    if (!isPairingCredential(credential)) return null;
    const presented = sha256(credential);
    const pairing = this.pairings.find((p) => p.browser === true && sameDigest(p.credentialHash, presented));
    return pairing ? { owner: pairing.owner ?? null, expiresAt: pairing.expiresAt } : null;
  }

  cancelPairing(id: string): boolean {
    const before = this.pairings.length;
    this.pairings = this.pairings.filter((p) => p.id !== id);
    return this.pairings.length !== before;
  }

  failureSources(): string[] {
    this.prune();
    return [...new Set([...this.failures.keys(), ...this.codeFailures.keys()])];
  }

  private lockState(failures: Failures, source: string): { locked: boolean; retryAfterMs: number } {
    const entry = failures.get(source);
    if (!entry) return { locked: false, retryAfterMs: 0 };
    const now = this.now();
    if (entry.lockedUntil > now) return { locked: true, retryAfterMs: entry.lockedUntil - now };
    return { locked: false, retryAfterMs: 0 };
  }

  private recordFailure(failures: Failures, policy: Lockout, source: string): void {
    const now = this.now();
    const entry = failures.get(source) ?? { count: 0, windowStart: now, lockedUntil: 0 };
    if (now - entry.windowStart > policy.windowMs) {
      entry.count = 0;
      entry.windowStart = now;
    }
    entry.count += 1;
    if (entry.count >= policy.failures) {
      entry.lockedUntil = now + policy.lockMs;
      entry.count = 0;
      entry.windowStart = now;
    }
    failures.set(source, entry);
  }

  private wrongFromUnnamed(): void {
    this.recordFailure(this.codeFailures, PAIRING_LOCKOUT, UNNAMED_SOURCES);
    const entry = this.codeFailures.get(UNNAMED_SOURCES);
    if (!entry || entry.lockedUntil <= this.now()) return;
    this.pairings = this.pairings.filter((p) => p.browser === true);
    this.codeFailures.delete(UNNAMED_SOURCES);
  }

  exchange(input: {
    code: string;
    label: string;
    source: string;
    fallbackLabel?: string;
    attemptId?: string;
    browser?: boolean;
    userAgent?: string;
    platform?: SessionClientPlatform;
    /** The copy of MausBot presenting the code. A code bound to another installation is a wrong code. */
    installation?: string;
    /** The PKCE verifier for a code the one-click page bound to a challenge. Without it such a code is a wrong code. */
    verifier?: string;
  }): ExchangeResult {
    this.prune();
    const now = this.now();
    const read = readPairingInput(input.code);
    if (read.kind === "wrong" && read.problem !== "notACode") return { ok: false, status: 400, code: PAIRING_INPUT_PROBLEM_CODE[read.problem], ...userError(PAIRING_INPUT_PROBLEM_KEY[read.problem]) };
    // A credential is hashed as presented: normalizePairingCode folds 0 to O and 1 to I, which would merge distinct secrets.
    const presented = sha256(read.kind === "credential" ? read.credential : read.kind === "code" ? read.code : normalizePairingCode(input.code));
    const browser = input.browser === true;
    const attemptId = typeof input.attemptId === "string" && /^[\w-]{8,64}$/.test(input.attemptId) ? input.attemptId : null;
    const replay = attemptId ? this.replays.find((r) => r.attemptId === attemptId && r.browser === browser && sameDigest(r.codeHash, presented)) : undefined;
    if (replay) return replay.result;
    const unnamed = unnamedSource(input.source);
    const lock = unnamed ? { locked: false, retryAfterMs: 0 } : this.lockState(this.codeFailures, input.source);
    if (lock.locked) {
      const until = now + lock.retryAfterMs;
      return { ok: false, status: 429, code: "pairing_too_many", ...userError("serverError.pair.tooMany", { seconds: Math.ceil(lock.retryAfterMs / 1000), until, time: utcClock(until) }) };
    }
    const index = this.pairings.findIndex((p) => (p.browser === true) === browser &&
      (sameDigest(p.credentialHash, presented) || (!p.browser && sameDigest(p.codeHash, presented))) &&
      (p.installation === undefined || p.installation === input.installation) &&
      (p.challenge === undefined || (typeof input.verifier === "string" && sameText(pkceChallengeOf(input.verifier), p.challenge))));
    if (index < 0) {
      if (unnamed) this.wrongFromUnnamed();
      else this.recordFailure(this.codeFailures, PAIRING_LOCKOUT, input.source);
      return { ok: false, status: 401, code: "pairing_code_wrong", ...userError("serverError.pair.codeWrong") };
    }
    const [pairing] = this.pairings.splice(index, 1);
    this.codeFailures.delete(input.source);
    if (this.personal(pairing.scopes)) return { ok: false, status: 403, code: "cloud_personal", ...this.adminOnly! };
    const installation = pairing.installation ?? (isInstallation(input.installation) ? input.installation : undefined);
    if (installation && pairing.renewal && this.removedInstallations.has(installation)) {
      return { ok: false, status: 403, code: "installation_removed", ...userError("serverError.auth.installationRemoved") };
    }
    if (installation) this.removedInstallations.delete(installation);
    const token = `omb_sess_${randomBytes(32).toString("base64url")}`;
    const checkedAt = pairing.memberCheckedAt ?? now;
    const label = (deviceLabel(input.label) || deviceLabel(pairing.label) || deviceLabel(input.fallbackLabel) || "Unnamed device").slice(0, 80);
    const deviceKind = inferSessionDeviceKind({
      browser,
      userAgent: input.userAgent,
      platform: input.platform,
      label,
      fallbackLabel: input.fallbackLabel,
    });
    const record: SessionRecord = {
      id: randomUUID(),
      tokenHash: sha256(token),
      label,
      deviceKind,
      scopes: [...pairing.scopes],
      createdAt: now,
      lastSeenAt: now,
      expiresAt: pairing.member ? teamSessionExpiresAt(checkedAt, now + SESSION_TTL_MS) : now + Math.min(pairing.tokenTtlMs ?? SESSION_TTL_MS, SESSION_MAX_AGE_MS),
      ...(pairing.tokenTtlMs !== undefined ? { token: true as const } : {}),
      ...(pairing.browser ? { cookieOnly: true as const, ...(pairing.owner ? { owner: pairing.owner } : {}) } : {}),
      ...(pairing.member ? { email: pairing.member.email, teamRole: pairing.member.role, membershipAuthority: "team" as const } : {}),
      ...(pairing.member && pairing.memberCheckedAt !== undefined ? { memberCheckedAt: pairing.memberCheckedAt } : {}),
      ...(pairing.homeAddress ? { homeAddress: pairing.homeAddress } : {}), ...(pairing.audience ? { audience: pairing.audience } : {}),
      ...(installation ? { installation } : {}),
      ...(pairing.account ? { email: pairing.account.email, ...(pairing.account.userId ? { userId: pairing.account.userId } : {}) } : {}),
    };
    if (pairing.member && pairing.memberCheckedAt === undefined) this.memberChecked(pairing.member, now);
    this.sessions.push(record);
    this.lastSeenWrites.set(record.id, now);
    this.persist();
    for (const listener of this.onIssued) listener({ ...record, pairingLabel: record.token ? "" : pairing.label });
    const result: ExchangeResult = { ok: true, token, session: publicSession(record) };
    if (attemptId) this.replays.push({ codeHash: presented, attemptId, browser, result, expiresAt: now + EXCHANGE_REPLAY_MS });
    return result;
  }

  /** The Admin vouched for a member just now: the sessions their own codes opened (their phones) live on another hour.
   * One whose role changed since is left to end. */
  private memberChecked(member: TeamMember, now: number): void {
    for (const session of this.sessions) {
      if (session.memberCheckedAt === undefined || session.membershipAuthority !== "team" || session.email !== member.email || session.teamRole !== member.role || session.expiresAt <= now) continue;
      session.memberCheckedAt = now;
      session.expiresAt = Math.max(session.expiresAt, teamSessionExpiresAt(now, Math.min(now + SESSION_TTL_MS, session.createdAt + SESSION_MAX_AGE_MS)));
    }
  }

  /** The team members the roster check asks about: those with a session used within the last hour (never a script's token
   * or a move-in sign-in, which end as they were made to). At most `max` people, the soonest to end first. */
  membersToVouch(max: number): string[] {
    this.prune();
    const now = this.now(), soonest = new Map<string, number>();
    for (const session of this.sessions) {
      if (!this.vouchable(session, now)) continue;
      soonest.set(session.email!, Math.min(soonest.get(session.email!) ?? Infinity, session.expiresAt));
    }
    return [...soonest].sort((a, b) => a[1] - b[1]).slice(0, max).map(([email]) => email);
  }

  /** A team session the roster check may keep: live, used within the last hour, and not a token or a move-in sign-in. */
  private vouchable(session: SessionRecord, now: number): boolean {
    return session.membershipAuthority === "team" && Boolean(session.email) && !session.token && !session.moveIn
      && session.expiresAt > now && now - session.lastSeenAt <= TEAM_ACTIVE_MS;
  }

  /** The Admin's roster check found this member in the team at `role` just now. Their sessions at another role end (a role
   * change the Admin's own pairing didn't reach; never an upgrade). Each of their sessions at that role that was used within
   * the hour, phones included, ends no later than an hour after its last use: an idle one, left on another computer, still
   * ends on schedule however much the person uses another device. */
  vouchMember(email: string, role: TeamRole): void {
    const address = email.trim().toLowerCase(), now = this.now();
    this.revokeMember(address, role);
    let changed = false;
    for (const session of this.sessions) {
      if (session.email !== address || session.teamRole !== role || !this.vouchable(session, now)) continue;
      if (session.memberCheckedAt !== undefined) session.memberCheckedAt = now; else session.vouchedAt = now;
      const next = Math.min(teamSessionExpiresAt(now, Math.min(now + SESSION_TTL_MS, session.createdAt + SESSION_MAX_AGE_MS)), session.lastSeenAt + TEAM_ACTIVE_MS);
      if (next > session.expiresAt) { session.expiresAt = next; changed = true; }
    }
    if (changed) this.persist();
  }

  /** `expiresInMs`: a sign-in that ends that soon, never renewed. */
  issue(input: { label: string; scopes: Scope[]; userId?: string; email?: string; expiresInMs?: number; installation?: string }): { token: string; session: PublicSession } {
    return this.issueAccount(input);
  }

  /** The one sign-in that moves `bot` in for this team member, as long-lived as their own team session. Only the caller's
   * own team session may ask for it (server/team-move-in.ts). */
  issueMoveIn(input: { label: string; email: string; teamRole: TeamRole; bot: string }): { token: string; session: PublicSession } {
    this.prune();
    const now = this.now();
    const token = `omb_sess_${randomBytes(32).toString("base64url")}`;
    const record: SessionRecord = {
      id: randomUUID(), tokenHash: sha256(token), label: (deviceLabel(input.label) || "Moving a bot in").slice(0, 80), scopes: ["admin", "client"],
      createdAt: now, lastSeenAt: now, expiresAt: teamSessionExpiresAt(now, now + SESSION_TTL_MS),
      email: input.email, teamRole: input.teamRole, membershipAuthority: "team", moveIn: input.bot,
    };
    this.sessions.push(record);
    this.lastSeenWrites.set(record.id, now);
    this.persist();
    for (const listener of this.onIssued) listener({ ...record, pairingLabel: "" });
    return { token, session: publicSession(record) };
  }

  /** Ends every sign-in that moves `bot` in: the bot arrived. */
  revokeMoveIns(bot: string): number {
    const ended = this.sessions.filter((s) => s.moveIn === bot);
    if (!ended.length) return 0;
    this.sessions = this.sessions.filter((s) => s.moveIn !== bot);
    for (const s of ended) this.end(s, "session_revoked");
    this.persist();
    return ended.length;
  }

  /** Call only after consuming a verified, workspace-bound PKCE grant; no HTTP route accepts this marker as input. */
  issuePortal(input: { email: string; grant: string; scopes: Scope[]; label?: string; installation?: string }): { token: string; session: PublicSession } {
    if (!/^[A-Za-z0-9_-]{43}$/.test(input.grant) || !input.email) throw new Error("A verified portal identity is required");
    return this.issueAccount({
      label: input.label ?? "Hosted workspace", email: input.email, userId: `portal:${input.grant}`, scopes: input.scopes,
      ...(input.installation ? { installation: input.installation } : {}),
    }, "portal");
  }

  private issueAccount(input: { label: string; scopes: Scope[]; userId?: string; email?: string; expiresInMs?: number; installation?: string }, membershipAuthority?: "portal"): { token: string; session: PublicSession } {
    this.refusePersonal(input.scopes);
    this.prune();
    const now = this.now();
    const token = `omb_sess_${randomBytes(32).toString("base64url")}`;
    const record: SessionRecord = {
      id: randomUUID(),
      tokenHash: sha256(token),
      label: (deviceLabel(input.label) || "Unnamed device").slice(0, 80),
      scopes: [...new Set(input.scopes)],
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + Math.min(SESSION_TTL_MS, SESSION_MAX_AGE_MS, input.expiresInMs ?? Infinity),
    };
    if (input.expiresInMs !== undefined) record.fixedTerm = true;
    if (input.userId) record.userId = input.userId;
    if (input.email) record.email = input.email;
    if (membershipAuthority) record.membershipAuthority = membershipAuthority;
    if (isInstallation(input.installation)) {
      record.installation = input.installation;
      this.removedInstallations.delete(input.installation);
    }
    this.sessions.push(record);
    this.lastSeenWrites.set(record.id, now);
    this.persist();
    for (const listener of this.onIssued) listener({ ...record, pairingLabel: "" });
    return { token, session: publicSession(record) };
  }

  attemptAllowed(source: string): { ok: true } | { ok: false; retryAfterMs: number } {
    const lock = this.lockState(this.failures, source);
    return lock.locked ? { ok: false, retryAfterMs: lock.retryAfterMs } : { ok: true };
  }

  noteFailure(source: string): void {
    this.recordFailure(this.failures, LOCKOUT, source);
  }

  clearFailures(source: string): void {
    this.failures.delete(source);
  }

  /** The sign-in lists may have changed: the next recheckMembership() reads them. */
  membershipChanged(): void {
    this.membershipCheckedAt = -Infinity;
  }

  /** revalidateEmailSessions(), unless one ran within `recheckMs` and membershipChanged() has not been called since. */
  recheckMembership(): void {
    if (this.now() - this.membershipCheckedAt < (this.options.recheckMs ?? 0)) return;
    this.revalidateEmailSessions();
  }

  /** Email membership is live: losing any scope revokes the token and its streams; promotions never widen existing credentials. */
  revalidateEmailSessions(): void {
    if (this.closed) throw new Error("Session registry is closed.");
    this.membershipCheckedAt = this.now();
    // A team session's membership is the Admin's signed claim, checked at each pairing (cloud-team.ts), never the sign-in list.
    const eligible = this.sessions.filter(session => session.email !== undefined && session.membershipAuthority !== "team" && !(this.options.portalMembership && session.membershipAuthority === "portal"));
    if (!eligible.length) return;
    let resolveScopes = this.options.emailScopes;
    try {
      if (this.options.emailScopesSnapshot) resolveScopes = this.options.emailScopesSnapshot();
    } catch {
      resolveScopes = undefined; // Never fall back to stale membership after a failed snapshot.
    }
    const revoked = eligible.filter((session) => {
      try {
        const allowed = resolveScopes?.(session.email!);
        return !allowed || session.scopes.some((scope) => !allowed.includes(scope));
      } catch {
        return true; // missing or unreadable membership must fail closed
      }
    });
    if (!revoked.length) return;
    const ids = new Set(revoked.map((session) => session.id));
    this.sessions = this.sessions.filter((session) => !ids.has(session.id));
    for (const session of revoked) this.end(session, "session_revoked");
    try {
      this.persist();
    } catch {
      // Revocation holds in memory and streams close; the boot marker stops old bearers reviving after an unclean restart.
      console.error("Could not persist email session revocation.");
    }
  }

  authenticate(token: string | undefined): SessionRecord | null {
    if (!token) return null;
    this.recheckMembership();
    const hash = sha256(token);
    const now = this.now();
    const record = this.sessions.find((s) => sameDigest(s.tokenHash, hash));
    if (!record || record.expiresAt <= now || this.personal(record.scopes)) return null;
    const lastWrite = this.lastSeenWrites.get(record.id) ?? 0;
    if (now - lastWrite >= LAST_SEEN_WRITE_INTERVAL_MS) {
      record.lastSeenAt = now;
      this.lastSeenWrites.set(record.id, now);
      this.persist();
    }
    return record;
  }

  /** Call only after origin and scope checks pass; never revives an expired session. */
  renew(sessionId: string): boolean {
    this.recheckMembership();
    const record = this.sessions.find((s) => s.id === sessionId);
    const now = this.now();
    if (!record || record.expiresAt <= now || record.token || record.fixedTerm) return false;
    if (record.expiresAt - now > SESSION_RENEW_WHEN_LEFT_MS) return false;
    const proposed = Math.min(now + SESSION_TTL_MS, record.createdAt + SESSION_MAX_AGE_MS);
    const next = record.membershipAuthority === "team" ? teamSessionExpiresAt(Math.max(record.memberCheckedAt ?? record.createdAt, record.vouchedAt ?? 0), proposed) : proposed;
    if (next <= record.expiresAt) return false;
    record.expiresAt = next;
    record.lastSeenAt = now;
    this.lastSeenWrites.set(record.id, now);
    this.persist();
    return true;
  }

  isLive(sessionId: string): boolean {
    this.prune();
    return this.sessions.some((s) => s.id === sessionId && !this.personal(s.scopes));
  }

  /** A live session by id: what a paired phone with no stream open may still be shown (server/phone-push.ts). */
  record(sessionId: string): SessionRecord | null {
    this.prune();
    return this.sessions.find((s) => s.id === sessionId && s.expiresAt > this.now() && !this.personal(s.scopes)) ?? null;
  }

  /** `personName` names each device's person (server/index.ts sessionPersonName), so the device list can lead with it. */
  list(personName?: (record: SessionRecord) => string): PublicSession[] {
    this.prune();
    return this.sessions.map((record) => publicSession(record, personName));
  }

  /** The stored digest of each live bearer session among `ids`: the phone relay derives a phone's keys from it. */
  bearerDigests(ids: ReadonlySet<string>): Array<{ id: string; tokenHash: string }> {
    this.prune();
    return this.sessions.filter((s) => ids.has(s.id) && !s.cookieOnly && !this.personal(s.scopes)).map((s) => ({ id: s.id, tokenHash: s.tokenHash }));
  }

  /** The credential digests of the newest open pairing windows a device may redeem (never a browser sign-in's). */
  pairingDigests(max: number): string[] {
    this.prune();
    return this.pairings.filter((p) => !p.browser).sort((a, b) => b.createdAt - a.createdAt).slice(0, max).map((p) => p.credentialHash);
  }

  /** The live sessions a Team Cloud member's own codes opened: their phones. Never an Admin-signed pairing (an app). */
  memberPhones(): PublicSession[] {
    this.prune();
    return this.sessions.filter((s) => s.membershipAuthority === "team" && s.memberCheckedAt !== undefined).map((record) => publicSession(record));
  }

  /** Every code a member made for a phone stops working, and every phone such a code opened signs out. Never an Admin-signed pairing (an app). */
  closeMemberPhones(): number {
    this.pairings = this.pairings.filter((pairing) => !(pairing.member && pairing.memberCheckedAt !== undefined));
    return this.memberPhones().filter((phone) => this.revoke(phone.id)).length;
  }

  /** The credentials of a person no longer in the team, for a day, by digest only (memory, never stored): their page can say
   * why it was signed out. */
  private readonly left = new Map<string, number>();
  private noteLeft(address: string): void {
    const now = this.now();
    for (const [hash, until] of this.left) if (until <= now) this.left.delete(hash);
    for (const session of this.sessions) {
      if (session.membershipAuthority === "team" && session.email?.toLowerCase() === address && this.left.size < 5_000) this.left.set(session.tokenHash, now + 86_400_000);
    }
  }
  /** Whether this credential's session ended because its person is no longer in the team. */
  leftTeam(token: string): boolean {
    const until = this.left.get(sha256(token));
    return until !== undefined && until > this.now();
  }

  /** Remote access turned off on a Team Cloud: every User's browser sign-in signs out. An Owner's and an Admin's stay. */
  closeMemberBrowsers(): number {
    this.prune();
    return this.sessions.filter((session) => session.membershipAuthority === "team" && session.cookieOnly && session.teamRole === "member").map((session) => session.id)
      .filter((id) => this.revoke(id)).length;
  }

  /** A person who left a Team Cloud: every session of theirs (app windows, phones) ends now, and no open code of theirs
   * can open another. With `keepRole` (the Admin vouched for them at that role), only those at another role end. Returns
   * how many sessions ended. */
  revokeMember(email: string, keepRole?: TeamRole): number {
    const address = email.trim().toLowerCase();
    if (keepRole === undefined) this.noteLeft(address);
    this.pairings = this.pairings.filter((pairing) => pairing.member?.email.toLowerCase() !== address || pairing.member.role === keepRole);
    const ended = this.sessions.filter((session) => session.membershipAuthority === "team" && session.email?.toLowerCase() === address && (keepRole === undefined || session.teamRole !== keepRole));
    for (const session of ended) this.revoke(session.id, keepRole === undefined ? "team_left" : "session_role_changed");
    return ended.length;
  }

  revoke(id: string, reason: SessionEndReason = "session_revoked"): boolean {
    const record = this.sessions.find((s) => s.id === id);
    if (!record) return false;
    this.sessions = this.sessions.filter((s) => s !== record);
    this.end(record, reason);
    this.persist();
    return true;
  }

  /** Removes a copy of MausBot from this place: every session of that installation ends, its open codes close, and no
   * renewal code pairs it again until a code issued without renewal does. Returns how many sessions ended. */
  revokeInstallation(installation: string): number {
    const ended = this.sessions.filter((s) => s.installation === installation);
    this.sessions = this.sessions.filter((s) => s.installation !== installation);
    this.pairings = this.pairings.filter((p) => p.installation !== installation);
    for (const record of ended) this.end(record, "installation_removed");
    this.removedInstallations.set(installation, this.now());
    this.persist();
    return ended.length;
  }

  /** The installation of a live session, if it has one: removing it from Devices removes the installation. */
  installationOf(sessionId: string): string | null {
    return this.sessions.find((s) => s.id === sessionId)?.installation ?? null;
  }

  issueStreamTicket(sessionId: string): { ticket: string; expiresAt: number } {
    return this.issueTicket(sessionId, "events");
  }

  /** A single-use ticket for one connection of `purpose`; the oldest of a session's tickets for it goes past its limit.
   * `bind.installation`: only a session of that copy of MausBot redeems it. */
  issueTicket(sessionId: string, purpose: TicketPurpose, bind?: { installation: string }): { ticket: string; expiresAt: number } {
    this.prune();
    const rule = TICKETS[purpose];
    const record = this.sessions.find((s) => s.id === sessionId);
    const mine = [...this.tickets].filter(([, t]) => t.sessionId === sessionId && t.purpose === purpose).sort((a, b) => a[1].expiresAt - b[1].expiresAt);
    for (const [hash] of mine.slice(0, Math.max(0, mine.length - (rule.perSession - 1)))) this.tickets.delete(hash);
    const ticket = `${rule.prefix}${randomBytes(24).toString("base64url")}`;
    const expiresAt = this.now() + rule.ttlMs;
    this.tickets.set(sha256(ticket), { sessionId, purpose, tokenHash: record?.tokenHash ?? "", ...(bind ? { installation: bind.installation } : {}), expiresAt });
    return { ticket, expiresAt };
  }

  /** Whose a stream ticket is, without spending it. */
  ticketOwner(ticket: string): string | null {
    const entry = this.tickets.get(sha256(ticket));
    return entry && entry.purpose === "events" && entry.expiresAt > this.now() ? entry.sessionId : null;
  }

  /** Spends a ticket of `purpose` whose session is live. Never renews the session. A ticket of another purpose stays unspent. */
  redeemTicket(ticket: string, purpose: TicketPurpose): { session: SessionRecord; installation?: string } | null {
    this.prune();
    const hash = sha256(ticket);
    const entry = this.tickets.get(hash);
    if (!entry || entry.purpose !== purpose) return null;
    const now = this.now();
    const record = this.sessions.find((s) => s.id === entry.sessionId);
    if (!record || record.expiresAt <= now) return null;
    this.tickets.delete(hash);
    if (this.personal(record.scopes)) return null;
    return { session: record, ...(entry.installation ? { installation: entry.installation } : {}) };
  }

  /** Why a ticket `redeemTicket` refused no longer opens anything because its session ended; null for one that is unknown,
   * spent, expired or of another purpose, whose session may still be live. Spends it. */
  ticketEnd(ticket: string, purpose: TicketPurpose): SessionEndCode | null {
    this.prune();
    const hash = sha256(ticket);
    const entry = this.tickets.get(hash);
    if (!entry || entry.purpose !== purpose) return null;
    this.tickets.delete(hash);
    if (this.sessions.some((s) => s.id === entry.sessionId && s.expiresAt > this.now())) return null;
    const ended = this.ended.get(entry.tokenHash);
    return ended ? ended.reason : "session_unknown";
  }

  redeemStreamTicket(ticket: string): SessionRecord | null {
    return this.redeemTicket(ticket, "events")?.session ?? null;
  }
}
