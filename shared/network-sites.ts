// Sites inside a team's own network, as an admin lists them for a network connector and as the connector lists what it
// may reach: `host:port`, where host is a name (`snipeit.corp`), a wildcard name (`*.corp.local`), an IPv4 address or an
// IPv4 range (`10.1.2.0/24`). The Cloud sends a bot's connection down the connector only for a site the admin listed; the
// connector connects only what its own list allows, so neither side alone widens what is reached.

export interface NetworkSite { host: string; port: number }

const NAME = /^(?:\*\.)?(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
export const NETWORK_SITES_MAX = 50;

const ipv4 = (value: string): number | null => {
  const parts = IPV4.exec(value);
  if (!parts) return null;
  const octets = parts.slice(1).map(Number);
  return octets.every((octet) => octet <= 255) ? ((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0 : null;
};

/** One site as typed, normalized, or null when it can't be one. */
export function parseNetworkSite(raw: string): NetworkSite | null {
  const match = /^([^:\s]+):(\d{1,5})$/.exec(raw.trim().toLowerCase());
  if (!match) return null;
  const port = Number(match[2]);
  if (port < 1 || port > 65_535) return null;
  const host = match[1]!;
  const range = /^([\d.]+)\/(\d{1,2})$/.exec(host);
  if (range) return ipv4(range[1]!) !== null && Number(range[2]) >= 8 && Number(range[2]) <= 32 ? { host, port } : null;
  if (ipv4(host) !== null) return { host, port };
  return NAME.test(host) && !/^\d+(?:\.\d+)*$/.test(host) ? { host, port } : null;
}

export const formatNetworkSite = (site: NetworkSite): string => `${site.host}:${site.port}`;

/** Whether a connection to `target` is one of `site`: the same port, and the same name, a name under a wildcard, or an
 * address in the range. A name never matches a range: the Cloud does not resolve a name it routes. */
export function siteMatches(site: NetworkSite, target: { host: string; port: number }): boolean {
  if (site.port !== target.port) return false;
  const host = target.host.toLowerCase().replace(/\.$/, "");
  if (site.host.startsWith("*.")) return host.endsWith(site.host.slice(1)) && host.length > site.host.length - 1;
  const range = /^([\d.]+)\/(\d{1,2})$/.exec(site.host);
  if (range) {
    const address = ipv4(host), base = ipv4(range[1]!);
    if (address === null || base === null) return false;
    const bits = Number(range[2]), mask = bits === 0 ? 0 : (0xffff_ffff << (32 - bits)) >>> 0;
    return (address & mask) === (base & mask);
  }
  return host === site.host;
}
