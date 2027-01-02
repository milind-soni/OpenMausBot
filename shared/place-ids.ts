// A bot of another of the person's places opened in place on this computer's page (server/places/place-proxy.ts,
// src/lib/place-chat.ts): its conversation is read and written through this computer's own server, which forwards it to
// that place. Every id of that place's that crosses into this page carries the place's key in front (`cloud:<id>` for
// My Cloud, `s<8 hex>:<id>` for an own server, by the key the bot link knows it by), the same key the one list's rows
// already use (src/lib/place-rows.ts), so a bot, a conversation or a file of one place never meets one of another's
// with the same id. This computer's own ids are `[\w-]` only, so nothing of its own ever starts with a key.
//
// Pure: the server rewrites with it at the boundary, and the page tells a placed id by it.
import { escapeAttribute } from "./escape-attribute.ts";

/** The person's own My Cloud. */
export const CLOUD_PLACE = "cloud";
/** My Cloud, or an own server by `s` and the 8-hex key the bot link knows it by. */
export type PlaceKey = typeof CLOUD_PLACE | `s${string}`;
const KEY = "cloud|s[0-9a-f]{8}";
const PLACE_KEY = new RegExp(`^(?:${KEY})$`);
const PLACED = new RegExp(`^(${KEY}):(?=.)`);
const PLACED_FILE = new RegExp(`^(${KEY})--`);

export const isPlaceKey = (value: unknown): value is PlaceKey => typeof value === "string" && PLACE_KEY.test(value);
export const isPlaceId = (value: unknown): value is string => typeof value === "string" && PLACED.test(value);
/** The place a placed id belongs to, or null for one of this computer's own. */
export const placeKeyOf = (id: string): PlaceKey | null => (PLACED.exec(id)?.[1] as PlaceKey | undefined) ?? null;
/** A file of a place's, by the name this page asks for it (`/api/attachments/<name>`): the page only asks for names
 * of letters, digits and dashes, so the key goes in front with dashes. */
export const placeFilePrefix = (key: PlaceKey): string => `${key}--`;
/** The place a file's name puts it in, or null for one of this computer's own. */
export const placeKeyOfFile = (name: string): PlaceKey | null => (PLACED_FILE.exec(name)?.[1] as PlaceKey | undefined) ?? null;
/** The live stream of a bot of that place opened in place: `?bot=<key:id>`, and `since` (or Last-Event-ID) to resume. */
export const placeEventsPath = (key: PlaceKey): string => `/api/places/${key}/events`;
/** The place whose live stream `path` is, or null. */
export const placeOfEventsPath = (path: string): PlaceKey | null => {
  const key = /^\/api\/places\/([^/]+)\/events$/.exec(path)?.[1];
  return isPlaceKey(key) ? key : null;
};
/** The models a bot of that place can be given, as this page's picker lists them (server/places/place-models.ts). */
export const placeModelsPath = (key: PlaceKey): string => `/api/places/${key}/models`;
/** The place whose models `path` asks for, or null. */
export const placeOfModelsPath = (path: string): PlaceKey | null => {
  const key = /^\/api\/places\/([^/]+)\/models$/.exec(path)?.[1];
  return isPlaceKey(key) ? key : null;
};
/** A new bot made on a server of the person's own, with that server's own defaults (POST only). */
export const placeBotsPath = (key: PlaceKey): string => `/api/places/${key}/bots`;
/** The place `path` makes a new bot on, or null. */
export const placeOfBotsPath = (path: string): PlaceKey | null => {
  const key = /^\/api\/places\/([^/]+)\/bots$/.exec(path)?.[1];
  return isPlaceKey(key) ? key : null;
};
/** An upload for a bot of that place opened in place: the page posts the file's bytes here, and this computer's server
 * forwards them to the place's own `POST /api/attachments` (a picture) or `POST /api/files` (anything else), so the file
 * is kept where the bot reads it and the message can name its path there. */
export const placeUploadPath = (key: PlaceKey, kind: "attachments" | "files"): string => `/api/places/${key}/${kind}`;
/** The place and kind an upload's `path` is for, or null. */
export const placeOfUploadPath = (path: string): { place: PlaceKey; kind: "attachments" | "files" } | null => {
  const asked = /^\/api\/places\/([^/]+)\/(attachments|files)$/.exec(path);
  return asked && isPlaceKey(asked[1]) ? { place: asked[1], kind: asked[2] as "attachments" | "files" } : null;
};
/** That place's own id as this page names it; an id already placed stays as it is. */
export const placeId = (id: string, key: PlaceKey = CLOUD_PLACE): string => (isPlaceId(id) ? id : `${key}:${id}`);
/** The id its place itself knows, from the one this page names. */
export const ownId = (id: string): string => { const key = placeKeyOf(id); return key ? id.slice(key.length + 1) : id; };
/** The id `key`'s place knows: an id placed elsewhere, or one of this computer's own, stays as it is. */
const ownIdIn = (key: PlaceKey) => (id: string): string => (placeKeyOf(id) === key ? id.slice(key.length + 1) : id);

/** The keys, in the frames and bodies a conversation uses, whose values are a bot's or a conversation's id (or a list
 * of them). Only these are rewritten, and never inside what anyone wrote or a card's own data (WRITTEN): a message that
 * starts with "cloud:" stays as written, and a key a bot or a routine chose is never taken for an id. */
const ID_KEYS = new Set(["botId", "threadId", "mainThreadId", "fromBotId", "fromThreadId", "withBotId", "busyBotId", "waitingForBotId", "fallbackBotId", "botIds", "threadIds",
  "resultsThreadId", "sourceThreadId"]);
const idKey = (key: string | null): boolean => key !== null && ID_KEYS.has(key);
/** A picture of My Cloud's this page shows by its address: a bot's own avatar. */
const FILE_URL_KEYS = new Set(["avatarUrl"]);
const FILE_URL = /^\/api\/attachments\/([\w-][\w.-]*)$/;
/** A link My Cloud's file route gives a <video> or <audio> element: on the conversation's own route. */
const MEDIA_URL = /^\/api\/threads\/([\w-]+)\/messages\/([\w-]+)\/file\?media=([\w-]+)$/;
/** What a bot or a person wrote, or an engine's own words and tool calls: never rewritten, whatever keys they hold. One
 * thing in a person's `text` does cross, the attachment tag naming each file the message sends (ATTACHMENT_TAG). */
const WRITTEN = new Set(["text", "widget", "app", "tool", "card", "digest", "compaction", "summary", "content", "markdown", "html", "input", "output", "args", "result",
  // A card's own data: a routine run's, a data result's, a burst's, a goal run's, a settings card's.
  "data", "extra", "dataResult", "routineRun", "burst", "goalRun", "settingsCard", "automation"]);

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const basename = (path: string): string => path.split(/[\\/]/).pop() ?? "";

/** The attachment tag a person's message carries for each file it sends, as the composer writes it
 * (src/lib/composer-attachments.ts composeMessage): the path is an attribute escaped by shared/escape-attribute.ts. */
const ATTACHMENT_TAG = /(<attached-(?:file|image)[\t ]+path=")([^"\r\n]*)(")/g;
const ENTITY: Record<string, string> = { "&amp;": "&", "&quot;": '"', "&lt;": "<", "&gt;": ">", "&#9;": "\t", "&#13;": "\r", "&#10;": "\n" };
const decodeAttribute = (value: string): string => value.replace(/&(?:amp|quot|lt|gt|#9|#13|#10);/g, (entity) => ENTITY[entity]!);

type Ids = (id: string) => string;
/** `top`: the answer's own `path` and `url` name a file of the place's (a message's file route), not a bot's own text.
 * `tag`: the attachment tags in a person's text, each path as this side names the file. */
type Way = { ids: Ids; path: (path: string) => string; url: (url: string) => string; tag: (text: string) => string; into: boolean; top: boolean };

function rewrite(value: unknown, way: Way, key: string | null, depth: number): unknown {
  if (depth > 64) return value;
  if (typeof value === "string") return idKey(key) ? way.ids(value) : value;
  if (Array.isArray(value)) {
    const listOfIds = idKey(key);
    return value.map((item) => (listOfIds && typeof item === "string" ? way.ids(item) : rewrite(item, way, key === "bots" ? "bot" : key === "attachments" ? "attachment" : null, depth + 1)));
  }
  if (!record(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(value)) {
    if (WRITTEN.has(name)) {
      // Only a person's message: what a bot wrote stays as it is, tag or not.
      out[name] = name === "text" && typeof item === "string" && (!way.into || value.role === "user") ? way.tag(item) : item;
      continue;
    }
    // A bot's own id: the bot under `bot`, and each one under `bots`.
    if (name === "id" && key === "bot" && typeof item === "string") out[name] = way.ids(item);
    else if (name === "path" && (key === "attachment" || way.top && key === null && depth === 0) && typeof item === "string") out[name] = way.path(item);
    // Where a file came from on My Cloud's own disk is My Cloud's, never shown on this computer.
    else if (name === "source" && key === "attachment" && way.into) continue;
    else if (FILE_URL_KEYS.has(name) && typeof item === "string") out[name] = way.url(item);
    else if (name === "url" && way.top && depth === 0 && typeof item === "string") out[name] = way.url(item);
    else out[name] = rewrite(item, way, name, depth + 1);
  }
  return out;
}

/** A place's answer as this page receives it: each bot and conversation id with the place's key in front, each of its
 * files under a name this page asks for through its own server, and a media link on the conversation's place route.
 * `remember(name, path)` keeps the path the place gave a file, so a request that names it names the place's own path
 * again. */
export function intoPlace(value: unknown, remember: (name: string, path: string) => void = () => {}, key: PlaceKey = CLOUD_PLACE, top = true): unknown {
  const prefix = placeFilePrefix(key);
  const ids = (id: string) => placeId(id, key);
  const named = (name: string, path: string) => {
    if (!name || name.startsWith(prefix) || !/^[\w-][\w.-]*$/.test(name)) return null;
    const placed = `${prefix}${name}`;
    remember(placed, path);
    return placed;
  };
  return rewrite(value, {
    ids, into: true, top,
    path: (path) => named(basename(path), path) ?? path,
    url: (url) => {
      const file = FILE_URL.exec(url);
      if (file) { const placed = named(file[1]!, url); return placed ? `/api/attachments/${placed}` : url; }
      const media = MEDIA_URL.exec(url);
      return media ? `/api/threads/${encodeURIComponent(ids(media[1]!))}/messages/${media[2]}/file?media=${media[3]}` : url;
    },
    tag: (text) => text.replace(ATTACHMENT_TAG, (whole: string, before: string, encoded: string, after: string) => {
      const path = decodeAttribute(encoded), placed = named(basename(path), path);
      return placed ? `${before}${placed}${after}` : whole;
    }),
  }, null, 0);
}

/** What this page sends a place, in that place's own ids. `recall(name)` gives back the path a file came with. */
export function outOfPlace(value: unknown, recall: (name: string) => string | undefined = () => undefined, key: PlaceKey = CLOUD_PLACE, top = true): unknown {
  const prefix = placeFilePrefix(key);
  const back = (path: string) => { const name = basename(path); return name.startsWith(prefix) ? recall(name) ?? path : path; };
  return rewrite(value, {
    ids: ownIdIn(key), into: false, top, path: back, url: back,
    tag: (text) => text.replace(ATTACHMENT_TAG, (whole: string, before: string, encoded: string, after: string) => {
      const path = back(encoded);
      return path === encoded ? whole : `${before}${escapeAttribute(path)}${after}`;
    }),
  }, null, 0);
}

/** The keys whose values name a bot; the rest of ID_KEYS name a conversation. */
export const BOT_ID_KEYS: ReadonlySet<string> = new Set(["botId", "fromBotId", "withBotId", "busyBotId", "waitingForBotId", "fallbackBotId", "botIds"]);

/** Every bot or conversation id `value` names, with the key it is under (a bot's own `id` as `botId`), read the way the
 * rewrite reads them: what a body sent to a place is about, and what a place's answer says of a bot's conversations.
 * Never inside what anyone wrote. */
export function idsNamed(value: unknown): Array<readonly [key: string, id: string]> {
  const found: Array<readonly [string, string]> = [];
  const walk = (item: unknown, key: string | null, depth: number): void => {
    if (depth > 64) return;
    if (typeof item === "string") { if (idKey(key) && item) found.push([key!, item]); return; }
    if (Array.isArray(item)) {
      for (const entry of item) walk(entry, idKey(key) ? key : key === "bots" ? "bot" : null, depth + 1);
      return;
    }
    if (!record(item)) return;
    for (const [name, entry] of Object.entries(item)) {
      if (WRITTEN.has(name)) continue;
      if (name === "id" && key === "bot") { if (typeof entry === "string" && entry) found.push(["botId", entry]); }
      else walk(entry, name, depth + 1);
    }
  };
  walk(value, null, 0);
  return found;
}
