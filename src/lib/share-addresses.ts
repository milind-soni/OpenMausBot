import { isLoopbackHost, isPrivateHost } from "../../electron/server-address.mjs";
import type { PrivateNetwork } from "./devices";

/** Where another device can reach this computer, as GET /api/share/addresses lists it. */
export interface ListedAddress {
  kind: "tailnet" | "lan";
  origin: string;
  open: boolean;
}

export interface ShareAddresses {
  port: number;
  addresses: ListedAddress[];
  lanAllowed: boolean;
  lanOn: boolean;
  lanError: string | null;
}

/** One choice in the address picker. `turnOn`: the private network is ready here but other computers may not open
 * this one there yet; making the link turns that on first. */
export interface ShareOption {
  kind: "tailnet" | "lan";
  origin: string | null;
  /** What the person reads: a computer name or an address, never a scheme. */
  host: string;
  turnOn?: true;
}

const hostOf = (origin: string): string => {
  try {
    const url = new URL(origin);
    return url.port ? `${url.hostname}:${url.port}` : url.hostname;
  } catch {
    return origin;
  }
};

/** The private network first (it works away from home and is encrypted), then each home network address. */
export function shareOptions(listed: ShareAddresses | null, network: PrivateNetwork | null): ShareOption[] {
  const tailnet = listed?.addresses.find((address) => address.kind === "tailnet");
  const options: ShareOption[] = [];
  if (tailnet) options.push({ kind: "tailnet", origin: tailnet.origin, host: hostOf(tailnet.origin) });
  else if (network?.state === "ready" && !network.shared && network.name) options.push({ kind: "tailnet", origin: null, host: network.name.replace(/\.$/, ""), turnOn: true });
  if (listed?.lanAllowed) {
    for (const address of listed.addresses) if (address.kind === "lan") options.push({ kind: "lan", origin: address.origin, host: hostOf(address.origin) });
  }
  return options;
}

export const optionKey = (option: ShareOption): string => `${option.kind}:${option.origin ?? option.host}`;

/** A typed address another device could open: https anywhere, http only on a private network, never "this machine".
 * A bare host gets http on a private network and https elsewhere; a path, query or sign-in part is refused. */
export function customOrigin(input: string): string | null {
  const text = input.trim();
  if (!text || /\s/.test(text)) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : null;
  let url: URL;
  try {
    url = new URL(withScheme ?? `http://${text}`);
    if (!withScheme && !isPrivateHost(url.hostname)) url = new URL(`https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) return null;
  if (isLoopbackHost(url.hostname)) return null;
  if (url.protocol === "http:" && !isPrivateHost(url.hostname)) return null;
  return url.origin;
}

/** Why a typed address can't be used, for the line under the field. */
export function customProblem(input: string): "loopback" | "public-http" | "invalid" | null {
  if (!input.trim() || customOrigin(input)) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input.trim()) ? input.trim() : `http://${input.trim()}`);
    if (isLoopbackHost(url.hostname)) return "loopback";
    if (url.protocol === "http:" && /^[a-z][a-z0-9+.-]*:\/\//i.test(input.trim()) && !isPrivateHost(url.hostname)) return "public-http";
  } catch {
    return "invalid";
  }
  return "invalid";
}
