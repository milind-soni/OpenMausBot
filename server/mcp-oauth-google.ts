// One Google sign-in for every Google service that is on. Each service is its own URL MCP server entry (so bots, each
// bot's server selection and every engine treat it like any other), but Google signs a person in once per app: the
// entries share one sign-in, kept under GOOGLE_ACCOUNT_KEY, and a service counts as signed in only when Google granted
// every scope it needs. Only the default profile asks incrementally when a service is added.
import { GOOGLE_ACCOUNT_KEY, GOOGLE_ACCOUNT_URL, GOOGLE_SERVICES, googleReadScopes, type GoogleService } from "../shared/google-mcp.ts";
import { builtInGoogleCacheFile, cloudRelayAccess, createBuiltInGoogleSource, GOOGLE_SIGN_IN_TOKEN_PATH, type BuiltInGoogleApp, type BuiltInGoogleSource, type RelayAccess } from "./google-sign-in-relay.ts";
import type { McpAuthMetadata } from "./mcp-oauth-discovery.ts";
import type { McpOAuthRecord, McpOAuthTokens } from "./mcp-oauth-store.ts";
import type { McpOAuthClientConfig } from "./mcp-registry.ts";

export interface GoogleSignIn {
  services: readonly GoogleService[];
  /** The address the one sign-in is bound to; it also fixes the loopback port Google returns to. */
  accountUrl: string;
  /** MausBot's own Google app, as the sign-in relay describes it (google-sign-in-relay.ts): null while there is none. Its
   * services are the ones Google approved for it, each with the scopes approved; a service left out is offered only with
   * the person's own app. */
  builtIn: BuiltInGoogleSource;
  /** Whether an authorization server is Google's: it hands out a refresh token only when asked in its own words. */
  issuer(issuer: string | undefined): boolean;
}

/** Google's accounts server, whose metadata names it without the trailing slash its resources list. */
export function isGoogleIdentityIssuer(issuer: string | undefined): boolean {
  if (!issuer) return false;
  try {
    const url = new URL(issuer);
    return url.protocol === "https:" && url.hostname === "accounts.google.com";
  } catch {
    return false;
  }
}

let relayAccess: RelayAccess | null | undefined;
function onPersonalCloud(): RelayAccess | null {
  if (relayAccess === undefined) relayAccess = cloudRelayAccess();
  return relayAccess;
}

export const GOOGLE_SIGN_IN: GoogleSignIn = {
  services: GOOGLE_SERVICES,
  accountUrl: GOOGLE_ACCOUNT_URL,
  // Only a personal MausBot Cloud has it: everywhere else this never asks the relay, and the person's own app is the way in.
  builtIn: createBuiltInGoogleSource({ access: onPersonalCloud, file: builtInGoogleCacheFile(), known: GOOGLE_SERVICES.map((service) => service.id) }),
  issuer: isGoogleIdentityIssuer,
};

/** Whether this sign-in is MausBot's own app's, made here through the relay: the one Google sign-in, refreshing at exactly
 * this Cloud's own Admin's token route. Only the relay's config puts that address on a record (relayMetadata), so an MCP
 * server's own discovery can never make a sign-in of its own look like one. */
export function isRelayRecord(google: GoogleSignIn, key: string, record: { tokenEndpoint?: string }): boolean {
  return key === GOOGLE_ACCOUNT_KEY && isRelayEndpoint(google, record.tokenEndpoint);
}

/** This Cloud's own Admin's token route, exactly; never on the desktop or a self-hosted server. */
export function isRelayEndpoint(google: GoogleSignIn, endpoint: string | undefined): boolean {
  const admin = google.builtIn.admin();
  if (!admin || !endpoint) return false;
  try { return new URL(endpoint).toString() === new URL(`${admin}${GOOGLE_SIGN_IN_TOKEN_PATH}`).toString(); } catch { return false; }
}

/** The relay's config, standing in for discovery: Google's own issuer, the relay's start and token routes, Google's revoke. */
export function relayMetadata(app: BuiltInGoogleApp, resource: string): McpAuthMetadata {
  return { issuer: app.issuer, authorizationEndpoint: app.start, tokenEndpoint: app.tokenEndpoint, revocationEndpoint: app.revocationEndpoint, resource, source: "protected-resource" };
}

type Clients = (name: string, url: string) => McpOAuthClientConfig | undefined;

/** The Google service an entry is: its kept name at exactly that service's address. Any other entry under such a name
 * (one made before the name was kept) is a server of its own and never sees the Google sign-in. */
export function googleServiceOf(google: GoogleSignIn, name: string, url: string): GoogleService | undefined {
  return google.services.find((service) => service.name === name && service.url === url);
}

export const isGoogleName = (google: GoogleSignIn, name: string): boolean => google.services.some((service) => service.name === name);

/** The services that are on. The card writes a service's scopes on its entry while it is on and takes them off when it
 * is turned off, so the entry keeps the person's own Google app either way. */
export function chosenGoogleServices(google: GoogleSignIn, clients: Clients): GoogleService[] {
  return google.services.filter((service) => (clients(service.name, service.url)?.scopes?.length ?? 0) > 0);
}

/** Which Google app signs in: the person's own, kept on the service entries like any MCP server's app, else MausBot's own
 * through the relay, which holds its secret: the app never has one. */
export function googleClient(google: GoogleSignIn, clients: Clients): { clientId: string; clientSecret?: string; relay?: BuiltInGoogleApp } | null {
  for (const service of google.services) {
    const configured = clients(service.name, service.url);
    if (configured?.clientId) return { clientId: configured.clientId, ...(configured.clientSecret ? { clientSecret: configured.clientSecret } : {}) };
  }
  const app = google.builtIn.current();
  return app ? { clientId: app.clientId, relay: app } : null;
}

const scopeSet = (scope: string | undefined): Set<string> => new Set((scope ?? "").split(/\s+/).filter(Boolean));

/** Whether a sign-in made with this client is the built-in app's: it asks only for what Google approved for that app. */
export const isBuiltInApp = (google: GoogleSignIn, clientId: string | undefined): boolean => clientId !== undefined && clientId === google.builtIn.current()?.clientId;

/** What a service asks for with this client: its full list with the person's own app, the approved part with the built-in
 * one, and null when the built-in app does not offer it at all. */
export function googleScopesFor(google: GoogleSignIn, service: GoogleService, clientId: string | undefined): readonly string[] | null {
  return isBuiltInApp(google, clientId) ? google.builtIn.current()?.services[service.id] ?? null : service.scopes;
}

/** Whether Google granted every scope this service asks for with the client that signed in. A person may untick some on
 * the consent screen; a service the built-in app does not offer is never signed in with it. A built-in sign-in counts as the
 * built-in app's even after the relay's client id changed (it still refreshes there); while the relay can't say what the
 * app offers (a Cloud before its first answer, or one the relay stopped serving), it counts with what it was granted. */
export function googleServiceGranted(google: GoogleSignIn, service: GoogleService, record: { clientId?: string; tokenEndpoint?: string; googleReadOnly?: true; tokens?: { scope?: string } }): boolean {
  const held = scopeSet(record.tokens?.scope);
  if (record.googleReadOnly) {
    const needed = googleReadScopes(service);
    return needed.length > 0 && needed.every((scope) => held.has(scope)) && googleReadGrant(record.tokens?.scope);
  }
  const app = google.builtIn.current();
  const needed = !isRelayRecord(google, GOOGLE_ACCOUNT_KEY, record) ? googleScopesFor(google, service, record.clientId)
    : app ? app.services[service.id] ?? null : service.scopes.filter((scope) => held.has(scope));
  return needed !== null && needed.length > 0 && needed.every((scope) => held.has(scope));
}

const IDENTITY = ["openid", "email"];
const GOOGLE_IDENTITY = new Set([...IDENTITY, "https://www.googleapis.com/auth/userinfo.email"]);
const READS = new Set(GOOGLE_SERVICES.flatMap(googleReadScopes));

/** Whether Google named a non-identity scope outside the catalog or the supplied comparison set. */
export function googleReadScopeViolation(answer: unknown, requested?: readonly string[]): boolean {
  if (typeof answer !== "string") return false;
  return [...scopeSet(answer)].some((scope) => !GOOGLE_IDENTITY.has(scope)
    && (!READS.has(scope) || (requested !== undefined && !requested.includes(scope))));
}

/** Google returns userinfo.email for email. Require an explicit answer, with no scope beyond the requested reads. */
export function googleReadGrant(answer: unknown, requested?: readonly string[]): boolean {
  if (typeof answer !== "string") return false;
  const reads = [...scopeSet(answer)].filter((scope) => !GOOGLE_IDENTITY.has(scope));
  return reads.length > 0 && !googleReadScopeViolation(answer, requested);
}

export interface GoogleRequest {
  /** Discovery runs against a real service: the account address is not an MCP server. */
  discoveryUrl: string;
  client: McpOAuthClientConfig & { clientId: string };
  /** Added to the authorization request. */
  authorize: Array<[string, string]>;
  /** MausBot's own app: the relay builds the authorize address from these services, and adds Google's own words. */
  relay?: { app: BuiltInGoogleApp; services: string[]; consent: boolean; loginHint?: string };
}

/** What a sign-in asks Google for. Without a refresh token for this app, everything that is on, with consent asked again
 * (Google hands out a refresh token only then); with one, only the scopes not granted yet, and the earlier ones kept. */
export function googleRequest(
  google: GoogleSignIn, clients: Clients, held: { clientId?: string; refresh?: string; scope?: string; account?: string; googleReadOnly?: true } | undefined,
): GoogleRequest | { error: "nothing-on" | "no-app" } {
  const app = googleClient(google, clients);
  // A service the built-in app does not offer is left out of its sign-in: the card says it needs the person's own app.
  const chosen = chosenGoogleServices(google, clients).filter((service) => !app || googleScopesFor(google, service, app.clientId));
  if (!chosen.length) return { error: "nothing-on" };
  if (!app) return { error: "no-app" };
  if (held?.googleReadOnly) {
    if (app.relay || isBuiltInApp(google, app.clientId)) return { error: "no-app" };
    // Incremental grants could bring back write access from an earlier consent.
    const scopes = [...new Set(chosen.flatMap(googleReadScopes)), ...IDENTITY];
    return { discoveryUrl: chosen[0]!.url, client: { ...app, scopes },
      authorize: [...googleIssuerAuthorize, ...(held.account ? [["login_hint", held.account] as [string, string]] : [])] };
  }
  const wanted = [...new Set(chosen.flatMap((service) => googleScopesFor(google, service, app.clientId)!))];
  const continuing = Boolean(held?.refresh) && held?.clientId === app.clientId;
  const granted = continuing ? scopeSet(held?.scope) : new Set<string>();
  const missing = wanted.filter((scope) => !granted.has(scope));
  const adding = chosen.filter((service) => googleScopesFor(google, service, app.clientId)!.some((scope) => !granted.has(scope)));
  return {
    ...(app.relay ? { relay: { app: app.relay, services: (adding.length ? adding : chosen).map((service) => service.id),
      consent: !continuing, ...(continuing && held?.account ? { loginHint: held.account } : {}) } } : {}),
    discoveryUrl: chosen[0]!.url,
    // openid and email name the account, so a sign-in that comes back for another one is never joined to this one.
    client: { clientId: app.clientId, ...(app.clientSecret ? { clientSecret: app.clientSecret } : {}), scopes: [...(missing.length ? missing : wanted), ...IDENTITY] },
    authorize: [
      ["access_type", "offline"],
      ["include_granted_scopes", "true"],
      ...(continuing ? [] : [["prompt", "consent"] as [string, string]]),
      ...(continuing && held?.account ? [["login_hint", held.account] as [string, string]] : []),
    ],
  };
}

/** A sign-in to some other server whose authorization server is Google's: each one replaces the last, so consent is
 * asked every time, or Google would leave out the refresh token. */
export const googleIssuerAuthorize: Array<[string, string]> = [["access_type", "offline"], ["prompt", "consent"]];

/** What Google granted after a sign-in. The list it answers with is the whole grant: with include_granted_scopes it names
 * the earlier scopes too, and leaves out any the person took back at Google since. Only an answer that names none keeps
 * the earlier ones and adds those asked for (RFC 6749 section 5.1: then they were granted as asked). */
export function googleGranted(answered: unknown, previous: string | undefined, requested: readonly string[]): string {
  if (typeof answered === "string") return [...scopeSet(answered)].join(" ");
  return [...new Set([...scopeSet(previous), ...requested])].join(" ");
}

/** The Google account an answer's ID token names. Its signature is not checked: the token came straight from Google's
 * token endpoint over TLS, in answer to this sign-in's own code (OpenID Connect Core 3.1.3.7), and the email only labels
 * the sign-in and tells which account came back; it never decides what a token may reach. */
export function idTokenEmail(idToken: unknown): string | undefined {
  if (typeof idToken !== "string") return undefined;
  try {
    const claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as { email?: unknown };
    return typeof claims.email === "string" && claims.email.length <= 320 ? claims.email : undefined;
  } catch {
    return undefined;
  }
}

/** What a Google sign-in's answer keeps from the one this app held: its tokens, when the same account came back (Google
 * may send no new refresh token when adding services), and whose account it is. Another account replaces it whole. */
export function googleAnswer(body: Record<string, unknown>, held: McpOAuthRecord | undefined, clientId: string): { kept?: McpOAuthTokens; account?: string } {
  const account = idTokenEmail(body.id_token);
  const same = held?.clientId === clientId && (!held.account || !account || held.account === account);
  return {
    ...(same && held.tokens ? { kept: held.tokens } : {}),
    ...(account ?? (same ? held.account : undefined) ? { account: account ?? held!.account! } : {}),
  };
}

/** The one sign-in carries no RFC 8707 resource: it serves up to nine Google servers, Google's metadata names no support
 * for resource indicators, and one named resource could narrow the token to that one server. */
export const googleSendsResource = (key: string): boolean => key !== GOOGLE_ACCOUNT_KEY;

export { GOOGLE_ACCOUNT_KEY };
