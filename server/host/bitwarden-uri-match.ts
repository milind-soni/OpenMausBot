// Bitwarden's URI match detection (https://bitwarden.com/help/uri-match-detection/). `match` is the number `bw`
// stores on a login URI: 0 base domain, 1 host, 2 starts with, 3 exact, 4 regular expression, 5 never. Null uses the
// account default. `bw list items` and `bw status` do not include that setting, and Bitwarden's own default is base domain.
import { getDomain } from "tldts";

import { loginSite, plainHost } from "../../shared/logins.ts";

export const BITWARDEN_URI_MATCH = {
  baseDomain: 0,
  host: 1,
  startsWith: 2,
  exact: 3,
  regularExpression: 4,
  never: 5,
} as const;

/** Bitwarden's default when an account has not chosen another. */
export const BITWARDEN_DEFAULT_URI_MATCH = BITWARDEN_URI_MATCH.baseDomain;

export interface BitwardenUriRule {
  uri: string;
  /** Null when the URI uses the account's default detection. */
  match: number | null;
}

export interface BitwardenUriPlace {
  site: string;
  hosts: string[];
  exactHost: boolean;
}

/** How an item with a password is listed: a login, a secret (no website, as before), or neither. */
export type BitwardenLoginDisposition = "login" | "unplaced" | "skip";

function modeOf(match: number | null, defaultMatch: number): number {
  return match ?? defaultMatch;
}

const SAVED_URI_LIMIT = 2048;

function isHttp(url: URL): boolean {
  return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.hostname) && !url.username && !url.password;
}

/** A host:port with no scheme, such as `example.com:8443` or `localhost:3000`. `tel:123` is not. */
function bareHostPort(scheme: string, rest: string): boolean {
  if (!/^\d+(?:[/?#]|$)/.test(rest)) return false;
  const host = scheme.toLowerCase();
  return host === "localhost" || host.includes(".");
}

/** An http(s) URL. A URI with no scheme is http, as Bitwarden assumes. Null for another scheme, userinfo, or junk.
 */
function httpUrl(raw: string): URL | null {
  const text = raw.trim();
  if (!text) return null;
  try {
    if (text.includes("://")) {
      const url = new URL(text);
      return isHttp(url) ? url : null;
    }
    const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/s.exec(text);
    if (scheme) {
      const name = scheme[1]!.toLowerCase();
      const rest = scheme[2]!;
      if (name === "http" || name === "https") {
        const url = new URL(text);
        return isHttp(url) ? url : null;
      }
      if (!bareHostPort(name, rest)) return null;
    }
    const url = new URL(`http://${text}`);
    return isHttp(url) ? url : null;
  } catch {
    return null;
  }
}

/** The registrable domain, or null when the host has none (localhost, an IP, a bare suffix). */
function registrableDomain(raw: string): string | null {
  const url = httpUrl(raw);
  if (!url) return null;
  const domain = getDomain(plainHost(url.hostname), { allowPrivateDomains: true });
  return domain || null;
}

/** Hostname plus a non-default port. The DNS root dot is stripped from the hostname, not from `host:port`. */
function hostPort(raw: string): string | null {
  const url = httpUrl(raw);
  if (!url) return null;
  const hostname = plainHost(url.hostname);
  if (!hostname) return null;
  return url.port ? `${hostname}:${url.port}` : hostname;
}

/** Stored match that is present but not an integer. It matches nothing and does not use the account default. */
const INVALID_MATCH = -1;

function storedMatch(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isInteger(value)) return value;
  return INVALID_MATCH;
}

export function bitwardenUriRules(uris: ReadonlyArray<{ uri?: string | null; match?: unknown }> | null | undefined): BitwardenUriRule[] {
  const rules: BitwardenUriRule[] = [];
  for (const uri of uris ?? []) {
    if (typeof uri?.uri !== "string") continue;
    const raw = uri.uri;
    if (!raw.trim() || raw.length > SAVED_URI_LIMIT) continue;
    // Keep the saved text. Exact, starts-with, and regular-expression rules can depend on spaces.
    rules.push({ uri: raw, match: storedMatch(uri.match) });
  }
  return rules;
}

/** Whether one saved URI matches the page address. An invalid regular expression does not match. */
export function bitwardenUriMatches(rule: BitwardenUriRule, pageUrl: string, defaultMatch: number = BITWARDEN_DEFAULT_URI_MATCH): boolean {
  if (!rule.uri || !pageUrl) return false;
  switch (modeOf(rule.match, defaultMatch)) {
    case BITWARDEN_URI_MATCH.baseDomain: {
      const saved = registrableDomain(rule.uri);
      return saved !== null && saved === registrableDomain(pageUrl);
    }
    case BITWARDEN_URI_MATCH.host: {
      const saved = hostPort(rule.uri);
      return saved !== null && saved === hostPort(pageUrl);
    }
    case BITWARDEN_URI_MATCH.startsWith:
      return pageUrl.startsWith(rule.uri);
    case BITWARDEN_URI_MATCH.exact:
      return pageUrl === rule.uri;
    case BITWARDEN_URI_MATCH.regularExpression:
      try {
        return new RegExp(rule.uri, "i").test(pageUrl);
      } catch {
        return false;
      }
    case BITWARDEN_URI_MATCH.never:
      return false;
    default:
      return false;
  }
}

/** Whether any saved URI matches. Never and an invalid pattern do not, and they do not hide another URI that does. */
export function bitwardenItemMatches(rules: readonly BitwardenUriRule[], pageUrl: string, defaultMatch: number = BITWARDEN_DEFAULT_URI_MATCH): boolean {
  return rules.some((rule) => bitwardenUriMatches(rule, pageUrl, defaultMatch));
}

/** A place whose host check agrees with a matching URI: the whole site for base domain, this host otherwise. */
export function bitwardenPlaceForPage(rules: readonly BitwardenUriRule[], pageUrl: string, defaultMatch: number = BITWARDEN_DEFAULT_URI_MATCH): BitwardenUriPlace | null {
  if (!bitwardenItemMatches(rules, pageUrl, defaultMatch)) return null;
  const url = httpUrl(pageUrl);
  if (!url) return null;
  const pageHost = plainHost(url.hostname);
  if (!pageHost) return null;
  const base = rules.some((rule) => modeOf(rule.match, defaultMatch) === BITWARDEN_URI_MATCH.baseDomain && bitwardenUriMatches(rule, pageUrl, defaultMatch));
  return { site: loginSite(pageHost), hosts: [pageHost], exactHost: !base };
}

function qualifies(rule: BitwardenUriRule, defaultMatch: number): boolean {
  const mode = modeOf(rule.match, defaultMatch);
  if (mode === BITWARDEN_URI_MATCH.never) return false;
  if (mode === BITWARDEN_URI_MATCH.regularExpression) {
    try {
      new RegExp(rule.uri, "i");
      return true;
    } catch {
      return false;
    }
  }
  if (mode !== BITWARDEN_URI_MATCH.baseDomain && mode !== BITWARDEN_URI_MATCH.host && mode !== BITWARDEN_URI_MATCH.startsWith && mode !== BITWARDEN_URI_MATCH.exact) return false;
  return httpUrl(rule.uri) !== null;
}

/** A regular expression, or a website we refuse to match, is not "no web address". */
function isNonWeb(rule: BitwardenUriRule, defaultMatch: number): boolean {
  if (modeOf(rule.match, defaultMatch) === BITWARDEN_URI_MATCH.regularExpression) return false;
  return httpUrl(rule.uri) === null;
}

export function bitwardenLoginDisposition(rules: readonly BitwardenUriRule[], defaultMatch: number = BITWARDEN_DEFAULT_URI_MATCH): BitwardenLoginDisposition {
  if (rules.some((rule) => qualifies(rule, defaultMatch))) return "login";
  if (rules.every((rule) => isNonWeb(rule, defaultMatch))) return "unplaced";
  return "skip";
}

/** One row per site for URIs that name a website. A regular expression, Never, and an unparseable URI add none. */
export function bitwardenLoginPlaces(rules: readonly BitwardenUriRule[], defaultMatch: number = BITWARDEN_DEFAULT_URI_MATCH): BitwardenUriPlace[] {
  const groups = new Map<string, { hosts: string[]; exactHost: boolean }>();
  for (const rule of rules) {
    const mode = modeOf(rule.match, defaultMatch);
    if (mode !== BITWARDEN_URI_MATCH.baseDomain && mode !== BITWARDEN_URI_MATCH.host && mode !== BITWARDEN_URI_MATCH.startsWith && mode !== BITWARDEN_URI_MATCH.exact) continue;
    const url = httpUrl(rule.uri);
    if (!url) continue;
    const host = plainHost(url.hostname);
    if (!host) continue;
    const site = loginSite(host);
    const group = groups.get(site) ?? { hosts: [], exactHost: true };
    if (!group.hosts.includes(host)) group.hosts.push(host);
    if (mode === BITWARDEN_URI_MATCH.baseDomain) group.exactHost = false;
    groups.set(site, group);
  }
  return [...groups.entries()].map(([site, group]) => ({ site, hosts: group.hosts, exactHost: group.exactHost }));
}
