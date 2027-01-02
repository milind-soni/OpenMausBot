// What a bot of another place, opened in place on this computer's page, may have forwarded to that place
// (place-proxy.ts): every route about that one bot, by family, and nothing else. The table fails closed: a path in no
// family below is answered on this computer and never forwarded. Each entry is the place's own path, in its own ids.
//
// Security: what is deliberately left out, and why, is listed in REFUSED. Nothing here reaches the place's account:
// billing and plan, members and people, the place's own settings, its keys and secrets, its phones and devices, its
// other bots, its admin. A route about the bot that only works on the place's own machine (an address only it can open,
// a live stream that upgrades or never ends, a folder on its own disk) is refused too, and the page offers the place's
// own page for it.

import { ownId, placeFilePrefix, placeKeyOf, placeKeyOfFile, type PlaceKey } from "../../shared/place-ids.ts";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
const ID = "[\\w-]+";
const NAME = "[\\w-][\\w.-]*";

/** How a forwarded answer is passed on: the app's own JSON, rewritten into the page's ids, or a file's bytes untouched. */
export type PlaceAnswer = "json" | "bytes";

export interface PlaceRoute { family: string; methods: readonly Method[]; pattern: RegExp; answer: PlaceAnswer }

const READ = ["GET"] as const;
const WRITE = ["POST", "PUT", "PATCH", "DELETE"] as const;
const ALL = [...READ, ...WRITE] as const;

/** Routes under `/api/bots/<bot>`, by what the rest of the path is (`""` for the bot itself). */
const BOT: ReadonlyArray<readonly [family: string, methods: readonly Method[], rest: string]> = [
  // The bot itself: reading it, every setting (instructions, model, voice, memory, folder, where it works, apps,
  // access, check before done, hide), archiving and deleting it.
  ["bot", ["GET", "PATCH", "DELETE"], ""],
  ["bot", ["GET"], "/(?:overview|system-prompt|profile|activity|context|tool-budget|slack-management)"],
  ["bot", ALL, "/(?:soul|history|command-allowlist|bot-api)"],
  ["bot", ["POST"], `/(?:soul/${ID}|history/rollback|avatar/generate|skill-review|skill-template|start-fresh|compact|setup-request|helper-followup|bot-api/new-key|bot-api/acts-as-owner)`],
  // Sharing the bot with the people it already has, and who it reports to.
  ["sharing", ["GET", "PUT"], "/(?:access|reports-to)"],
  ["sharing", ["POST"], "/access-request"],
  // Its conversations: every one of them, its live turns, sending, stopping, editing, reacting, cards and approvals.
  ["conversations", ALL, `/(?:tasks|threads|projects)(?:/${ID})?`],
  ["conversations", ALL, `/(?:tasks/${ID}/(?:title|forks|share)|tasks/delete|threads/follow-model|projects/order|prepared-tasks/${ID})`],
  ["conversations", ["POST"], `/(?:messages|messages/${ID}/edit|active-branch|always-allow|read|interrupt|queue/${ID}/steer|cards/${ID})`],
  ["conversations", ["DELETE"], `/queue/${ID}`],
  ["conversations", ["PATCH"], "/queue/reorder"],
  ["conversations", ALL, `/(?:apps/${ID}/${ID}|connector-cards/${ID}(?:/(?:dismiss|status))?|secret-cards/${ID}(?:/save)?|sign-in-cards/${ID}/${ID}|saved-steps(?:/${NAME})?)`],
  // Its memory and skills, and the library of everything it made.
  ["memory", ALL, `/memory(?:/(?:mine|capacity|file|journal|journal/${ID}/revert|reviewed|team|team/${ID}|thread/${ID}|tidy|upkeep|topics/${NAME}))?`],
  ["skills", ALL, `/(?:skills|skills-library)(?:/${NAME}(?:/share)?)?`],
  ["library", READ, "/library"],
  // Its computer: what it is doing, a still of its screen, starting, stopping and removing it, and who holds it.
  ["computer", ALL, "/(?:computer|local-computer)(?:/(?:control|provision|sleep|remove|screenshot|recovery|viewer-close|start|run))?"],
];

/** Routes under `/api/threads/<thread>`: a conversation of the bot, and the files its messages name. */
const THREAD: ReadonlyArray<readonly [family: string, methods: readonly Method[], rest: string, answer?: PlaceAnswer]> = [
  ["conversations", ["POST"], "/(?:respond|undo|share-skill)"],
  ["conversations", ["POST"], `/messages/${ID}/reactions`],
  ["conversations", READ, "/(?:job|messages|goals)"],
  ["conversations", ["POST"], `/job/${ID}/stop`],
  ["conversations", READ, `/messages/${ID}/(?:tool|app)`],
  ["files", READ, `/messages/${ID}/image`, "bytes"],
  // A file a message names: its bytes, a folder's list, or a link a <video> or <audio> element can play (`?media=`).
  ["files", ["GET", "POST"], `/messages/${ID}/file`, "bytes"],
];

const route = (family: string, methods: readonly Method[], source: string, answer: PlaceAnswer = "json"): PlaceRoute =>
  ({ family, methods, pattern: new RegExp(`^${source}$`), answer });

export const PLACE_ROUTES: readonly PlaceRoute[] = [
  ...BOT.map(([family, methods, rest]) => route(family, methods, `/api/bots/${ID}${rest}`)),
  ...THREAD.map(([family, methods, rest, answer]) => route(family, methods, `/api/threads/${ID}${rest}`, answer)),
  route("files", READ, `/api/attachments/${NAME}`, "bytes"),
  // An upload the page took off its message before sending: dropped by the place's own rule (only the uploader's, only
  // while nothing uses it).
  route("files", ["DELETE"], `/api/attachments/${NAME}`),
];

/** Paths about the bot that are never forwarded, and why: each is matched before the table, so no family above can
 * ever take one by accident. */
export const REFUSED: ReadonlyArray<readonly [pattern: RegExp, why: string]> = [
  [/^\/api\/bots\/[\w-]+\/computer\/join$/, "its answer is an address of a viewer only the place's own machine can open"],
  [/^\/api\/bots\/[\w-]+\/browser(?:\/.*)?$/, "its live browser view is a WebSocket or a stream with no end"],
  [/^\/api\/bots\/[\w-]+\/memory\/open$/, "it opens a folder on the place's own disk, in its own file browser"],
  [/^\/api\/bots\/[\w-]+\/skills\/[^/]+\/all-bots$/, "it puts a skill on, or takes it off, every other bot the person has at the place"],
  [/^\/api\/threads\/[\w-]+\/events$/, "a stream with no end; the bot's live stream is the one place events route"],
];

/** A path's query that is never forwarded, and why: matched with REFUSED, before the table. */
export const REFUSED_QUERY: ReadonlyArray<readonly [pattern: RegExp, refused: (query: URLSearchParams) => boolean, why: string]> = [
  [/^\/api\/bots\/[\w-]+\/skills\/[^/]+$/, (query) => query.getAll("scope").some((scope) => scope !== "bot"),
    "a scope past the bot removes a skill brought in from the place's disk from every bot the person has there"],
];

/** The table's answer for the place's own `path` and the page's `query`: how it is passed on, or null when it is never
 * forwarded. */
export function placeRoute(method: string, path: string, query: URLSearchParams = new URLSearchParams()): PlaceRoute | null {
  if (REFUSED.some(([pattern]) => pattern.test(path))) return null;
  if (REFUSED_QUERY.some(([pattern, refused]) => pattern.test(path) && refused(query))) return null;
  return PLACE_ROUTES.find((entry) => (entry.methods as readonly string[]).includes(method) && entry.pattern.test(path)) ?? null;
}

/** The bot a place's own path is about, or null for a conversation's or a file's. */
export const botOfPath = (path: string): string | null => /^\/api\/bots\/([\w-]+)(?:\/|$)/.exec(path)?.[1] ?? null;

/** A bot's own id at its place. */
export const OWN_ID = /^[\w-]{1,128}$/;

const decoded = (segment: string): string => { try { return decodeURIComponent(segment); } catch { return segment; } };

/** One segment of a path forwarded to My Cloud, decoded: a name of letters, digits, `_`, `-` and dots that never starts
 * with a dot, so never `.`, `..`, empty, or anything holding a slash, a backslash or a percent sign. */
const SEGMENT = /^[\w-][\w.-]*$/;

/** The request names a place's bot, conversation or file in its path: that place, and the path in its own ids, else
 * null. A path that names one but holds any other segment (`.`, `..`, an encoded slash, another place's id) is answered
 * here, never forwarded: "" stands for "placed, and refused". */
export function placedRequest(path: string): { place: PlaceKey; path: string } | "" | null {
  const parts = path.split("/");
  if (parts[1] !== "api") return null;
  if (parts[2] === "attachments" && parts.length >= 4) {
    const name = decoded(parts[3]!), place = placeKeyOfFile(name);
    if (!place) return null;
    const own = name.slice(placeFilePrefix(place).length);
    return parts.length === 4 && SEGMENT.test(own) ? { place, path: `/api/attachments/${own}` } : "";
  }
  if ((parts[2] !== "bots" && parts[2] !== "threads") || parts.length < 4) return null;
  const id = decoded(parts[3]!), place = placeKeyOf(id);
  if (!place) return null;
  const own = ownId(id);
  const rest = parts.slice(4).map((part) => { const value = decoded(part); return placeKeyOf(value) === place ? ownId(value) : value; });
  return OWN_ID.test(own) && rest.every((part) => SEGMENT.test(part)) ? { place, path: ["", "api", parts[2], own, ...rest].join("/") } : "";
}
/** The path in the place's own ids, as `placedRequest` names it. */
export function placedPath(path: string): string | null {
  const placed = placedRequest(path);
  return placed && placed.path;
}
