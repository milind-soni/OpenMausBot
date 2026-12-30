// Whose connection a turn on a Team Cloud may use. The team's connections serve every turn; a `person` app or MCP server
// is offered to a turn only for the person it acts for (server/host/acting-person.ts), and only in that person's own
// private chat, where nobody else reads what it brings back. Work their own message started in a group chat or the bot's
// main chat reaches their own connections by being handed on (handOnFor): it opens in the receiving bot's chat with them,
// and the shared place gets only a line saying where the result is (acting-person.ts privateHandBack).
// Security: nothing else ever gets a member's connection: not another person's request or the work it hands on, not a
// turn someone else wrote into, not a chat anyone else reads, a routine or a webhook. The relay checks it again on every
// call. Off a team nothing changes.
// What the team hasn't connected yet becomes `person` as it is first connected (cardRefusal, serverAdded), so one
// person's account is never everyone's unless an admin chose that.
import { createHash } from "node:crypto";
import { join } from "node:path";

import { audienceMember, type Audience } from "../audience.ts";
import type { CloudTeam, TeamRole } from "../cloud-team.ts";
import type * as Composio from "../composio.ts";
import type { RuleRefusal } from "../team-rules.ts";
import type { AppConfig } from "../config.ts";
import type { McpServerSpec } from "../contracts.ts";
import { advertisedGrants } from "../connector-advertisement.ts";
import { appSandboxAllowed, serviceSlugFor, serviceSlugForCandidates } from "../connector-verdict.ts";
import { teamTierFor, tierAllowsApp, tierAllowsModel, type TeamTier } from "../team-tiers.ts";
import { type McpOAuthManager, type McpRefreshOutcome, type McpSignInPhase, withMcpSignIn, withoutPendingSignIn } from "../mcp-oauth.ts";
import { sendsCredentials } from "../mcp-probe.ts";
import { isRemoteMcpServer, parseStoredMcpServer, type McpOAuthClientConfig, type StoredMcpServer, type StoredRemoteMcpServer } from "../mcp-registry.ts";
import { knownMcpServerApp, type McpServerApp } from "../mcp-server-app.ts";
import { OWN_APPS_SERVER } from "../../shared/own-apps.ts";
import { managedComposioBrokerOff } from "../composio-broker-access.ts";
import { canonicalToolkitSlug } from "../composio-project.ts";
import { projectApiKey } from "../composio-session.ts";
import { APP_SLUG, appLabel, asPerson, ConnectionScopes, isProjectAccess, PeopleConnections, personAppOf, SCOPES_FILE, type PersonAppsAccess } from "../team-connections.ts";
import { APP_TOOL_NAMES_ENV, APP_TOOLS_ENV, appToolsFor } from "../connector-app-tools.ts";
import type { ConnectorScopes } from "../../shared/connector-scopes.ts";
import { allowsTool, canUseMcpServer, type ToolScope } from "../../shared/tool-scope.ts";

type Bot = { id: string; name: string; connectorTools?: Parameters<typeof Composio.mcpIntegration>[1]["connectorTools"]; connectorScopes?: ConnectorScopes; composio?: boolean; toolScope?: ToolScope };
type Integration = { command: string; args: string[]; env: Record<string, string> };
type McpBot = { id: string; name: string; mcpServers?: string[]; mcpOptIns?: string[] };

export interface TeamConnectionsHostDeps {
  team: CloudTeam | null;
  dataDir: string;
  cfg: () => AppConfig;
  /** The Admin's origin (OMB_CLOUD_ADMIN_URL): a member connects their own on their team's page there. */
  adminOrigin: string | null;
  harnessUrl: string;
  audienceOf(threadId: string): Audience;
  /** The person this turn generation acts for (the latest one when none is named), or null: server/host/acting-person.ts. */
  requester(threadId: string, generation?: string): string | null;
  /** Whose conversation this is when no one person's request runs in it: a member's own chat, or a routine run's writer. */
  conversationPerson?(threadId: string): string | undefined;
  /** What a person is called in a bot's words: the name they chose, else their address. */
  personName?(person: string): string | undefined;
  /** The members the Admin paired here, by person key, with their address and role (server/team-people.ts). */
  roster?(): ReadonlyArray<{ person: string; email: string; role: TeamRole }>;
  /** A `connectors` capability for this turn; `connectorsFor` makes it the member's own bridge's. */
  mint(capability: { botId: string; threadId: string; generation: string; connectorsFor?: string }): string;
  mcpOAuth: McpOAuthManager;
  /** This server's own public https address, where it publishes its app ID for a server that signs in apps by one. */
  clientMetadataOrigin?(): string | null;
  /** Candidate https origins, in priority order, where this server may publish its app ID. */
  clientMetadataOrigins?(): ReadonlyArray<string | null | undefined>;
  /** The bot's enabled MCP servers, as policy allows them, before any sign-in is attached. */
  botMcp(bot: McpBot): Record<string, McpServerSpec>;
  /** An admin's OAuth app as a member's sign-in uses it: its client secret read from the Vault when it is kept there. */
  oauthClient?(name: string, oauth: McpOAuthClientConfig): McpOAuthClientConfig;
  /** Whether whoever started a member's sign-in (a session, or a chat's Sign in card) is still there to finish it. */
  isOwnerLive(owner: string): boolean;
  onSettled?(name: string, phase: McpSignInPhase, owner: string): void;
  /** How each refresh of a member's own MCP sign-in ended. */
  onRefresh?(person: string, name: string, outcome: McpRefreshOutcome): void;
  /** A member signed in again, saved a key or started connecting an app of their own. */
  onPersonChanged?(person: string, kind: "app" | "mcp", id: string): void;
  /** The connected-apps service a member's own installation is made on; null: none here. */
  brokerUrl(): string | null;
  /** Whether this bot's turn in this conversation runs at Full access: its tools/list then offers the apps' sandbox, unless its
   * scopes limit its apps. */
  fullAccess?(botId: string, threadId: string): boolean;
  /** Why the team's rules keep this person from adding an app of their own, or null. */
  addAppRefusal?(person: string, app: string): RuleRefusal | null;
  /** Called once during a turn when an oversized connector allowlist leaves tools/list unfiltered. */
  onAllowlistOversized?(botId: string, threadId: string): void;
  composio: Pick<typeof Composio, "configured" | "mcpIntegration" | "connectedServices" | "verifiedConnectedServiceSlugs" | "authorizeService" | "removeService" | "listToolkits">;
}

const list = (names: readonly string[]) => names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** How long a read of an installation's connected apps stands, how soon a failed first read is tried again, and how long a
 * turn waits for an installation's first answer. */
const APPS_FRESH_MS = 60_000, APPS_RETRY_MS = 10_000, FIRST_APPS_WAIT_MS = 3_000;
/** How long one read of every member's own apps serves the Admin's reads made together. */
const OWN_APPS_READ_MS = 20_000;

export function createTeamConnectionsHost(deps: TeamConnectionsHostDeps) {
  const team = deps.team;
  const scopes = new ConnectionScopes(join(deps.dataDir, SCOPES_FILE));
  /** The sign-in app an admin set for a server (config.json), read when a member signs in: never copied anywhere. */
  const teamServer = (name: string) => {
    const raw = deps.cfg().mcpServers?.[name];
    const parsed = raw === undefined ? null : parseStoredMcpServer(name, raw);
    return parsed?.ok ? parsed.server : null;
  };
  const people = new PeopleConnections({
    dataDir: deps.dataDir,
    brokerUrl: deps.brokerUrl,
    ...(team ? { teamId: team.id, projectKey: () => projectApiKey(deps.cfg()) } : {}),
    clients: (name, url) => { const server = teamServer(name); return server && isRemoteMcpServer(server) && server.url === url ? (server.oauth && deps.oauthClient ? deps.oauthClient(name, server.oauth) : server.oauth) : undefined; },
    ...(deps.clientMetadataOrigin ? { clientMetadataOrigin: deps.clientMetadataOrigin } : {}),
    ...(deps.clientMetadataOrigins ? { clientMetadataOrigins: deps.clientMetadataOrigins } : {}),
    isOwnerLive: deps.isOwnerLive,
    ...(deps.onSettled ? { onSettled: deps.onSettled } : {}),
    ...(deps.onRefresh ? { onRefresh: deps.onRefresh } : {}),
    ...(deps.onPersonChanged ? { onChanged: deps.onPersonChanged } : {}),
  });
  const personApps = () => (team ? scopes.person("app") : []);
  const via = (access?: PersonAppsAccess | null) => asPerson(deps.cfg(), access);
  /** With the connected-apps service switched off and no key of the team's, nobody can connect an app of their own. */
  const ownAppsNeedKey = () => Boolean(team) && managedComposioBrokerOff() && !projectApiKey(deps.cfg());
  const ownAppsPossible = () => !ownAppsNeedKey() && Boolean(projectApiKey(deps.cfg()) || deps.brokerUrl());
  /** A server whose only credential is each person's: a sign-in, or a key header saved with no value. One that carries
   * a value in the team's configuration can't be `person`. */
  const personalServer = (server: StoredMcpServer): server is StoredRemoteMcpServer =>
    isRemoteMcpServer(server) && !server.runsOn && !sendsCredentials(server);
  /** Whether a server that nobody chose a scope for becomes each person's own as it is added. */
  const startsPersonal = (name: string, server: StoredMcpServer): boolean =>
    Boolean(team) && !scopes.recorded("mcp", name) && personalServer(server) && (Boolean(server.oauth) || Object.keys(server.headers).length === 1);
  const claimNew = (kind: "app" | "mcp", id: string) => {
    if (scopes.claimNew(kind, id)) console.log(`[team connections] ${id} (${kind}) is new here: each person connects their own`);
  };
  /** The named apps that nobody chose a scope for, that the team doesn't hold and that the catalog lists: each
   * becomes each person's own as it is claimed. Security: the names come from a bot or a member, so nothing else is ever recorded. */
  const unheld = async (slugs: readonly string[]): Promise<string[]> => {
    const unrecorded = [...new Set(slugs.map(canonicalToolkitSlug))].filter((slug) => APP_SLUG.test(slug) && !scopes.recorded("app", slug));
    if (!unrecorded.length) return [];
    const [held, catalog] = await Promise.all([
      deps.composio.verifiedConnectedServiceSlugs(deps.cfg()).then((slugs) => slugs.map(canonicalToolkitSlug), () => null),
      deps.composio.listToolkits(deps.cfg()).then(({ cards }) => cards.map((card) => canonicalToolkitSlug(card.slug)), () => null),
    ]);
    return held && catalog ? unrecorded.filter((slug) => catalog.includes(slug) && !held.includes(slug)) : [];
  };
  if (team) {
    scopes.keepExistingServers(Object.keys(deps.cfg().mcpServers ?? {}));
    deps.mcpOAuth.onFirstSignInNeed((name, url) => {
      const server = teamServer(name);
      if (server && isRemoteMcpServer(server) && server.url === url && personalServer(server)) claimNew("mcp", name);
    });
  }
  /** The apps connected for an installation, the team's or a member's own. A turn never waits on a refresh: what is known
   * is used at once, and read again in the background once it is a minute old. Only an installation's first answer is
   * waited for, at most a few seconds, and a failed first read is tried again soon; `primeApps` reads the team's at start. */
  const connectedApps = new Map<string, { at: number; apps: string[] | null; reading: Promise<void> | null }>();
  const appsKey = (as?: PersonAppsAccess) => isProjectAccess(as) ? `project\u0000${as.composio.userId}` : as ? createHash("sha256").update(as.url).update("\u0000").update(as.token).digest("hex") : "";
  /** `current`: waits for a read that is under way instead of answering with the apps of a minute ago. */
  const appsConnected = async (as?: PersonAppsAccess, current = false): Promise<string[]> => {
    const key = appsKey(as);
    const entry = connectedApps.get(key) ?? { at: -Infinity, apps: null, reading: null };
    connectedApps.set(key, entry);
    if (!entry.reading && Date.now() - entry.at >= (entry.apps ? APPS_FRESH_MS : APPS_RETRY_MS)) {
      entry.reading = deps.composio.connectedServices(...via(as)).then((services) => {
        entry.apps = Object.entries(services).filter(([, state]) => state.connected).map(([slug]) => slug);
      }, () => {}).finally(() => { entry.at = Date.now(); entry.reading = null; });
    }
    if ((current || !entry.apps) && entry.reading) {
      await Promise.race([entry.reading, new Promise<void>((resolve) => { setTimeout(resolve, FIRST_APPS_WAIT_MS).unref?.(); })]);
    }
    return entry.apps ?? [];
  };
  const withAppTools = async (bridge: Integration, bot: Bot, names: "dotted" | "plain", as?: PersonAppsAccess): Promise<Integration> => {
    const tools = appToolsFor(bot, await appsConnected(as));
    return tools.length ? { ...bridge, env: { ...bridge.env, [APP_TOOLS_ENV]: JSON.stringify(tools), [APP_TOOL_NAMES_ENV]: names } } : bridge;
  };
  const personMcp = () => (team ? scopes.person("mcp") : []);
  let ownAppsRead: { at: number; read: Promise<Array<{ person: string; email: string; services: Record<string, Composio.ConnectorServiceState> | null }>> } | null = null;
  /** Every member's own installation's apps (null where it could not be read), read once for reads close together. */
  const ownAppsServices = () => {
    if (!ownAppsRead || Date.now() - ownAppsRead.at >= OWN_APPS_READ_MS) {
      ownAppsRead = { at: Date.now(), read: Promise.all(people.appsPeople().map(async ({ person, email, access }) => ({
        person, email, services: await deps.composio.connectedServices(...via(access)).catch(() => null),
      }))) };
    }
    return ownAppsRead.read;
  };
  const link = () => (team && deps.adminOrigin ? `${deps.adminOrigin}/cloud/team/${encodeURIComponent(team.id)}` : null);
  const without = <T,>(servers: Record<string, T>, names: readonly string[]) =>
    Object.fromEntries(Object.entries(servers).filter(([name]) => !names.includes(name)));

  /** The member a turn acts for, in a chat nobody else reads: theirs. */
  const actingFor = (threadId: string, generation?: string): string | null => (team ? deps.requester(threadId, generation) : null);
  /** The member a turn may use the own connections of: the one it acts for, in their own private chat only. */
  const turnPerson = (threadId: string, generation?: string): string | null => {
    const member = team ? audienceMember(deps.audienceOf(threadId)) : null;
    return member && actingFor(threadId, generation) === member ? member : null;
  };
  const rosterEntry = (person: string) => deps.roster?.().find((entry) => entry.person === person);
  const nameOf = (person: string): string => deps.personName?.(person) || rosterEntry(person)?.email || people.emailOf(person) || "this person";
  const teamName = () => team?.name ?? "the team";
  /** An admin's page for who connects each app, where one can be connected for the whole team. */
  const appsPage = () => { const where = link(); return where ? `${where}/apps` : null; };
  const noWorkaround = "Nothing was run. Don't try it another way (the browser or another tool).";
  const connectReply = `Reply in one line with the connection instructions below. If they ask to use the browser, prepend "I can't use the browser because it may be signed in to a different account." to that line:`;
  const connectIfNeeded = `If the task needs one, don't try it another way (the browser or another tool). Only in that case: ${connectReply}`;
  const roleOf = (person: string): TeamRole | null => rosterEntry(person)?.role ?? null;
  const isAdmin = (person: string): boolean => roleOf(person) === "owner" || roleOf(person) === "admin";
  /** The role tier a person is held to, or null: owners, admins, a turn for nobody, or no tiers. */
  const tierOf = (person: string | null | undefined): TeamTier | null => (team ? teamTierFor(person, isAdmin) : null);
  /** Whose tier holds a turn: the person it acts for, or whose conversation or routine it is. */
  const tierPerson = (threadId: string, generation?: string, named?: string) => named ?? actingFor(threadId, generation) ?? deps.conversationPerson?.(threadId) ?? null;
  /** Security: a tier's app limit holds for a person's own connections and the team's alike, at connecting and at use. */
  const tierRefusal = (person: string | null | undefined, slugs: readonly string[]): string | null => {
    const tier = tierOf(person);
    if (!tier) return null;
    const refused = slugs.map(canonicalToolkitSlug).find((slug) => !tierAllowsApp(tier, slug));
    return refused ? tierLine(appLabel(refused)) : null;
  };
  const tierLine = (app: string) => `${app} isn't available to your role at ${teamName()}. Ask an admin if you need it.`;
  /** Where a person connects their own: an Owner's or Admin's are on the team's Apps page, a User's on their team home. */
  const ownPage = (person: string) => (isAdmin(person) ? appsPage() : link());
  /** Who connects the team's apps, by name: the people a User can ask. */
  const admins = () => list((deps.roster?.() ?? []).filter((entry) => entry.role !== "member").map((entry) => nameOf(entry.person)).slice(0, 3));
  /** How work a person started where others read reaches their own apps: handed on into a chat that is theirs alone. */
  const handOnHow = (who: string) => `To use it, hand that part on: to yourself with start_thread, or to a teammate with coordinate_bots. It runs in that bot's chat with ${who}, with ${who}'s own apps, and only a line saying where the result is comes back here: say only that here.`;

  /** Why the team's rules keep an app from a person: null for one an admin chose or brought. */
  const ruleRefusal = (person: string, slug: string): RuleRefusal | null =>
    team && !scopes.chosen(slug) ? deps.addAppRefusal?.(person, appLabel(slug)) ?? null : null;
  /** The same for the first of these apps they would add: one they hold an account with is already theirs, to connect again. */
  const addRefusal = async (person: string, slugs: readonly string[]): Promise<RuleRefusal | null> => {
    const refused = slugs.map(canonicalToolkitSlug).flatMap((slug) => { const refusal = ruleRefusal(person, slug); return refusal ? [{ slug, refusal }] : []; });
    const access = refused.length ? people.appsAccess(person) : null;
    const services = access ? await deps.composio.connectedServices(...via(access)) : {};
    return refused.find(({ slug }) => !services[slug]?.connected && !services[slug]?.accounts?.length)?.refusal ?? null;
  };
  /** `addRefusal` as the bot reads it. An account that can't be read now is no reason to refuse here: connecting asks again. */
  const addLine = async (person: string | null, slugs: readonly string[]): Promise<string | null> => {
    const refused = person ? await addRefusal(person, slugs).catch(() => null) : null;
    return refused && `${refused.error} ${noWorkaround} Reply with that one line and nothing more about it.`;
  };

  const lines = {
    connect: (name: string, person: string) => {
      if (ownAppsNeedKey()) {
        return `${name} is connected by each person in ${teamName()}, and that isn't available here until an admin adds the team's Composio key. ${noWorkaround} Reply with this one line and nothing more about it: `
          + `"${name} can't be connected on ${teamName()} yet. Ask an admin to add the team's Composio key."`;
      }
      const where = ownPage(person);
      const again = people.appsElsewhere(person);
      return `${name} is connected by each person in ${teamName()}, and ${nameOf(person)} ${again ? `needs to connect theirs again: ${teamName()} changed where its apps connect, and connections don't carry over` : "hasn't connected theirs"}. ${noWorkaround} ${connectReply} `
        + (where ? `"Connect your ${name} ${again ? "again " : ""}here: ${where}"` : `"Connect your own ${name} ${again ? "again " : ""}on your team's page in MausBot Cloud."`);
    },
    /** No one person's own request is behind this work: say so, and how to get it done. */
    nobody: (name: string) => {
      const where = appsPage();
      return `${name} is each person's own in ${teamName()}, and this work doesn't act for one person (a routine, an outside app or a bot started it, or more than one person wrote in it), so no one's ${name} can be used. ${noWorkaround} Reply with this one line and nothing more about it: `
        + `"${name} is each person's own, so I can't use it here. Ask me yourself and I'll use yours${where ? `, or an admin can connect ${name} for the whole team: ${where}` : ""}."`;
    },
    /** The person's own app, asked for where others read: never here, and how it gets done instead. */
    shared: (name: string, who: string) => `${name} is ${who}'s own, and others read this chat, so what it brings back can't come here and it isn't used here. ${noWorkaround} ${handOnHow(who)}`,
    ownOnly: (who: string) => `These are ${who}'s own apps, and this turn no longer acts for ${who}: it was stopped, or someone else wrote in it since. ${noWorkaround} Say so in one plain line: ${who} can ask again.`,
    ownGone: (person: string) => {
      const where = ownPage(person);
      return `${nameOf(person)}'s own apps aren't connected here any more. ${noWorkaround} ${connectReply} `
        + (where ? `"Connect your apps again here: ${where}"` : `"Connect your apps again on your team's page in MausBot Cloud."`);
    },
    teamApp: (name: string) => `${name} is ${team?.name ?? "the team"}'s, connected once for everyone: use it through the composio tools, not ${OWN_APPS_SERVER}. Nothing was run.`,
    /** A team app's connection card, asked for through a member's own bridge. An Owner or Admin can connect it for
     * everyone from its card, so the bot asks through the team's bridge; a User is told who can, by name. */
    teamCard: (name: string, person: string) => {
      if (isAdmin(person)) {
        return `${name} is ${teamName()}'s, connected once for everyone, and ${nameOf(person)} can connect it: they're ${roleOf(person) === "owner" ? "the owner" : "an admin"} of ${teamName()}. `
          + `Ask for its connection through the composio tools, not ${OWN_APPS_SERVER}: its card here lets them connect it for the whole team. Nothing was shown.`;
      }
      const who = admins();
      return `${name} is ${teamName()}'s, connected once for everyone by its owner or an admin, and ${nameOf(person)} isn't one. Nothing was shown. Don't try it another way (the browser or another tool). `
        + `Reply with this one line and nothing more about it: "${name} is connected for the whole team by ${who ? who : "the team's owner or an admin"}: ask ${who ? (who.includes(" and ") ? "one of them" : "them") : "one of them"} to connect it."`;
    },
    opaque: (names: string[]) => `Code that calls apps can't run here while ${list(names)} ${names.length === 1 ? "is" : "are"} connected by each person. Call the app's tools directly.`,
    opaqueUnverified: "Code that calls apps can't run here because the team's connected-app inventory could not be verified, and it may hold apps connected by each person. Nothing was run. Call the app's tools directly, or try again when the inventory is back.",
  };

  /** What a `person` app the team's bridge was asked for says: in a turn that acts for someone, where theirs is; else no. */
  const personAppLine = (app: string, threadId: string, generation?: string): string => {
    const person = turnPerson(threadId, generation);
    if (person) return people.appsAccess(person) ? `${appLabel(app)} here is ${nameOf(person)}'s own: use it through the ${OWN_APPS_SERVER} tools. Nothing was run.` : lines.connect(appLabel(app), person);
    const acting = actingFor(threadId, generation);
    if (!acting) return lines.nobody(appLabel(app));
    return people.appsAccess(acting) ? lines.shared(appLabel(app), nameOf(acting)) : lines.connect(appLabel(app), acting);
  };
  /** Whether a person connected anything of their own here: an app installation, or a key or sign-in for a server. */
  const hasOwn = (person: string): boolean => {
    if (personApps().length && people.appsAccess(person)) return true;
    return personMcp().some((name) => {
      const server = teamServer(name);
      return Boolean(server && isRemoteMcpServer(server) && (people.key(person, name, server.url) || people.oauth(person).authState(name, server.url) === "signed-in"));
    });
  };

  const personSpec = async (person: string, name: string, spec: Extract<McpServerSpec, { url: string }>): Promise<McpServerSpec | null> => {
    const manager = people.oauth(person);
    if (manager.authState(name, spec.url) === "signed-in") {
      const token = await manager.accessToken(name, spec.url);
      if (token) return { ...spec, headers: { Authorization: `Bearer ${token}` } };
    }
    const key = people.key(person, name, spec.url);
    // The team's own headers never ride along: only this person's.
    return key ? { ...spec, headers: { [key.header]: key.value } } : null;
  };

  return {
    team,
    scopes,
    people,
    personApps,
    personMcp,
    memberActive: (person: string) => Boolean(rosterEntry(person)),
    link,
    turnPerson,
    nameOf,
    via,
    ownAppsNeedKey,
    ownAppsPossible: () => Boolean(team) && ownAppsPossible(),
    /** Whether an app is each person's own once this member asks to connect theirs: it was, or it is new to the team. */
    async claimOwnApp(slug: string): Promise<boolean> {
      if (!team || !ownAppsPossible()) return false;
      for (const fresh of await unheld([slug])) claimNew("app", fresh);
      return personApps().includes(slug);
    },
    /** What the team's own connections are called, for a member: never an account, an address or a key. */
    async teamConnectionNames(): Promise<{ apps: Array<{ slug: string; name: string }>; mcp: string[] }> {
      if (!team) return { apps: [], mcp: [] };
      const apps = (await appsConnected(undefined, true)).filter((slug) => scopes.scope("app", canonicalToolkitSlug(slug)) === "team");
      const mcp = Object.keys(deps.cfg().mcpServers ?? {}).filter((name) => {
        const server = teamServer(name);
        return server?.enabled === true && !server.bot && scopes.scope("mcp", name) === "team";
      });
      return { apps: apps.sort().map((slug) => ({ slug, name: appLabel(slug) })), mcp: mcp.sort() };
    },
    tierRefusal,
    ruleRefusal,
    addRefusal,
    /** Why this turn may not run on this engine and model: the person who sent it, or else the one it acts for, is in a tier
     * that doesn't allow them. */
    tierModelRefusal(threadId: string, sender: string | undefined, engine: { driverKind: string; name: string }, model: string | undefined): string | null {
      const tier = tierOf(tierPerson(threadId, undefined, sender));
      if (tierAllowsModel(tier, engine.driverKind, model)) return null;
      return `${model ? `${engine.name} (${model})` : engine.name} isn't available to your role at ${teamName()}. Ask an admin, or choose another model for this bot.`;
    },
    /** Whether this person's tier lets them connect and use an app. */
    tierAllows: (person: string | null | undefined, slug: string) => tierAllowsApp(tierOf(person), canonicalToolkitSlug(slug)),
    /** Whose an app connected from Settings is: the team's where an admin chose that or the team already holds it,
     * otherwise each person's own, recorded as it is first connected. Null when the team's apps can't be read: either
     * guess would hand one person's account to everyone or hide the team's. */
    async settingsScope(asked: string): Promise<"team" | "person" | null> {
      const slug = canonicalToolkitSlug(asked);
      if (!team || !ownAppsPossible() || !APP_SLUG.test(slug)) return "team";
      if (scopes.recorded("app", slug)) {
        if (!scopes.chosen(slug)) scopes.set("app", slug, scopes.scope("app", slug));
        return scopes.scope("app", slug);
      }
      const held = await deps.composio.verifiedConnectedServiceSlugs(deps.cfg()).then((slugs) => slugs.map(canonicalToolkitSlug), () => null);
      if (!held) return null;
      if (held.includes(slug)) return "team";
      scopes.set("app", slug, "person");
      return "person";
    },
    /** Off a Team Cloud, always; on one, the person this turn acts for is its owner or an admin, as Settings requires. */
    actsForAdmin(threadId: string, generation?: string): boolean {
      if (!team) return true;
      const person = actingFor(threadId, generation);
      return person !== null && isAdmin(person);
    },
    /** The person whose private chat work this turn hands on opens in, so it can use their own connections there: the
     * person the turn acts for, when they connected anything of their own. Null: it opens where it always did. */
    handOnFor(threadId: string, generation: string): string | null {
      const person = actingFor(threadId, generation);
      return person && hasOwn(person) ? person : null;
    },
    /** At start: the team's installation's apps are read now, so the first turn need not wait for them. */
    primeApps(): void {
      if (deps.composio.configured(deps.cfg())) void appsConnected();
      const left = people.appsLeftOnService();
      if (left) console.log(`[team connections] ${left} member installation(s) made before the team saved its own Composio key are still on the connected-apps service; nothing is sent there while the key is saved`);
      void people.finishRemovals();
    },

    /** The connected-apps bridges of a turn: the team's, and in a turn that acts for a member their own beside it.
     * `names`: how the engine spells the app tools' names. */
    async appsIntegrations(bot: Bot, threadId: string, generation: string, names: "dotted" | "plain" = "plain", onOversized?: () => void): Promise<{ composio?: Integration; composioOwn?: Integration }> {
      const cfg = deps.cfg();
      const out: { composio?: Integration; composioOwn?: Integration } = {};
      let warned = false;
      const onAllowlistOversized = () => {
        if (warned) return;
        warned = true;
        if (onOversized) onOversized();
        else deps.onAllowlistOversized?.(bot.id, threadId);
      };
      const base = { harnessUrl: deps.harnessUrl, botId: bot.id, threadId, connectorTools: advertisedGrants(bot.connectorTools, appSandboxAllowed(bot) && deps.fullAccess?.(bot.id, threadId) === true), onAllowlistOversized };
      const shared = await deps.composio.mcpIntegration(cfg, { ...base, commsToken: deps.mint({ botId: bot.id, threadId, generation }) });
      if (shared) out.composio = await withAppTools(shared, bot, names);
      const person = personApps().length ? turnPerson(threadId, generation) : null;
      const access = person ? people.appsAccess(person) : null;
      if (person && access) {
        const [ownCfg, as] = via(access);
        const own = await deps.composio.mcpIntegration(ownCfg, { ...base, ...(as ? { as } : {}), commsToken: deps.mint({ botId: bot.id, threadId, generation, connectorsFor: person }) });
        if (own) out.composioOwn = await withAppTools(own, bot, names, access);
      }
      return out;
    },

    /** For a turn's URL MCP servers: the connected app a server that wants a sign-in can be swapped for, or null where this bot
     * could not use that app: no connected-apps bridge in the turn or none its tool selection allows, a `person` app, one
     * its scopes or grants leave out, or one `blocked` refuses; a card only where it may call COMPOSIO_MANAGE_CONNECTIONS.
     * Undefined when no server stands for an app. Never waits: the apps connected are the ones read last. */
    mcpServerApps(bot: Bot, input: { servers: Readonly<Record<string, unknown>>; bridged: boolean; blocked(slug: string): string | undefined }): ((name: string, url: string) => McpServerApp | null) | undefined {
      if (!input.bridged || bot.composio === false || !canUseMcpServer(bot.toolScope, "composio")) return undefined;
      const urlOf = (spec: unknown) => (spec && typeof spec === "object" && "url" in spec && typeof spec.url === "string" ? spec.url : null);
      if (!Object.entries(input.servers).some(([name, spec]) => { const url = urlOf(spec); return url !== null && knownMcpServerApp(name, url); })) return undefined;
      const connected = connectedApps.get(appsKey())?.apps ?? [], apps = personApps();
      const card = allowsTool(bot.toolScope, { kind: "mcp", server: "composio", name: "COMPOSIO_MANAGE_CONNECTIONS" });
      return (name, url) => {
        const known = knownMcpServerApp(name, url);
        if (!known || apps.includes(known.slug) || input.blocked(known.slug)) return null;
        if ((bot.connectorScopes && !bot.connectorScopes.apps[known.slug]) || (bot.connectorTools && !bot.connectorTools[known.slug])) return null;
        const isConnected = connected.includes(known.slug);
        return isConnected || card ? { ...known, connected: isConnected } : null;
      };
    },

    /** Whose installation a relayed frame goes to: the team's (none named), or the member's own after checking the turn
     * still acts for them. A refusal is the plain line the bot gets back. */
    relayActor(capability: { threadId: string; generation: string; connectorsFor?: string }): { access?: PersonAppsAccess; refusal?: string } {
      const own = capability.connectorsFor;
      if (!own) return {};
      if (turnPerson(capability.threadId, capability.generation) !== own) return { refusal: lines.ownOnly(nameOf(own)) };
      const access = people.appsAccess(own);
      return access ? { access } : { refusal: lines.ownGone(own) };
    },

    /** The app calls a frame would run, checked against the scopes: a `person` app never through the team's bridge, a
     * team app never through a member's own. Opaque code is refused on the team's bridge while the team's own
     * installation still holds a connection to a `person` app (it could reach it). */
    async callRefusal(capability: { threadId: string; generation: string; connectorsFor?: string }, calls: ReadonlyArray<{ slug: string }>): Promise<string | null> {
      const tier = tierOf(tierPerson(capability.threadId, capability.generation, capability.connectorsFor));
      if (tier && tier.apps !== "all") {
        const allowed = tier.apps;
        for (const call of calls) {
          if (call.slug === "COMPOSIO_PROXY_EXECUTE") return `Your role at ${teamName()} allows only some apps, so bots can't run code against them. Nothing was run. Ask an admin if you need it.`;
          const app = serviceSlugForCandidates(call.slug, allowed) ?? serviceSlugFor(call.slug) ?? call.slug;
          if (!tierAllowsApp(tier, canonicalToolkitSlug(app))) return `${tierLine(appLabel(app))} Nothing was run.`;
        }
      }
      const apps = personApps();
      if (!team || (!apps.length && !capability.connectorsFor)) return null;
      const own = Boolean(capability.connectorsFor);
      for (const call of calls) {
        if (call.slug === "COMPOSIO_PROXY_EXECUTE") {
          if (own) continue;
          let held: readonly string[];
          try {
            held = await deps.composio.verifiedConnectedServiceSlugs(deps.cfg());
          } catch {
            return lines.opaqueUnverified;
          }
          const kept = apps.filter((slug) => held.includes(slug));
          if (kept.length) return lines.opaque(kept.map(appLabel));
          continue;
        }
        const app = personAppOf(call.slug, apps);
        if (own && !app) return lines.teamApp(appLabel(serviceSlugFor(call.slug) ?? call.slug));
        if (!own && app) return await addLine(actingFor(capability.threadId, capability.generation), [app]) ?? personAppLine(app, capability.threadId, capability.generation);
      }
      return null;
    },

    /** `connectRefusal` for a card about to be made. An app the team hasn't connected, whose scope nobody recorded,
     * first becomes each person's own, so the person asking connects theirs. Nothing changes when the turn acts for
     * nobody, when nobody can connect an app of their own here, or when the team's connected apps can't be read.
     * Security: the names come from a bot, so only an app the catalog lists is ever recorded, under its own slug. */
    async cardRefusal(capability: { threadId: string; generation: string; connectorsFor?: string }, slugs: readonly string[]): Promise<string | null> {
      const person = team && ownAppsPossible() ? capability.connectorsFor ?? actingFor(capability.threadId, capability.generation) : null;
      if (person) {
        const fresh = await unheld(slugs);
        const ruled = tierRefusal(person, slugs) ? null : await addLine(person, [...fresh, ...slugs.filter((slug) => personApps().includes(canonicalToolkitSlug(slug)))]);
        if (ruled) return ruled;
        for (const slug of fresh) claimNew("app", slug);
      }
      return this.connectRefusal(capability, slugs);
    },

    /** A connection card the bot asked for: never a team card for a `person` app, never any card from a member's bridge
     * (they connect on their team's page): the bot gets the plain line instead. */
    connectRefusal(capability: { threadId: string; generation: string; connectorsFor?: string }, slugs: readonly string[]): string | null {
      if (!team) return null;
      const tiered = tierRefusal(tierPerson(capability.threadId, capability.generation, capability.connectorsFor), slugs);
      if (tiered) return tiered;
      const apps = personApps();
      for (const asked of slugs) {
        const slug = canonicalToolkitSlug(asked);
        const app = apps.includes(slug) ? slug : null;
        if (capability.connectorsFor) return app ? lines.connect(appLabel(app), capability.connectorsFor) : lines.teamCard(appLabel(slug), capability.connectorsFor);
        if (app) {
          const person = turnPerson(capability.threadId, capability.generation) ?? actingFor(capability.threadId, capability.generation);
          return person ? lines.connect(appLabel(app), person) : lines.nobody(appLabel(app));
        }
      }
      return null;
    },

    /** A turn's MCP servers: the team's (never a `person` server's team credential), plus, in a turn that acts for a
     * member, the `person` servers they connected, with their own key or sign-in. What isn't mounted, prompt() says. */
    async turnMcp(bot: McpBot, threadId: string, generation: string): Promise<Record<string, McpServerSpec>> {
      const all = deps.botMcp(bot), names = personMcp();
      const out = await withMcpSignIn(without(all, names), deps.mcpOAuth);
      const person = names.length ? turnPerson(threadId, generation) : null;
      if (!person) return out;
      for (const name of names) {
        const spec = all[name];
        if (!spec || !("url" in spec)) continue;
        const own = await personSpec(person, name, spec);
        if (own) out[name] = own;
      }
      return out;
    },

    /** The sign-in a turn uses for a URL server (the conversation's latest turn when none is named): the team's, or a
     * member's own (`person`) for a server each person connects, in a turn that acts for them. Null without one. */
    turnMcpOAuth(threadId: string, generation: string | undefined, name: string, url: string): { oauth: McpOAuthManager; person: string | null } | null {
      const own = personMcp().includes(name), person = own ? turnPerson(threadId, generation) : null;
      if (own && !person) return null;
      const oauth = person ? people.oauth(person) : deps.mcpOAuth;
      return oauth.authState(name, url) === "signed-in" ? { oauth, person } : null;
    },

    /** The bot's servers with no conversation in view (the setup preview, approval keys, chat apps): the team's only. */
    engineMcp(bot: McpBot): Record<string, McpServerSpec> {
      return withoutPendingSignIn(without(deps.botMcp(bot), personMcp()), deps.mcpOAuth);
    },

    /** What the bot is told: in a turn that acts for a member, what is theirs and how to connect what isn't; in one that
     * acts for nobody, why none of these can be used and what the person can do. Empty off a team or with no `person`
     * connection. */
    prompt(threadId: string, generation: string | undefined, mounted: { composioOwn?: unknown; custom?: Record<string, unknown> }): string {
      const asking = actingFor(threadId, generation);
      const apps = personApps().filter((slug) => !asking || people.appsAccess(asking) || !ruleRefusal(asking, slug)), servers = personMcp();
      if (!team || (!apps.length && !servers.length)) return "";
      const names = [...apps.map(appLabel), ...servers];
      const person = turnPerson(threadId, generation);
      const acting = person ? null : actingFor(threadId, generation);
      if (acting) {
        const who = nameOf(acting);
        const these = `${list(names)} ${names.length === 1 ? "is" : "are"} each person's own in ${team.name}`;
        return hasOwn(acting)
          ? ` ${these}, used only in a chat that is theirs alone. Others read this chat, so ${who}'s own aren't here: what they bring back would be read here. If the task needs one, don't try it another way (the browser or another tool). ${handOnHow(who)}`
          : ` ${these}, and ${who} hasn't connected any yet. ${connectIfNeeded} "Connect your <name> here: ${ownPage(acting) ?? "your team's page in MausBot Cloud"}".`;
      }
      if (!person) {
        const where = appsPage();
        return ` ${list(names)} ${names.length === 1 ? "is" : "are"} each person's own in ${team.name}: ${names.length === 1 ? "it works" : "they work"} for the person whose own message started the work, and this work doesn't act for one person (a routine, an outside app or a bot started it, or more than one person wrote in it). `
          + `If the task needs one, don't try it another way (the browser or another tool): reply with one plain line and nothing more about it: "<name> is each person's own, so I can't use it here. Ask me yourself and I'll use yours${where ? `, or an admin can connect <name> for the whole team: ${where}` : ""}."`;
      }
      const who = nameOf(person);
      const whose = `${who}'s`;
      const ownApps = mounted.composioOwn ? apps : [];
      const ownServers = servers.filter((name) => Object.hasOwn(mounted.custom ?? {}, name));
      const missing = [...(mounted.composioOwn ? [] : apps.map(appLabel)), ...servers.filter((name) => !ownServers.includes(name))];
      const where = ownPage(person);
      const only = `They are used only for ${who}'s request: if someone else asks for something from them, say they are ${whose}.`;
      return (ownApps.length ? ` ${list(ownApps.map(appLabel))} ${ownApps.length === 1 ? "is" : "are"} ${whose} own: use ${ownApps.length === 1 ? "it" : "them"} through the ${OWN_APPS_SERVER} tools, which act as their own accounts; ${team.name}'s shared apps stay under composio.` : "")
        + (ownServers.length ? ` The MCP ${ownServers.length === 1 ? "server" : "servers"} ${list(ownServers)} act${ownServers.length === 1 ? "s" : ""} as ${whose} own account.` : "")
        + (ownApps.length || ownServers.length ? ` ${only}` : "")
        + (missing.length ? ` Each person connects these for themselves, and ${who} hasn't connected ${missing.length === 1 ? "it" : "them"} yet, or their sign-in ended: ${list(missing)}. ${connectIfNeeded} "Connect your <name> here: ${where ?? "your team's page in MausBot Cloud"}".` : "");
    },

    /** Whose own account a tool call uses, for its step ("using Ada's Notion"): a `person` app through their own bridge,
     * or a `person` MCP server, in a turn that acts for them. Empty for anything else. */
    toolWhose(threadId: string, generation: string | undefined, tool: string, input?: unknown): { whose?: { person: string; app: string } } {
      const apps = personApps(), servers = personMcp();
      if (!team || !generation || (!apps.length && !servers.length)) return {};
      const named = /^mcp__(.+?)__(.+)$/.exec(tool);
      const server = named?.[1], bare = named?.[2] ?? tool;
      let app: string | null = null, theirs: (person: string) => boolean = () => false;
      if (server !== undefined && servers.includes(server)) {
        const spec = teamServer(server);
        const url = spec && isRemoteMcpServer(spec) ? spec.url : null;
        app = server;
        theirs = (person) => Boolean(url && (people.key(person, server, url) || people.oauth(person).authState(server, url) === "signed-in"));
      } else if (server === undefined || server === OWN_APPS_SERVER) {
        // A meta-tool names the app tools it runs in its input; an app tool names its app first.
        const called = typeof input === "string" ? input : input === undefined ? "" : JSON.stringify(input);
        const slugs = [bare.replace(/\./g, "_"), ...[...called.matchAll(/"tool_slug"\s*:\s*"([A-Za-z0-9_]+)"/g)].map((match) => match[1]!)];
        const slug = slugs.map((candidate) => personAppOf(candidate, apps)).find(Boolean);
        app = slug ? appLabel(slug) : null;
        theirs = (person) => people.appsAccess(person) !== null;
      }
      const person = app ? turnPerson(threadId, generation) : null;
      return app && person && theirs(person) ? { whose: { person: nameOf(person), app } } : {};
    },

    startsPersonal,

    /** An MCP server was added: one that needs a credential from each person is `person` from the start. */
    serverAdded(name: string, server: StoredMcpServer): void {
      if (startsPersonal(name, server)) claimNew("mcp", name);
    },

    /** An MCP server was removed: every person's key and sign-in for it go, and it is new if re-added. */
    forgetServer(name: string): void {
      people.forgetServer(name);
      scopes.forget("mcp", name);
    },

    /** The public MCP sign-in callback: the team's flows first, then each member's own. */
    async mcpCallback(host: string | undefined, search: string): Promise<{ status: number; text: string }> {
      const shared = await deps.mcpOAuth.publicCallback(host, search);
      if (shared.status !== 400) return shared;
      for (const manager of people.liveManagers()) {
        const answer = await manager.publicCallback(host, search);
        if (answer.status !== 400) return answer;
      }
      return shared;
    },

    ownAppsServices,
    /** A person who left the team (host/team-member-left.ts): every connection, key and sign-in of theirs goes. */
    forgetPerson: (person: string) => people.forgetPerson(person),
    /** For the Admin's signed read: what is `person`, and who has connected each (addresses, never a secret).
     * `appsLeftOnService`: members' installations made before the team saved its own key, still on the service. */
    async adminExtras(): Promise<{ scopes: { apps: string[]; mcp: string[] }; people: { apps: Record<string, string[]>; mcp: Record<string, string[]> }; appsLeftOnService?: number } | Record<string, never>> {
      if (!team) return {};
      const apps = personApps(), servers = personMcp();
      const byApp: Record<string, string[]> = Object.fromEntries(apps.map((slug) => [slug, [] as string[]]));
      if (apps.length) {
        for (const { email, services } of await ownAppsServices()) {
          for (const slug of apps) if (services?.[slug]?.connected) byApp[slug]!.push(email);
        }
      }
      const byServer: Record<string, string[]> = {};
      for (const name of servers) {
        const server = teamServer(name);
        const url = server && isRemoteMcpServer(server) ? server.url : null;
        const who = url ? [...people.keyPeople(name, url), ...people.signedInPeople(name, url)] : [];
        byServer[name] = [...new Set(who.map((entry) => entry.email).filter(Boolean))].sort();
      }
      for (const slug of apps) byApp[slug]!.sort();
      const left = people.appsLeftOnService();
      return { scopes: { apps, mcp: servers }, people: { apps: byApp, mcp: byServer }, ...(left ? { appsLeftOnService: left } : {}) };
    },
  };
}

export type TeamConnectionsHost = ReturnType<typeof createTeamConnectionsHost>;
