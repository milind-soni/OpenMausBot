// For node tests that run main.mjs's own code in a vm context: the place-page.mjs accessors main imports, reading that
// context's `mainWindow` (and its `BrowserWindow`, for windowOf) as main's own install does.
import { fromPageOf, installPlacePage, isPlacePage, pageOf, pageSize, pageToWindow, placePage, placePageIsLocal, placeWindow, windowOf } from "./place-page.mjs";

export function withPlacePage(context) {
  // Many fixtures' windows are only `{ webContents }`: such a window is open.
  const window = () => { const win = context.mainWindow ?? null; return win && typeof win.isDestroyed !== "function" ? Object.create(win, { isDestroyed: { value: () => false } }) : win; };
  installPlacePage({ window, BrowserWindow: { fromWebContents: (contents) => context.BrowserWindow?.fromWebContents(contents) ?? null } });
  return Object.assign(context, { fromPageOf, isPlacePage, pageOf, pageSize, pageToWindow, placePage, placePageIsLocal, placeWindow, windowOf });
}
