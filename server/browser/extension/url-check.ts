// The pages this place lets a bot open in the person's Chrome, checked before an `open` or `navigate` op is sent: only the
// address that op names. Redirects, clicks on links, a page's own navigation and DNS answers are the extension's to check.
import type { RefusalCode } from "../../../shared/browser-link.ts";

/** Names a person's own network answers: loopback, mDNS, home and intranet suffixes, and single-label names. */
const PRIVATE_SUFFIXES = [".localhost", ".local", ".lan", ".internal", ".intranet", ".home.arpa", ".home", ".corp", ".private", ".ts.net"];

/** An IPv4 address (dotted, as the URL parser writes every IPv4 form) a public site never has. */
function privateIpv4(octets: readonly number[]): boolean {
  const [a = 0, b = 0, c = 0, d = 0] = octets;
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 100 && b === 100 && c === 100 && d === 200)
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0)
    || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}

/** The eight 16-bit groups of an IPv6 address the URL parser wrote (compressed, maybe with an IPv4 tail), or null. */
function ipv6Groups(host: string): number[] | null {
  let text = host;
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (tail) text = `${text.slice(0, tail.index)}${((Number(tail[1]) << 8) | Number(tail[2])).toString(16)}:${((Number(tail[3]) << 8) | Number(tail[4])).toString(16)}`;
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const part = (side: string) => (side ? side.split(":").map((group) => Number.parseInt(group, 16)) : []);
  const head = part(halves[0]!), rest = halves.length === 2 ? part(halves[1]!) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  const groups = [...head, ...Array.from({ length: fill }, () => 0), ...rest];
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : null;
}

/** An IPv6 address a public site never has: unspecified and loopback, IPv4-compatible, IPv4-mapped and IPv4-translated
 * (any IPv4 inside), NAT64 (64:ff9b::/96, 64:ff9b:1::/48), Teredo (2001::/32), 6to4 (2002::/16), unique-local (fc00::/7),
 * link-local (fe80::/10), site-local (fec0::/10) and multicast (ff00::/8). */
function privateIpv6(groups: readonly number[]): boolean {
  const [g0 = 0, g1 = 0, g2 = 0, , g4 = 0, g5 = 0] = groups;
  const zeroTo = (n: number) => groups.slice(0, n).every((group) => group === 0);
  if (zeroTo(5) && (g5 === 0 || g5 === 0xffff)) return true;
  if (zeroTo(4) && g4 === 0xffff && g5 === 0) return true;
  if (g0 === 0x64 && g1 === 0xff9b && (g2 === 1 || groups.slice(2, 6).every((group) => group === 0))) return true;
  if ((g0 === 0x2001 && g1 === 0) || g0 === 0x2002) return true;
  return (g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0 || (g0 & 0xff00) === 0xff00;
}

/** Why `url` may not be opened or navigated to in the person's Chrome, or null when it may. A website only (http or https,
 * or the blank page); and, unless `local` (This computer, whose network is the person's own), never a local or private
 * address or name. A public name that resolves to a private address is the extension's to block. */
export function linkUrlRefusal(url: string, local: boolean): RefusalCode | null {
  if (url === "about:blank") return null;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return "chrome-page"; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "chrome-page";
  if (local) return null;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (host.startsWith("[")) {
    const groups = ipv6Groups(host.slice(1, -1));
    return !groups || privateIpv6(groups) ? "private-network" : null;
  }
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (v4) return privateIpv4(v4.slice(1).map(Number)) ? "private-network" : null;
  if (!host || !host.includes(".") || host === "localhost" || PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))) return "private-network";
  return null;
}
