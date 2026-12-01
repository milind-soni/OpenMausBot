// The apps a person already connected in their own Composio project, under whichever Composio user holds them (Composio's
// dashboard and CLI make their own, such as `default` or `pg-test-…`), and the switch that makes this computer use them.
// Connections belong to a Composio user and can't be moved to another one, so using them means using that user:
// https://docs.composio.dev/docs/authentication/session-cant-find-account
import type { AppConfig } from "./config.ts";
import { saveConfig } from "./config.ts";
import {
  canonicalToolkitSlug,
  forgetProjectAuthConfigs,
  inputError,
  keepAuthConfigPick,
  listConnectedAccounts,
  projectAuthConfigs,
  turnOnToolRouter,
  type ConnectedAccountResponse,
} from "./composio-project.ts";
import { MULTI_ACCOUNT_CONFIG, prepareProjectSession, projectApiKey } from "./composio-session.ts";
import { excludedAccounts, foreignUser, memberUser, previousUser, rememberPreviousUser } from "./composio-user-choice.ts";

/** A user API key reaches the organisation's consumer project, where Composio keeps the apps a person connected for
 * themselves (Composio Connect and Composio's own clients), and it needs an org id and other headers besides
 * (API v3.1, Nov 2026); this computer's Sessions take a project key. https://docs.composio.dev/reference/authenticating-to-composio */
export function personalKeyRefusal(key: string): string | null {
  if (!key.trim().startsWith("uak_")) return null;
  return "This is a personal Composio key. Connected apps here need a project key (it starts with ak_) from your Composio "
    + "project's settings. To use the apps you connected in Composio's own app, sign in with Composio Connect under Apps instead.";
}

/** Pages of 50 read to find who holds which apps, which bounds how long Settings and a key save wait. */
export const DISCOVERY_PAGES = 10;
/** Users the Settings row lists. */
export const LISTED_USERS = 12;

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
  if ((a.userId === "default") !== (b.userId === "default")) return a.userId === "default" ? -1 : 1;
  return b.apps.length - a.apps.length || a.userId.localeCompare(b.userId);
}

export async function discoverUsers(apiKey: string): Promise<Discovery> {
  let pages = 0;
  const accounts = await listConnectedAccounts(apiKey, null, [], () => ++pages >= DISCOVERY_PAGES);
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

export type UserDecision =
  | { kind: "keep" }
  | { kind: "adopt"; userId: string }
  /** Several users hold apps: the person picks one in Settings. */
  | { kind: "ask" };

/** The current user while it has apps; else the one earlier installation of this app that has; else the one user that has. */
export function decideUser(discovery: Pick<Discovery, "users" | "truncated" | "unattributed">, current: string | undefined): UserDecision {
  const { users } = discovery;
  if (current && users.some((user) => user.userId === current)) return { kind: "keep" };
  if (!users.length) return { kind: "keep" };
  if (discovery.truncated || discovery.unattributed) return { kind: "ask" };
  const earlier = users.filter((user) => user.userId.startsWith("openmausbot_"));
  if (earlier.length === 1) return { kind: "adopt", userId: earlier[0]!.userId };
  if (users.length === 1) return { kind: "adopt", userId: users[0]!.userId };
  return { kind: "ask" };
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
    discovery = await discoverUsers(trimmed);
  } catch (error) {
    console.warn(`[composio] Could not read the project's connections: ${error instanceof Error ? error.message : String(error)}`);
    return { current, discovered: false };
  }
  const decision = decideUser(discovery, current?.userId);
  if (decision.kind !== "adopt") return { current, discovered: true };
  rememberPreviousUser(trimmed, current?.userId);
  await alignAuthConfigs(trimmed, discovery.active.get(decision.userId) ?? []);
  return { current: { userId: decision.userId }, discovered: true };
}

export interface UsersState {
  current: ComposioUserApps & { foreign: boolean };
  /** Other users holding apps, `default` first. */
  others: ComposioUserApps[];
  /** The user this computer used before, while it is not the current one. */
  previous?: string;
  truncated: boolean;
  /** Apps whose auth config could not be named for this computer at the last switch. */
  unaligned?: string[];
  /** Composio named no user for some active connections, so they can't be offered. */
  unattributed: boolean;
}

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
  };
}

export async function usersState(cfg: AppConfig): Promise<UsersState> {
  const apiKey = projectApiKey(cfg);
  if (!apiKey) throw inputError("No Composio project key is saved", 409);
  return stateOf(await discoverUsers(apiKey), cfg, apiKey);
}

/** Makes this computer use `userId`'s connections from now on. Nothing in Composio is deleted or revoked; the user it
 * used is kept, to switch back to. */
export async function switchUser(cfg: AppConfig, userId: string): Promise<UsersState> {
  const apiKey = projectApiKey(cfg);
  if (!apiKey) throw inputError("No Composio project key is saved", 409);
  const discovery = await discoverUsers(apiKey);
  const current = cfg.composio?.userId;
  // Security: only a user this project lists with apps, or the one this computer used before, may be chosen.
  const known = discovery.users.some((user) => user.userId === userId) || userId === previousUser(apiKey);
  if (!known || memberUser(userId)) throw inputError("That Composio user has no connected apps in this project", 400);
  if (userId === current) return stateOf(discovery, cfg, apiKey);
  const unaligned = await alignAuthConfigs(apiKey, discovery.active.get(userId) ?? []);
  const prepared = await prepareProjectSession(apiKey, { apiKey, userId });
  rememberPreviousUser(apiKey, current);
  saveConfig({ composio: { userId: prepared.userId, sessionId: prepared.sessionId } });
  cfg.composio = { ...cfg.composio, userId: prepared.userId, sessionId: prepared.sessionId };
  return stateOf(discovery, cfg, apiKey, unaligned);
}
