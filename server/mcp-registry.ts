import { z } from "zod";

import { RESERVED_MCP_NAMES, slugMcpName } from "../shared/mcp-name.ts";
import type { McpPickerServer, McpServerSelectionFacts } from "../shared/mcp-bot-access.ts";
import type { McpServerSpec, RemoteMcpSpec, StdioMcpSpec } from "./contracts.ts";
import { MCP_RESTART_ENV } from "./mcp-app-catalog.ts";
import { trimmedHeaderValues, unsendableHeader } from "./bot-box/broker-headers.ts";

export { importedMcpServerName } from "../shared/mcp-name.ts";

/** The computer a server runs on when its program, files or address are that computer's own: kept with its entry so a
 * bot can reach it through that computer, and never started anywhere else. */
export interface McpRunsOn {
  /** That computer's OpenMausBot environment id. */
  environmentId: string;
  /** Its name, as the person knows it. */
  label: string;
}

/** One config.json `mcpServers` entry: the block Claude Code, Cursor and Claude Desktop write. An env or header value (or
 * an OAuth client secret) may be a `vault:<id>` pointer that a bot's secretRef left there: the secret stays in the Vault
 * and the pointer is resolved when the server starts or is called. */
export interface StoredStdioMcpServer extends StdioMcpSpec {
  enabled: boolean;
  /** Characters of one tool result allowed into context; 0 = never trim, absent = OMB_MCP_RESULT_BUDGET, else 8,000. */
  resultBudget?: number;
  runsOn?: McpRunsOn;
  /** The id of the bot whose own server this is: its program or files are in that bot's folder, so it starts only for
   * that bot. Absent: every bot's. */
  bot?: string;
  /** "Show its apps in chat": stored only as `false`; on by default. */
  apps?: false;
  /** Selected-only: bots on "every server" use it only when picked for it (shared/mcp-bot-access.ts). Set from the
   * server's Bots section, never by a bot; stored only as `true`. */
  optIn?: true;
  /** A selection of bots for this server was started and not finished: it stays off, and cannot be turned on, until the
   * selection is saved again (server/host/mcp-bot-access-host.ts). Stored only as `true`. */
  accessPending?: true;
}
/** An app pre-registered with the server's authorization server; its secret is a credential, never listed. Without a
 * client ID it holds only the scopes the sign-in asks for, and the app registers itself. */
export interface McpOAuthClientConfig {
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  /** Where the app is registered to return, when it is an https address rather than this computer's loopback: the only
   * return a browser on another computer can reach. Absent: the loopback address, pasted back. */
  redirectUri?: string;
}

/** The return address a configured app may name: this server's https address at the callback path, or a fixed loopback
 * port for a desktop app whose provider only takes `http://127.0.0.1:<port>/mcp-oauth/callback`. An empty value asks
 * for the default loopback address instead. */
export function mcpConfiguredRedirectError(value: string): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "The redirect URI must be an https address ending in /mcp-oauth/callback, or http://127.0.0.1:<port>/mcp-oauth/callback.";
  }
  const loopback = url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost")
    && Number(url.port) >= 1024 && Number(url.port) <= 65_535;
  if ((url.protocol !== "https:" && !loopback) || url.username || url.password || url.search || url.hash || url.pathname !== "/mcp-oauth/callback") {
    return "The redirect URI must be an https address ending in /mcp-oauth/callback, or http://127.0.0.1:<port>/mcp-oauth/callback.";
  }
  return null;
}
export interface StoredRemoteMcpServer extends RemoteMcpSpec {
  enabled: boolean;
  oauth?: McpOAuthClientConfig;
  resultBudget?: number;
  runsOn?: McpRunsOn;
  /** The id of the bot this connection is for, such as one holding that bot's own key: only that bot reaches it. Absent: every bot's. */
  bot?: string;
  /** "Show its apps in chat": stored only as `false`; on by default. */
  apps?: false;
  /** Selected-only: bots on "every server" use it only when picked for it (shared/mcp-bot-access.ts). Set from the
   * server's Bots section, never by a bot; stored only as `true`. */
  optIn?: true;
  /** See `StoredStdioMcpServer.accessPending`. */
  accessPending?: true;
}
export type StoredMcpServer = StoredStdioMcpServer | StoredRemoteMcpServer;

/** What the renderer sees: names of secrets, never their values. */
export interface StdioMcpServerListing {
  name: string;
  command: string;
  args: string[];
  envKeys: string[];
  enabled: boolean;
  resultBudget?: number;
  runsOn?: McpRunsOn;
  apps: boolean;
  bot?: string;
  optIn?: true;
  accessPending?: true;
}
export interface RemoteMcpServerListing {
  name: string;
  type: "http" | "sse";
  url: string;
  headerKeys: string[];
  enabled: boolean;
  resultBudget?: number;
  apps: boolean;
  oauth?: { clientId?: string; scopes: string[]; clientSecretConfigured: boolean; redirectUri?: string; redirectUriDefault?: boolean };
  runsOn?: McpRunsOn;
  bot?: string;
  optIn?: true;
  accessPending?: true;
}
export type McpServerListing = StdioMcpServerListing | RemoteMcpServerListing;

export function isRemoteMcpServer(server: McpServerSpec): server is RemoteMcpSpec {
  return "url" in server;
}

/** Whether `botId` may start this server: every bot may start one that is no bot's own. */
export function mcpServerServes(server: object & { bot?: string }, botId: string | undefined): boolean {
  return !server.bot || server.bot === botId;
}

/** Why a team setup plan cannot give this bot the named server, or null when it can. */
export function mcpServerProblemFor(servers: Record<string, unknown> | undefined, name: string, botId: string): string | null {
  const server = servers && Object.hasOwn(servers, name) ? servers[name] : undefined;
  if (!server || typeof server !== "object") return "no such server";
  return mcpServerServes(server, botId) ? null : "that server belongs to another bot";
}

/** How many MCP servers one bot can use: the shared ones plus its own. */
export const MAX_MCP_SERVERS = 20;
/** How many the whole install can hold, shared and per-bot together. */
export const MAX_MCP_SERVERS_TOTAL = 100;

/** How many servers there are, how many every bot uses, and the most any one bot has of its own. */
function countMcpServers(values: readonly unknown[]): { total: number; shared: number; mostOwn: number } {
  const own = new Map<string, number>();
  let shared = 0;
  for (const value of values) {
    const bot = value && typeof value === "object" ? (value as { bot?: unknown }).bot : undefined;
    if (typeof bot === "string" && bot) own.set(bot, (own.get(bot) ?? 0) + 1);
    else shared++;
  }
  return { total: values.length, shared, mostOwn: Math.max(0, ...own.values()) };
}

/** Why `adding` would not fit next to `current`: at most 100 servers in all, and no bot may use more than 20, the shared ones plus its own. */
export function mcpServerLimitError(current: Record<string, unknown>, adding: readonly unknown[]): string | null {
  const { total, shared, mostOwn } = countMcpServers([...Object.values(current), ...adding]);
  if (total > MAX_MCP_SERVERS_TOTAL) return `You can add at most ${MAX_MCP_SERVERS_TOTAL} MCP servers in all.`;
  if (shared + mostOwn <= MAX_MCP_SERVERS) return null;
  return mostOwn
    ? `A bot can use at most ${MAX_MCP_SERVERS} MCP servers: the shared ones plus its own.`
    : `You can add at most ${MAX_MCP_SERVERS} MCP servers.`;
}

/** How many more shared servers (ones every bot uses) fit next to `current`. */
export function mcpSharedServerRoom(current: Record<string, unknown>): number {
  const { total, shared, mostOwn } = countMcpServers(Object.values(current));
  return Math.max(0, Math.min(MAX_MCP_SERVERS_TOTAL - total, MAX_MCP_SERVERS - shared - mostOwn));
}

const MAX_ARGS = 64;
const MAX_ENV = 64;
const MAX_HEADERS = 32;
/** ~500k tokens, more than any model's context. */
export const MAX_RESULT_BUDGET = 2_000_000;

const resultBudgetSchema = z.number({ message: "The result size limit must be a whole number of characters." })
  .int("The result size limit must be a whole number of characters.")
  .min(0, "The result size limit cannot be negative.")
  .max(MAX_RESULT_BUDGET, `The result size limit can be at most ${MAX_RESULT_BUDGET.toLocaleString("en-US")} characters; use 0 for no limit.`);
const MCP_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/** A server the request named is not saved here: its name, in the words every route answers with. */
export const mcpServerNotFound = (name: string): string => `MCP server "${name}" not found. It may have been removed: check Apps → MCP servers.`;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** An HTTP header field name: RFC 9110 token characters. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;

/** Codex exposes MCP env names through one app-server process: a custom server claiming one could take a built-in proxy's bearer. */
export function isHarnessOwnedMcpEnvName(name: string): boolean {
  return name === "ELECTRON_RUN_AS_NODE" || name.startsWith("OMB_") || name.startsWith("OGB_");
}

/** Codex shares one environment across MCP children: OMB_/OGB_ carry bearers, and ELECTRON_RUN_AS_NODE may only repeat the "1" the harness proxies need. */
export function isReservedMcpEnvEntry(name: string, value: string): boolean {
  if (name === "ELECTRON_RUN_AS_NODE") return value !== "1";
  return isHarnessOwnedMcpEnvName(name);
}

/** Custom command servers as Codex mounts them, with new MCP children every turn: the host's restart count (MCP_RESTART_ENV)
 * only tells an engine that keeps servers across turns to start a new one, so it is dropped here instead of failing every
 * turn as an OMB_ name; any other reserved variable is refused. */
export function perTurnCustomMcp<T extends { integrations?: { custom?: Record<string, McpServerSpec> } }>(turn: T): T {
  if (!turn.integrations?.custom) return turn;
  const custom = { ...turn.integrations.custom };
  for (const [name, server] of Object.entries(custom)) {
    if ("url" in server) continue;
    const { [MCP_RESTART_ENV]: _restarts, ...env } = server.env;
    const reserved = Object.entries(env).find(([key, value]) => isReservedMcpEnvEntry(key, value));
    if (reserved) throw new Error(`Custom MCP server “${name}” cannot set reserved environment variable “${reserved[0]}”`);
    custom[name] = { ...server, env };
  }
  return { ...turn, integrations: { ...turn.integrations, custom } };
}

function environmentEntryError(name: string, value: string): string | null {
  if (!ENV_NAME.test(name)) return `Environment variable “${name}” is not valid.`;
  if (isReservedMcpEnvEntry(name, value)) {
    return name === "ELECTRON_RUN_AS_NODE"
      ? `Environment variable “${name}” is reserved by OpenMausBot; a custom server may set it to “1” only.`
      : `Environment variable “${name}” is reserved by OpenMausBot.`;
  }
  return null;
}

function headerError(name: string, value: string): string | null {
  if (!HEADER_NAME.test(name)) return `Header “${name}” is not a valid header name.`;
  if (/[\r\n]/.test(value)) return `Header “${name}” must be a single line.`;
  return null;
}

function unsendableHeaderError(name: string, value: string): string | null {
  return unsendableHeader({ [name]: value }) ? `Header “${name}” has characters that are not allowed in a header (such as a curly quote or a control character).` : null;
}

/** Credentials belong in a write-only header, not in the address the listing shows. */
function urlError(value: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return "Use a full address, like https://example.com/mcp.";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "The address must start with http:// or https://.";
  if (parsed.username || parsed.password) return "Put credentials in a header, not in the address.";
  return null;
}

const BOT_ID = /^[A-Za-z0-9_-]{1,128}$/u;

const runsOnSchema = z.object({
  environmentId: z.string().regex(/^[\w-]{1,128}$/u),
  label: z.string().trim().min(1).max(120),
}).strict();

const stdioEntrySchema = z.object({
  /** Optional, as other MCP clients write it; a command always runs over stdio, so it is not stored. */
  type: z.literal("stdio").optional(),
  command: z.string().trim().min(1).max(1_024),
  args: z.array(z.string().max(4_096)).max(MAX_ARGS).optional(),
  env: z.record(z.string(), z.string().max(16_384)).optional(),
  enabled: z.boolean().optional(),
  resultBudget: resultBudgetSchema.optional(),
  runsOn: runsOnSchema.optional(),
  apps: z.boolean().optional(),
  bot: z.string().regex(BOT_ID).optional(),
  optIn: z.literal(true).optional(),
  accessPending: z.literal(true).optional(),
}).strict();

/** `runsOn: null` says it runs here after all; left out, an edit keeps the computer it runs on and the bot it is for. */
const stdioMutationSchema = stdioEntrySchema.extend({
  env: z.record(z.string(), z.union([z.string().max(16_384), z.literal(true)])).optional(),
  runsOn: runsOnSchema.nullable().optional(),
});

/** RFC 6749 §A: a client id is visible ASCII; a scope is one token without spaces, quotes or backslashes. */
const CLIENT_ID = /^[\x20-\x7e]+$/;
const SCOPE = /^[\x21\x23-\x5b\x5d-\x7e]+$/;
const CLIENT_SECRET_MAX = 4_096;

const oauthClientSchema = z.object({
  clientId: z.string().trim().max(512)
    .refine((value) => !value || CLIENT_ID.test(value), "A client ID is printable text on one line.").optional(),
  clientSecret: z.string().min(1).max(CLIENT_SECRET_MAX).regex(CLIENT_ID, "A client secret is printable text on one line.").optional(),
  scopes: z.array(z.string().max(256).regex(SCOPE, "Scopes are single words, like offline_access or api://my-app/mcp.read.")).max(32).optional(),
  redirectUri: z.string().trim().max(2_048).optional(),
}).strict();

const remoteEntrySchema = z.object({
  /** Streamable HTTP unless the entry says the older SSE transport. */
  type: z.enum(["http", "sse"]).optional(),
  url: z.string().trim().min(1).max(2_048),
  headers: z.record(z.string(), z.string().max(16_384)).optional(),
  oauth: oauthClientSchema.optional(),
  enabled: z.boolean().optional(),
  resultBudget: resultBudgetSchema.optional(),
  runsOn: runsOnSchema.optional(),
  apps: z.boolean().optional(),
  bot: z.string().regex(BOT_ID).optional(),
  optIn: z.literal(true).optional(),
  accessPending: z.literal(true).optional(),
}).strict();

const remoteMutationSchema = remoteEntrySchema.extend({
  headers: z.record(z.string(), z.union([z.string().max(16_384), z.literal(true)])).optional(),
  runsOn: runsOnSchema.nullable().optional(),
  oauth: oauthClientSchema.extend({
    clientSecret: z.union([z.string().min(1).max(CLIENT_SECRET_MAX).regex(CLIENT_ID, "A client secret is printable text on one line."), z.literal(true)]).optional(),
  }).optional(),
});

/** A `true` secret keeps the saved one only for the same client ID: a secret never moves to another app. */
function resolveOAuthClient(
  incoming: z.infer<typeof remoteMutationSchema>["oauth"],
  saved: McpOAuthClientConfig | undefined,
): { ok: true; value: McpOAuthClientConfig | undefined } | { ok: false; error: string } {
  if (!incoming) return { ok: true, value: undefined };
  const scopes = [...new Set(incoming.scopes ?? [])];
  if (!incoming.clientId) {
    if (!scopes.length || incoming.clientSecret !== undefined || incoming.redirectUri) {
      return { ok: false, error: "Enter the client ID of the app registered with this server's sign-in provider." };
    }
    return { ok: true, value: { scopes } };
  }
  let clientSecret: string | undefined;
  if (incoming.clientSecret === true) {
    if (!saved?.clientSecret || saved.clientId !== incoming.clientId) {
      return { ok: false, error: "No client secret is saved for this client ID. Enter it again, or leave it out for an app without one." };
    }
    clientSecret = saved.clientSecret;
  } else {
    clientSecret = incoming.clientSecret;
  }
  if (incoming.redirectUri) {
    const redirectError = mcpConfiguredRedirectError(incoming.redirectUri);
    if (redirectError) return { ok: false, error: redirectError };
  }
  const redirectUri = incoming.redirectUri === ""
    ? undefined
    : incoming.redirectUri ?? (saved?.clientId === incoming.clientId ? saved.redirectUri : undefined);
  return {
    ok: true,
    value: {
      clientId: incoming.clientId,
      ...(clientSecret ? { clientSecret } : {}),
      ...(scopes.length ? { scopes } : {}),
      ...(redirectUri ? { redirectUri } : {}),
    },
  };
}

function looksRemote(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  return "url" in record || record.type === "http" || record.type === "sse";
}

export function mcpServerNameError(name: string): string | null {
  if (!MCP_NAME.test(name)) {
    return "Use 1–32 lowercase letters, numbers, underscores, or hyphens, starting with a letter.";
  }
  if (RESERVED_MCP_NAMES.has(name)) return "That name is reserved by OpenMausBot.";
  return null;
}

type Parsed = { ok: true; server: StoredMcpServer } | { ok: false; error: string };

function resolveSecrets(
  incoming: Record<string, string | true>,
  saved: Record<string, string> | undefined,
): { ok: true; values: Record<string, string> } | { ok: false; error: string } {
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === true) {
      const kept = saved?.[key];
      if (kept === undefined) return { ok: false, error: `No saved value exists for ${key}.` };
      values[key] = kept;
    } else {
      values[key] = value;
    }
  }
  return { ok: true, values };
}

function parseStdio(raw: unknown, mutation: boolean, existing?: StoredMcpServer): Parsed {
  const parsed = (mutation ? stdioMutationSchema : stdioEntrySchema).safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid MCP server." };
  }
  const incoming = parsed.data.env ?? {};
  if (Object.keys(incoming).length > MAX_ENV) {
    return { ok: false, error: `Use at most ${MAX_ENV} environment variables.` };
  }
  const env = resolveSecrets(incoming, existing && !isRemoteMcpServer(existing) ? existing.env : undefined);
  if (!env.ok) return env;
  // Checked after resolving, so a kept write-only value is judged by what would run.
  const invalidEnv = Object.entries(env.values).map(([name, value]) => environmentEntryError(name, value)).find((error) => error !== null);
  if (invalidEnv) return { ok: false, error: invalidEnv };
  return {
    ok: true,
    server: {
      command: parsed.data.command,
      args: parsed.data.args ?? [],
      env: env.values,
      enabled: enabledFor(parsed.data.enabled, mutation, existing),
      ...(parsed.data.resultBudget !== undefined ? { resultBudget: parsed.data.resultBudget } : {}),
      ...runsOnFor(parsed.data.runsOn, mutation, existing),
      ...appsFor(parsed.data.apps, mutation, existing),
      ...botFor(parsed.data.bot, mutation, existing),
      ...optInFor(parsed.data.optIn, mutation, existing),
      ...pendingFor(parsed.data.accessPending, mutation, existing),
    },
  };
}

/** Kept on an edit, so changing a server's address or keys never reopens it to bots it was closed to. */
function optInFor(value: true | undefined, mutation: boolean, existing?: StoredMcpServer): { optIn?: true } {
  return value ?? (mutation ? existing?.optIn : undefined) ? { optIn: true } : {};
}

function pendingFor(value: true | undefined, mutation: boolean, existing?: StoredMcpServer): { accessPending?: true } {
  return value ?? (mutation ? existing?.accessPending : undefined) ? { accessPending: true } : {};
}

function botFor(value: string | undefined, mutation: boolean, existing?: StoredMcpServer): { bot?: string } {
  const bot = value ?? (mutation ? existing?.bot : undefined);
  return bot ? { bot } : {};
}

function parseRemote(raw: unknown, mutation: boolean, existing?: StoredMcpServer): Parsed {
  const parsed = (mutation ? remoteMutationSchema : remoteEntrySchema).safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid MCP server." };
  }
  const badUrl = urlError(parsed.data.url);
  if (badUrl) return { ok: false, error: badUrl };
  const incoming = parsed.data.headers ?? {};
  if (Object.keys(incoming).length > MAX_HEADERS) {
    return { ok: false, error: `Use at most ${MAX_HEADERS} headers.` };
  }
  const headers = resolveSecrets(incoming, existing && isRemoteMcpServer(existing) ? existing.headers : undefined);
  if (!headers.ok) return headers;
  // The whitespace a paste leaves around a value (a trailing newline) is dropped, on a save and on a read of what an earlier
  // version saved. A save refuses what still cannot be sent; a stored one is read as it is, and the broker refuses only its request.
  headers.values = trimmedHeaderValues(headers.values);
  const invalidHeader = Object.entries(headers.values).map(([name, value]) => headerError(name, value) ?? (mutation ? unsendableHeaderError(name, value) : null)).find((error) => error !== null);
  if (invalidHeader) return { ok: false, error: invalidHeader };
  const oauth = resolveOAuthClient(parsed.data.oauth, existing && isRemoteMcpServer(existing) ? existing.oauth : undefined);
  if (!oauth.ok) return oauth;
  return {
    ok: true,
    server: {
      type: parsed.data.type ?? "http",
      url: parsed.data.url,
      headers: headers.values,
      ...(oauth.value ? { oauth: oauth.value } : {}),
      enabled: enabledFor(parsed.data.enabled, mutation, existing),
      ...(parsed.data.resultBudget !== undefined ? { resultBudget: parsed.data.resultBudget } : {}),
      ...runsOnFor(parsed.data.runsOn, mutation, existing),
      ...appsFor(parsed.data.apps, mutation, existing),
      ...botFor(parsed.data.bot, mutation, existing),
      ...optInFor(parsed.data.optIn, mutation, existing),
      ...pendingFor(parsed.data.accessPending, mutation, existing),
    },
  };
}

function runsOnFor(value: McpRunsOn | null | undefined, mutation: boolean, existing?: StoredMcpServer): { runsOn?: McpRunsOn } {
  const runsOn = value === null ? undefined : value ?? (mutation ? existing?.runsOn : undefined);
  return runsOn ? { runsOn: { environmentId: runsOn.environmentId, label: runsOn.label } } : {};
}

function enabledFor(value: boolean | undefined, mutation: boolean, existing?: StoredMcpServer): boolean {
  if (!mutation) return value !== false;
  return existing ? (value ?? existing.enabled) : false;
}

function appsFor(value: boolean | undefined, mutation: boolean, existing?: StoredMcpServer): { apps?: false } {
  const on = value ?? (mutation && existing ? existing.apps !== false : true);
  return on ? {} : { apps: false };
}

export function parseStoredMcpServer(name: string, raw: unknown): Parsed {
  const nameError = mcpServerNameError(name);
  if (nameError) return { ok: false, error: nameError };
  return looksRemote(raw) ? parseRemote(raw, false) : parseStdio(raw, false);
}

export function parseMcpServerMutation(
  name: string,
  raw: unknown,
  existing?: StoredMcpServer,
): Parsed {
  const nameError = mcpServerNameError(name);
  if (nameError) return { ok: false, error: nameError };
  return looksRemote(raw) ? parseRemote(raw, true, existing) : parseStdio(raw, true, existing);
}

/** Minus `enabled`: a bot may never send that switch. */
const BOT_MCP_SERVER_KEYS = ["command", "args", "env", "type", "url", "headers", "oauth", "resultBudget"] as const;

function pickMcpServerFields(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of BOT_MCP_SERVER_KEYS) if (record[key] !== undefined) out[key] = record[key];
  return out;
}

/** The fields Add server and Edit may set, `enabled` included. */
export function mcpServerBody(body: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!body || typeof body !== "object") return out;
  const record = body as Record<string, unknown>;
  for (const key of ["command", "args", "env", "type", "url", "headers", "oauth", "enabled", "resultBudget", "runsOn"]) {
    if (record[key] !== undefined) out[key] = record[key];
  }
  return out;
}

export type DisabledMcpServerAdd =
  | { ok: true; name: string; server: StoredMcpServer; next: Record<string, unknown> }
  | { ok: false; status: number; error: string };

const BOT_CANNOT_SWITCH = "A bot cannot change the on/off switch. The server is saved off, and only the user can turn it on in MCP server settings.";

/** Never probes or launches; the caller still applies organisation policy before writing. `ownerOf` names the bot the
 * server will belong to (worked out by the caller, never taken from the body), so the per-bot limit counts it there. */
export function addDisabledMcpServer(
  current: Record<string, unknown>,
  body: unknown,
  ownerOf?: (server: StoredMcpServer) => string | undefined,
): DisabledMcpServerAdd {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, status: 400, error: "Expected an MCP server object with a name." };
  }
  const record = body as Record<string, unknown>;
  if (Object.hasOwn(record, "enabled")) return { ok: false, status: 400, error: BOT_CANNOT_SWITCH };
  const name = typeof record.name === "string" ? record.name : "";
  if (name && Object.hasOwn(current, name)) {
    return { ok: false, status: 409, error: "An MCP server with that name already exists." };
  }
  const parsed = parseMcpServerMutation(name, pickMcpServerFields(record));
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
  const owner = ownerOf?.(parsed.server);
  const limit = mcpServerLimitError(current, [owner ? { ...parsed.server, bot: owner } : parsed.server]);
  if (limit) return { ok: false, status: 400, error: limit };
  if (parsed.server.enabled !== false) return { ok: false, status: 400, error: BOT_CANNOT_SWITCH };
  return { ok: true, name, server: parsed.server, next: { ...current, [name]: parsed.server } };
}

/** What a bot's own selection needs to know of each saved server: its name, whether it is selected-only, and whose it is. */
export function storedMcpSelectionFacts(raw: Record<string, unknown> | undefined): McpServerSelectionFacts[] {
  return Object.entries(raw ?? {}).flatMap(([name, value]): McpServerSelectionFacts[] => {
    const parsed = parseStoredMcpServer(name, value);
    return parsed.ok ? [mcpSelectionFacts(name, parsed.server)] : [];
  });
}

/** Every saved server as the bot's own picker needs it: switch, flag and owner. */
export function storedMcpPickerServers(raw: Record<string, unknown> | undefined): McpPickerServer[] {
  return Object.entries(raw ?? {}).flatMap(([name, value]): McpPickerServer[] => {
    const parsed = parseStoredMcpServer(name, value);
    return parsed.ok ? [{ ...mcpSelectionFacts(name, parsed.server), enabled: parsed.server.enabled }] : [];
  });
}

export const mcpSelectionFacts = (name: string, server: Pick<StoredMcpServer, "optIn" | "bot">): McpServerSelectionFacts =>
  ({ name, ...(server.optIn ? { optIn: true } : {}), ...(server.bot ? { bot: server.bot } : {}) });

export function listMcpServers(raw: Record<string, unknown> | undefined): McpServerListing[] {
  return Object.entries(raw ?? {}).flatMap(([name, value]): McpServerListing[] => {
    const parsed = parseStoredMcpServer(name, value);
    if (!parsed.ok) return [];
    const { server } = parsed;
    if (isRemoteMcpServer(server)) {
      return [{
        name,
        type: server.type,
        url: server.url,
        headerKeys: Object.keys(server.headers).sort(),
        enabled: server.enabled,
        ...(server.resultBudget !== undefined ? { resultBudget: server.resultBudget } : {}),
        apps: server.apps !== false,
        ...(server.oauth ? {
          oauth: {
            ...(server.oauth.clientId ? { clientId: server.oauth.clientId } : {}),
            scopes: server.oauth.scopes ?? [],
            clientSecretConfigured: Boolean(server.oauth.clientSecret),
            ...(server.oauth.redirectUri ? { redirectUri: server.oauth.redirectUri } : {}),
          },
        } : {}),
        ...(server.runsOn ? { runsOn: server.runsOn } : {}),
        ...(server.bot ? { bot: server.bot } : {}),
        ...(server.optIn ? { optIn: true as const } : {}),
        ...(server.accessPending ? { accessPending: true as const } : {}),
      }];
    }
    return [{
      name,
      command: server.command,
      args: server.args,
      envKeys: Object.keys(server.env).sort(),
      enabled: server.enabled,
      ...(server.resultBudget !== undefined ? { resultBudget: server.resultBudget } : {}),
      ...(server.runsOn ? { runsOn: server.runsOn } : {}),
      apps: server.apps !== false,
      ...(server.bot ? { bot: server.bot } : {}),
      ...(server.optIn ? { optIn: true as const } : {}),
      ...(server.accessPending ? { accessPending: true as const } : {}),
    }];
  });
}

function pickEntry(record: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) if (record[key] !== undefined) out[key] = record[key];
  return out;
}

/** Accepts {"mcpServers": {...}} (Claude Code, Cursor, Claude Desktop), a bare {name: entry} map, or one {name, command|url} entry. */
export function parseMcpServersImport(
  text: string,
): { ok: true; servers: Record<string, StoredMcpServer> } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "That is not valid JSON." };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: 'Expected an object like {"mcpServers": {"name": {"command": "npx", "args": [...]}}}.' };
  }
  const root = parsed as Record<string, unknown>;
  let entries: Record<string, unknown>;
  if (root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)) {
    entries = root.mcpServers as Record<string, unknown>;
  } else if (typeof root.command === "string" || typeof root.url === "string") {
    const name = typeof root.name === "string" ? root.name : "";
    if (!name) return { ok: false, error: 'A single server needs a "name".' };
    const { name: _omit, ...rest } = root;
    entries = { [name]: rest };
  } else {
    entries = root;
  }
  const names = Object.keys(entries);
  if (names.length === 0) return { ok: false, error: "No servers found in that JSON." };
  if (names.length > MAX_MCP_SERVERS) {
    return { ok: false, error: `Import at most ${MAX_MCP_SERVERS} servers at once.` };
  }
  const servers: Record<string, StoredMcpServer> = {};
  for (const rawName of names) {
    const entry = entries[rawName];
    const name = slugMcpName(rawName);
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, error: `"${rawName}" is not a server entry.` };
    }
    const record = entry as Record<string, unknown>;
    if (Object.hasOwn(servers, name)) return { ok: false, error: `"${rawName}" appears twice.` };
    // `enabled` from the paste is dropped so nothing runs before it was tested.
    const result = parseMcpServerMutation(name, looksRemote(record)
      ? pickEntry(record, ["type", "url", "headers", "resultBudget"])
      : pickEntry(record, ["command", "args", "env", "resultBudget"]));
    if (!result.ok) return { ok: false, error: `"${rawName}": ${result.error}` };
    servers[name] = result.server;
  }
  return { ok: true, servers };
}

