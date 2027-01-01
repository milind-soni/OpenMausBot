const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
export const AUTOMATION = /^(routine|call|webhook|app-event|app-watch):([\w-]{1,128})$/u;
export const watched = (key) => key.startsWith("app-watch:");

/** How one automation is switched on, over the routes its own page uses. */
export function switchOn(key) {
  const match = AUTOMATION.exec(key);
  if (!match) return null;
  const [, kind, id] = match;
  if (kind === "routine") return { method: "PATCH", route: `/api/routines/${id}`, body: { enabled: true } };
  // A call is on when it has a next time: saving it again works that out from its schedule.
  if (kind === "call") return { method: "PATCH", route: `/api/calendar-calls/${id}`, body: {} };
  if (kind === "webhook") return { method: "PATCH", route: `/api/webhooks/${id}`, body: { enabled: true } };
  return { method: "PATCH", route: `/api/${kind === "app-watch" ? kind : "app-triggers"}/${id}`, body: { enabled: true } };
}

/** Each automation a manifest lists, by key, and whether it is on; not what a bot watches, which each final pass brings
 * anew, or not at all to a My Cloud that does not take it. */
export function automationsOn(manifest) {
  return Object.fromEntries((Array.isArray(manifest?.automations) ? manifest.automations : [])
    .filter((entry) => record(entry) && typeof entry.key === "string" && AUTOMATION.test(entry.key) && !watched(entry.key) && typeof entry.on === "boolean").map((entry) => [entry.key, entry.on]));
}

/** The automations this computer brought, on or off as My Cloud has them (`there`, from its manifest): those on are
 * switched off there before this computer's bots come home, and on here once they are. */
export function keptSwitches(brought, there) {
  return Object.fromEntries(Object.entries(there ?? {}).filter(([key, on]) => Object.hasOwn(brought, key) && typeof on === "boolean" && AUTOMATION.test(key)));
}

/** This computer's own choice to keep its bots here, read back. */
export function parseKeep(value) {
  return { on: record(value) && value.v === 1 && value.on === true };
}
