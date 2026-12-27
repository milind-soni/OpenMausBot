import { isPublicDomainAddress } from "../custom-domain.ts";
import { isIP } from "node:net";
/** A host a bot's own reader must never fetch: this machine, a private network, or a cloud's metadata service. A
 * name that is not an address is resolved by the reader, so it cannot be judged from the literal and stays loadable. */
function forbiddenFetchHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "metadata.google.internal") return true;
  if (isIP(host)) return !isPublicDomainAddress(host);
  // A last label a resolver reads as a number (`2130706433`, `0177.0.0.1`) is not an address literal here, and a
  // non-special scheme such as `postgresql:` keeps it whole. Fold it the way the WHATWG parser folds `http://`, and
  // judge the address that comes out; a public numeric spelling such as `134744072` (8.8.8.8) stays loadable.
  if (!/(?:^|\.)(?:\d+|0x[0-9a-f]+)$/i.test(host)) return false;
  let folded: string;
  try {
    folded = new URL(`http://${host}`).hostname;
  } catch {
    return true;
  }
  return !isIP(folded) || !isPublicDomainAddress(folded);
}

/** Every host a database connection string makes the driver connect to: the authority's own host, a libpq host list
 * (`a,b`), and the `host` and `hostaddr` parameters that replace it. The string reaches `ATTACH` unchanged, so each
 * of these is a destination the reader may reach. */
function databaseHosts(source: string, url: URL): string[] {
  const hosts = new Set<string>();
  if (url.hostname) for (const part of url.hostname.split(",")) if (part.trim()) hosts.add(part.trim());
  for (const name of ["host", "hostaddr"]) for (const value of url.searchParams.getAll(name)) {
    for (const part of value.split(",")) if (part.trim()) hosts.add(part.trim());
  }
  // A keyword string (`host=… port=… dbname=…`) is not a URL at all.
  for (const match of source.matchAll(/(?:^|\s)(?:host|hostaddr)\s*=\s*('[^']*'|[^\s]+)/gi)) {
    const value = match[1]!.replace(/^'|'$/g, "");
    for (const part of value.split(",")) if (part.trim()) hosts.add(part.trim());
  }
  return [...hosts];
}

/** DuckDB uses the host network. Literal checks cannot enforce DNS or redirect policy at connection time. */
export function hasPublicFetchHost(source: string, database: boolean): boolean {
  const keyword = database && !/^[a-z]+:\/\//i.test(source);
  let url: URL;
  try {
    url = new URL(keyword ? "postgresql:///" : source);
  } catch {
    return false;
  }
  const hosts = database ? databaseHosts(source, url) : [url.hostname];
  if (!hosts.length) return false;
  for (const literal of hosts) {
    let host: string;
    try {
      host = decodeURIComponent(literal);
    } catch {
      return false;
    }
    if (!host || /[\s\\/@%,]/.test(host) || (host.includes(":") && !isIP(host.replace(/^\[|\]$/g, "")))) return false;
    if (forbiddenFetchHost(host)) return false;
  }
  return true;
}
