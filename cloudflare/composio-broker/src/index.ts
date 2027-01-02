import { z } from "zod";

import { planAccountLink, retryLabel } from "../../../shared/connector-account-link";
import { nameInApp } from "../../../shared/connector-accounts";
import { appEventStats, composioWebhook, pollEvents, presentCloudGrant, queueTestEvent, runHourly } from "./app-events";
import {
  ACCOUNT_ID,
  DAY_MS,
  MAX_CONNECTED_ACCOUNT_PAGES,
  actingUser,
  composioRequest,
  json,
  JSON_HEADERS,
  readBoundedBody,
  refusedForGood,
  registrationKey,
  sha256,
  tooManyRequests,
  upstreamError,
  upstreamFetch,
  type ConnectedAccountResponse,
  eventInstallation,
  type InstallationRow,
} from "./common";
import { deleteAccount, readAccounts, type AccountsRead } from "./connected-accounts";
import { eraseInstallation } from "./erase";
import { requestFileUpload } from "./files";
import { appSandboxUse } from "../../../shared/app-sandbox";
import { GROK_LINK_ATTACH_PATH, GROK_LINK_MCP_PATH } from "../../../shared/grok-link";
import { grokLinkCall, grokLinkRoute, redactPath, sweepGrokLinks } from "./grok-link";
import { edgeCache, keptValues } from "./kept";
import { accountsUnder, canonicalToolkitSlug, chooseAuthConfigs, outgrown, type AuthConfigMap } from "./session-auth-configs";
import { adoptSharedUser, me, shareUser } from "./sharing";
import { createTrigger, deleteTrigger, followConversations, getTriggerType, listTriggers, listTriggerTypes, updateTrigger } from "./triggers";

interface ComposioSession {
  sessionId: string;
  url: string;
  headers: Record<string, string>;
  userId?: string;
  multiAccountConfigured: boolean;
  /** The account cap Composio echoed, when it did. */
  maxAccounts?: number;
  /** The auth configs Composio's answer says it names, by canonical toolkit slug. */
  authConfigs: AuthConfigMap;
  /** Whether the Session has the apps' sandbox, when Composio's answer says. */
  sandbox?: boolean;
}

interface ConnectedAccountSummary {
  id: string;
  alias?: string;
  /** What the app itself calls the account. */
  name?: string;
  status: string;
}

interface ConnectorServiceState {
  connected: boolean;
  pending: boolean;
  status: string;
  accounts: ConnectedAccountSummary[];
}

interface AccountLinkRequest {
  toolkit: string;
  alias?: string;
}

const sessionWireSchema = z.object({
  session_id: z.string().min(1),
  mcp: z.object({
    url: z.string().min(1),
    headers: z.record(z.string(), z.string()).optional(),
  }),
  config: z.object({
    user_id: z.string().optional(),
    multi_account: z.object({
      enable: z.boolean().optional(),
      max_accounts_per_toolkit: z.number().optional(),
      require_explicit_selection: z.boolean().optional(),
    }).optional(),
    auth_configs: z.record(z.string(), z.string()).optional(),
    // Read only if it turns out to be `{ enable: boolean }`: its shape must never fail a Session lookup.
    workbench: z.unknown().optional(),
  }).optional(),
});
type SessionWire = z.infer<typeof sessionWireSchema>;

// A Session reaches a toolkit Composio doesn't manage auth for (a BYO OAuth
// app) only if created with the project's auth config id under
// `auth_configs`.
const authConfigItemSchema = z.object({
  id: z.string().optional(),
  status: z.string().nullable().optional(),
  is_composio_managed: z.boolean().optional(),
  is_enabled_for_tool_router: z.boolean().nullable().optional(),
  last_updated_at: z.string().nullable().optional(),
  toolkit: z.object({ slug: z.string().optional() }).optional(),
});
const authConfigsPageSchema = z.object({
  items: z.array(authConfigItemSchema).optional(),
  next_cursor: z.string().nullable().optional(),
});

const toolkitItemSchema = z.object({
  slug: z.string().optional(),
  is_no_auth: z.boolean().optional(),
  connected_account: z.object({ id: z.string().optional(), status: z.string().optional() }).nullable().optional(),
});
type ToolkitItem = z.infer<typeof toolkitItemSchema>;
const toolkitPageSchema = z.object({
  items: z.array(toolkitItemSchema).optional(),
  next_cursor: z.string().nullable().optional(),
});
const linkResponseSchema = z.object({ redirect_url: z.string().optional() });
const aliasRequestSchema = z.object({ alias: z.string().nullable().optional() });
const MAX_MCP_BODY = 2 * 1024 * 1024;
/** Ten accounts per app is the most Composio allows (its range is 2-10). A Session keeps the cap it was made with,
 * so one made under a lower cap is raised in place before its next sign-in link. */
const MULTI_ACCOUNT_CONFIG = {
  enable: true,
  max_accounts_per_toolkit: 10,
  require_explicit_selection: true,
} as const;
const MAX_AUTH_CONFIG_PAGES = 20;
/** Composio's catalog cursor is base64 of the page and limit. */
const CATALOG_CURSOR = /^[A-Za-z0-9+/_=-]{1,256}$/;
const printableAliasSchema = z.string().min(1).max(64).refine((value) => {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined || codePoint < 32 || codePoint === 127) return false;
  }
  return true;
});

function normalizeAccountAlias(value: string | null | undefined): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = z.string().safeParse(value);
  if (!parsed.success) throw new Error("Account alias must be text");
  const alias = parsed.data.trim();
  if (!printableAliasSchema.safeParse(alias).success) {
    throw new Error("Account alias must be 1-64 printable characters");
  }
  return alias;
}

function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function sandboxEcho(workbench: unknown): { sandbox?: boolean } {
  const enable = workbench && typeof workbench === "object" && !Array.isArray(workbench) ? (workbench as { enable?: unknown }).enable : undefined;
  return typeof enable === "boolean" ? { sandbox: enable } : {};
}

/** Security: requests with the project key go to a Session's MCP address. */
function atComposio(url: URL) {
  return url.protocol === "https:" && (url.hostname === "composio.dev" || url.hostname.endsWith(".composio.dev"));
}

function parseSession(value: SessionWire): ComposioSession {
  const url = new URL(value.mcp.url);
  if (!atComposio(url)) throw new Error("Composio returned an untrusted MCP URL");
  const headers: Record<string, string> = {};
  if (value.mcp.headers) {
    for (const [name, header] of Object.entries(value.mcp.headers)) {
      if (/^(host|cookie|content-length|x-api-key)$/i.test(name)) continue;
      headers[name] = header;
    }
  }
  const config = value.config;
  const multi = config?.multi_account;
  return {
    sessionId: value.session_id,
    url: url.toString(),
    headers,
    userId: config?.user_id,
    // Only `enable` gates reuse: the cap and selection flags are requested at
    // creation, and recreating a Session would post the same config and get
    // the same echo back — strict equality here can only churn, never fix.
    multiAccountConfigured: multi?.enable === true,
    maxAccounts: multi?.max_accounts_per_toolkit,
    ...(sandboxEcho(config?.workbench)),
    authConfigs: Object.fromEntries(
      Object.entries(config?.auth_configs ?? {}).map(([slug, id]) => [canonicalToolkitSlug(slug), id]),
    ),
  };
}

async function getSession(env: Env, sessionId: string) {
  const response = await composioRequest(env, `/tool_router/session/${encodeURIComponent(sessionId)}`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(await upstreamError(response, `Session lookup failed (${response.status})`));
  return parseSession(sessionWireSchema.parse(await response.json()));
}

/** Security: every Session is made without the apps' sandbox (Composio's code tools, which run on its servers and can
 *  put a file in its storage behind a link anyone can open). There is no way to ask this service for one with it. */
async function createSession(env: Env, userId: string, authConfigs: AuthConfigMap = {}) {
  const response = await composioRequest(env, "/tool_router/session", {
    method: "POST",
    body: JSON.stringify({
      user_id: userId,
      workbench: { enable: false },
      manage_connections: {
        enable: true,
        enable_wait_for_connections: true,
        // Bots never remove a connection; a person does, from Apps.
        enable_connection_removal: false,
      },
      multi_account: MULTI_ACCOUNT_CONFIG,
      ...(Object.keys(authConfigs).length ? { auth_configs: authConfigs } : {}),
    }),
  });
  if (!response.ok) throw Object.assign(new Error(await upstreamError(response, `Session creation failed (${response.status})`)), { status: response.status });
  const session = parseSession(sessionWireSchema.parse(await response.json()));
  if (session.userId && session.userId !== userId) throw new Error("Composio created a Session for another user");
  // Never expected. The sandbox's tools stay refused by name in proxyMcp, so this is loud rather than fatal.
  if (session.sandbox === true) console.error(JSON.stringify({ message: "Composio made a Session with the sandbox on though it was asked off", sessionId: session.sessionId }));
  return { ...session, userId };
}

/** A Session that names the auth configs of the person's accounts, or `instead` when Composio refuses those for good. An
 *  auth config can be deleted while accounts under it stay (https://docs.composio.dev/reference/sdk-reference/typescript/auth-configs),
 *  and a Session that names something the project does not have is answered 404
 *  (https://docs.composio.dev/reference/api-reference/tool-router/postToolRouterSession). */
async function makeSession(env: Env, userId: string, names: AuthConfigMap, instead?: AuthConfigMap) {
  try {
    return await createSession(env, userId, names);
  } catch (error) {
    if (!instead || !refusedForGood(error) || JSON.stringify(instead) === JSON.stringify(names)) throw error;
    return createSession(env, userId, instead);
  }
}

/** The project's own (not Composio-managed) auth configs: newest enabled one
 *  per toolkit. Paged like the account inventory. */
async function listCustomAuthConfigs(env: Env): Promise<AuthConfigMap> {
  const chosen = new Map<string, { id: string; updated: string }>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_AUTH_CONFIG_PAGES; page += 1) {
    const params = new URLSearchParams({ is_composio_managed: "false", limit: "100" });
    if (cursor) params.set("cursor", cursor);
    const response = await composioRequest(env, `/auth_configs?${params}`);
    if (!response.ok) throw Object.assign(new Error(await upstreamError(response, `Auth config lookup failed (${response.status})`)), { status: response.status });
    const body = authConfigsPageSchema.parse(await response.json());
    for (const item of body.items ?? []) {
      const slug = item.toolkit?.slug ? canonicalToolkitSlug(item.toolkit.slug) : "";
      if (!slug || !item.id || item.is_composio_managed === true) continue;
      if (item.is_enabled_for_tool_router === false) continue;
      if (item.status && /^(disabled|inactive|expired|deleted)$/i.test(item.status)) continue;
      const updated = item.last_updated_at ?? "";
      const current = chosen.get(slug);
      if (!current || updated > current.updated) chosen.set(slug, { id: item.id, updated });
    }
    const next = body.next_cursor || undefined;
    if (!next || next === cursor) break;
    cursor = next;
  }
  return Object.fromEntries([...chosen].sort(([a], [b]) => a.localeCompare(b)).map(([slug, { id }]) => [slug, id]));
}

/** The Worker serves one Composio project, so its auth configs are read once
 *  per data center every ten minutes. A failed read keeps the last good map,
 *  for up to a day, and is tried again after a minute. */
const AUTH_CONFIG_TTL_MS = 10 * 60_000;
const AUTH_CONFIG_RETRY_MS = 60_000;
const authConfigMapSchema = z.record(z.string(), z.string());
const keptAuthConfigs = keptValues("auth-configs", DAY_MS, authConfigMapSchema);
const authConfigsAsked = keptValues("auth-configs-asked", AUTH_CONFIG_RETRY_MS, z.literal(true));
let authConfigCache: { configs?: AuthConfigMap; expiresAt: number } | undefined;

/** Undefined while Composio has not said which auth configs the project has. */
async function projectAuthConfigs(env: Env, ctx: ExecutionContext): Promise<AuthConfigMap | undefined> {
  if (authConfigCache && Date.now() < authConfigCache.expiresAt) return authConfigCache.configs;
  const kept = await keptAuthConfigs.read(env, []);
  const last = kept?.value ?? authConfigCache?.configs;
  const now = Date.now();
  if (kept && now - kept.at < AUTH_CONFIG_TTL_MS) {
    authConfigCache = { configs: last, expiresAt: kept.at + AUTH_CONFIG_TTL_MS };
    return last;
  }
  if (await authConfigsAsked.read(env, [])) return last;
  const sayAsked = () => ctx.waitUntil(authConfigsAsked.write(env, [], true, now));
  if (last) sayAsked();
  let configs: AuthConfigMap | undefined;
  try {
    configs = await listCustomAuthConfigs(env);
  } catch (error) {
    console.error(JSON.stringify({ message: "auth config lookup failed", error: error instanceof Error ? error.message : String(error) }));
    if (!last && refusedForGood(error)) configs = {};
  }
  if (configs) ctx.waitUntil(keptAuthConfigs.write(env, [], configs, now));
  else if (!last) sayAsked();
  authConfigCache = configs ? { configs, expiresAt: now + AUTH_CONFIG_TTL_MS } : { configs: last, expiresAt: now + AUTH_CONFIG_RETRY_MS };
  return authConfigCache.configs;
}

function authConfigsKey(sessionId: string, wanted: AuthConfigMap) {
  return `${sessionId}:${JSON.stringify(wanted)}`;
}

/** Session ids this isolate already tried to upgrade once. If the fresh Session
 *  still doesn't echo multi-account, Composio isn't granting it. */
const multiAccountUpgradeAttempted = new Set<string>();
/** Session ids this isolate already raised to the current account cap. */
const accountCapRaised = new Set<string>();

/** A Session made under a lower account cap gets the current one, in place, so
 *  its MCP endpoint stays. If Composio refuses or can't be reached, the old cap
 *  stays, the next link tries again, and this link goes ahead. */
async function raiseAccountCap(session: UsableSession, env: Env) {
  if (session.maxAccounts === undefined || session.maxAccounts >= MULTI_ACCOUNT_CONFIG.max_accounts_per_toolkit
    || accountCapRaised.has(session.sessionId)) return;
  const response = await composioRequest(env, `/tool_router/session/${encodeURIComponent(session.sessionId)}`, {
    method: "PATCH",
    body: JSON.stringify({ multi_account: MULTI_ACCOUNT_CONFIG }),
  }).catch((error: unknown) => {
    console.warn(JSON.stringify({ message: "account cap not raised", error: error instanceof Error ? error.message : String(error) }));
    return null;
  });
  if (!response) return;
  if (!response.ok) {
    console.warn(JSON.stringify({ message: "account cap not raised", status: response.status }));
    return;
  }
  accountCapRaised.add(session.sessionId);
}

/** Likewise for an `auth_configs` echo Composio leaves out, keyed by the map
 *  asked for so a new auth config still triggers one more upgrade. */
const authConfigUpgradeAttempted = new Set<string>();

/** Session ids this isolate made with the apps' sandbox off. */
const sandboxOffSessions = new Set<string>();

/** Whether the installation's Session is known to be without the apps' sandbox: Composio's answer says so, the row
 *  records its id as made that way, or this isolate made it. A Session from before is none of these and is replaced. */
function sandboxKnownOff(installation: InstallationRow, session: ComposioSession) {
  if (session.sandbox !== undefined) return !session.sandbox;
  return installation.sandbox_off_session_id === session.sessionId || sandboxOffSessions.has(session.sessionId);
}

/** Installations whose Session this isolate could not replace, and when it may try again. Until then the Session from
 *  before keeps serving ordinary calls (the sandbox's tools are refused by name whatever the Session has), so a
 *  failure at Composio never takes connected apps down. On a database without migration 0007 nothing records a
 *  replacement, so one that Composio's answer does not confirm is tried once per isolate and no more. */
const SANDBOX_OFF_RETRY_MS = 10 * 60_000;
const sandboxOffRetryAt = new Map<string, number>();

function mayReplaceForSandbox(installation: InstallationRow) {
  return Date.now() >= (sandboxOffRetryAt.get(installation.id) ?? 0);
}

type ReplacedWhy = "none_yet" | "gone" | "user_absent" | "user_differs" | "multi_account_absent" | "auth_config_absent"
  | "auth_config_differs" | "sandbox_on" | "sandbox_unrecorded";

/** What a Session falls short of, each thing once. It is replaced for it, although Composio can also change a Session in
 *  place (https://docs.composio.dev/docs/changelog/2026/05/08). */
function whyReplaced(installation: InstallationRow, session: ComposioSession | null, user: string, authConfigs: AuthConfigMap): ReplacedWhy[] {
  if (!installation.session_id) return ["none_yet"];
  if (!session) return ["gone"];
  const why: ReplacedWhy[] = [];
  if (session.userId === undefined) why.push("user_absent");
  else if (session.userId !== user) why.push("user_differs");
  if (!session.multiAccountConfigured && !multiAccountUpgradeAttempted.has(session.sessionId)) why.push("multi_account_absent");
  if (!authConfigUpgradeAttempted.has(authConfigsKey(session.sessionId, authConfigs))) {
    const held = Object.entries(authConfigs).map(([slug, id]) => ({ wanted: id, has: session.authConfigs[slug] }));
    if (held.some(({ has }) => has === undefined)) why.push("auth_config_absent");
    if (held.some(({ wanted, has }) => has !== undefined && has !== wanted)) why.push("auth_config_differs");
  }
  if (!sandboxKnownOff(installation, session) && mayReplaceForSandbox(installation)) why.push(session.sandbox ? "sandbox_on" : "sandbox_unrecorded");
  return why;
}

/** Security: fixed codes and booleans only. An id, token, URL, user or config value must never be added to this line. */
function logReplaced(installation: InstallationRow, why: ReplacedWhy[]) {
  const oldId = installation.session_id;
  console.log(JSON.stringify({
    message: "Session replaced",
    why,
    recorded: oldId ? installation.sandbox_off_session_id === oldId : false,
    madeByThisIsolate: oldId ? sandboxOffSessions.has(oldId) : false,
  }));
}

/** What requests use of a Session that Composio confirmed, or made, for `userId`. */
interface UsableSession extends Pick<ComposioSession, "sessionId" | "url" | "headers" | "maxAccounts"> {
  userId: string;
  /** The auth config per app that it names, or was to name. Undefined when that is not known: no account is judged then. */
  named?: AuthConfigMap;
}

interface CheckedSession {
  session: UsableSession;
  /** When Composio confirmed it. */
  confirmedAt: number;
  /** The project's auth configs it was accepted under, when Composio had said which. */
  authConfigs?: AuthConfigMap;
}

/** A Session's MCP URL and headers are fixed for its id, so a recent check is
 *  reused: for five minutes in the isolate, for an hour in the data center. */
const VERIFIED_SESSION_TTL_MS = 5 * 60_000;
const KEPT_SESSION_TTL_MS = 60 * 60_000;
const VERIFIED_SESSION_LIMIT = 1_000;
const verifiedSessions = new Map<string, CheckedSession & { heldAt: number }>();

/** Security: without the headers of Composio's answer, which can hold the project key
 *  (https://docs.composio.dev/docs/sessions-via-mcp#what-the-mcp-headers-carry). */
const keptSessions = keptValues("session", KEPT_SESSION_TTL_MS, z.object({
  sessionId: z.string(),
  userId: z.string(),
  url: z.url().refine((url) => atComposio(new URL(url))),
  maxAccounts: z.number().optional(),
  named: authConfigMapSchema.optional(),
  authConfigs: authConfigMapSchema.optional(),
}));

function holdSession(checked: CheckedSession) {
  const { sessionId } = checked.session;
  verifiedSessions.delete(sessionId);
  verifiedSessions.set(sessionId, { ...checked, heldAt: Date.now() });
  // Maps iterate in insertion order, so the oldest entries go first.
  for (const oldest of verifiedSessions.keys()) {
    if (verifiedSessions.size <= VERIFIED_SESSION_LIMIT) break;
    verifiedSessions.delete(oldest);
  }
}

function rememberSession(
  installation: InstallationRow,
  session: ComposioSession & UsableSession,
  authConfigs: AuthConfigMap | undefined,
  env: Env,
  ctx: ExecutionContext,
) {
  const confirmedAt = Date.now();
  holdSession({ session, confirmedAt, authConfigs });
  // Security: a Session that may still have the sandbox stays with this isolate, so that the others go on trying to
  // replace it. So does one whose address wants headers of its own.
  if (!sandboxKnownOff(installation, session) || Object.keys(session.headers).length) return;
  const { sessionId, userId, url, maxAccounts, named } = session;
  ctx.waitUntil(keptSessions.write(env, [sessionId, userId], { sessionId, userId, url, maxAccounts, named, authConfigs }, confirmedAt));
}

async function forgetSession(sessionId: string | null, userId: string) {
  if (!sessionId) return;
  verifiedSessions.delete(sessionId);
  await keptSessions.drop([sessionId, userId]);
}

/** What an answer that is not ok says about the Session it was asked under; no status means no answer came. */
async function doubtSession({ sessionId, userId }: UsableSession, status?: number) {
  // The request took too long, or the whole project sent too many.
  if (status === 408 || status === 429) return;
  // Composio's own trouble, though an MCP address that stopped working looks the same: worth one look-up per isolate in
  // five minutes, not one per request while Composio is down.
  const confirmedAt = verifiedSessions.get(sessionId)?.confirmedAt ?? 0;
  if ((status === undefined || status >= 500) && Date.now() - confirmedAt < VERIFIED_SESSION_TTL_MS) return;
  await forgetSession(sessionId, userId);
}

/** Security: the Session id and the user are the installation's own row's, and what is kept must name both. */
async function checkedSession(installation: InstallationRow, env: Env): Promise<CheckedSession | undefined> {
  const sessionId = installation.session_id;
  if (!sessionId) return undefined;
  const userId = actingUser(installation);
  const own = verifiedSessions.get(sessionId);
  const now = Date.now();
  if (own?.session.userId === userId && now - own.heldAt < VERIFIED_SESSION_TTL_MS && now - own.confirmedAt < KEPT_SESSION_TTL_MS) return own;
  verifiedSessions.delete(sessionId);
  const kept = await keptSessions.read(env, [sessionId, userId]);
  if (kept?.value.sessionId !== sessionId || kept.value.userId !== userId) return undefined;
  const { authConfigs, ...session } = kept.value;
  const checked = { session: { ...session, headers: {} }, confirmedAt: kept.at, authConfigs };
  holdSession(checked);
  return checked;
}

const LAST_SEEN_INTERVAL_MS = 60 * 60_000;

function touchLastSeen(installation: InstallationRow, env: Env, ctx: ExecutionContext) {
  const now = Date.now();
  if (now - (installation.last_seen_at ?? 0) < LAST_SEEN_INTERVAL_MS) return;
  installation.last_seen_at = now;
  ctx.waitUntil(
    env.DB.prepare("UPDATE installations SET last_seen_at = ? WHERE id = ?")
      .bind(now, installation.id)
      .run()
      .catch((error: Error) => console.error(JSON.stringify({ message: "last-seen update failed", id: installation.id, error: error.message }))),
  );
}

async function limitSessionRequests(installation: InstallationRow, env: Env) {
  if (!(await env.SESSION_LIMITER.limit({ key: installation.id })).success) throw tooManyRequests();
}

interface HeldSession {
  session: UsableSession;
  /** True while the Session is one an earlier request checked, not one Composio confirmed for this request. */
  reused: boolean;
}

/** The installation's Session. One checked before is used as it is while the project's auth configs are those it was
 *  accepted under: the row is this request's own read, so its Session id and user are current. */
async function currentSession(installation: InstallationRow, env: Env, ctx: ExecutionContext): Promise<HeldSession> {
  const [checked, authConfigs] = await Promise.all([checkedSession(installation, env), projectAuthConfigs(env, ctx)]);
  if (checked && (!authConfigs || JSON.stringify(checked.authConfigs) === JSON.stringify(authConfigs))) {
    touchLastSeen(installation, env, ctx);
    return { session: checked.session, reused: true };
  }
  return { session: await verifySession(installation, env, ctx), reused: false };
}

async function heldSession(installation: InstallationRow, env: Env, ctx: ExecutionContext) {
  await limitSessionRequests(installation, env);
  return currentSession(installation, env, ctx);
}

async function ensureSession(installation: InstallationRow, env: Env, ctx: ExecutionContext) {
  return (await heldSession(installation, env, ctx)).session;
}

/** A request under the installation's Session. Composio answers 404 or 410 for a Session it dropped, having done nothing:
 *  a reused Session is then looked up again and the request sent once more. */
async function sessionRequest(
  held: HeldSession,
  installation: InstallationRow,
  env: Env,
  ctx: ExecutionContext,
  path: (sessionId: string) => string,
  init?: RequestInit,
) {
  let response = await composioRequest(env, path(held.session.sessionId), init);
  if (held.reused && (response.status === 404 || response.status === 410)) {
    await doubtSession(held.session, response.status);
    await response.body?.cancel();
    held.session = await verifySession(installation, env, ctx);
    held.reused = false;
    response = await composioRequest(env, path(held.session.sessionId), init);
  }
  if (!response.ok) await doubtSession(held.session, response.status);
  return response;
}

async function currentInstallation(env: Env, id: string) {
  const current = await env.DB.prepare("SELECT * FROM installations WHERE id = ?").bind(id).first<InstallationRow>();
  if (!current || current.disabled_at !== null) throw json({ error: "unauthorized" }, 401);
  return current;
}

/** Less than the three seconds the app gives a bot's tool list. */
const DECIDING_ACCOUNTS_MS = 2_000;

/** The accounts that decide which auth configs a Session names. */
async function decidingAccounts(env: Env, userId: string, project: AuthConfigMap): Promise<AccountsRead> {
  const apps = Object.keys(project);
  if (!apps.length) return { accounts: [] };
  return Promise.race([
    readAccounts(env, userId, apps),
    new Promise<AccountsRead>((resolve) => { setTimeout(resolve, DECIDING_ACCOUNTS_MS, { accounts: null, failed: "now" }); }),
  ]);
}

/** `listed`: the accounts of `user`, when the caller has just read them. Then they are not read again, which could take too
 *  long to decide by. */
async function verifySession(installation: InstallationRow, env: Env, ctx: ExecutionContext, listed?: { user: string; accounts: ConnectedAccountResponse[] | null }) {
  const known = await projectAuthConfigs(env, ctx);
  const project = known ?? {};
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const user = actingUser(installation);
    const [found, { accounts, failed }] = await Promise.all([
      installation.session_id ? getSession(env, installation.session_id) : null,
      listed?.accounts && listed.user === user ? { accounts: listed.accounts, failed: undefined } : decidingAccounts(env, user, project),
    ]);
    const own = found?.userId === user ? found : null;
    const names = chooseAuthConfigs(project, accounts, own?.authConfigs ?? {});
    const why = known ? whyReplaced(installation, found, user, failed === "now" ? {} : names) : [];
    const misnamed = why.includes("auth_config_absent") || why.includes("auth_config_differs");
    const sandbox = why.includes("sandbox_on") || why.includes("sandbox_unrecorded");
    // Until the project's auth configs are known, a Session made could lack the project's own apps, and its MCP address
    // would change under a bot at work once they are. So none is made: the one there is serves, or the caller tries again.
    const usable = why.includes("multi_account_absent") ? null : own;
    if (!known && !usable) {
      console.error(JSON.stringify({ message: "No Session for this installation: the project's auth configs could not be read yet" }));
      throw json({ error: NO_SESSION }, 503);
    }
    if (why.length) logReplaced(installation, why);
    // Security: a usable Session that may still have the sandbox is replaced by one made without it, as is one that names
    // other auth configs than it should. If Composio cannot make one now, the old Session serves this request and the
    // replacement is tried again later.
    let replacement: ComposioSession | null = null;
    let tryAgainSoon = failed === "now" && !usable;
    if (usable && why.length) {
      try {
        replacement = await makeSession(env, user, names, sandbox ? project : undefined);
      } catch (error) {
        console.error(JSON.stringify({ message: "Session not replaced; keeping the old one for now", id: installation.id, error: error instanceof Error ? error.message : String(error) }));
        tryAgainSoon = !refusedForGood(error);
      }
    }
    if (usable && sandbox) {
      // Made, but nothing will say so later (no column to record it in, or Composio's own answer disagrees): once is all.
      const unconfirmed = replacement && (installation.sandbox_off_session_id === undefined || replacement.sandbox === true);
      if (!replacement) sandboxOffRetryAt.set(installation.id, Date.now() + SANDBOX_OFF_RETRY_MS);
      else if (unconfirmed) sandboxOffRetryAt.set(installation.id, Infinity);
      else sandboxOffRetryAt.delete(installation.id);
    }
    let session: ComposioSession;
    let named: AuthConfigMap | undefined = names;
    if (usable && !replacement) {
      const current = await currentInstallation(env, installation.id);
      if (actingUser(current) !== user) {
        Object.assign(installation, current);
        continue;
      }
      touchLastSeen(installation, env, ctx);
      session = usable;
      if (misnamed) named = undefined;
      else if (!accounts) named = session.authConfigs;
    } else {
      // No Session to fall back on (a new installation, or one whose Session is gone): say why in the log and to the caller.
      session = replacement ?? await makeSession(env, user, names, project).catch((error: unknown) => {
        // A status means Composio answered and refused; without one the request never got a usable answer (the network,
        // an answer of another shape, a Session for another user). The reason is the error's own words, cut short.
        const status = (error as { status?: number }).status ?? null;
        console.error(JSON.stringify({
          message: status === null ? "No Session for this installation: making one failed before Composio gave a usable answer" : "No Session for this installation: Composio refused to make one with the sandbox off",
          id: installation.id, status, error: (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 240),
        }));
        throw json({ error: NO_SESSION }, 503);
      });
      multiAccountUpgradeAttempted.add(session.sessionId);
      authConfigUpgradeAttempted.add(authConfigsKey(session.sessionId, names));
      sandboxOffSessions.add(session.sessionId);
      const userColumn = installation.shared_user_id === undefined ? "composio_user_id" : "COALESCE(shared_user_id, composio_user_id)";
      const recorded = installation.sandbox_off_session_id !== undefined;
      const saved = await env.DB.prepare(
        `UPDATE installations SET session_id = ?1, last_seen_at = ?2${recorded ? ", sandbox_off_session_id = ?1" : ""} WHERE id = ?3 AND ${userColumn} = ?4 AND disabled_at IS NULL`,
      ).bind(session.sessionId, Date.now(), installation.id, user).run();
      if (!saved.meta.changes) {
        Object.assign(installation, await currentInstallation(env, installation.id));
        continue;
      }
      installation.session_id = session.sessionId;
      if (recorded) installation.sandbox_off_session_id = session.sessionId;
      // They find out by themselves within the hour, so this request goes on without it.
      if (misnamed) await env.DB.prepare(`UPDATE installations SET session_id = NULL WHERE ${userColumn} = ?1 AND id != ?2 AND session_id IS NOT NULL`).bind(user, installation.id).run()
        .catch((error: Error) => console.error(JSON.stringify({ message: "the person's other installations keep their Session for now", id: installation.id, error: error.message })));
    }
    const checked = { ...session, userId: user, named };
    // Held by this isolate alone, so that the others go on trying too.
    if (tryAgainSoon) holdSession({ session: checked, confirmedAt: Date.now(), authConfigs: known });
    else rememberSession(installation, checked, known, env, ctx);
    return checked;
  }
  throw json({ error: CONNECTIONS_CHANGED }, 503);
}

/** What a request is told when its installation moved to another person's connected apps while it ran. */
const CONNECTIONS_CHANGED = "Connected apps changed. Try again.";

/** What an installation with no Session is told when Composio would not make one. */
const NO_SESSION = "Connected apps could not start: Composio did not make a Session for this installation. Try again in a few minutes.";

/** What a bot is told when a request names a sandbox tool. */
const SANDBOX_REFUSAL = "This call was not performed. Running code on Composio's servers (COMPOSIO_REMOTE_WORKBENCH, "
  + "COMPOSIO_REMOTE_BASH_TOOL and tools like them) is not available on OpenMausBot's connected-apps service, directly or inside "
  + "another tool. Use a direct app tool, or tell the person what this needs.";

function sandboxRefusal(frame: unknown) {
  const id = frame && typeof frame === "object" && !Array.isArray(frame) ? (frame as { id?: unknown }).id ?? null : null;
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: SANDBOX_REFUSAL }], isError: true } }), { headers: JSON_HEADERS });
}

async function authenticate(request: Request, env: Env) {
  const token = request.headers.get("authorization")?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
  if (!token) return null;
  // Every column, so a database that has not run a later migration still answers.
  const row = await env.DB.prepare("SELECT * FROM installations WHERE token_hash = ?").bind(await sha256(token)).first<InstallationRow>();
  return row && row.disabled_at === null ? row : null;
}

async function register(request: Request, env: Env) {
  if (env.REGISTRATION_MODE !== "open") return json({ error: "registration is temporarily closed" }, 503);
  if (!(await env.REGISTRATION_LIMITER.limit({ key: await registrationKey(request) })).success) {
    return json({ error: "too many registration attempts" }, 429);
  }
  const installationId = crypto.randomUUID();
  const token = randomToken();
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO installations (id, token_hash, composio_user_id, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(installationId, await sha256(token), `omb_${installationId.replaceAll("-", "")}`, now, now).run();
  console.log(JSON.stringify({ message: "installation registered", installationId }));
  return json({ installationId, token }, 201);
}

async function proxyMcp(request: Request, installation: InstallationRow, env: Env, ctx: ExecutionContext) {
  const body = await readBoundedBody(request, MAX_MCP_BODY);
  if (!body) return json({ error: "MCP request is too large" }, 413);
  let frame: unknown;
  try {
    frame = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "The request is not JSON." } }, 400);
  }
  // Security: one request at a time. A batch (which MCP no longer has) would carry calls past the checks made per request,
  // here and in the app's server.
  if (Array.isArray(frame)) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Send one request at a time: batches are not accepted." } }, 400);
  // Security: the sandbox's tools are refused by name, whatever the Session has and whoever asks: called directly, or
  // named anywhere inside another tool's arguments. Nothing a caller sends turns this off.
  if (appSandboxUse(frame) !== "none") return sandboxRefusal(frame);
  // What is forwarded is what was read: a body two parsers could read differently is written out again.
  const forwarded = new TextEncoder().encode(JSON.stringify(frame));
  await limitSessionRequests(installation, env);
  Object.assign(installation, await currentInstallation(env, installation.id));
  const held = await currentSession(installation, env, ctx);
  let session = held.session;
  const incomingMcpSession = request.headers.get("mcp-session-id");
  const forward = (target: UsableSession) => {
    const upstreamHeaders = new Headers(target.headers);
    upstreamHeaders.set("x-api-key", env.COMPOSIO_API_KEY);
    upstreamHeaders.set("content-type", request.headers.get("content-type") ?? "application/json");
    upstreamHeaders.set("accept", "application/json, text/event-stream");
    if (incomingMcpSession) upstreamHeaders.set("mcp-session-id", incomingMcpSession);
    return upstreamFetch(target.url, {
      method: "POST",
      headers: upstreamHeaders,
      body: forwarded,
      signal: AbortSignal.timeout(10 * 60_000),
    }).catch(async (error: unknown) => {
      await doubtSession(target);
      throw error;
    });
  };
  let response = await forward(session);
  if (held.reused && !incomingMcpSession && (response.status === 404 || response.status === 410)) {
    // Composio dropped the Session after it was checked. Without an
    // mcp-session-id the client has nothing to re-initialize, so look the
    // Session up again and resend once (a 404 or 410 from the MCP URL
    // dispatched nothing). With one, the 404 passes through.
    await doubtSession(session, response.status);
    await response.body?.cancel();
    session = await verifySession(installation, env, ctx);
    response = await forward(session);
  }
  if (!response.ok) await doubtSession(session, response.status);
  const headers = new Headers({
    "content-type": response.headers.get("content-type") ?? "application/json",
    "cache-control": "no-store",
  });
  for (const name of ["mcp-session-id", "retry-after"]) {
    const value = response.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(response.body, { status: response.status, headers });
}

/** The catalog is the same for every installation and changes rarely, so a page is kept: in this isolate, and in the
 *  data center's cache where the Worker's hostname has one. The key is the cursor alone, never anything of the caller's. */
const CATALOG_KEEP_SECONDS = 30 * 60;
const CATALOG_PAGES_KEPT = 8;
const catalogPages = new Map<string, { at: number; body: string; contentType: string }>();

function catalogResponse(body: string, contentType: string) {
  return new Response(body, { headers: { "content-type": contentType, "cache-control": "private, max-age=600" } });
}

function keepCatalogPage(cursor: string, body: string, contentType: string, at = Date.now()) {
  catalogPages.delete(cursor);
  catalogPages.set(cursor, { at, body, contentType });
  for (const oldest of catalogPages.keys()) {
    if (catalogPages.size <= CATALOG_PAGES_KEPT) break;
    catalogPages.delete(oldest);
  }
}

function hasToolkits(body: string) {
  try {
    const page = JSON.parse(body) as { items?: unknown; data?: unknown };
    const items = page.items ?? page.data;
    return Array.isArray(items) && items.length > 0;
  } catch {
    return false;
  }
}

async function catalog(env: Env, url: URL, ctx?: Pick<ExecutionContext, "waitUntil">) {
  // The catalog runs past a thousand toolkits, so pass the caller's cursor through.
  const params = new URLSearchParams({ limit: "500", sort_by: "usage" });
  const asked = url.searchParams.get("cursor");
  const cursor = asked && CATALOG_CURSOR.test(asked) ? asked : "";
  if (cursor) params.set("cursor", cursor);
  const kept = catalogPages.get(cursor);
  if (kept && Date.now() - kept.at < CATALOG_KEEP_SECONDS * 1_000) return catalogResponse(kept.body, kept.contentType);
  const edge = edgeCache();
  const edgeKey = `https://catalog.invalid/v1/catalog?${new URLSearchParams({ cursor })}`;
  const stored = await edge?.match(edgeKey).catch(() => undefined);
  if (stored) {
    const body = await stored.text();
    const contentType = stored.headers.get("content-type") ?? "application/json";
    const age = Number(stored.headers.get("age"));
    keepCatalogPage(cursor, body, contentType, Date.now() - (Number.isFinite(age) ? age * 1_000 : 0));
    return catalogResponse(body, contentType);
  }
  const response = await upstreamFetch(`${env.COMPOSIO_TOOLKIT_BASE}/toolkits?${params}`, {
    headers: { accept: "application/json", "x-api-key": env.COMPOSIO_API_KEY },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) return json({ error: await upstreamError(response, "Catalog unavailable") }, 502);
  const body = await response.text();
  const contentType = response.headers.get("content-type") ?? "application/json";
  // A page with no toolkits is an upstream hiccup or the walk's end past the last page: never kept.
  if (hasToolkits(body)) {
    keepCatalogPage(cursor, body, contentType);
    const put = edge?.put(edgeKey, new Response(body, { headers: { "content-type": contentType, "cache-control": `public, max-age=${CATALOG_KEEP_SECONDS}` } }))
      .catch((error: unknown) => console.warn(JSON.stringify({ message: "catalog page not cached", error: error instanceof Error ? error.message : String(error) })));
    if (put) ctx?.waitUntil(put);
  }
  return catalogResponse(body, contentType);
}

async function listSessionToolkits(
  request: (path: (sessionId: string) => string) => Promise<Response>,
): Promise<ToolkitItem[]> {
  const toolkits: ToolkitItem[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_CONNECTED_ACCOUNT_PAGES; page += 1) {
    // Avoid walking the full marketplace just to render the Connected tab.
    // Composio supports a server-side connected-only filter on this route.
    const params = new URLSearchParams({ limit: "50", is_connected: "true" });
    if (cursor) params.set("cursor", cursor);
    const response = await request((sessionId) => `/tool_router/session/${encodeURIComponent(sessionId)}/toolkits?${params}`);
    if (!response.ok) throw new Error(await upstreamError(response, "Toolkit inventory unavailable"));
    const body = toolkitPageSchema.parse(await response.json());
    toolkits.push(...(body.items ?? []));
    const next = body.next_cursor || undefined;
    if (!next || seenCursors.has(next)) return toolkits;
    seenCursors.add(next);
    cursor = next;
  }
  throw new Error("Toolkit inventory exceeded the pagination safety limit");
}

function summarizeAccounts(accounts: readonly ConnectedAccountResponse[], slugs: string[]) {
  const requested = new Set(slugs.map((slug) => slug.toLowerCase()));
  const bySlug = new Map<string, Array<ConnectedAccountSummary & { updatedAt: string }>>();
  for (const account of accounts) {
    const slug = account.toolkit?.slug?.toLowerCase();
    if (!slug || (requested.size && !requested.has(slug)) || !account.id || !ACCOUNT_ID.test(account.id)) continue;
    const alias = account.alias?.trim() ?? "";
    const summary: ConnectedAccountSummary & { updatedAt: string } = {
      id: account.id,
      status: account.status || "UNKNOWN",
      updatedAt: account.updated_at ?? "",
    };
    if (printableAliasSchema.safeParse(alias).success) summary.alias = alias;
    const name = nameInApp(account.state?.val.displayName);
    if (name) summary.name = name;
    const list = bySlug.get(slug) ?? [];
    list.push(summary);
    bySlug.set(slug, list);
  }
  for (const list of bySlug.values()) list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return bySlug;
}

function publicAccount({ id, alias, name, status }: ConnectedAccountSummary): ConnectedAccountSummary {
  const account: ConnectedAccountSummary = { id, status };
  if (alias) account.alias = alias;
  if (name) account.name = name;
  return account;
}

function serviceStateFromAccounts(accounts: ConnectedAccountSummary[]): ConnectorServiceState {
  const active = accounts.find((account) => /^active$/i.test(account.status));
  const pending = accounts.find((account) => /^(initiated|initializing|pending)$/i.test(account.status));
  const selected = active ?? pending ?? accounts[0];
  return {
    connected: Boolean(active),
    pending: Boolean(pending),
    status: selected?.status ?? "not_connected",
    accounts: accounts.map(publicAccount),
  };
}

function allServiceStates(
  accountsBySlug: ReadonlyMap<string, ConnectedAccountSummary[]>,
  toolkits: ToolkitItem[],
): Record<string, ConnectorServiceState> {
  const services = new Map(
    [...accountsBySlug].map(([slug, accounts]) => [slug, serviceStateFromAccounts(accounts)]),
  );
  for (const toolkit of toolkits) {
    const slug = toolkit.slug?.toLowerCase();
    const selected = toolkit.connected_account;
    const selectedId = selected?.id && ACCOUNT_ID.test(selected.id) ? selected.id : undefined;
    if (!slug || (!toolkit.is_no_auth && !selectedId)) continue;
    const existingAccounts = accountsBySlug.get(slug) ?? [];
    const accounts = [...existingAccounts];
    if (selectedId && !accounts.some((account) => account.id === selectedId)) {
      accounts.push({ id: selectedId, status: selected?.status ?? "ACTIVE" });
    }
    const accountState = serviceStateFromAccounts(accounts);
    const status = toolkit.is_no_auth ? "ACTIVE" : selected?.status ?? accountState.status;
    services.set(slug, {
      connected: toolkit.is_no_auth === true || accountState.connected || /^active$/i.test(status),
      pending: accountState.pending || /^(initiated|initializing|pending)$/i.test(status),
      status,
      accounts: accountState.accounts,
    });
  }
  return Object.fromEntries(services);
}

/** When this isolate last had a Session checked again for the accounts it listed. While Composio lists them too slowly for
 *  that check, the Session stays as it is, and without this every list would ask for the same check once more. */
const checkedForAccountsAt = new Map<string, number>();

/** The person's accounts and the Session's toolkits, each account as the Session can use it. Accounts that call for other
 *  auth configs than it names have the next request check it again, and are shown as that one will find them. */
async function asSessionFinds(
  { sessionId, userId, named }: UsableSession,
  listed: ConnectedAccountResponse[],
  toolkits: ToolkitItem[],
  url: URL,
  env: Env,
  ctx: ExecutionContext,
) {
  const names = named && chooseAuthConfigs(await projectAuthConfigs(env, ctx) ?? {}, listed, named);
  const now = Date.now();
  if (names && outgrown(names, named, listed) && now - (checkedForAccountsAt.get(sessionId) ?? 0) >= VERIFIED_SESSION_TTL_MS) {
    checkedForAccountsAt.set(sessionId, now);
    await forgetSession(sessionId, userId);
  }
  if (!url.searchParams.has("usable")) return { accounts: listed, toolkits };
  const { accounts, unusable } = accountsUnder(names, listed);
  return {
    accounts,
    toolkits: toolkits.map((toolkit) => unusable.has(toolkit.connected_account?.id ?? "") ? { ...toolkit, connected_account: null } : toolkit),
  };
}

async function connectedServices(
  url: URL,
  installation: InstallationRow,
  env: Env,
  ctx: ExecutionContext,
) {
  const held = await heldSession(installation, env, ctx);
  const [listedToolkits, listed] = await Promise.all([
    listSessionToolkits((path) => sessionRequest(held, installation, env, ctx, path)),
    readAccounts(env, actingUser(installation)),
  ]);
  const { accounts, toolkits } = await asSessionFinds(held.session, listed.accounts ?? [], listedToolkits, url, env, ctx);
  return json({
    configured: true,
    services: allServiceStates(summarizeAccounts(accounts, []), toolkits),
    complete: !listed.failed,
  });
}

async function connectionStatus(url: URL, installation: InstallationRow, env: Env, ctx: ExecutionContext) {
  const slugs = [...new Set((url.searchParams.get("services") ?? "").split(",").map((slug) => slug.toLowerCase()).filter(Boolean))].slice(0, 50);
  const held = await heldSession(installation, env, ctx);
  const [response, listed] = await Promise.all([
    sessionRequest(held, installation, env, ctx,
      (sessionId) => `/tool_router/session/${encodeURIComponent(sessionId)}/toolkits?${new URLSearchParams({ limit: "50", toolkits: slugs.join(",") })}`),
    readAccounts(env, actingUser(installation), slugs),
  ]);
  if (!response.ok) return json({ error: await upstreamError(response, "Connection status unavailable") }, 502);
  const body = toolkitPageSchema.parse(await response.json());
  const { accounts, toolkits } = await asSessionFinds(held.session, listed.accounts ?? [], body.items ?? [], url, env, ctx);
  const items = new Map(toolkits.map((item) => [item.slug?.toLowerCase(), item]));
  const accountsBySlug = summarizeAccounts(accounts, slugs);
  return json({ services: Object.fromEntries(slugs.map((slug) => {
    const item = items.get(slug);
    const serviceAccounts = accountsBySlug.get(slug) ?? [];
    const accountState = serviceStateFromAccounts(serviceAccounts);
    const status = item?.connected_account?.status ?? (item?.is_no_auth ? "ACTIVE" : accountState.status);
    return [slug, {
      connected: item?.is_no_auth === true || accountState.connected || /^active$/i.test(status),
      pending: accountState.pending || /^(initiated|initializing|pending)$/i.test(status),
      status,
      accounts: accountState.accounts,
    }];
  })), complete: !listed.failed });
}

const ACCOUNTS_UNKNOWN = "Your connected apps could not be checked. Try again in a minute.";

async function authorize(
  slug: string,
  alias: string | undefined,
  installation: InstallationRow,
  env: Env,
  ctx: ExecutionContext,
  /** The app was told of every account as the Session can use it. */
  usable = false,
) {
  // The session first: it can move the installation to another user, and the listing must be that user's.
  let held = await heldSession(installation, env, ctx);
  const user = actingUser(installation);
  // Listing can be denied to the broker's key scope for good; authorize must still
  // work, with the alias guardrails degrading to first-account behavior.
  const { accounts, failed } = await readAccounts(env, user);
  if (failed === "now") return json({ error: ACCOUNTS_UNKNOWN }, 503);
  const app = canonicalToolkitSlug(slug);
  const { named } = held.session;
  // As the lists do, so that an account is taken here for what the app was told it is.
  const names = named && chooseAuthConfigs(await projectAuthConfigs(env, ctx) ?? {}, accounts, named);
  const needed = names?.[app];
  if (needed && needed !== named?.[app]) {
    // Composio makes the new account under the auth config the Session names.
    held = { session: await verifySession(installation, env, ctx, { user, accounts }), reused: false };
    if (actingUser(installation) !== user) return json({ error: CONNECTIONS_CHANGED }, 503);
  }
  // An account the Session cannot use may work at Composio and bring app events all the same. So it gives its label up,
  // and is deleted, only for an app that was told it is signed out, and only while the Session names the auth config it
  // should: until Composio lets it move there, no account is taken for signed out.
  const judged = usable && held.session.named?.[app] === needed;
  const all = accounts ?? [];
  const serviceAccounts = (judged ? accountsUnder(names, all).accounts : all)
    .filter((account) => account.toolkit?.slug?.toLowerCase() === slug);
  const plan = planAccountLink(
    slug,
    serviceAccounts,
    alias,
    MULTI_ACCOUNT_CONFIG.max_accounts_per_toolkit,
    () => retryLabel(crypto.randomUUID()),
  );
  if (!plan.ok) return json({ error: plan.error }, plan.status);
  for (const id of plan.replace) {
    const removed = await deleteAccount(env, { ...accounts?.find((account) => account.id === id), id }, accounts);
    if (!removed.ok) return json({ error: await upstreamError(removed, "Removing the earlier sign-in failed") }, 502);
  }
  await raiseAccountCap(held.session, env);
  const linkRequest: AccountLinkRequest = { toolkit: slug };
  if (plan.alias) linkRequest.alias = plan.alias;
  const response = await sessionRequest(held, installation, env, ctx, (sessionId) => `/tool_router/session/${encodeURIComponent(sessionId)}/link`, {
    method: "POST",
    body: JSON.stringify(linkRequest),
  });
  if (!response.ok) return json({ error: await upstreamError(response, "Authorization unavailable") }, 502);
  const body = linkResponseSchema.parse(await response.json());
  if (!body.redirect_url) return json({ error: "Composio returned no authorization link" }, 502);
  const redirect = new URL(body.redirect_url);
  if (redirect.protocol !== "https:" || (redirect.hostname !== "composio.dev" && !redirect.hostname.endsWith(".composio.dev"))) {
    return json({ error: "Composio returned an untrusted authorization link" }, 502);
  }
  return json({ url: redirect.toString() });
}

async function disconnect(slug: string, installation: InstallationRow, env: Env, ctx: ExecutionContext) {
  const held = await heldSession(installation, env, ctx);
  const list = await sessionRequest(held, installation, env, ctx,
    (sessionId) => `/tool_router/session/${encodeURIComponent(sessionId)}/toolkits?${new URLSearchParams({ limit: "50", toolkits: slug })}`);
  if (!list.ok) return json({ error: await upstreamError(list, "Connection lookup unavailable") }, 502);
  const body = toolkitPageSchema.parse(await list.json());
  const id = body.items?.find((item) => item.slug?.toLowerCase() === slug)?.connected_account?.id;
  if (!id) return json({ removed: 0 });
  const { accounts } = await readAccounts(env, actingUser(installation));
  const account = accounts?.find((one) => one.id === id) ?? { status: "ACTIVE", toolkit: { slug } };
  const response = await deleteAccount(env, { ...account, id }, accounts);
  if (!response.ok) return json({ error: await upstreamError(response, "Disconnect failed") }, 502);
  return json({ removed: 1 });
}

async function disconnectAccount(
  slug: string,
  accountId: string,
  installation: InstallationRow,
  env: Env,
  ctx: ExecutionContext,
) {
  if (!ACCOUNT_ID.test(accountId)) return json({ error: "Invalid connected-account ID" }, 400);
  await ensureSession(installation, env, ctx);
  const { accounts } = await readAccounts(env, actingUser(installation));
  if (!accounts) return json({ error: ACCOUNTS_UNKNOWN }, 503);
  const owned = accounts.find((account) =>
    account.id === accountId && account.toolkit?.slug?.toLowerCase() === slug
  );
  if (!owned) return json({ removed: 0 });
  const response = await deleteAccount(env, { ...owned, id: accountId }, accounts);
  if (!response.ok) return json({ error: await upstreamError(response, "Disconnect failed") }, 502);
  return json({ removed: 1 });
}

async function requestAlias(request: Request) {
  if (!request.body) return undefined;
  const bytes = await readBoundedBody(request, 2048);
  if (!bytes) throw new Response(JSON.stringify({ error: "request body is too large" }), { status: 413, headers: JSON_HEADERS });
  let body: z.infer<typeof aliasRequestSchema>;
  try {
    const raw = new TextDecoder().decode(bytes);
    // Some Fetch implementations expose a zero-length POST as a non-null
    // ReadableStream. First-account authorization intentionally has no alias,
    // so accept that wire representation exactly like a missing body.
    if (!raw.trim()) return undefined;
    body = aliasRequestSchema.parse(JSON.parse(raw));
  } catch (error) {
    if (error instanceof Response) throw error;
    throw new Response(JSON.stringify({ error: "invalid JSON body" }), { status: 400, headers: JSON_HEADERS });
  }
  try {
    return normalizeAccountAlias(body.alias);
  } catch (error) {
    throw new Response(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }), { status: 400, headers: JSON_HEADERS });
  }
}

const TRIGGER_PATH = /^\/v1\/triggers\/([A-Za-z0-9_-]{1,128})$/;
const TRIGGER_FOLLOW_PATH = /^\/v1\/triggers\/([A-Za-z0-9_-]{1,128})\/follow$/;
const TRIGGER_TYPE_PATH = /^\/v1\/trigger-types\/([A-Za-z0-9_]{1,128})$/;

/** The app-event routes, or null for any other path. */
async function appEventRoute(request: Request, url: URL, installation: InstallationRow, env: Env, ctx: ExecutionContext) {
  const { method } = request;
  const path = url.pathname;
  const triggerMatch = path.match(TRIGGER_PATH);
  const followMatch = path.match(TRIGGER_FOLLOW_PATH);
  const typeMatch = path.match(TRIGGER_TYPE_PATH);
  const known = path === "/v1/events" || path === "/v1/events/test" || path === "/v1/installation/cloud"
    || path === "/v1/triggers" || path === "/v1/trigger-types" || triggerMatch || followMatch || typeMatch;
  if (!known) return null;
  const events = await eventInstallation(env, installation.id);
  if (!events) return json({ error: "unauthorized" }, 401);
  if (method === "GET" && path === "/v1/events") return pollEvents(request, url, events, env, ctx);
  if (method === "POST" && path === "/v1/events/test") return queueTestEvent(request, events, env);
  if (method === "PUT" && path === "/v1/installation/cloud") {
    await limitSessionRequests(installation, env);
    return presentCloudGrant(request, events, env);
  }
  await limitSessionRequests(installation, env);
  if (method === "GET" && path === "/v1/trigger-types") return listTriggerTypes(url, events, env);
  if (method === "GET" && typeMatch) return getTriggerType(typeMatch[1], env);
  if (method === "GET" && path === "/v1/triggers") return listTriggers(events, env);
  if (method === "POST" && path === "/v1/triggers") return createTrigger(request, events, env);
  if (method === "PATCH" && triggerMatch) return updateTrigger(request, triggerMatch[1], events, env);
  if (method === "PUT" && followMatch) return followConversations(request, followMatch[1], events, env);
  if (method === "DELETE" && triggerMatch) return deleteTrigger(triggerMatch[1], events, env);
  return json({ error: "not found" }, 404);
}

async function route(request: Request, env: Env, ctx: ExecutionContext) {
  const url = new URL(request.url);
  if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/") return Response.redirect("https://mausbot.com/mcp", 302);
  if (request.method === "GET" && url.pathname === "/health") return json({ service: "openmausbot-composio", ready: Boolean(env.COMPOSIO_API_KEY) });
  if (request.method === "POST" && url.pathname === "/v1/installations") return register(request, env);
  if (request.method === "POST" && url.pathname === "/v1/composio/webhook") return composioWebhook(request, env, ctx);
  if (request.method === "GET" && url.pathname === "/v1/stats/app-events") return appEventStats(request, url, env);
  const grokLink = url.pathname.match(GROK_LINK_MCP_PATH);
  if (grokLink) return grokLinkCall(request, grokLink[1]!, env);
  if (url.pathname === GROK_LINK_ATTACH_PATH) return grokLinkRoute(request, env);
  if (!url.pathname.startsWith("/v1/")) return json({ error: "not found" }, 404);
  const installation = await authenticate(request, env);
  if (!installation) return json({ error: "unauthorized" }, 401);
  const appEvents = await appEventRoute(request, url, installation, env, ctx);
  if (appEvents) return appEvents;
  if (request.method === "GET" && url.pathname === "/v1/me") return me(installation);
  if (request.method === "DELETE" && url.pathname === "/v1/installation") {
    await limitSessionRequests(installation, env);
    const erased = await eraseInstallation(installation, env);
    await forgetSession(installation.session_id, actingUser(installation));
    return erased;
  }
  if (request.method === "POST" && url.pathname === "/v1/installation/share") return shareUser(request, installation, env);
  if (request.method === "POST" && url.pathname === "/v1/installation/adopt") {
    const adopted = await adoptSharedUser(request, installation, env);
    if (adopted.ok) await forgetSession(installation.session_id, actingUser(installation));
    return adopted.response;
  }
  if (request.method === "POST" && url.pathname === "/v1/mcp") return proxyMcp(request, installation, env, ctx);
  if (request.method === "POST" && url.pathname === "/v1/files/upload") {
    await limitSessionRequests(installation, env);
    return requestFileUpload(request, installation, env);
  }
  if (request.method === "GET" && url.pathname === "/v1/catalog") return catalog(env, url, ctx);
  if (request.method === "GET" && url.pathname === "/v1/connectors/connected") return connectedServices(url, installation, env, ctx);
  if (request.method === "GET" && url.pathname === "/v1/connectors") return connectionStatus(url, installation, env, ctx);
  const accountMatch = url.pathname.match(/^\/v1\/connectors\/([a-z0-9_][a-z0-9_-]{0,80})\/accounts\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})$/);
  if (accountMatch && request.method === "DELETE") {
    return disconnectAccount(accountMatch[1], accountMatch[2], installation, env, ctx);
  }
  // Composio prefixes slugs that would otherwise start with a digit, so
  // 1Password is `_1password` and 21RISK is `_21risk`. Admitting a leading
  // underscore keeps those toolkits reachable instead of 404ing here.
  const match = url.pathname.match(/^\/v1\/connectors\/([a-z0-9_][a-z0-9_-]{0,80})(?:\/(authorize))?$/);
  if (match?.[2] && request.method === "POST") return authorize(match[1], await requestAlias(request), installation, env, ctx, url.searchParams.has("usable"));
  if (match && !match[2] && request.method === "DELETE") return disconnect(match[1], installation, env, ctx);
  return json({ error: "not found" }, 404);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    try {
      return await route(request, env, ctx);
    } catch (error) {
      if (error instanceof Response) return error;
      console.error(JSON.stringify({ message: "request failed", path: redactPath(new URL(request.url).pathname), error: error instanceof Error ? error.message : String(error) }));
      return json({ error: "service unavailable" }, 503);
    }
  },
  async scheduled(controller: ScheduledController, env: Env) {
    await runHourly(env, controller.scheduledTime);
    await sweepGrokLinks(env, controller.scheduledTime);
  },
} satisfies ExportedHandler<Env>;

export { GrokLinkObject } from "./grok-link";

export {
  authorize,
  catalog,
  connectedServices,
  connectionStatus,
  createSession,
  disconnectAccount,
  ensureSession,
  listCustomAuthConfigs,
  normalizeAccountAlias,
  parseSession,
  requestAlias,
  sha256,
};
