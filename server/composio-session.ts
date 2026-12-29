// A Composio project key (ak_…) creates or reuses one Tool Router Session, which owns connection state, auth links and the
// MCP endpoint. A PATCH replaces a Session's whole `auth_configs` map and keeps its id and MCP URL (API v3.1, Oct 2026):
// https://docs.composio.dev/reference/sdk-reference/python/session
import { randomUUID } from "node:crypto";
import { z } from "zod";

import { saveConfig, type AppConfig } from "./config.ts";
import {
  apiBase,
  canonicalToolkitSlug,
  forgetProjectAuthConfigs,
  isPersonalKey,
  listConnectedAccounts,
  projectAuthConfigs,
  projectHeaders,
  rememberPersonalScope,
  responseError,
  turnOnToolRouter,
  type AuthConfigChoice,
  type PersonalScope,
  type ConnectedAccountResponse,
  type AuthConfigMap,
} from "./composio-project.ts";
import { rememberSessionLimits, sessionLimits, sessionLimitsCurrent } from "./composio-user-choice.ts";

const sessionResponseSchema = z.object({
  session_id: z.string().min(1),
  mcp: z.object({ type: z.enum(["http", "sse"]), url: z.string().min(1) }),
  config: z.object({
    user_id: z.string().optional(),
    multi_account: z.object({
      enable: z.boolean().optional(),
      max_accounts_per_toolkit: z.number().optional(),
      require_explicit_selection: z.boolean().optional(),
    }).optional(),
    auth_configs: z.record(z.string(), z.string()).optional(),
  }).optional(),
});
export type SessionResponse = z.infer<typeof sessionResponseSchema>;

/** Ten accounts per app is the most Composio allows (its range is 2-10). A Session keeps the cap it was made with,
 * so one made under a lower cap is raised in place before its next sign-in link. */
export const MULTI_ACCOUNT_CONFIG = {
  enable: true,
  max_accounts_per_toolkit: 10,
  require_explicit_selection: true,
} as const;

interface SessionCreateRequest {
  user_id: string;
  manage_connections: { enable: boolean; enable_wait_for_connections: boolean; enable_connection_removal: boolean };
  multi_account: typeof MULTI_ACCOUNT_CONFIG;
  /** Sent only when the project has configs: an empty map pins "no custom auth" for the Session. */
  auth_configs?: AuthConfigMap;
  toolkits?: { disable: string[] };
  connected_accounts?: Record<string, string[]>;
}

let personalKeyHeld: () => boolean = () => false;

/** Security: a personal key opens one person's own Composio For You apps, so while `held` says this server is one several
 * people share it is not used at all, and every bot falls back as if no key were saved. */
export function holdPersonalKeyWhile(held: () => boolean): void {
  personalKeyHeld = held;
}

/** A personal key with the For You organization and project it was resolved to; null for a project key or none. */
export function personalKeyScope(cfg: AppConfig): PersonalScope | null {
  const key = cfg.composio?.apiKey?.trim();
  const { orgId, projectId } = cfg.composio?.personal ?? {};
  return key && isPersonalKey(key) && orgId && projectId ? { orgId, projectId } : null;
}

export function personalKeysHeld(): boolean {
  return personalKeyHeld();
}

/** A saved personal key, for Settings and Apps: the Composio For You organization its apps are in, `held` while this
 * server is one several people share, and `choose` while its organization is still to be chosen. */
export function personalKeyStatus(cfg: AppConfig): { personal: { orgName: string; held?: true; choose?: true } } | Record<string, never> {
  const key = cfg.composio?.apiKey?.trim();
  if (!key || !isPersonalKey(key)) return {};
  const orgName = cfg.composio?.personal?.orgName?.trim() || cfg.composio?.personal?.orgId || "";
  return { personal: { orgName, ...(personalKeyHeld() ? { held: true as const } : {}), ...(personalKeyScope(cfg) ? {} : { choose: true as const }) } };
}

/** A user's own key wins over the managed broker; "" means cleared, so the broker takes over again. */
export function projectApiKey(cfg: AppConfig): string | null {
  const key = cfg.composio?.apiKey?.trim();
  if (!key) return null;
  if (!isPersonalKey(key)) return key;
  const scope = personalKeyScope(cfg);
  if (!scope || personalKeyHeld()) return null;
  rememberPersonalScope(key, scope);
  return key;
}

/** Composio's own hosts, or the origin of an explicit OMB_COMPOSIO_API backend; any other host is refused. */
export function trustedSessionMcpUrl(value: string): boolean {
  let mcp: URL;
  try {
    mcp = new URL(value);
  } catch {
    return false;
  }
  if (mcp.protocol === "https:" && (mcp.hostname === "composio.dev" || mcp.hostname.endsWith(".composio.dev"))) return true;
  if (mcp.protocol !== "https:" && !(mcp.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(mcp.hostname))) return false;
  const override = process.env.OMB_COMPOSIO_API;
  if (!override) return false;
  try {
    return new URL(override).origin === mcp.origin;
  } catch {
    return false;
  }
}

function parseSessionResponse(session: SessionResponse): SessionResponse {
  const mcp = new URL(session.mcp.url);
  if (!trustedSessionMcpUrl(session.mcp.url)) {
    throw new Error("Composio returned an untrusted Session MCP URL");
  }
  return { ...session, mcp: { ...session.mcp, url: mcp.toString() } };
}

function supportsMultiAccount(session: SessionResponse): boolean {
  // Only `enable` gates reuse: Composio may clamp or omit the cap and selection flags in its echo, so comparing them
  // would recreate the Session on every request.
  return session.config?.multi_account?.enable === true;
}

/** Sessions this boot already upgraded once: if Composio still doesn't echo multi-account, it isn't granting it. */
const multiAccountUpgradeAttempted = new Set<string>();
/** Sessions this boot already raised to the current account cap. */
const accountCapRaised = new Set<string>();
/** Likewise for an `auth_configs` echo Composio leaves out. */
const authConfigUpgradeAttempted = new Set<string>();
/** What Composio said when it refused a Session naming an auth config, by config id. */
const refusedAuthConfigs = new Map<string, string>();

export function authConfigRefusal(id: string): string | undefined {
  return refusedAuthConfigs.get(id);
}

async function getProjectSession(apiKey: string, sessionId: string): Promise<SessionResponse | null> {
  const res = await fetch(`${apiBase()}/tool_router/session/${encodeURIComponent(sessionId)}`, {
    headers: projectHeaders(apiKey),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(await responseError(res, `Composio session: HTTP ${res.status}`));
  return parseSessionResponse(sessionResponseSchema.parse(await res.json()));
}

function sessionCoversAuthConfigs(session: SessionResponse, wanted: AuthConfigMap): boolean {
  const have = session.config?.auth_configs ?? {};
  const haveLower = Object.fromEntries(Object.entries(have).map(([slug, id]) => [canonicalToolkitSlug(slug), id]));
  return Object.entries(wanted).every(([slug, id]) => haveLower[slug] === id);
}

function authConfigsKey(sessionId: string, wanted: AuthConfigMap): string {
  return `${sessionId}:${JSON.stringify(wanted)}`;
}

function authConfigsReady(session: SessionResponse, wanted: AuthConfigMap): boolean {
  return sessionCoversAuthConfigs(session, wanted) || authConfigUpgradeAttempted.has(authConfigsKey(session.session_id, wanted));
}

/** A Session keeps the toolkits and accounts it was made with, so new limits need a new Session. */
function limitsReady(apiKey: string, session: SessionResponse, userId: string | undefined): boolean {
  const user = session.config?.user_id ?? userId;
  return !user || sessionLimitsCurrent(apiKey, session.session_id, user);
}

const REFUSED_SESSION_STATUSES = new Set([400, 404, 409, 422]);

/** An auth config Composio refuses is left out of the new Session (all of them, if its answer names none): no config
 * may block the rest. */
async function createProjectSession(apiKey: string, userId: string, authConfigs: AuthConfigMap): Promise<string> {
  const { signature, ...limits } = sessionLimits(apiKey, userId);
  const post = (configs: AuthConfigMap) => {
    const sessionRequest: SessionCreateRequest = {
      user_id: userId,
      // Security: a bot never deletes an account of the person's own Composio user, which this app did not make.
      manage_connections: { enable: true, enable_wait_for_connections: true, enable_connection_removal: false },
      multi_account: MULTI_ACCOUNT_CONFIG,
      ...limits,
    };
    if (Object.keys(configs).length) sessionRequest.auth_configs = configs;
    return fetch(`${apiBase()}/tool_router/session`, {
      method: "POST",
      headers: projectHeaders(apiKey, true),
      body: JSON.stringify(sessionRequest),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  };
  let named = authConfigs;
  let res = await post(named);
  while (!res.ok && Object.keys(named).length && REFUSED_SESSION_STATUSES.has(res.status)) {
    const said = await responseError(res, `HTTP ${res.status}`);
    const kept = Object.fromEntries(Object.entries(named).filter(([, id]) => !said.includes(id)));
    const next = Object.keys(kept).length < Object.keys(named).length ? kept : {};
    for (const id of Object.values(named)) if (!Object.values(next).includes(id)) refusedAuthConfigs.set(id, said);
    named = next;
    console.warn(`[composio] Composio refused a Session naming the project's auth configs (${said}); creating it without them`);
    res = await post(named);
  }
  if (!res.ok) throw new Error(await responseError(res, `Composio rejected this key (HTTP ${res.status})`));
  const session = parseSessionResponse(sessionResponseSchema.parse(await res.json()));
  authConfigUpgradeAttempted.add(authConfigsKey(session.session_id, authConfigs));
  rememberSessionLimits(apiKey, session.session_id, signature);
  return session.session_id;
}

/** Pages of connected accounts read when looking for an earlier installation's user, which bounds how long setup waits. */
const EARLIER_USER_PAGES = 4;

/** The one OpenMausBot Composio user in this project, when it still has a live connection, so a fresh installation (a
 * reinstall, another computer) gets that installation's apps back; null when there is none, more than one (even with
 * only expired connections, since it can't tell whose is whose), or Composio can't say. */
async function earlierInstallationUser(apiKey: string): Promise<string | null> {
  const users = new Set<string>();
  let pages = 0;
  const enough = (page: ConnectedAccountResponse[]) => {
    for (const { user_id } of page) if (user_id?.startsWith("openmausbot_")) users.add(user_id);
    pages += 1;
    return users.size > 1 || pages >= EARLIER_USER_PAGES;
  };
  try {
    const accounts = await listConnectedAccounts(apiKey, null, [], enough);
    // A project too big to read in a few pages can't say there's only one: setup goes on as before, with a new user.
    if (users.size !== 1 || pages >= EARLIER_USER_PAGES) return null;
    return accounts.find((account) => account.status === "ACTIVE" && users.has(account.user_id ?? ""))?.user_id ?? null;
  } catch (error) {
    console.warn(`[composio] Could not read the project's earlier connections: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export async function prepareProjectSession(
  apiKey: string,
  current?: { apiKey?: string; userId?: string; sessionId?: string },
  knownAuthConfigs?: AuthConfigMap,
  options: { reuseEarlierUser?: boolean } = {},
): Promise<{ apiKey: string; userId: string; sessionId: string }> {
  const trimmed = apiKey.trim();
  if (!trimmed) throw new Error("Enter a Composio project API key");
  const personal = isPersonalKey(trimmed);
  if (!personal && !trimmed.startsWith("ak_")) throw new Error("Composio project API keys start with ak_");
  // Security: a personal key acts only as the Composio For You user it was resolved to, never one made or found here.
  if (personal && !current?.userId) throw new Error("A personal Composio key needs its Composio For You user");

  // A Session names its auth configs at creation, so the project's are read before deciding to reuse it.
  const authConfigs = knownAuthConfigs ?? (await projectAuthConfigs(trimmed)).configs;
  let priorUserId = current?.userId;
  if (trimmed === current?.apiKey && current.sessionId) {
    const existing = await getProjectSession(trimmed, current.sessionId);
    if (existing && supportsMultiAccount(existing) && authConfigsReady(existing, authConfigs) && limitsReady(trimmed, existing, current.userId)) {
      return {
        apiKey: trimmed,
        userId: existing.config?.user_id ?? current.userId ?? `openmausbot_${randomUUID()}`,
        sessionId: existing.session_id,
      };
    }
    // Connections belong to the Composio user, not the Session: recreating with the same user id keeps every grant.
    priorUserId = existing?.config?.user_id ?? priorUserId;
  }

  // Security: the earlier user holds another installation's apps, so only a caller that says this server is one person's may look.
  const userId = priorUserId ?? (options.reuseEarlierUser ? await earlierInstallationUser(trimmed) : null) ?? `openmausbot_${randomUUID()}`;
  const sessionId = await createProjectSession(trimmed, userId, authConfigs);
  return { apiKey: trimmed, userId, sessionId };
}

type SessionIds = { userId: string; sessionId: string };
const sessionKeepers = new WeakMap<object, (ids: SessionIds) => void>();

/** Keeps the Session of a `composio` that is not the saved config's (a Team Cloud member's own Composio user in the
 * team's project) with `keep`, never in config.json. */
export function keepSessionWith(composio: NonNullable<AppConfig["composio"]>, keep: (ids: SessionIds) => void): void {
  sessionKeepers.set(composio, keep);
}

async function adoptProjectSession(
  composio: NonNullable<AppConfig["composio"]>,
  apiKey: string,
  userId: string,
  sessionId: string,
): Promise<SessionResponse> {
  multiAccountUpgradeAttempted.add(sessionId);
  composio.userId = userId;
  composio.sessionId = sessionId;
  const keep = sessionKeepers.get(composio);
  if (keep) keep({ userId, sessionId }); else saveConfig({ composio: { userId, sessionId } });
  const created = await getProjectSession(apiKey, sessionId);
  if (!created) throw new Error("Composio Session disappeared after creation");
  return created;
}

/** The same Session naming `configs`, so a bot mid-conversation keeps its MCP endpoint; null when Composio won't. */
async function nameAuthConfigsInPlace(apiKey: string, session: SessionResponse, configs: AuthConfigMap): Promise<SessionResponse | null> {
  const res = await fetch(`${apiBase()}/tool_router/session/${encodeURIComponent(session.session_id)}`, {
    method: "PATCH",
    headers: projectHeaders(apiKey, true),
    body: JSON.stringify({ auth_configs: configs }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    console.warn(`[composio] Composio would not change the Session's auth configs (${await responseError(res, `HTTP ${res.status}`)}); making a new Session`);
    return null;
  }
  authConfigUpgradeAttempted.add(authConfigsKey(session.session_id, configs));
  return getProjectSession(apiKey, session.session_id);
}

/** A Session made under a lower account cap gets the current one, in place, so its MCP endpoint stays. If Composio
 * refuses or can't be reached, the old cap stays, the next link tries again, and this link goes ahead. */
export async function raiseAccountCap(apiKey: string, session: SessionResponse): Promise<void> {
  const cap = session.config?.multi_account?.max_accounts_per_toolkit;
  if (cap === undefined || cap >= MULTI_ACCOUNT_CONFIG.max_accounts_per_toolkit || accountCapRaised.has(session.session_id)) return;
  const res = await fetch(`${apiBase()}/tool_router/session/${encodeURIComponent(session.session_id)}`, {
    method: "PATCH",
    headers: projectHeaders(apiKey, true),
    body: JSON.stringify({ multi_account: MULTI_ACCOUNT_CONFIG }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  }).catch((error: unknown) => {
    console.warn(`[composio] Could not reach Composio to raise the Session's account cap (${error instanceof Error ? error.message : String(error)})`);
    return null;
  });
  if (!res) return;
  if (!res.ok) {
    console.warn(`[composio] Composio would not raise the Session's account cap (${await responseError(res, `HTTP ${res.status}`)})`);
    return;
  }
  accountCapRaised.add(session.session_id);
}

export async function ensureProjectSession(cfg: AppConfig, wanted?: AuthConfigMap): Promise<SessionResponse> {
  const composio = cfg.composio;
  const apiKey = projectApiKey(cfg);
  if (!composio || !apiKey) throw new Error("No Composio project key configured");
  const configs = wanted ?? (await projectAuthConfigs(apiKey)).configs;
  const ownUserOnly = sessionKeepers.has(composio) || isPersonalKey(apiKey);
  if (composio.sessionId) {
    const existing = await getProjectSession(apiKey, composio.sessionId);
    // Security: a member's or a personal key's Session is used only while it is that one Composio user's, never another's.
    if (ownUserOnly && existing?.config?.user_id && existing.config.user_id !== composio.userId) delete composio.sessionId;
    else if (existing && (supportsMultiAccount(existing) || multiAccountUpgradeAttempted.has(existing.session_id)) && limitsReady(apiKey, existing, composio.userId)) {
      if (authConfigsReady(existing, configs)) return existing;
      const named = await nameAuthConfigsInPlace(apiKey, existing, configs);
      if (named) return named;
    }
  }
  const prepared = await prepareProjectSession(apiKey, composio, configs);
  if (ownUserOnly && prepared.userId !== composio.userId) throw new Error("Composio returned a Session for another user");
  return adoptProjectSession(composio, apiKey, prepared.userId, prepared.sessionId);
}

export interface ToolkitSession {
  session: SessionResponse;
  /** The project's own auth config for the toolkit, now named in `session`; null when the project has none for it. */
  choice: AuthConfigChoice | null;
  readError?: string;
}

/** The Session, ready to connect `toolkit` with the project's own auth config for it when there is one. A fresh lookup that
 * finds none is not kept, so the next one sees a config made meanwhile. */
export async function sessionForToolkit(cfg: AppConfig, toolkit: string, options: { fresh?: boolean } = {}): Promise<ToolkitSession> {
  const apiKey = projectApiKey(cfg);
  if (!apiKey) throw new Error("No Composio project key configured");
  let project = await projectAuthConfigs(apiKey, options);
  const choice = project.choices[toolkit] ?? null;
  if (!choice && options.fresh) forgetProjectAuthConfigs(apiKey);
  if (choice && !choice.toolRouter) {
    await turnOnToolRouter(apiKey, toolkit, choice);
    project = await projectAuthConfigs(apiKey);
  }
  const session = await ensureProjectSession(cfg, project.configs);
  return { session, choice: project.choices[toolkit] ?? choice, ...(project.readError ? { readError: project.readError } : {}) };
}
