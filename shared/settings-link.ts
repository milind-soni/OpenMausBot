/** A link in a chat line that opens one page of Settings: `openmausbot://settings/<page>`. */
export const SETTINGS_LINK_PREFIX = "openmausbot://settings/";

export const settingsLink = (page: string): string => `${SETTINGS_LINK_PREFIX}${page}`;

/** The page a settings link names, or null for any other address. */
export function settingsLinkPage(href: string): string | null {
  const value = href.trim();
  if (!value.toLowerCase().startsWith(SETTINGS_LINK_PREFIX)) return null;
  const page = value.slice(SETTINGS_LINK_PREFIX.length);
  return /^[a-z]{2,32}$/.test(page) ? page : null;
}
