// The one request automatic licence renewal makes (renewal.ts): POST the licence in force, as text, to the https URL in its
// own `refresh` claim, and read a small JSON answer. Nothing else is sent: no body beyond the licence, no user agent, no
// cookies, no hostname, counts or usage. Only https, only that URL's host, only public addresses (checked when the name is
// resolved, and the connection goes to the address checked), no redirects, a small answer and short timeouts.
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

/** An answer larger than this is not one; the request stops reading there. */
export const RENEWAL_MAX_ANSWER_BYTES = 16 * 1024;
/** The whole request, connection to last byte. */
export const RENEWAL_TIMEOUT_MS = 20_000;

export type RenewalAnswer = { status: "newer"; licence: string } | { status: "current" } | { status: "refused"; reason: string };
/** `answered`: the endpoint gave a well-formed answer. Anything else is `unreachable`, never a refusal. */
export type RenewalReply = { kind: "answered"; answer: RenewalAnswer; serverDate?: number } | { kind: "unreachable"; why: string };

const blocked = new BlockList();
for (const [network, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
  ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) blocked.addSubnet(network, prefix, "ipv4");
// IPv6: unspecified and IPv4-compatible (::a.b.c.d), loopback, unique local, link-local, site-local, multicast, documentation,
// discard, and the prefixes that carry an IPv4 address inside (NAT64, 6to4, Teredo), whose IPv4 half may be private.
for (const [network, prefix] of [["::", 96], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8], ["2001:db8::", 32], ["100::", 64],
  ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["2002::", 16], ["2001::", 32]] as const) blocked.addSubnet(network, prefix, "ipv6");

/** Whether an address is one a renewal may connect to: not private, loopback, link-local, shared, reserved or multicast. */
export function publicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family !== 6) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return publicAddress(mapped[1]!);
  return !blocked.check(address, "ipv6");
}

/** The `refresh` URL a renewal may use, or why not: https, no user or password, no fragment. */
export function renewalUrl(raw: string): URL | string {
  let url: URL;
  try { url = new URL(raw); } catch { return "the refresh address is not a URL"; }
  if (url.protocol !== "https:") return "the refresh address is not https";
  if (url.username || url.password || url.hash) return "the refresh address carries more than an address";
  return url;
}

export interface RenewalFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  /** Tests only: a resolver, a CA to trust, and whether private addresses are allowed (a local test server). */
  resolve?: (hostname: string) => Promise<LookupAddress[]>;
  ca?: string;
  allowPrivate?: boolean;
}

const resolveAll = (hostname: string) => new Promise<LookupAddress[]>((done, fail) => dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => error ? fail(error) : done(addresses)));

/** Connection errors after which the next resolved address is tried (at most RENEWAL_MAX_ADDRESSES in all). */
const CONNECT_FAILURES = new Set(["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EADDRNOTAVAIL", "EAFNOSUPPORT", "EINVAL", "ETIMEDOUT"]);
export const RENEWAL_MAX_ADDRESSES = 3;

/**
 * Posts `licence` to `raw` and reads the answer. Never throws and never leaves a socket without an error listener, whatever
 * the network does: no route, refused, reset, half-open, a TLS failure, a timeout. The name lookup counts against the same
 * deadline. Each resolved address is tried in turn (at most RENEWAL_MAX_ADDRESSES) while the connection itself fails.
 */
export async function postLicence(raw: string, licence: string, options: RenewalFetchOptions = {}): Promise<RenewalReply> {
  try {
    return await post(raw, licence, options);
  } catch (error) {
    return { kind: "unreachable", why: `the request failed (${error instanceof Error ? error.message : String(error)})`.slice(0, 300) };
  }
}

async function post(raw: string, licence: string, options: RenewalFetchOptions): Promise<RenewalReply> {
  const url = renewalUrl(raw);
  if (typeof url === "string") return { kind: "unreachable", why: url };
  const allowed = (address: string) => options.allowPrivate === true || publicAddress(address);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname) && !allowed(hostname)) return { kind: "unreachable", why: "the refresh address is not a public address" };
  const timeoutMs = options.timeoutMs ?? RENEWAL_TIMEOUT_MS;
  const deadlineAt = Date.now() + timeoutMs;
  const late = (): RenewalReply => ({ kind: "unreachable", why: `no answer within ${Math.round(timeoutMs / 1000)} seconds` });
  // The address checked is the address connected to: resolved once here, handed to the connection as its only answer.
  let addresses: LookupAddress[];
  if (isIP(hostname)) addresses = [{ address: hostname, family: isIP(hostname) }];
  else {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outOfTime = new Promise<"late">((done) => { timer = setTimeout(() => done("late"), timeoutMs); timer.unref?.(); });
    let found: LookupAddress[] | "late";
    try { found = await Promise.race([(options.resolve ?? resolveAll)(hostname), outOfTime]); } catch { return { kind: "unreachable", why: `${hostname} could not be resolved` }; }
    finally { clearTimeout(timer); }
    if (found === "late") return late();
    if (!found.length || !found.every((entry) => allowed(entry.address))) return { kind: "unreachable", why: `${hostname} resolves to an address that is not public` };
    addresses = found;
  }
  let reply: RenewalReply & { connectFailed?: boolean } = late();
  const targets = addresses.slice(0, RENEWAL_MAX_ADDRESSES);
  for (const [index, address] of targets.entries()) {
    const left = deadlineAt - Date.now();
    if (left <= 0) return late();
    reply = await attempt(url, hostname, address, licence, left, Math.ceil(left / (targets.length - index)), timeoutMs, options);
    if (!reply.connectFailed) break;
  }
  const { connectFailed: _connectFailed, ...result } = reply;
  return result as RenewalReply;
}

/** One request to one address. Resolves exactly once; every error, the socket's included, is listened for. */
function attempt(url: URL, hostname: string, address: LookupAddress, licence: string, leftMs: number, connectMs: number, timeoutMs: number, options: RenewalFetchOptions): Promise<RenewalReply & { connectFailed?: boolean }> {
  // Answered on a later turn, never inside the connect call: a synchronous answer let a failed connection escape the request.
  const pinned: LookupFunction = (_name, lookupOptions, callback) => {
    process.nextTick(() => {
      if ((lookupOptions as { all?: boolean }).all) (callback as unknown as (error: null, addresses: LookupAddress[]) => void)(null, [address]);
      else callback(null, address.address, address.family);
    });
  };
  const maxBytes = options.maxBytes ?? RENEWAL_MAX_ANSWER_BYTES;
  const body = Buffer.from(licence, "utf8");
  return new Promise((resolve) => {
    let settled = false;
    let req: ReturnType<typeof request> | undefined;
    let connected = false;
    const ignore = () => {};
    const finish = (reply: RenewalReply & { connectFailed?: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(connectDeadline);
      try { req?.destroy(); } catch { /* already gone */ }
      resolve(reply);
    };
    const deadline = setTimeout(() => finish({ kind: "unreachable", why: `no answer within ${Math.round(timeoutMs / 1000)} seconds`, ...(!connected ? { connectFailed: true } : {}) }), leftMs);
    const connectDeadline = setTimeout(() => {
      if (!connected) finish({ kind: "unreachable", why: "connection timed out", connectFailed: true });
    }, connectMs);
    connectDeadline.unref?.();
    deadline.unref?.();
    try {
      req = request({
        protocol: "https:", hostname, port: url.port || 443, path: `${url.pathname}${url.search}`, method: "POST", agent: false, lookup: pinned,
        servername: isIP(hostname) ? undefined : hostname, ...(options.ca ? { ca: options.ca } : {}),
        headers: { "content-type": "text/plain; charset=utf-8", "content-length": String(body.length), accept: "application/json" },
      }, (res) => {
        res.on("error", () => finish({ kind: "unreachable", why: "the answer was cut off" }));
        const status = res.statusCode ?? 0;
        const date = Date.parse(String(res.headers.date ?? ""));
        if (status >= 300 && status < 400) return finish({ kind: "unreachable", why: `the refresh address answered ${status} (a redirect, not followed)` });
        if (status !== 200) return finish({ kind: "unreachable", why: `the refresh address answered ${status}` });
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) return finish({ kind: "unreachable", why: "the refresh address answered with too much" });
          chunks.push(chunk);
        });
        res.on("end", () => {
          const answer = readAnswer(Buffer.concat(chunks).toString("utf8"));
          finish(answer.kind === "answered" && Number.isFinite(date) ? { ...answer, serverDate: date } : answer);
        });
      });
      // Whatever socket the request gets, plain or TLS, has a listener of its own: an error on it can never go uncaught.
      req.on("socket", (socket) => {
        socket.on("error", ignore);
        socket.once("secureConnect", () => {
          connected = true;
          clearTimeout(connectDeadline);
        });
      });
      req.on("error", (error: NodeJS.ErrnoException) => finish({ kind: "unreachable", why: error.code ? `the connection failed (${error.code})` : "the connection failed",
        ...(!connected && error.code && CONNECT_FAILURES.has(error.code) ? { connectFailed: true } : {}) }));
      req.end(body);
    } catch (error) {
      finish({ kind: "unreachable", why: `the connection failed (${error instanceof Error ? error.message : String(error)})`.slice(0, 300) });
    }
  });
}

/** A well-formed answer, or `unreachable`: a refusal counts only when the endpoint says so in so many words. */
export function readAnswer(text: string): RenewalReply {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { kind: "unreachable", why: "the answer is not JSON" }; }
  const field = (name: string): unknown => value && typeof value === "object" && !Array.isArray(value) ? Reflect.get(value, name) : undefined;
  const status = field("status");
  if (status === "current") return { kind: "answered", answer: { status } };
  if (status === "newer" && typeof field("licence") === "string" && (field("licence") as string).length <= RENEWAL_MAX_ANSWER_BYTES) return { kind: "answered", answer: { status, licence: field("licence") as string } };
  if (status === "refused" && typeof field("reason") === "string" && /^[a-z_]{1,40}$/.test(field("reason") as string)) return { kind: "answered", answer: { status, reason: field("reason") as string } };
  return { kind: "unreachable", why: "the answer is not one the server knows" };
}
