// What the panel of a bot opened in place reads from its place besides the bot itself: the place's own answers, cut
// here to what the panel draws, the way place-models.ts cuts its engines to names. Each is read as the person, with the
// place's session (place-proxy.ts), and only while one of its bots is open here.
//
// Security: none of these hands this page anything of the place's account. A library skill is its own words alone; the
// connected apps keep each app's name, whether it is connected and its accounts' names, never a key or a token; the
// routines are only those of the bot open here, and a routine is changed, run or removed only once the place itself
// said it is that bot's.
import { isPlaceKey, type PlaceKey } from "../../shared/place-ids.ts";

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const word = (value: unknown, max = 200): string | undefined => (typeof value === "string" && value.length <= max ? value : undefined);
const SKILL = /^[a-z0-9-]{1,128}$/;
const ROUTINE = /^[\w-]{1,128}$/;
const BOT_ID = /^[\w-]{1,128}$/;
const LINKED_ID = /^link-[0-9a-f]{8}-[\w-]{1,128}$/;
const LIST_MAX = 2_000;
const LINKS_MAX = 200;
const SUMMARY_MAX = 140;

export type PlaceCatalog =
  | { place: PlaceKey; name: "skill"; skill: string }
  | { place: PlaceKey; name: "connected-apps" }
  | { place: PlaceKey; name: "routines" }
  | { place: PlaceKey; name: "routine"; routine: string; run: boolean }
  | { place: PlaceKey; name: "sidebar-links" };

/** The catalog `path` asks of a place (`/api/places/<key>/…`), or null. */
export function placeCatalogOf(path: string): PlaceCatalog | null {
  const parts = /^\/api\/places\/([^/]+)\/(.+)$/.exec(path);
  if (!parts || !isPlaceKey(parts[1])) return null;
  const place = parts[1], rest = parts[2]!.split("/");
  if (rest.length === 2 && rest[0] === "skills-library" && SKILL.test(rest[1]!)) return { place, name: "skill", skill: rest[1]! };
  if (rest.length === 1 && rest[0] === "connected-apps") return { place, name: "connected-apps" };
  if (rest.length === 1 && rest[0] === "routines") return { place, name: "routines" };
  if (rest.length === 1 && rest[0] === "sidebar-links") return { place, name: "sidebar-links" };
  if (rest[0] === "routines" && ROUTINE.test(rest[1] ?? "") && (rest.length === 2 || (rest.length === 3 && rest[2] === "run"))) return { place, name: "routine", routine: rest[1]!, run: rest.length === 3 };
  return null;
}

/** A skill of the place's library, to read before it is turned on: its own words only. */
export function librarySkill(body: unknown): { text: string } | null {
  return record(body) && typeof body.text === "string" ? { text: body.text } : null;
}

/** The place's connected apps as the panel lists them: by name, connected or not, with its accounts' names. */
export function connectedApps(body: unknown): Record<string, unknown> | null {
  if (!record(body) || (body.services !== undefined && !record(body.services))) return null;
  const services: Record<string, unknown> = {};
  for (const [slug, status] of Object.entries(body.services ?? {}).slice(0, LIST_MAX)) {
    if (!/^[\w-]{1,64}$/.test(slug) || !record(status)) continue;
    const accounts = Array.isArray(status.accounts) ? status.accounts.filter(record).slice(0, 50).flatMap((account) => {
      const id = word(account.id, 128);
      return id ? [{ id, status: word(account.status, 40) ?? "", ...(word(account.alias) ? { alias: word(account.alias) } : {}) }] : [];
    }) : [];
    services[slug] = { connected: status.connected === true, ...(status.pending === true ? { pending: true } : {}), ...(word(status.status, 40) ? { status: word(status.status, 40) } : {}), accounts };
  }
  return {
    configured: body.configured === true, services,
    credentialStore: body.credentialStore === "unavailable" ? "unavailable" : "ok",
    ...(typeof body.inventoryComplete === "boolean" ? { inventoryComplete: body.inventoryComplete } : {}),
  };
}

/** The routines of the bot `bot` (its own id at the place), and their runs, out of the place's whole list. */
export function routinesOf(body: unknown, bot: string): { routines: unknown[]; runs: unknown[]; runLimits?: unknown } | null {
  if (!record(body) || !Array.isArray(body.routines)) return null;
  const routines = body.routines.filter((routine) => record(routine) && routine.botId === bot);
  const ids = new Set(routines.map((routine) => (routine as { id?: unknown }).id));
  const runs = Array.isArray(body.runs) ? body.runs.filter((run) => record(run) && ids.has(run.routineId)) : [];
  return { routines, runs, ...(body.runLimits !== undefined ? { runLimits: body.runLimits } : {}) };
}

/** The bot the place says owns the routine `id`, from its whole list: null for none, or a routine it does not list. */
export function routineBot(body: unknown, id: string): string | null {
  if (!record(body) || !Array.isArray(body.routines)) return null;
  const found = body.routines.find((routine) => record(routine) && routine.id === id) as { botId?: unknown } | undefined;
  return typeof found?.botId === "string" ? found.botId : null;
}

/** Open hand-offs on `place` touching a bot open here, cut to what the sidebar draws: each of that place's own bots is
 * named under `place`, and any cross-place link address (`link-<peer>-<bot>`) stays as given. */
export function sidebarLinksOf(body: unknown, place: PlaceKey, open: ReadonlySet<string>): { links: Array<{ sourceBotId: string; targetBotId: string; threadId: string; summary: string }> } | null {
  if (!record(body) || !Array.isArray(body.links)) return null;
  const endpoint = (id: unknown): string | null => {
    if (typeof id !== "string") return null;
    if (LINKED_ID.test(id)) return id;
    return BOT_ID.test(id) ? `${place}:${id}` : null;
  };
  const links: Array<{ sourceBotId: string; targetBotId: string; threadId: string; summary: string }> = [];
  for (const item of body.links.slice(0, LINKS_MAX)) {
    if (!record(item) || typeof item.sourceBotId !== "string" || typeof item.targetBotId !== "string"
      || typeof item.threadId !== "string" || typeof item.summary !== "string") continue;
    if (item.sourceBotId === item.targetBotId || (!open.has(item.sourceBotId) && !open.has(item.targetBotId))) continue;
    const sourceBotId = endpoint(item.sourceBotId), targetBotId = endpoint(item.targetBotId);
    if (!sourceBotId || !targetBotId) continue;
    links.push({ sourceBotId, targetBotId, threadId: item.threadId, summary: item.summary.slice(0, SUMMARY_MAX) });
  }
  return { links };
}
