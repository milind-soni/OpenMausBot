// What crosses the link between a person's computer and their Cloud (server/bot-link/link.ts). Every frame may arrive
// twice: a hand-off and its result carry the assignment's id, and the receiving side acts on an id once.
import { createHash } from "node:crypto";
import { z } from "zod";

/** A bot of another place is addressed here as `link-<that place's key>-<its id there>`, so the same id in two places,
 * or on two computers, is as many bots. The key is cut from the place's own identity. */
export const LINK_PREFIX = "link-";
const ADDRESS = /^link-([0-9a-f]{8})-(.+)$/su;
export const peerKey = (placeId: string): string => createHash("sha256").update(placeId).digest("hex").slice(0, 8);
export const linkedId = (peer: string, botId: string): string => `${LINK_PREFIX}${peer}-${botId}`;
export const isLinkedId = (botId: string | undefined): botId is string => typeof botId === "string" && botId.startsWith(LINK_PREFIX);
export const parseLinked = (linked: string): { peer: string; botId: string } | null => { const found = ADDRESS.exec(linked); return found ? { peer: found[1]!, botId: found[2]! } : null; };
/** The root that stands for a hand-off taken from another place, and the hand-off's id behind such a root. */
export const linkRoot = (handoffId: string): string => `${LINK_PREFIX}${handoffId}`;
export const handoffOfRoot = (rootId: string): string => rootId.slice(LINK_PREFIX.length);

export const SYNC_PATH = "/api/bot-link/sync";
export const PAIR_PATH = "/api/bot-link/pair";
export const STATE_PATH = "/api/bot-link";
/** On a server: its owner's app has it link My Cloud itself, with a one-time pairing the app got there. */
export const DIAL_PATH = "/api/bot-link/dial";
/** On a server or a Cloud: which of the person's other places may run commands there, read and set by its owner. */
export const COMMANDS_PATH = "/api/bot-link/commands";
/** How long a one-time pairing for a server lasts, unused. */
export const INVITE_MS = 10 * 60_000;
/** The other places' bots, for the app on this computer to list beside this place's own. */
export const BOTS_PATH = "/api/bot-link/bots";
/** One file of a hand-off or of its result, as bytes: the computer puts the ones it sends and gets the ones it is sent. */
export const FILE_PATH = "/api/bot-link/file";
/** As many as one assignment may carry in all (server/host/handoff-files.ts). */
export const FILES_MAX = 20;
/** How long the Cloud holds a sync open when it has nothing to send. */
export const HOLD_MS = 25_000;
/** A computer that has not asked for this long is offline. */
export const SEEN_MS = HOLD_MS + 20_000;
/** A link the computer has not used for this long ends on the Cloud: its sign-in is revoked and work waiting for it fails. */
export const LINK_EXPIRES_MS = 30 * 24 * 60 * 60_000;
/** One exchange carries about this much; what is left goes with the next. */
export const EXCHANGE_BYTES = 1_500_000;
/** The links one place holds at a time in each role: the places it asks, and the places that ask it. */
export const PEERS_MAX = 10;
/** A Cloud is asked by every computer and server of its person. */
export const CLOUD_PEERS_MAX = 20;
export const BRIEF_MAX = 12_000;
const RESULT_MAX = 200_000;

const id = z.string().min(1).max(200);
/** A bot's own id, in the characters every place gives its bots. A stand-in's address is made from it, and nothing with
 * a path separator, a dot or a space can ever be one: a hello that carries such an id is dropped whole. */
const botId = z.string().regex(/^[\w-]{1,128}$/u);
/** What each side can read, said in a header on every exchange (older versions ignore a header they do not know). A side
 * sends the other only what its level reads. 1: the first version, whose hello takes a bot's id, name, title,
 * description, model and level and nothing else. 2: a bot's look, Chief mark and own thread too. 3: a hello's place may say
 * what kind of place it is; levels 1 and 2 read a hello's place strictly, so one with a `kind` is dropped whole there. */
export const LEVEL_HEADER = "x-omb-bot-link";
export const PROTOCOL_LEVEL = 3;
export const levelOf = (header: string | string[] | null | undefined): number => { const said = Number(Array.isArray(header) ? header[0] : header); return Number.isInteger(said) && said >= 1 ? Math.min(said, PROTOCOL_LEVEL) : 1; };
const name = z.string().trim().min(1).max(120);
export const placeSchema = z.object({ id, name }).strict();
export type Place = z.infer<typeof placeSchema>;
/** What a linked place is. Security: a place acts only on the kind it recorded itself when the link was made
 * (link-state.ts); the one a hello carries is that place's own claim and decides nothing. */
export const placeKind = z.enum(["cloud", "server", "computer"]);
export type PlaceKind = z.infer<typeof placeKind>;
const helloPlace = placeSchema.extend({ kind: placeKind.optional() }).strict();

const level = z.enum(["ask", "edits", "auto", "full", "custom"]);
export const linkedBotSchema = z.object({
  id: botId, name, title: z.string().max(200).optional(), description: z.string().max(400).optional(), model: z.string().max(200).optional(), level: level.optional(),
  /** How it looks and where its own chat is, so the other place can draw it as it is drawn at home. */
  color: z.string().max(64).optional(), mascotBody: z.string().max(64).optional(), mascotFaceColor: z.string().max(64).optional(), mascotBodyColor: z.string().max(64).optional(), mascotMaterial: z.string().max(64).optional(), chief: z.boolean().optional(), threadId: botId.optional(),
  /** It takes no new work now: the person paused it, or the place's plan keeps it asleep (server/host/linked-roster.ts
   * leaves it out, and the link offers it to no one). A version that does not know it drops it as it reads. */
  paused: z.boolean().optional(),
});
export type LinkedBot = z.infer<typeof linkedBotSchema>;

export const fileMeta = z.object({ name: z.string().min(1).max(255), mime: z.string().max(200), kind: z.enum(["image", "file"]), bytes: z.number().int().nonnegative() }).strict();
export type FileMeta = z.infer<typeof fileMeta>;
const files = z.array(fileMeta).max(FILES_MAX).optional();
export const fileWay = z.enum(["sent", "returned"]);
export type FileWay = z.infer<typeof fileWay>;

const handoff = z.object({
  t: z.literal("handoff"), id, to: id,
  from: z.object({ botId: id, name, threadId: id }).strict(),
  /** The requester's name for the thread the work runs in: the same one continues the same thread on the working side. */
  thread: id,
  text: z.string().max(BRIEF_MAX),
  mode: z.enum(["work", "consult", "notify"]),
  origin: z.object({ kind: z.enum(["person", "routine", "outside"]), quote: z.string().max(2_000).optional() }).strict(),
  person: z.string().max(120).optional(),
  doneWhen: z.string().max(2_000).optional(),
  /** The files that travel with it: their bytes cross apart, by FILE_PATH, before the working side starts. */
  files,
}).strict();
export type HandoffFrame = z.infer<typeof handoff>;

export const frameSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("hello"), place: helloPlace, bots: z.array(linkedBotSchema).max(500) }).strict(),
  handoff,
  z.object({ t: z.literal("result"), id, ok: z.boolean(), text: z.string().max(RESULT_MAX), outcome: z.string().max(40).optional(), files }).strict(),
  z.object({ t: z.literal("done"), id }).strict(),
  z.object({ t: z.literal("cancel"), id }).strict(),
  z.object({ t: z.literal("bye") }).strict(),
]);
export type Frame = z.infer<typeof frameSchema>;
export type ResultFrame = Extract<Frame, { t: "result" }>;

export const numbered = z.object({ seq: z.number().int().positive(), frame: z.unknown() }).strict();
export type Numbered = { seq: number; frame: Frame };

export const syncRequest = z.object({
  /** The computer starts a new session: each side sends again what the other has not acknowledged. */
  fresh: z.boolean().optional(),
  /** The highest frame of the Cloud's this computer has taken. */
  ack: z.number().int().nonnegative(),
  frames: z.array(z.unknown()).max(500),
  wait: z.number().int().min(0).max(HOLD_MS),
}).strict();
export const syncAnswer = z.object({ session: z.string().min(1).max(80), frames: z.array(numbered).max(2_000) }).strict();

const loopback = (host: string) => host === "localhost" || host === "127.0.0.1" || host === "[::1]";
/** A Cloud is asked over https; one on this machine (a test's) over plain http too. */
export function cloudOriginAllowed(origin: string): boolean {
  try { const url = new URL(origin); return url.protocol === "https:" || (url.protocol === "http:" && loopback(url.hostname)); } catch { return false; }
}
/** Security: where a link to an own server or computer may ask. https anywhere; plain http only where the network itself
 * keeps the sign-in private: this machine (its end of an SSH tunnel), or the person's tailnet (a 100.64.0.0/10 address
 * or a *.ts.net name, RFC 6598 as Tailscale uses it). */
export function linkOriginAllowed(origin: string): boolean {
  if (cloudOriginAllowed(origin)) return true;
  let url: URL;
  try { url = new URL(origin); } catch { return false; }
  if (url.protocol !== "http:") return false;
  const host = url.hostname.toLowerCase();
  if (host.endsWith(".ts.net")) return true;
  const address = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host)?.slice(1).map(Number);
  return Boolean(address && address.every((part) => part <= 255) && address[0] === 100 && address[1]! >= 64 && address[1]! <= 127);
}
