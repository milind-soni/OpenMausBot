// A routine script's fetch, made from the server's process. Security invariant: it reaches public addresses only. Every
// name is resolved here, each address checked, and the connection pinned to the checked address, so neither a name
// that resolves to this computer, its network or a cloud's metadata service, nor a redirect to one, nor a DNS rebind
// between check and connect, reaches them. A script that needs this computer or its network runs a command as the bot
// (tools.shell) instead.
import type { LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";

import { isPublicDomainAddress } from "../custom-domain.ts";
import type { ScriptTools } from "../routine-script.ts";

const MAX_REDIRECTS = 5;
export const FETCH_BYTES = 1024 * 1024;

type FetchInput = Parameters<ScriptTools["fetch"]>[0];
type FetchAnswer = Awaited<ReturnType<ScriptTools["fetch"]>>;

export interface PublicFetchOptions {
  /** For tests: how a name resolves. */
  lookup?: (hostname: string) => Promise<LookupAddress[]>;
  /** For tests: which addresses count as public. */
  allowed?: (address: string) => boolean;
  maxBytes?: number;
  /** Why a redirect to this address is refused, or null to follow it. */
  redirectRefusal?: (next: URL) => string | null;
}

const refusal = (host: string) => `fetch reaches public addresses only, and ${host} is on this computer, its network or a cloud's own service. Run a command with tools.shell to reach it as the bot.`;

/** The one address the request connects to: the name's first address, once every address it has is public. */
async function checkedAddress(url: URL, options: PublicFetchOptions): Promise<LookupAddress> {
  const host = url.hostname.replace(/^\[|\]$/gu, "");
  const allowed = options.allowed ?? isPublicDomainAddress;
  const family = isIP(host);
  const addresses = family ? [{ address: host, family }] : await (options.lookup ?? ((name) => dnsLookup(name, { all: true, verbatim: true })))(host);
  if (!addresses.length) throw new Error(`fetch could not find ${host}.`);
  if (addresses.some((one) => !allowed(one.address))) throw new Error(refusal(host));
  return addresses[0]!;
}

function send(url: URL, address: LookupAddress, input: Pick<FetchInput, "method" | "headers" | "body" | "signal">): Promise<IncomingMessage> {
  const pinned: LookupFunction = (_hostname, lookupOptions, callback) => {
    if (lookupOptions.all) callback(null, [address]);
    else callback(null, address.address, address.family);
  };
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const outgoing = request(url, { method: input.method, headers: input.headers, lookup: pinned, agent: false, signal: input.signal }, resolve);
    outgoing.on("error", reject);
    outgoing.end(input.body);
  });
}

async function bodyOf(response: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) {
      response.destroy();
      throw new Error(`The response is over ${Math.round(maxBytes / 1024 / 1024)} MB.`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const headersOf = (response: IncomingMessage): Record<string, string> =>
  Object.fromEntries(Object.entries(response.headers).flatMap(([name, value]) => (value === undefined ? [] : [[name, Array.isArray(value) ? value.join(", ") : value]])));

const withoutHeaders = (headers: Record<string, string>, names: readonly string[]): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => !names.includes(name.toLowerCase())));

/** A fetch that reaches public http and https addresses only, following up to five redirects, each one checked. */
export async function publicFetch(input: FetchInput, options: PublicFetchOptions = {}): Promise<FetchAnswer> {
  let url = new URL(input.url);
  let method = input.method;
  let body = input.body;
  let headers = input.headers;
  for (let hop = 0; ; hop++) {
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("fetch reaches http and https addresses only.");
    const response = await send(url, await checkedAddress(url, options), { method, headers, body, signal: input.signal });
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (status >= 300 && status < 400 && location) {
      response.resume();
      if (hop >= MAX_REDIRECTS) throw new Error(`fetch followed ${MAX_REDIRECTS} redirects and stopped.`);
      const next = new URL(location, url);
      const refused = options.redirectRefusal?.(next);
      if (refused) throw new Error(refused);
      // As a browser does: credentials never follow a redirect to another site.
      if (next.origin !== url.origin) headers = withoutHeaders(headers, ["authorization", "cookie", "proxy-authorization"]);
      if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
        headers = withoutHeaders(headers, ["content-type", "content-length"]);
      }
      url = next;
      continue;
    }
    return { status, headers: headersOf(response), body: await bodyOf(response, options.maxBytes ?? FETCH_BYTES) };
  }
}
