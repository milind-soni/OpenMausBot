// Whether a URL MCP server's address takes a connection at all. A TCP connection is opened and closed: no request, header
// or key goes out, and what the server would answer is not asked.
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { connect, isIP, type LookupFunction } from "node:net";

/** One of the patient check's two tries. A lost first packet is sent again after about 1 s (RFC 6298), so each has room for it. */
const PATIENT_TRY_MS = 1_500;
/** What a message may wait for a left-out server: more than the round trip to a far one. */
const BRIEF_TRY_MS = 300;
const TICK_MS = 50;

interface NameLookup { begun: Promise<void>; addresses: Promise<LookupAddress[]> }
const lookups = new Map<string, NameLookup>();
let lastLookup: Promise<unknown> = Promise.resolve();

/** The addresses of `host`, one name at a time. libuv runs two getaddrinfo calls at once for the whole process and can't
 * stop one, so names whose DNS server never answers (about 10 s each with glibc) would hold up every other lookup here, an
 * AI model's among them. Tries of a name still being looked up share its lookup. */
function lookUp(host: string): NameLookup {
  const pending = lookups.get(host);
  if (pending) return pending;
  let begin = () => {};
  const begun = new Promise<void>((resolve) => { begin = resolve; });
  const addresses = lastLookup.then(() => { begin(); return lookup(host, { all: true }); }).finally(() => lookups.delete(host));
  lastLookup = addresses.catch(() => {});
  const started = { begun, addresses };
  lookups.set(host, started);
  return started;
}

const sharedLookup: LookupFunction = (host, options, done) => {
  lookUp(host).addresses.then((addresses) => (options.all ? done(null, addresses) : done(null, addresses[0]!.address, addresses[0]!.family)), (error: NodeJS.ErrnoException) => done(error, ""));
};

const hostOf = (url: string): string => new URL(url).hostname.replace(/^\[|\]$/g, "");

/** Whether a TCP connection to `url` opens within `ms` of time this process could act in. The limit is counted in ticks,
 * each followed by a look at the socket, so a blocked event loop never hides a connection that opened meanwhile. */
export function opens(url: string, ms: number): Promise<boolean> {
  const { port, protocol } = new URL(url);
  return new Promise((resolve) => {
    const socket = connect({ host: hostOf(url), port: Number(port) || (protocol === "https:" ? 443 : 80), lookup: sharedLookup });
    let left = Math.ceil(ms / TICK_MS);
    const settle = (open: boolean) => {
      clearInterval(ticks);
      socket.destroy();
      resolve(open);
    };
    const ticks = setInterval(() => {
      left -= 1;
      if (left <= 0) setImmediate(settle, false);
    }, TICK_MS);
    socket.once("connect", () => settle(true));
    socket.on("error", () => settle(false));
  });
}

/** Opens within two tries, the second no sooner than PATIENT_TRY_MS after the first, so a server that is just starting or
 * a lost packet is not taken for one that is gone. Neither is one whose name waits behind another's lookup: its time
 * starts with its own. */
async function opensPatiently(url: string): Promise<boolean> {
  const host = hostOf(url);
  const tryOnce = async () => {
    if (!isIP(host)) await lookUp(host).begun;
    return opens(url, PATIENT_TRY_MS);
  };
  const spaced = new Promise<void>((resolve) => setTimeout(resolve, PATIENT_TRY_MS));
  if (await tryOnce()) return true;
  await spaced;
  return tryOnce();
}

export const connects = (url: string, patient: boolean): Promise<boolean> => (patient ? opensPatiently(url) : opens(url, BRIEF_TRY_MS));
