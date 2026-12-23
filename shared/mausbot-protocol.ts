/** The browser link protocol versions this place speaks with MausBot, the Chrome extension. */
export const EXTENSION_PROTOCOL = { min: 1, max: 1 } as const;
/** The oldest MausBot this place serves: an older one is told to update before it connects. */
export const MIN_EXTENSION_VERSION = "0.1.195";

/** `chrome-extension://` origins for a comma-separated list of Chrome extension IDs (32 letters a-p); anything else is
 * dropped. */
export function extensionOrigins(ids: string | undefined): ReadonlySet<string> {
  return new Set((ids ?? "").split(",").map((id) => id.trim()).filter((id) => /^[a-p]{32}$/.test(id)).map((id) => `chrome-extension://${id}`));
}
