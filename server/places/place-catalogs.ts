// What the panel of a bot opened in place reads from its place besides the bot itself: the place's own answers, cut
// here to what the panel draws, the way place-models.ts cuts its engines to names. Each is read as the person, with the
// place's session (place-proxy.ts), and only while one of its bots is open here.
//
// Security: none of these hands this page anything of the place's account. The skills library keeps each skill's own
// words and drops which of the place's other bots use it; the connected apps keep each app's name, whether it is
// connected and its accounts' names, never a key or a token; the routines are only those of a bot open here, and a
// routine is changed, run or removed only once the place itself said it is one of that bot's.
import { isPlaceKey, type PlaceKey } from "../../shared/place-ids.ts";

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const word = (value: unknown, max = 200): string | undefined => (typeof value === "string" && value.length <= max ? value : undefined);
const SKILL = /^[a-z0-9-]{1,128}$/;
const ROUTINE = /^[\w-]{1,128}$/;
const LIST_MAX = 2_000;

export type PlaceCatalog =
  | { place: PlaceKey; name: "skills-library" }
  | { place: PlaceKey; name: "skill"; skill: string }
  | { place: PlaceKey; name: "connected-apps" }
  | { place: PlaceKey; name: "routines" }
  | { place: PlaceKey; name: "routine"; routine: string; run: boolean };

/** The catalog `path` asks of a place (`/api/places/<key>/…`), or null. */
export function placeCatalogOf(path: string): PlaceCatalog | null {
  const parts = /^\/api\/places\/([^/]+)\/(.+)$/.exec(path);
  if (!parts || !isPlaceKey(parts[1])) return null;
  const place = parts[1], rest = parts[2]!.split("/");
  if (rest.length === 1 && rest[0] === "skills-library") return { place, name: "skills-library" };
  if (rest.length === 2 && rest[0] === "skills-library" && SKILL.test(rest[1]!)) return { place, name: "skill", skill: rest[1]! };
  if (rest.length === 1 && rest[0] === "connected-apps") return { place, name: "connected-apps" };
  if (rest.length === 1 && rest[0] === "routines") return { place, name: "routines" };
  if (rest[0] === "routines" && ROUTINE.test(rest[1] ?? "") && (rest.length === 2 || (rest.length === 3 && rest[2] === "run"))) return { place, name: "routine", routine: rest[1]!, run: rest.length === 3 };
  return null;
}

/** The place's skills library as the panel lists it: each skill's own fields, never the other bots it is given to. */
export function skillsLibrary(body: unknown): { skills: Array<Record<string, unknown>> } | null {
  if (!record(body) || !Array.isArray(body.skills)) return null;
  const skills = body.skills.slice(0, LIST_MAX).filter(record).filter((skill) => typeof skill.name === "string" && SKILL.test(skill.name)).map((skill) => {
    const kept: Record<string, unknown> = {
      name: skill.name, description: word(skill.description, 4_000) ?? "", enabled: skill.enabled === true, everyBot: skill.everyBot === true,
      tags: Array.isArray(skill.tags) ? skill.tags.filter((tag) => typeof tag === "string").slice(0, 50) : [],
      warnings: Array.isArray(skill.warnings) ? skill.warnings.filter((warning) => typeof warning === "string").slice(0, 50) : [],
    };
    for (const key of ["source", "version", "importedAt", "license", "compatibility"]) if (typeof skill[key] === "string") kept[key] = skill[key];
    return kept;
  });
  return { skills };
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
