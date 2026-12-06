/** The link asks to save data or is too slow to fetch ahead on: Data Saver on, a 2G-class link (Network Information
 * API, Chromium only; absent elsewhere, where nothing counts as metered). */
export function meteredOrSlowConnection(): boolean {
  const conn = (globalThis.navigator as { connection?: { saveData?: boolean; effectiveType?: string } } | undefined)?.connection;
  return Boolean(conn?.saveData || conn?.effectiveType === "slow-2g" || conn?.effectiveType === "2g");
}

/** As above, and a cellular link too: reading ahead what may never be opened is not worth a phone's data. */
export function meteredConnection(): boolean {
  const conn = (globalThis.navigator as { connection?: { type?: string } } | undefined)?.connection;
  return meteredOrSlowConnection() || conn?.type === "cellular";
}
