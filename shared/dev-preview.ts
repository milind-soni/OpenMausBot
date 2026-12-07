/** A dev server's own loopback address, as the machine that runs it names it. */
export interface DevPreviewLink {
  /** The address as written, except that `0.0.0.0` and `[::]` read as `localhost`. */
  url: string;
  port: number;
}

/** Why the bot's browser on the thread's machine cannot show a dev server there. `browser-off`: the bot's browser is
 * off. `sandbox`: the bot's commands run in a sandbox with its own network. `cloud`: a MausBot Cloud home, where the
 * bot's browser and its commands run apart. `omb-port`: the port is one of OpenMausBot's own. `refused`: the browser's
 * network rules on this server refuse the port. */
export type DevPreviewUnavailable = "browser-off" | "sandbox" | "cloud" | "omb-port" | "refused";

/** GET /api/bots/:botId/browser/preview?threadId=…&url=…[&open=1] `machine`: the name of the computer the address belongs
 * to. `open=1`, sent as the person presses Open preview, lets the bots' browsers on their own server reach that port of
 * their lent computer. */
export type DevPreviewCheck =
  | { state: "running" | "stopped"; url: string; machine: string }
  | { state: "unavailable"; url: string; machine: string; reason: DevPreviewUnavailable };

/** Characters of one text searched for addresses. */
export const DEV_PREVIEW_SCAN_CHARS = 32_768;
/** Addresses taken from one text. */
export const DEV_PREVIEW_MAX_LINKS = 4;

const WILDCARD = new Set(["0.0.0.0", "[::]"]);
const IPV4_LOOPBACK = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const CANDIDATE = /https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\])(?![\w-]|\.[\w-])(?::\d{1,5})?(?![:\d])(?:[/?#][^\s<>"'`)\]]*)?/gi;
const ESCAPE = String.fromCharCode(27);
const STYLE_AFTER_ESCAPE = /^\[[0-9;]*[A-Za-z]/;
const TRAILING = /[.,;:!?*_]+$/;

function withoutTerminalStyle(text: string): string {
  if (!text.includes(ESCAPE)) return text;
  return text.split(ESCAPE).map((part, index) => (index === 0 ? part : part.replace(STYLE_AFTER_ESCAPE, ""))).join("");
}

function loopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || IPV4_LOOPBACK.test(hostname) || WILDCARD.has(hostname);
}

/** A web address on this machine's loopback, or null. */
export function devPreviewLink(raw: string): DevPreviewLink | null {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return null; }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return null;
  const hostname = url.hostname.toLowerCase();
  if (!loopbackHost(hostname)) return null;
  if (WILDCARD.has(hostname)) url.hostname = "localhost";
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  return port > 0 ? { url: url.href, port } : null;
}

/** The dev-server addresses a text names, one per port, in the order they appear. Terminal colour codes, which split a
 * dev server's printed address, are dropped first. */
export function devPreviewLinks(text: string): DevPreviewLink[] {
  const plain = withoutTerminalStyle(text.slice(0, DEV_PREVIEW_SCAN_CHARS));
  const links: DevPreviewLink[] = [];
  for (const match of plain.matchAll(CANDIDATE)) {
    const link = devPreviewLink(match[0].replace(TRAILING, ""));
    if (!link || links.some((known) => known.port === link.port)) continue;
    links.push(link);
    if (links.length === DEV_PREVIEW_MAX_LINKS) break;
  }
  return links;
}
