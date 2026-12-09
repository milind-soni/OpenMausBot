// The pages this place lets a bot open in the person's Chrome, checked before an op is sent: the extension checks them
// again, and this check doesn't depend on it.
import type { RefusalCode } from "../../../shared/browser-link.ts";
import { isPrivateHost } from "../../../shared/private-host.ts";

/** Why `url` may not be opened or navigated to in the person's Chrome, or null when it may. A website only (http or https,
 * or the blank page); and, unless `local` (This computer, whose network is the person's own), never a local or private
 * address: loopback, the private ranges, link-local, unique-local, an IPv4-mapped IPv6 address or an unspecified one.
 * A public name that resolves to a private address is the extension's to block. */
export function linkUrlRefusal(url: string, local: boolean): RefusalCode | null {
  if (url === "about:blank") return null;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return "chrome-page"; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "chrome-page";
  if (local) return null;
  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!host || host === "0.0.0.0" || host === "::" || host.startsWith("::ffff:") || host.startsWith("0.") || isPrivateHost(host)) return "private-network";
  return null;
}
