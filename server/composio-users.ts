// The apps a person already connected in their own Composio project, under whichever Composio user holds them (Composio's
// dashboard and CLI make their own, such as `default` or `pg-test-…`), and the switch that makes this computer use them.
// Connections belong to a Composio user and can't be moved to another one, so using them means using that user:
// https://docs.composio.dev/docs/authentication/session-cant-find-account
import { z } from "zod";

import { sharedSignIn, type SignInLists } from "./admin-activity.ts";
import type { AppConfig } from "./config.ts";
import { saveConfig } from "./config.ts";
import { connectionsOwnerChanged } from "./composio.ts";
import {
  apiBase,
  canonicalToolkitSlug,
  forgetProjectAuthConfigs,
  inputError,
  isPersonalKey,
  keepAuthConfigPick,
  projectFingerprint,
  listConnectedAccounts,
  personalKeyHeaders,
  projectAuthConfigs,
  rememberPersonalScope,
  responseError,
  turnOnToolRouter,
  type ConnectedAccountResponse,
} from "./composio-project.ts";
import { MULTI_ACCOUNT_CONFIG, personalKeyScope, prepareProjectSession, projectApiKey } from "./composio-session.ts";
import { chosenUser, excludedAccounts, foreignUser, memberUser, previousUser, rememberChosenUser, rememberPreviousUser } from "./composio-user-choice.ts";

const sessionInfoSchema = z.object({ project: z.object({ org: z.object({ id: z.string().min(1) }).nullish() }).nullish() });
const organizationsPageSchema = z.object({
  organizations: z.array(z.object({ id: z.string().min(1), name: z.string().optional() })),
  next_cursor: z.string().nullable().optional(),
});
const consumerProjectSchema = z.object({ org_id: z.string().min(1), project_nano_id: z.string().min(1), consumer_user_id: z.string().min(1) });
const ORGANISATION_PAGES = 5;

export interface ComposioOrganization {
  id: string;
  name: string;
}

export interface ResolvedPersonalKey {
  orgId: string;
  orgName: string;
  projectId: string;
  /** The Composio For You user that holds the person's apps: Composio's `consumer_user_id`. */
  userId: string;
}

function keyError(message: string, status: number, code: string): Error & { status: number; code: string } {
  return Object.assign(inputError(message, status), { code });
}

async function readJson(res: Response, what: string): Promise<unknown> {
  if (res.status === 401 || res.status === 403) {
    throw keyError("Composio did not accept this personal key: it may have expired or been revoked. Make a new one in Composio, then paste it here.", 400, "composio_personal_key_rejected");
  }
  if (!res.ok) throw new Error(await responseError(res, `Composio ${what}: HTTP ${res.status}`));
  return res.json();
}

async function listOrganizations(key: string): Promise<ComposioOrganization[]> {
  const found: ComposioOrganization[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < ORGANISATION_PAGES; page += 1) {
    const params = cursor ? `?${new URLSearchParams({ cursor })}` : "";
    const res = await fetch(`${apiBase()}/org/list${params}`, { headers: personalKeyHeaders(key), redirect: "error", signal: AbortSignal.timeout(15_000) });
    const body = organizationsPageSchema.parse(await readJson(res, "organizations"));
    found.push(...body.organizations.map((org) => ({ id: org.id, name: org.name?.trim() || org.id })));
    const next = body.next_cursor || undefined;
    if (!next || next === cursor) break;
    cursor = next;
  }
  return found;
}

/** Finds the Composio For You apps a personal key (`uak_`) opens, as Composio's own CLI does: the key's session, its
 * organizations, then the organization's consumer project and the user that holds the person's apps there. The
 * organization is the one named, else the key's own session's, else the only one; with several and none of those,
 * nothing is guessed. Composio (API v3.1, Dec 2026) marks the resolve route internal:
 * https://docs.composio.dev/docs/consumer-agents#run-sessions-in-your-organizations-consumer-project */
export async function resolvePersonalKey(key: string, orgId?: string): Promise<ResolvedPersonalKey | { choose: ComposioOrganization[] }> {
  const trimmed = key.trim();
  const info = sessionInfoSchema.parse(await readJson(await fetch(`${apiBase()}/auth/session/info`, { headers: personalKeyHeaders(trimmed), redirect: "error", signal: AbortSignal.timeout(15_000) }), "session"));
  const organizations = await listOrganizations(trimmed);
  if (!organizations.length) {
    throw keyError("This personal key's Composio account belongs to no organization yet. Open composio.dev once to make one, then paste the key again.", 400, "composio_no_organization");
  }
  const wanted = orgId ?? info.project?.org?.id ?? (organizations.length === 1 ? organizations[0]!.id : undefined);
  if (!wanted) return { choose: organizations };
  const chosen = organizations.find((org) => org.id === wanted);
  if (!chosen) throw keyError("That Composio organization is not one this personal key belongs to.", 400, "composio_unknown_organization");
  const res = await fetch(`${apiBase()}/org/consumer/project/resolve`, { method: "POST", headers: personalKeyHeaders(trimmed, chosen.id), redirect: "error", signal: AbortSignal.timeout(15_000) });
  const parsed = consumerProjectSchema.safeParse(await readJson(res, "For You project"));
  if (!parsed.success || !COMPOSIO_USER_ID.test(parsed.data.consumer_user_id)) {
    throw keyError("Composio did not say which Composio For You user holds your apps, so nothing was saved. Try again later.", 502, "composio_for_you_unresolved");
  }
  return { orgId: parsed.data.org_id, orgName: chosen.name, projectId: parsed.data.project_nano_id, userId: parsed.data.consumer_user_id };
}

/** What a personal key saves: its Composio For You user, organization and project, with a Session for that user; or, when
 * its organization is still to be chosen, the key alone, which nothing uses until one is. */
export async function personalKeyPatch(key: string, current: AppConfig["composio"], orgId?: string): Promise<NonNullable<AppConfig["composio"]>> {
  const resolved = await resolvePersonalKey(key, orgId);
  if ("choose" in resolved) return { apiKey: key.trim(), userId: "", sessionId: "", personal: {} };
  rememberPersonalScope(key, resolved);
  const again = current?.apiKey?.trim() === key.trim() && current?.userId === resolved.userId;
  const prepared = await prepareProjectSession(key, again ? current : { userId: resolved.userId });
  return { ...prepared, personal: { orgId: resolved.orgId, orgName: resolved.orgName, projectId: resolved.projectId } };
}

/** Makes this computer use the Composio For You apps of another of the saved personal key's organizations. */
export function choosePersonalOrganization(cfg: AppConfig, orgId: string): Promise<NonNullable<AppConfig["composio"]>> {
  return oneSwitchAtATime(async () => {
    const key = cfg.composio?.apiKey?.trim();
    if (!key || !isPersonalKey(key)) throw inputError("No personal Composio key is saved", 409);
    const next = await personalKeyPatch(key, cfg.composio, orgId);
    if (cfg.composio?.apiKey?.trim() !== key) throw inputError("The Composio key changed while switching, so nothing was changed. Try again.", 409);
    saveConfig({ composio: { userId: next.userId, sessionId: next.sessionId, personal: next.personal } });
    cfg.composio = { ...cfg.composio, ...next };
    connectionsOwnerChanged(cfg);
    return cfg.composio;
  });
}

/** The organizations a saved personal key belongs to, for choosing whose Composio For You apps this computer uses. */
export async function personalOrganizations(cfg: AppConfig): Promise<ComposioOrganization[]> {
  const key = cfg.composio?.apiKey?.trim();
  if (!key || !isPersonalKey(key)) throw inputError("No personal Composio key is saved", 409);
  return listOrganizations(key);
}

/** Pages of 50 read to find who holds which apps, which bounds how long Settings and a key save wait. */
export const DISCOVERY_PAGES = 10;
/** Users the Settings row lists. */
export const LISTED_USERS = 12;
/** How long a discovery is reused by startup, the Apps page and Settings; a key save or a switch always reads afresh. */
export const DISCOVERY_TTL_MS = 3 * 60_000;

export interface ComposioUserApps {
  userId: string;
  /** Toolkits with at least one ACTIVE account, by slug. */
  apps: string[];
  /** ACTIVE accounts. */
  accounts: number;
  /** Toolkits with more ACTIVE accounts than one Session may use. */
  overCap: string[];
}

export interface Discovery {
  users: ComposioUserApps[];
  /** The listing stopped at DISCOVERY_PAGES, so a user may be missing or short. */
  truncated: boolean;
  /** ACTIVE accounts Composio named no user for. */
  unattributed: number;
  /** ACTIVE accounts per user, for aligning auth configs after a switch. Never sent to a client. */
  active: ReadonlyMap<string, ConnectedAccountResponse[]>;
}

const ACTIVE = /^active$/i;
/** Ids this computer can name back to Composio: printable, and no comma, which would widen a `user_ids` filter. */
export const COMPOSIO_USER_ID = /^[\x21-\x2b\x2d-\x7e]{1,200}$/u;

function byPreference(a: ComposioUserApps, b: ComposioUserApps): number {
  return b.apps.length - a.apps.length || a.userId.localeCompare(b.userId);
}

async function readDiscovery(apiKey: string): Promise<Discovery> {
  let pages = 0;
  const accounts = await listConnectedAccounts(apiKey, null, [], () => ++pages >= DISCOVERY_PAGES, { accountType: "ALL" });
  const active = new Map<string, ConnectedAccountResponse[]>();
  let unattributed = 0;
  for (const account of accounts) {
    if (!ACTIVE.test(account.status ?? "") || !account.toolkit?.slug) continue;
    const userId = account.user_id?.trim();
    if (!userId || !COMPOSIO_USER_ID.test(userId)) { unattributed += 1; continue; }
    if (memberUser(userId)) continue;
    active.set(userId, [...active.get(userId) ?? [], account]);
  }
  const users = [...active].map(([userId, held]): ComposioUserApps => {
    const perToolkit = new Map<string, number>();
    for (const account of held) {
      const slug = canonicalToolkitSlug(account.toolkit!.slug!);
      perToolkit.set(slug, (perToolkit.get(slug) ?? 0) + 1);
    }
    return {
      userId,
      apps: [...perToolkit.keys()].sort(),
      accounts: held.length,
      overCap: [...perToolkit].filter(([, n]) => n > MULTI_ACCOUNT_CONFIG.max_accounts_per_toolkit).map(([slug]) => slug).sort(),
    };
  }).sort(byPreference);
  return { users, truncated: pages >= DISCOVERY_PAGES, unattributed, active };
}

const discoveries = new Map<string, { at: number; discovery: Promise<Discovery> }>();

/** A discovery younger than DISCOVERY_TTL_MS is reused unless `fresh`; one that failed is never kept. */
export function discoverUsers(apiKey: string, options: { fresh?: boolean; now?: number } = {}): Promise<Discovery> {
  const project = projectFingerprint(apiKey);
  const now = options.now ?? Date.now();
  const kept = discoveries.get(project);
  if (!options.fresh && kept && now - kept.at < DISCOVERY_TTL_MS) return kept.discovery;
  const discovery = readDiscovery(apiKey);
  discoveries.set(project, { at: now, discovery });
  discovery.catch(() => { if (discoveries.get(project)?.discovery === discovery) discoveries.delete(project); });
  return discovery;
}

/** For tests: the next discovery reads Composio. */
export function forgetDiscoveries(): void {
  discoveries.clear();
}

export type UserDecision =
  | { kind: "keep" }
  | { kind: "adopt"; userId: string }
  /** Several users hold apps: the person picks one. */
  | { kind: "ask" };

/** The current user while it has apps or the person picked it; else the one user that has apps, from a complete listing.
 * Composio names no user as the dashboard's, so with several users holding apps none is guessed:
 * https://docs.composio.dev/docs/authentication/session-cant-find-account */
export function decideUser(
  discovery: Pick<Discovery, "users" | "truncated" | "unattributed">,
  current: string | undefined,
  chosen?: string,
): UserDecision {
  const { users } = discovery;
  if (current && (current === chosen || users.some((user) => user.userId === current))) return { kind: "keep" };
  if (!users.length) return { kind: "keep" };
  const listedWhole = !discovery.truncated && !discovery.unattributed;
  if (listedWhole && users.length === 1) return { kind: "adopt", userId: users[0]!.userId };
  return { kind: "ask" };
}

/** Whether the Apps page asks which user's apps to use: others hold apps, the person has not picked the current user,
 * and the current one is this app's own or holds none. */
export function offersChoice(discovery: Pick<Discovery, "users">, current: string | undefined, chosen: string | undefined): boolean {
  if (current && current === chosen) return false;
  const others = discovery.users.filter((user) => user.userId !== current);
  if (!others.length) return false;
  return !current || !foreignUser(current) || !discovery.users.some((user) => user.userId === current);
}

/** Names the person's own auth config in this computer's Sessions for each app the chosen user connected with one, and
 * turns Tool Router on for it, since a Session sees an account only through its auth config. Returns the apps it could not. */
async function alignAuthConfigs(apiKey: string, accounts: readonly ConnectedAccountResponse[]): Promise<string[]> {
  const project = await projectAuthConfigs(apiKey, { fresh: true });
  const failed = new Set<string>();
  const done = new Set<string>();
  for (const account of accounts) {
    const slug = account.toolkit?.slug ? canonicalToolkitSlug(account.toolkit.slug) : "";
    const config = account.auth_config;
    if (!slug || done.has(slug) || !config?.id || config.is_composio_managed !== false) continue;
    done.add(slug);
    try {
      const choice = project.choices[slug];
      if (choice?.id !== config.id) await keepAuthConfigPick(apiKey, slug, config.id);
      const now = (await projectAuthConfigs(apiKey)).choices[slug];
      if (now && !now.toolRouter) await turnOnToolRouter(apiKey, slug, now);
    } catch (error) {
      failed.add(slug);
      console.warn(`[composio] Could not name the ${slug} auth config ${config.id} for this computer: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  forgetProjectAuthConfigs(apiKey);
  return [...failed].sort();
}

/** The user a freshly saved key starts with: `current` stays unless the rules above pick another. Discovery that fails
 * leaves the choice to prepareProjectSession, as before. */
export async function userForSavedKey(
  apiKey: string,
  current: { apiKey?: string; userId?: string; sessionId?: string } | undefined,
): Promise<{ current: { apiKey?: string; userId?: string; sessionId?: string } | undefined; discovered: boolean }> {
  const trimmed = apiKey.trim();
  if (!trimmed.startsWith("ak_")) return { current, discovered: false };
  let discovery: Discovery;
  try {
    discovery = await discoverUsers(trimmed, { fresh: true });
  } catch (error) {
    console.warn(`[composio] Could not read the project's connections: ${error instanceof Error ? error.message : String(error)}`);
    return { current, discovered: false };
  }
  const decision = decideUser(discovery, current?.userId, chosenUser(trimmed));
  if (decision.kind !== "adopt") return { current, discovered: true };
  rememberPreviousUser(trimmed, current?.userId);
  await alignAuthConfigs(trimmed, discovery.active.get(decision.userId) ?? []);
  return { current: { userId: decision.userId }, discovered: true };
}

export interface UsersState {
  current: ComposioUserApps & { foreign: boolean };
  /** Other users holding apps, most apps first. */
  others: ComposioUserApps[];
  /** The user this computer used before, while it is not the current one. */
  previous?: string;
  truncated: boolean;
  /** Apps whose auth config could not be named for this computer at the last switch. */
  unaligned?: string[];
  /** Composio named no user for some active connections, so they can't be offered. */
  unattributed: boolean;
  /** The Apps page asks which user's apps to use (see offersChoice). */
  choose: boolean;
  /** A personal key is in use: the apps are the person's Composio For You ones, in this organization. */
  personal?: { orgName: string };
}

/** A personal key's one user: its active apps, nobody else's to offer. */
async function personalState(cfg: AppConfig, apiKey: string): Promise<UsersState> {
  const userId = cfg.composio?.userId ?? "";
  const held = (await listConnectedAccounts(apiKey, userId, [])).filter((account) => account.user_id === userId && ACTIVE.test(account.status ?? "") && account.toolkit?.slug);
  const perToolkit = new Map<string, number>();
  for (const account of held) {
    const slug = canonicalToolkitSlug(account.toolkit!.slug!);
    perToolkit.set(slug, (perToolkit.get(slug) ?? 0) + 1);
  }
  return {
    current: {
      userId, apps: [...perToolkit.keys()].sort(), accounts: held.length, foreign: true,
      overCap: [...perToolkit].filter(([, n]) => n > MULTI_ACCOUNT_CONFIG.max_accounts_per_toolkit).map(([slug]) => slug).sort(),
    },
    others: [], truncated: false, unattributed: false, choose: false,
    personal: { orgName: cfg.composio?.personal?.orgName?.trim() || cfg.composio?.personal?.orgId || "" },
  };
}

const KEY_SOURCES = "To use the apps on your composio.dev, press Sign in with Composio under the Composio key in Settings. Or paste a personal key (uak_) you already have, for example from Composio's CLI after composio login, or a project key (ak_) from the API Keys page of a project's settings on composio.dev.";

/** Composio's dashboard shows no personal key (Dec 2026); its CLI's browser login gets one:
 * https://docs.composio.dev/reference/authenticating-to-composio */
export function composioKeyKindRefusal(key: string): string | null {
  const trimmed = key.trim();
  if (trimmed.startsWith("ak_") || isPersonalKey(trimmed)) return null;
  return `${trimmed.startsWith("ck_") ? "This is Composio's consumer MCP key (ck_), which is for MCP clients and doesn't work here." : "Composio keys OpenMausBot can use start with ak_ (a project key) or uak_ (a personal key)."} ${KEY_SOURCES}`;
}

export const PERSONAL_KEY_SHARED_REFUSAL = "On a computer several people share, a personal Composio key would give everyone's bots your own apps, so it isn't used here. Save a project key (it starts with ak_) instead.";

const PERSONAL_SWITCH_REFUSAL = "A personal Composio key always uses your own Composio For You apps. To use another Composio user's apps, save a project key instead.";

function stateOf(discovery: Discovery, cfg: AppConfig, apiKey: string, unaligned?: string[]): UsersState {
  const userId = cfg.composio?.userId ?? "";
  const excluded = excludedAccounts(apiKey, userId);
  const held = (discovery.active.get(userId) ?? []).filter((account) => !excluded.has(account.id ?? ""));
  const mine = discovery.users.find((user) => user.userId === userId);
  const apps = [...new Set(held.flatMap((account) => account.toolkit?.slug ? [canonicalToolkitSlug(account.toolkit.slug)] : []))].sort();
  const previous = previousUser(apiKey);
  return {
    current: { userId, apps, accounts: held.length, overCap: mine?.overCap ?? [], foreign: foreignUser(userId) },
    others: discovery.users.filter((user) => user.userId !== userId).slice(0, LISTED_USERS),
    ...(previous && previous !== userId ? { previous } : {}),
    truncated: discovery.truncated || discovery.users.length > LISTED_USERS + (mine ? 1 : 0),
    ...(unaligned?.length ? { unaligned } : {}),
    unattributed: discovery.unattributed > 0,
    choose: offersChoice(discovery, userId, chosenUser(apiKey)),
  };
}

export async function usersState(cfg: AppConfig, options: { fresh?: boolean } = {}): Promise<UsersState> {
  const apiKey = projectApiKey(cfg);
  if (!apiKey) throw inputError("No Composio project key is saved", 409);
  if (personalKeyScope(cfg)) return personalState(cfg, apiKey);
  return stateOf(await discoverUsers(apiKey, options), cfg, apiKey);
}

/** Security: the project's users hold one person's apps, so a server with members, a second admin or an admin for a whole
 * domain never picks one for everyone. */
export function sharedProject(membership: boolean, signIn: SignInLists): boolean {
  return membership || sharedSignIn(signIn);
}

export interface SwitchGuard {
  /** Security: true on a server several people share; checked again just before anything is saved. */
  shared?: () => boolean;
}

const SHARED_REFUSAL = "On a computer several people share, each person's connected apps stay their own.";

let switching: Promise<unknown> = Promise.resolve();

function oneSwitchAtATime<T>(run: () => Promise<T>): Promise<T> {
  const next = switching.then(run, run);
  switching = next.catch(() => undefined);
  return next;
}

/** Discovery again when the Apps page opens: only read, reusing a recent discovery. Security: another Composio user's
 * connections are used only once the person chooses them (switchUser); a key save adopts as v0.1.195 did. */
export async function rediscoverUser(cfg: AppConfig, guard: SwitchGuard = {}): Promise<UsersState> {
  const apiKey = projectApiKey(cfg);
  if (!apiKey) throw inputError("No Composio project key is saved", 409);
  if (guard.shared?.()) throw inputError(SHARED_REFUSAL, 403);
  if (personalKeyScope(cfg)) return personalState(cfg, apiKey);
  return stateOf(await discoverUsers(apiKey), cfg, apiKey);
}

/** Makes this computer use `userId`'s connections from now on, as the person's own pick. Nothing in Composio is deleted
 * or revoked; the user it used is kept, to switch back to. */
export function switchUser(cfg: AppConfig, userId: string, guard: SwitchGuard = {}): Promise<UsersState> {
  return switchTo(cfg, userId, guard);
}

function switchTo(cfg: AppConfig, userId: string, guard: SwitchGuard): Promise<UsersState> {
  return oneSwitchAtATime(async () => {
    const apiKey = projectApiKey(cfg);
    if (!apiKey) throw inputError("No Composio project key is saved", 409);
    if (guard.shared?.()) throw inputError(SHARED_REFUSAL, 403);
    if (personalKeyScope(cfg)) throw inputError(PERSONAL_SWITCH_REFUSAL, 409);
    const current = cfg.composio?.userId;
    const discovery = await discoverUsers(apiKey, { fresh: true });
    // Security: only a user this project lists with apps, or the one this computer used before, may be chosen.
    const known = discovery.users.some((user) => user.userId === userId) || userId === previousUser(apiKey);
    if (!known || memberUser(userId)) throw inputError("That Composio user has no connected apps in this project", 400);
    if (userId === current) {
      rememberChosenUser(apiKey, userId);
      return stateOf(discovery, cfg, apiKey);
    }
    const unaligned = await alignAuthConfigs(apiKey, discovery.active.get(userId) ?? []);
    const prepared = await prepareProjectSession(apiKey, { apiKey, userId });
    if (guard.shared?.()) throw inputError(SHARED_REFUSAL, 403);
    if (projectApiKey(cfg) !== apiKey || cfg.composio?.userId !== current) {
      throw inputError("The Composio key or user changed while switching, so nothing was changed. Try again.", 409);
    }
    rememberPreviousUser(apiKey, current);
    rememberChosenUser(apiKey, prepared.userId);
    saveConfig({ composio: { userId: prepared.userId, sessionId: prepared.sessionId } });
    cfg.composio = { ...cfg.composio, userId: prepared.userId, sessionId: prepared.sessionId };
    connectionsOwnerChanged(cfg);
    return stateOf(discovery, cfg, apiKey, unaligned);
  });
}
