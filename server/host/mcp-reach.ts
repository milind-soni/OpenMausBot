// Whether a URL MCP server's address takes a connection at all. A TCP connection is opened and closed: no request, header
// or key goes out, and what the server would answer is not asked.
import { lookup as systemLookup } from "node:dns";
import { connect, type LookupFunction } from "node:net";

import { lookUpName, NameLookupUnavailable } from "./name-lookup.ts";

/** One of the patient check's two tries. A lost first packet is sent again after about 1 s (RFC 6298), so each has room for it. */
const PATIENT_TRY_MS = 1_500;
/** What a message may wait for a left-out server: more than the round trip to a far one. */
const BRIEF_TRY_MS = 300;
const TICK_MS = 50;

const lookup: LookupFunction = (host, options, done) => {
  if (host === "localhost") return systemLookup(host, options, done);
  lookUpName(host).then((addresses) => (options.all ? done(null, addresses) : done(null, addresses[0]!.address, addresses[0]!.family)), (error: Error) => done(error, ""));
};

/** Whether a TCP connection to `url` opens within `ms` of time this process could act in. The limit is counted in ticks,
 * each followed by a look at the socket, so a blocked event loop never hides a connection that opened meanwhile. Fails when the
 * name could not be looked up at all. */
export function opens(url: string, ms: number): Promise<boolean> {
  const { hostname, port, protocol } = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = connect({ host: hostname.replace(/^\[|\]$/g, ""), port: Number(port) || (protocol === "https:" ? 443 : 80), lookup });
    let left = Math.ceil(ms / TICK_MS);
    const settle = (open: boolean) => {
      clearInterval(ticks);
      socket.destroy();
      resolve(open);
    };
    const giveUp = (error: Error) => {
      clearInterval(ticks);
      reject(error);
    };
    const ticks = setInterval(() => {
      left -= 1;
      if (left <= 0) setImmediate(settle, false);
    }, TICK_MS);
    socket.once("connect", () => settle(true));
    socket.on("error", (error) => (error instanceof NameLookupUnavailable ? giveUp(error) : settle(false)));
  });
}

/** Opens within two tries, the second no sooner than PATIENT_TRY_MS after the first, so a server that is just starting or
 * a lost packet is not taken for one that is gone. */
async function opensPatiently(url: string): Promise<boolean> {
  const spaced = new Promise<void>((resolve) => setTimeout(resolve, PATIENT_TRY_MS));
  if (await opens(url, PATIENT_TRY_MS)) return true;
  await spaced;
  return opens(url, PATIENT_TRY_MS);
}

export const connects = (url: string, patient: boolean): Promise<boolean> => (patient ? opensPatiently(url) : opens(url, BRIEF_TRY_MS));
