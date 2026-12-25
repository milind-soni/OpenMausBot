// Kept apart from config.json so a pasted or exported config never carries a token; a token never follows its entry to another URL.
import { z } from "zod";

import { DESKTOP_SIGN_IN_SEAL, signInBacking, type SignInBacking, type SignInDocument, type SignInLock, type SignInSeal } from "./mcp-oauth-sealed.ts";

const tokensSchema = z.object({
  access: z.string().min(1),
  refresh: z.string().min(1).optional(),
  expiresAt: z.number().optional(),
  scope: z.string().optional(),
});

const recordSchema = z.object({
  url: z.string(),
  state: z.enum(["needs-sign-in", "signed-in"]),
  issuer: z.string().optional(),
  clientId: z.string().optional(),
  /** Only a secret the server issued at dynamic registration. A configured app's secret stays in config.json and is
   * never kept here. */
  clientSecret: z.string().optional(),
  tokenAuth: z.enum(["client_secret_post", "client_secret_basic"]).optional(),
  redirectUri: z.string().optional(),
  tokenEndpoint: z.string().optional(),
  revocationEndpoint: z.string().optional(),
  tokens: tokensSchema.optional(),
  /** The Google account the shared Google sign-in is for (its email): shown on the card, and Google's login_hint. */
  account: z.string().optional(),
  /** The read-only choice on the one Google sign-in, including while it awaits consent. */
  googleReadOnly: z.literal(true).optional(),
  /** Google refused every call made with this sign-in after renewing it: its app was not made for an AI agent. Kept so
   * the card keeps saying so until a call works or the person signs in again (a new sign-in replaces the record). */
  refused: z.literal("agent-app").optional(),
});

const fileSchema = z.object({
  servers: z.record(z.string(), recordSchema).default({}),
  /** Refresh tokens already sent to a token endpoint, per server. Presenting one of them again can be a replay, so the
   * mark is kept here and not in memory: a restart must not present it either. */
  spentRefresh: z.record(z.string(), z.string().min(1)).default({}),
  /** When each of those was sent: an answer that never came may still be on its way, and a server that keeps its refresh
   * token may be asked again once it cannot. */
  spentAt: z.record(z.string(), z.number()).default({}),
});

export type McpOAuthTokens = z.infer<typeof tokensSchema>;
export type McpOAuthRecord = z.infer<typeof recordSchema>;
/** The file as it is kept on disk. Every map is always present: the schema fills the missing one in. */
interface StoreFile extends SignInDocument<McpOAuthRecord> {
  spentAt: Record<string, number>;
}

/** One sign-in as this store keeps it, from anywhere else (a sign-in moved from the person's own computer); null if not. */
export function parseMcpOAuthRecord(value: unknown): McpOAuthRecord | null {
  const parsed = recordSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export class McpOAuthStore {
  private readonly backing: SignInBacking<McpOAuthRecord>;

  constructor(file: string, seal: SignInSeal = DESKTOP_SIGN_IN_SEAL) {
    this.backing = signInBacking(file, seal, {
      document: (raw) => {
        const parsed = fileSchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
      },
      record: parseMcpOAuthRecord,
    });
  }

  /** Set when no sign-in can be kept now: the desktop app could not read its saved keys, or the sealed sign-ins could
   * not be read just now. */
  get lock(): SignInLock | null {
    return this.backing.lock;
  }

  get(name: string, url: string): McpOAuthRecord | undefined {
    const record = this.read().servers[name];
    return record && record.url === url ? record : undefined;
  }

  put(name: string, record: McpOAuthRecord): void {
    const data = this.read();
    data.servers[name] = recordSchema.parse(record);
    this.write(data);
  }

  delete(name: string): void {
    const data = this.read();
    if (!Object.hasOwn(data.servers, name) && !Object.hasOwn(data.spentRefresh, name)) return;
    delete data.servers[name];
    delete data.spentRefresh[name];
    delete data.spentAt[name];
    this.write(data);
  }

  /** Forget the refresh token marked as spent for this server: a new sign-in brings a new token. */
  forgetSpentRefresh(name: string): void {
    const data = this.read();
    if (!Object.hasOwn(data.spentRefresh, name)) return;
    delete data.spentRefresh[name];
    delete data.spentAt[name];
    this.write(data);
  }

  /** The refresh token already sent for this server, when presenting it again could be a replay. */
  spentRefreshFor(name: string): string | undefined {
    return this.read().spentRefresh[name];
  }

  /** When that token went out, or undefined when the mark was made by a version that kept no time. */
  spentRefreshSentAt(name: string): number | undefined {
    return this.read().spentAt[name];
  }

  /** Remember a refresh token that has been sent, before its answer arrives: a lost answer may mean the server
   * rotated it, and a restart must not present it again. */
  markSpentRefresh(name: string, token: string, at = Date.now()): void {
    const data = this.read();
    data.spentRefresh = { ...data.spentRefresh, [name]: token };
    data.spentAt = { ...data.spentAt, [name]: at };
    this.write(data);
  }

  /** Forget a sent refresh token once the server has answered and kept it: it is still valid. */
  clearSpentRefresh(name: string, token: string): void {
    const data = this.read();
    if (data.spentRefresh[name] !== token) return;
    delete data.spentRefresh[name];
    delete data.spentAt[name];
    this.write(data);
  }

  // Read through on every call: the file is the only copy, so no store over it ever acts on a stale one.
  private read(): StoreFile {
    const loaded = this.backing.load();
    return loaded ? { ...loaded, spentAt: loaded.spentAt ?? {} } : { servers: {}, spentRefresh: {}, spentAt: {} };
  }

  private write(data: StoreFile): void {
    this.backing.save(data);
  }
}
