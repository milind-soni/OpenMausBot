import type { RemoteMcpListing } from "@/components/mcp-draft";
import type { ToolkitCard } from "@/components/ServiceIcon";
import { api } from "@/state/store";
import { ApiError } from "@/state/api";
import { appMeta } from "../../shared/skill-burger/apps";
import { connectorPollEnd } from "./connector-poll";
import type { ConnectorStatus } from "./connector-status";
import { t } from "./i18n";
import { mcpSignInLink, type McpSignInStatus } from "./mcp-sign-in";
import { isTechnicalError } from "./plain-error";

export type ConnectionScope = "team" | "person";

export interface OwnApp {
  slug: string;
  name: string;
  connected: boolean;
  reconnect?: boolean;
  accounts?: Array<{ id: string; alias: string | null; status: string }>;
}

export interface OwnServer {
  name: string;
  host: string | null;
  connected: boolean;
  how: "sign-in" | "key" | null;
  offers: "sign-in" | "key";
  /** This page's sign-in still waits for the person. */
  signingIn?: boolean;
  reconnect?: boolean;
}

/** GET /api/team/my-connections: what is this person's own, and what the team's own connections are called. */
export interface MyConnections {
  team: { id: string; name: string };
  apps: OwnApp[];
  mcp: OwnServer[];
  /** Nobody can connect an app of their own until an admin adds the team's Composio key. */
  ownApps?: "needs-key";
  /** Whether an app can be connected as one's own here. */
  canAddApps?: boolean;
  shared?: { apps: Array<{ slug: string; name: string }>; mcp: string[] };
}

const MY_CONNECTIONS = "/api/team/my-connections";
const own = (kind: "apps" | "mcp", id: string, action = "") => `${MY_CONNECTIONS}/${kind}/${encodeURIComponent(id)}${action}`;
const shared = (name: string, action = "") => `/api/mcp/servers/${encodeURIComponent(name)}${action}`;
const sent = (method: string, body: unknown = {}) => ({ method, body: JSON.stringify(body) });

export const readMyConnections = (background = false) => api<MyConnections>(MY_CONNECTIONS, { background });
/** Also what the team's own connections are called, for someone who may not read them. */
export const readMemberConnections = () => api<MyConnections>(`${MY_CONNECTIONS}?shared=1`);
export const readOwnCatalog = () => api<{ cards: ToolkitCard[] }>(`${MY_CONNECTIONS}?catalog=1`).then(({ cards }) => cards);
export const setScope = (kind: "app" | "mcp", id: string, scope: ConnectionScope) => api("/api/team/connection-scopes", sent("PUT", { kind, id, scope }));
export const disconnectOwnApp = (slug: string) => api(own("apps", slug), { method: "DELETE" });
export const disconnectOwnServer = (name: string) => api(own("mcp", name), { method: "DELETE" });
export const saveOwnKey = (name: string, value: string) => api(own("mcp", name, "/key"), sent("PUT", { value }));
export const disconnectTeamApp = (slug: string) => api(`/api/connectors/${encodeURIComponent(slug)}`, { method: "DELETE" });
export const removeServer = (name: string) => api(shared(name), { method: "DELETE" });
const turnServer = (name: string, enabled: boolean) => api(shared(name), sent("PATCH", { enabled }));

export interface ServerCheck { ok: boolean; tools?: unknown[]; error?: string; auth?: "required"; reason?: string }
export const testServer = (name: string) => api<ServerCheck>(shared(name, "/test"), { method: "POST" });

export function serverLabel(name: string): string {
  const words = name.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** An app's name as the catalog spells it, else as the server does. */
export function appName(app: { slug: string; name?: string }, cards?: readonly ToolkitCard[]): string {
  return cards?.find((card) => card.slug === app.slug)?.label ?? appMeta(app.slug).label ?? app.name ?? app.slug;
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The person's own connections a sentence names, by the name people read, the one the server wrote or its slug. */
export function namedConnections({ apps, mcp }: Pick<MyConnections, "apps" | "mcp">, sentence: string): Array<OwnApp | OwnServer> {
  const said = (...names: string[]) => names.some((name) => name && new RegExp(`(?<![\\p{L}\\p{N}])${escaped(name)}(?![\\p{L}\\p{N}])`, "iu").test(sentence));
  return [...apps.filter((app) => said(app.name, appName(app), app.slug)), ...mcp.filter((server) => said(server.name, serverLabel(server.name)))];
}

let wanted: string | null = null;
/** The row the Apps page shows first when it next opens. */
export const wantRow = (key: string | null): void => { wanted = key; };
export function takeWantedRow(): string | null {
  const key = wanted;
  wanted = null;
  return key;
}

export const needsSignInAgain = (app: OwnApp | OwnServer): boolean =>
  !app.connected && (app.reconnect === true || ("accounts" in app && Boolean(app.accounts?.some((account) => /^(expired|inactive|revoked)$/i.test(account.status)))));

/** What a failure says to a person: null when all it has is the browser's words or a proxy's. */
export function wordsOf(error: unknown): string | null {
  const said = error instanceof Error ? error.message : String(error);
  return said && !isTechnicalError(said) ? said : null;
}

export const failureWords = (error: unknown): string => wordsOf(error) ?? t("teamFiles.error.failed");

/** The server offers no sign-in that can finish here, so only a key connects it. `refused`: the one it was given did not. */
export class NeedsKey extends Error {
  constructor(readonly refused = false) { super(); }
}

export type SignInOutcome = "waiting" | "connected" | { failed: string | null };

/** One sign-in: `begin` answers the page to open, or null when it turned out to be connected; `check` how it stands;
 * `cancel` gives it up. What `begin` still has to do once `stopped` is aborted, it leaves. */
export interface SignInTarget {
  begin(stopped: AbortSignal): Promise<string | null>;
  check(): Promise<SignInOutcome>;
  cancel?(): Promise<unknown>;
}

/** A sign-in that first finds out what to sign in to: null when nothing is left to do. */
export function signInAfter(choose: (stopped: AbortSignal) => Promise<SignInTarget | null>): SignInTarget {
  let chosen: SignInTarget | null = null;
  return {
    async begin(stopped) {
      chosen = await choose(stopped);
      stopped.throwIfAborted();
      return chosen && chosen.begin(stopped);
    },
    check: async () => (chosen ? chosen.check() : "connected"),
    cancel: async () => chosen?.cancel?.(),
  };
}

const appOutcome = (before: ConnectorStatus | undefined, now: ConnectorStatus | undefined): SignInOutcome => {
  const end = connectorPollEnd(before, now, 0);
  return end === "connected" ? "connected" : end ? { failed: null } : "waiting";
};
const statusOf = (app: OwnApp | undefined): ConnectorStatus | undefined =>
  app && { connected: app.connected, accounts: app.accounts?.map(({ id, status }) => ({ id, status })) };

/** A person's own sign-in to an app. `adding`: it is not each person's own here yet, so it becomes that first, by an
 * admin's choice or, where nobody chose, by this member's asking. */
export function ownAppSignIn(slug: string, adding?: "admin" | "member"): SignInTarget {
  let before: ConnectorStatus | undefined;
  const now = () => readMyConnections(true).then(({ apps }) => statusOf(apps.find((app) => app.slug === slug)));
  return {
    async begin(stopped) {
      before = await now();
      stopped.throwIfAborted();
      if (adding === "admin") await setScope("app", slug, "person");
      return (await api<{ url: string }>(own("apps", slug, "/connect"), sent("POST", adding === "member" ? { add: true } : {}))).url;
    },
    check: () => now().then((state) => appOutcome(before, state)),
  };
}

export function teamAppSignIn(slug: string): SignInTarget {
  let before: ConnectorStatus | undefined;
  const now = () => api<{ services: Record<string, ConnectorStatus> }>(`/api/connectors?services=${encodeURIComponent(slug)}`, { background: true }).then(({ services }) => services[slug]);
  return {
    async begin(stopped) {
      await setScope("app", slug, "team");
      before = await now();
      stopped.throwIfAborted();
      return (await api<{ url: string }>(`/api/connectors/${encodeURIComponent(slug)}/authorize`, sent("POST"))).url;
    },
    check: () => now().then((state) => appOutcome(before, state)),
  };
}

const startServerSignIn = async (path: string): Promise<McpSignInStatus> => {
  try {
    const { auth } = await api<{ auth: McpSignInStatus }>(path, { method: "POST" });
    if (auth.pasteBack) throw new NeedsKey();
    return auth;
  } catch (error) {
    if (error instanceof ApiError && error.body?.code === "not-oauth") throw new NeedsKey();
    throw error;
  }
};

export function ownServerSignIn(name: string): SignInTarget {
  return {
    begin: () => startServerSignIn(own("mcp", name, "/sign-in")).then((auth) => auth.authorizationUrl ?? ""),
    check: () => readMyConnections(true).then(({ mcp }) => {
      const server = mcp.find((each) => each.name === name);
      return server?.connected ? "connected" : server?.signingIn ? "waiting" : { failed: null };
    }),
  };
}

/** The one sign-in to an MCP server that all of the team's bots use. */
export function teamServerSignIn(name: string): SignInTarget {
  let flow = "";
  return {
    async begin() {
      const auth = await startServerSignIn(shared(name, "/sign-in"));
      flow = auth.flowId ?? "";
      return auth.authorizationUrl ?? "";
    },
    async check() {
      const { auth } = await api<{ auth: McpSignInStatus }>(shared(name, `/sign-in/${flow}`), { background: true });
      if (auth.phase === "waiting") return "waiting";
      return auth.phase === "succeeded" ? "connected" : { failed: auth.message ?? null };
    },
    cancel: async () => { if (flow) await api(shared(name, `/sign-in/${flow}`), { method: "DELETE" }); },
  };
}

export const signInPage = (url: string): string | null => mcpSignInLink(url);

export type ServerAddress = Pick<RemoteMcpListing, "name" | "url" | "type">;
export interface NewServer extends ServerAddress { headers: Record<string, string>; scope: ConnectionScope }
/** How a server stands once it was asked: `on` for everyone it is for, or what it still needs from a person. */
export type ServerStep = "on" | "sign-in" | "key" | { failed: string };

/** Tests a server as the person and turns it on when it works or only a person's own step is missing: their sign-in may
 * end in a tab this page never hears from. `keyed`: it was given a key, so asking for a sign-in is refusing that key. */
export async function settleServer(name: string, scope: ConnectionScope, stopped: AbortSignal, keyed = false): Promise<ServerStep> {
  const check = await testServer(name);
  stopped.throwIfAborted();
  const step: ServerStep = check.ok ? "on" : check.auth === "required" ? "sign-in" : check.reason === "keys" ? "key" : { failed: check.error ?? "" };
  if (step === "on" || (step === "sign-in" && !keyed) || (typeof step === "string" && scope === "person")) await turnServer(name, true);
  return step;
}

/** Adds an MCP server by its address. One that works without a key or a sign-in is the team's, whoever was to sign in.
 * `added` hears when it is in the team's list, where it stays if this is stopped. */
export async function addServer({ name, url, type, headers, scope }: NewServer, stopped: AbortSignal, added?: () => void): Promise<ServerStep> {
  const keys = Object.entries(headers), blank = Object.fromEntries(keys.map(([header]) => [header, ""]));
  await api("/api/mcp/servers", sent("POST", { name, type, url, headers: scope === "person" ? blank : headers }));
  await setScope("mcp", name, scope);
  added?.();
  if (scope === "person" && keys.length) await saveOwnKey(name, keys[0]![1]);
  const step = await settleServer(name, scope, stopped, keys.length > 0);
  if (step === "on" && scope === "person" && !keys.length) await setScope("mcp", name, "team");
  return step;
}

/** A server that takes a key instead of a sign-in. For each person's own, an empty header asks everyone for theirs. */
export async function saveServerKey({ name, url, type }: ServerAddress, scope: ConnectionScope, value: string): Promise<void> {
  const key = /^\w+\s/.test(value) ? value : `Bearer ${value}`;
  await api(shared(name), sent("PUT", { type, url, headers: { Authorization: scope === "person" ? "" : key }, enabled: true }));
  if (scope === "person") await saveOwnKey(name, value);
}
