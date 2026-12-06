// Settings' place switch: the person's places, in a native menu at the click, and Settings on the same page once the
// chosen place's page has loaded.
//
// Security: a place's page learns only how many places there are to choose from, never their names or addresses (a
// server connected by hand runs a page anyone may have written; see cloud-rail.mjs). It names a Settings page, never a
// place; main builds the menu from its own list and opens only a place it listed.

const SETTINGS_PAGE = /^[a-z-]{1,32}$/;

/** The rail's places Settings can switch to: this computer and the places saved here that open in this window. */
export function settingsPlaces(rows) {
  return (Array.isArray(rows) ? rows : []).filter((place) => place && place.opens === true && !place.profile && !place.account && !place.cloudId);
}

/**
 * @param {{
 *   ipcMain: { handle(channel: string, handler: (event: unknown, ...args: any[]) => unknown): void },
 *   guard(handler: (event: unknown, ...args: any[]) => unknown): (event: unknown, ...args: any[]) => unknown,
 *   places(): Array<{ id: string, name: string, active?: boolean, opens?: boolean, profile?: unknown, account?: unknown, cloudId?: unknown }>,
 *   popup(items: Array<{ id: string, label: string, checked: boolean }>, choose: (id: string) => void): Promise<void>,
 *   open(id: string): Promise<unknown>,
 *   shows(id: string): boolean,
 *   send(page: string): void,
 * }} deps `guard`: only the window's own page, at whichever place, may ask. `popup`: shows the menu at the pointer and
 * settles once it closes. `open(id)`: the rail's own switch to that place, settled once its page has loaded or a newer
 * switch replaced it. `shows(id)`: the window's page is that place's now. `send(page)`: Settings opens there on `page`.
 */
export function installSettingsPlaceMenu({ ipcMain, guard, places, popup, open, shows, send }) {
  let showing = false;
  ipcMain.handle("settings:places", guard(() => settingsPlaces(places()).length));
  ipcMain.handle("settings:place-menu", guard(async (_event, page) => {
    if (showing) return;
    const settingsPage = typeof page === "string" && SETTINGS_PAGE.test(page) ? page : "";
    const listed = settingsPlaces(places());
    if (listed.length < 2) return;
    const go = async (id) => {
      const place = listed.find((entry) => entry.id === id);
      if (!place || place.active) return;
      await open(place.id);
      if (settingsPage && shows(place.id)) send(settingsPage);
    };
    showing = true;
    try {
      await popup(listed.map((place) => ({ id: place.id, label: place.name, checked: place.active === true })), (id) => void go(id).catch(() => {}));
    } finally {
      showing = false;
    }
  }));
}
