// What a link keeps on disk (server/bot-link/link.ts): its record, `bot-link.json`, and the links that ended while their
// Cloud could not be told, `bot-link-ended.json`.
import { z } from "zod";

import { linkedBotSchema, placeKind, placeSchema } from "./protocol.ts";

export const workSchema = z.object({
  /** The place it came from: its result goes there and nowhere else. */
  peer: z.string(),
  root: z.string(), from: z.string(), person: z.string().optional(), at: z.number(),
  /** The assignment here that does the work; its words are read from the runtime's own row. */
  child: z.string().optional(),
  done: z.object({ ok: z.boolean(), outcome: z.string().optional(), /** Kept only when no assignment here ran. */ text: z.string().optional() }).optional(),
  /** When the requester said it has the result. */
  ackedAt: z.number().optional(),
});
export const peerSchema = z.object({
  place: placeSchema, bots: z.array(linkedBotSchema),
  /** On the Cloud: the one session that may use this computer's link. */
  sessionId: z.string().optional(),
  seenAt: z.number(),
  /** What that place is, as this place recorded it when the link was made. Absent: a Cloud where this place asks, a
   * computer where it answers. */
  kind: placeKind.optional(),
  /** What that place's version read the last time it was heard, so frames wait for it at that level after a restart. */
  level: z.number().int().positive().optional(),
});
const role = z.enum(["dialer", "acceptor"]);
/** What a link of its own keeps beside its place: which side this place is, and where and as whom it asks. */
const ownLink = z.object({
  role,
  origin: z.string().optional(), token: z.string().optional(), account: z.string().optional(),
  /** That place is on a plan that sleeps. */
  sleeps: z.boolean().optional(),
  /** Its address is this computer's end of an SSH tunnel. */
  via: z.literal("tunnel").optional(),
  /** On a server: its owner's app had it link My Cloud itself (server/routes/bot-link.ts DIAL_PATH). */
  dialed: z.literal(true).optional(),
});
/** `environmentId`: the identity that place had when it was linked; it is never linked as another. */
const linkSchema = peerSchema.extend(ownLink.shape).extend({ kind: placeKind, environmentId: z.string() });
export const stateSchema = z.object({
  v: z.literal(2),
  /** The first link's side, which the fields beside it describe. `dialer`: this place asks (a computer, its Cloud).
   * `acceptor`: it answers (a Cloud or a server, the computers in `peers`). */
  role,
  self: placeSchema,
  /** dialer: the Cloud's address, this link's sign-in there, and the account it was made for. */
  origin: z.string().optional(), token: z.string().optional(), account: z.string().optional(),
  /** dialer: the Cloud is on a plan that sleeps, so it is asked only when it is known awake or there is work for it. */
  sleeps: z.boolean().optional(),
  /** dialer, on a server: its owner's app had it link that Cloud itself. */
  dialed: z.literal(true).optional(),
  peers: z.record(z.string(), peerSchema),
  /** Another place's thread names, each with the thread here its work runs in. */
  threads: z.record(z.string(), z.object({ threadId: z.string(), at: z.number() })),
  /** Hand-offs taken from another place, by assignment id. */
  work: z.record(z.string(), workSchema),
  /** Every other link, by its place's key, each with its own side. A version that does not know them drops them as it
   * reads and keeps the first link. */
  links: z.record(z.string(), linkSchema).optional(),
});
type Stored = z.infer<typeof stateSchema>;
export type Role = z.infer<typeof role>;
export type OwnLink = z.infer<typeof ownLink>;
/** A linked place. `link`: it is a link of its own; without it, it belongs to the first link. */
export type Peer = z.infer<typeof peerSchema> & { link?: OwnLink };
/** The record as the link works with it: every linked place in `peers`, whichever link it belongs to. */
export type LinkState = Omit<Stored, "peers" | "links"> & { peers: Record<string, Peer> };

/** The record as it is read: places of links of their own join the others. One whose identity is not the one it was
 * linked as, or whose key another place has, is left out.
 *
 * `own`: this place's identity, when known. A record another place wrote (`self` is not this place: a copy of its
 * folder came here) is not this place's link and reads as none; the file stays as it is. A linked place that is this
 * place itself is left out, with its work, so the bots here are never told their own computer is another place. */
export function readState(raw: unknown, own?: string): LinkState | null {
  const parsed = stateSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { links = {}, ...first } = parsed.data;
  if (own !== undefined && first.self.id !== own) return null;
  const peers: Record<string, Peer> = { ...first.peers };
  for (const [key, { role: side, origin, token, account, sleeps, via, dialed, environmentId, ...known }] of Object.entries(links)) {
    if (peers[key] || environmentId !== known.place.id) continue;
    peers[key] = { ...known, link: { role: side, ...(origin ? { origin } : {}), ...(token ? { token } : {}), ...(account ? { account } : {}), ...(sleeps ? { sleeps } : {}), ...(via ? { via } : {}), ...(dialed ? { dialed } : {}) } };
  }
  const itself = own === undefined ? [] : Object.keys(peers).filter((key) => peers[key]!.place.id === own);
  if (!itself.length) return { ...first, peers };
  for (const key of itself) delete peers[key];
  if (!Object.keys(peers).length) return null;
  const work = Object.fromEntries(Object.entries(first.work).filter(([, one]) => !itself.includes(one.peer)));
  const threads = Object.fromEntries(Object.entries(first.threads).filter(([key]) => !itself.includes(key.split(":")[0]!)));
  const kept: LinkState = { ...first, peers, work, threads };
  // The first link was to this place itself and no place of it is left: where and as whom it asked go with it.
  if (itself.some((key) => first.peers[key]) && !Object.values(peers).some((one) => !one.link)) { delete kept.origin; delete kept.token; delete kept.account; delete kept.sleeps; delete kept.dialed; }
  return kept;
}
/** The record as it is written: the first link as every version reads it, the others under `links`. */
export function storedState(state: LinkState): Stored {
  const peers: Stored["peers"] = {}, links: NonNullable<Stored["links"]> = {};
  for (const [key, { link, ...known }] of Object.entries(state.peers)) {
    if (link) links[key] = { ...known, ...link, kind: known.kind ?? (link.role === "dialer" ? "server" : "computer"), environmentId: known.place.id };
    else peers[key] = known;
  }
  return { ...state, peers, ...(Object.keys(links).length ? { links } : {}) };
}
export type Work = z.infer<typeof workSchema>;
export const endedSchema = z.array(z.object({ origin: z.string(), token: z.string(), at: z.number() })).max(10);
/** A link that was turned off while its Cloud could not be told: the Cloud is told when it can next be reached. */
export type EndedLink = z.infer<typeof endedSchema>[number];
