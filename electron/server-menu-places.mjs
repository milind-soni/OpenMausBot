// The menu bar's Server list as the window's tabs: the same places (menu.mjs placeRows), each opened the way its tab opens
// it, and built again only when what it shows changed.

/** What the Server list shows of the window's places, as menu.mjs placeRows reads them: the menu is built again only when
 * this changes (a place came, went, was renamed or another is on screen), never for a Cloud's setup progress or a switch
 * under way, which it doesn't show. */
export const placeRowsKey = (places) => JSON.stringify((places ?? []).filter((place) => place.opens)
  .map((place) => [place.id, place.name, place.kind, place.named === true, place.active === true, place.group ?? null, place.account ?? null]));

/** A switch's outcome that the accounts sheet says, as after a tab's click (AccountMenu.tsx switchNote). */
const SAID = Object.freeze(["moving", "gone", "failed"]);

/**
 * @param {{
 *   places(): Array<{ id: string, opens: boolean, email?: string }>,
 *   folder(id: string): boolean,
 *   openListed(id: string): Promise<{ outcome?: string, email?: string } | undefined | void> | unknown,
 *   openFolder(id: string): unknown,
 *   openSheet(request: { adding?: string, outcome?: string }): void,
 *   rebuild(): void,
 *   shown?(): unknown,
 * }} deps `places()`: the window's list (cloud-rail.mjs railPlaces). `folder(id)`: a workspace saved by its folder, which
 * the tabs don't list and the Server list does: it opens as the account menu opens it (`openFolder`). `openListed(id)`:
 * the rail's own switch (cloud-rail.mjs `open`). `openSheet`: the accounts sheet on the rail's page. `rebuild()`: the
 * application menu, built again. `shown()`: what else the list shows, beside the places (the place on screen, the
 * folders saved).
 */
export function createServerMenuPlaces({ places, folder, openListed, openFolder, openSheet, rebuild, shown = () => null }) {
  let built = null;
  const key = (list) => JSON.stringify([placeRowsKey(list), shown()]);
  return {
    /** The places for the menu being built now: what it shows is kept, to build it again only once that changes. */
    list() {
      try {
        const list = places();
        built = key(list);
        return list;
      } catch {
        built = null;
        return null;
      }
    },
    /** What the rail lists changed (`list`, when the rail read it already): the menu is built again only if a row it
     * shows would change. A Cloud's setup progress or a switch under way changes the rail, never the menu, whose rebuild
     * would close it under the pointer. */
    changed(list) {
      let next;
      try { next = key(list ?? places()); } catch { next = null; }
      if (next !== null && next === built) return;
      rebuild();
    },
    /** A row's click, as the tab's: a place of another account that needs its sign-in opens the accounts sheet there,
     * and a switch that didn't go through says why there. The menu checks a row the moment it is chosen, so it is built
     * again once the switch is over, however it ended: its check is the place on screen then, not the one chosen. */
    async open(id) {
      try {
        if (folder(id)) return await openFolder(id);
        const place = places().find((entry) => entry.id === id) ?? null;
        const said = await openListed(id);
        if (said?.outcome === "sign-in") openSheet({ adding: said.email ?? place?.email ?? "" });
        else if (SAID.includes(said?.outcome)) openSheet({ outcome: said.outcome });
      } finally {
        rebuild();
      }
    },
  };
}
