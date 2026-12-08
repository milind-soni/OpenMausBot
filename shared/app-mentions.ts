/** The most connected apps one send may tag with @. */
export const APP_MENTIONS_MAX = 5;

/** The app slugs a send carries, as the connected-apps inventory names them; `null` when the value is not such a list. */
export function parseAppMentions(value: unknown): string[] | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > APP_MENTIONS_MAX) return null;
  if (!value.every((slug) => typeof slug === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(slug))) return null;
  return [...new Set(value as string[])];
}
