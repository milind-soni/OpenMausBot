// Electron has no role for the macOS Preferences… item, so it is built explicitly.
import { Menu, app } from "electron";
import nativeText from "./native-text.cjs";
import { menuPage } from "./place-page.mjs";
import { isChatBubble, isChatBubblePage } from "./chat-bubble.mjs";

const role = (t, name, key, params) => ({ role: name, label: t(key, params) });

// Reload, Developer Tools and zoom are not roles: a role acts on whatever page has focus, and the place's page must stay
// reachable when the window's own page is not it. Each item does what Electron 43's role does (menu-item-roles.ts), with
// its accelerator, on the page place-page.mjs names; `owner`: a focused DevTools acts on the page it inspects.
// They read the focused page through main's installPlacePage: a menu built without it (a script) does nothing there.
const PAGE_COMMANDS = {
  reload: { accelerator: () => "CmdOrCtrl+R", owner: true, act: (page) => page.reload() },
  forceReload: { accelerator: () => "Shift+CmdOrCtrl+R", owner: true, act: (page) => page.reloadIgnoringCache() },
  toggleDevTools: { accelerator: (isMac) => (isMac ? "Alt+Command+I" : "Ctrl+Shift+I"), owner: true, act: (page) => page.toggleDevTools() },
  resetZoom: { accelerator: () => "CommandOrControl+0", owner: false, act: (page) => { page.zoomLevel = 0; } },
  // The chat bubble has a fixed size: zoomed, its hide button falls outside it.
  zoomIn: { accelerator: () => "CommandOrControl+Plus", owner: false, act: (page) => { if (!isChatBubblePage(page)) page.zoomLevel += 0.5; } },
  zoomOut: { accelerator: () => "CommandOrControl+-", owner: false, act: (page) => { if (!isChatBubblePage(page)) page.zoomLevel -= 0.5; } },
};
const pageCommand = (t, name, key, isMac) => {
  const { accelerator, owner, act } = PAGE_COMMANDS[name];
  return { id: name, label: t(key), accelerator: accelerator(isMac), click: () => { const page = menuPage(owner); if (page) act(page); } };
};

// Electron 43's role labels are English only (lib/browser/api/menu-item-roles.ts), so each role menu is written out
// with Electron's own items and order, and a label on every item.
// With `zoom` (app-zoom.mjs), the zoom items keep one zoom for the app window; without it, or on the chat bubble, each
// acts on the focused page as Electron's role does. Electron's Zoom In key is Ctrl+Plus (Ctrl+Shift+=), so the
// unshifted =/+ key needs its own hidden item off macOS.
function zoomItems(t, isMac, zoom) {
  const item = (name, key, act) => {
    const command = pageCommand(t, name, key, isMac);
    return zoom ? { ...command, click: (item, win) => (isChatBubble(win) ? command.click(item, win) : act(win)) } : command;
  };
  const zoomIn = item("zoomIn", "native.role.zoomIn", (win) => zoom.zoomIn(win));
  return [
    item("resetZoom", "native.role.actualSize", (win) => zoom.reset(win)),
    zoomIn,
    ...(isMac ? [] : [{ ...zoomIn, id: "zoomInEquals", accelerator: "CommandOrControl+=", visible: false }]),
    item("zoomOut", "native.role.zoomOut", (win) => zoom.zoomOut(win)),
  ];
}

function roleMenus(t, isMac, zoom) {
  const file = { role: "fileMenu", label: t("native.role.file"), submenu: [isMac ? role(t, "close", "native.role.closeWindow") : role(t, "quit", process.platform === "win32" ? "native.role.exit" : "native.role.quit")] };
  const edit = {
    role: "editMenu",
    label: t("native.role.edit"),
    submenu: [
      role(t, "undo", "native.role.undo"),
      role(t, "redo", "native.role.redo"),
      { type: "separator" },
      role(t, "cut", "native.role.cut"),
      role(t, "copy", "native.role.copy"),
      role(t, "paste", "native.role.paste"),
      ...(isMac
        ? [
          role(t, "pasteAndMatchStyle", "native.role.pasteAndMatchStyle"),
          role(t, "delete", "native.role.delete"),
          role(t, "selectAll", "native.role.selectAll"),
          { type: "separator" },
          { label: t("native.role.substitutions"), submenu: [
            role(t, "showSubstitutions", "native.role.showSubstitutions"),
            { type: "separator" },
            role(t, "toggleSmartQuotes", "native.role.smartQuotes"),
            role(t, "toggleSmartDashes", "native.role.smartDashes"),
            role(t, "toggleTextReplacement", "native.role.textReplacement"),
          ] },
          { label: t("native.role.speech"), submenu: [role(t, "startSpeaking", "native.role.startSpeaking"), role(t, "stopSpeaking", "native.role.stopSpeaking")] },
        ]
        : [role(t, "delete", "native.role.delete"), { type: "separator" }, role(t, "selectAll", "native.role.selectAll")]),
    ],
  };
  const view = {
    role: "viewMenu",
    label: t("native.role.view"),
    submenu: [
      pageCommand(t, "reload", "native.role.reload", isMac),
      pageCommand(t, "forceReload", "native.role.forceReload", isMac),
      pageCommand(t, "toggleDevTools", "native.role.toggleDevTools", isMac),
      { type: "separator" },
      ...zoomItems(t, isMac, zoom),
      { type: "separator" },
      role(t, "togglefullscreen", "native.role.toggleFullScreen"),
    ],
  };
  const window = {
    role: "windowMenu",
    label: t("native.role.window"),
    submenu: [
      role(t, "minimize", "native.role.minimize"),
      role(t, "zoom", "native.role.zoom"),
      ...(isMac ? [{ type: "separator" }, role(t, "front", "native.role.front")] : [role(t, "close", "native.role.close")]),
    ],
  };
  return { file, edit, view, window };
}

/** A local environment has a folder and no address. */
const whereItLives = (environment) => (environment.kind === "local" ? environment.dataDir : new URL(environment.origin).host);

/**
 * The Server menu's places from the window's own list (cloud-rail.mjs railPlaces): the places the tabs show, in their
 * order, each opened the way its tab opens it. `where(id)`: what stands beside a place's name (a saved server's address),
 * null for none. A divider stands between two accounts' places, as on the tabs.
 * @param {Array<{ id: string, name: string, kind: string, opens: boolean, active?: true, named?: true, group?: string }>} places
 * @param {{ where: (id: string) => string | null, onSwitch: (id: string) => void, t: (key: string) => string, after?: object[] | null }} how
 *   `after`: rows that follow This computer's own (the workspaces saved by folder), first when it isn't listed.
 */
export function placeRows(places, { where, onSwitch, t, after = null }) {
  const rows = places.filter((place) => place.opens);
  const thisComputer = after ? rows.findLastIndex((place) => place.kind === "computer" && !place.account) : -1;
  return rows.flatMap((place, at) => {
    const name = place.kind === "computer" && !place.named ? t("place.local") : place.name, beside = where(place.id);
    return [
      ...(at > 0 && place.group !== rows[at - 1].group ? [{ type: "separator" }] : []),
      { label: beside === null ? name : `${name} — ${beside}`, type: "radio", checked: place.active === true, click: () => onSwitch(place.id) },
      ...(at === thisComputer ? after : []),
    ];
  });
}

/** The places' rows with the workspaces saved by folder after This computer's, or first when it isn't listed. */
const serverRows = (places, folders, how) => {
  const listed = places.some((place) => place.opens && place.kind === "computer" && !place.account);
  return [...(listed || !folders.length ? [] : folders), ...placeRows(places, { ...how, after: listed && folders.length ? folders : null })];
};

/**
 * @param {object} input
 * @param {({ id: string, name: string, origin: string } | { id: string, name: string, kind: "local", dataDir: string })[]} input.environments
 * @param {string} input.activeId  "local" or an environment id
 * @param {(id: string) => void} input.onSwitch
 * @param {Parameters<typeof placeRows>[0] | null} [input.places] The window's own list of places (the tabs'): the
 *   Server list is built from it, and `onSwitch` gets a listed place's id. Without it, from `environments`.
 * @param {() => void} input.onAddFromClipboard
 * @param {() => void} input.onConnect
 * @param {(id: string) => void} input.onForget
 * @param {() => void} input.onOpenSettings
 * @param {() => void} input.onOrganizationSignIn
 * @param {{ origin: string, onBack: () => void } | null} [input.home] My Cloud once the person's bots moved there: the
 *   menu lists only the other saved servers, with Back to My Cloud, and is absent without any.
 * @param {(key: string, params?: Record<string, string | number>) => string} [input.t]
 * @param {{ checked: boolean, onToggle: (on: boolean) => void } | null} [input.openAtLogin] Open at Login, in the app
 *   menu on macOS and the File menu elsewhere; absent when this build cannot add a login item.
 * @param {{ zoomIn(win?: unknown): unknown, zoomOut(win?: unknown): unknown, reset(win?: unknown): unknown } | null} [input.zoom]
 *   The app window's own zoom (app-zoom.mjs) for the View menu's zoom items, given the focused window; without it they
 *   act on the focused page.
 * @param {{ enabled: boolean, onOpen: () => void, onReload: () => void } | null} [input.settingsFile] Open Settings File and
 *   Reload Settings, beside Settings… on macOS and in the File menu elsewhere; off unless This computer is on screen.
 * @param {{ checked: boolean, onToggle: (on: boolean) => void } | null} [input.chatBubble] Chat Bubble, at the end of the
 *   Window menu: the small window that stays on top of other apps.
 */
export function buildApplicationMenu({ environments, activeId, onSwitch, onAddFromClipboard, onConnect, onForget, onOpenSettings, onOrganizationSignIn, onAddCloud, sublabels = {}, places = null, home = null, localPlace = true, openAtLogin = null, openMedia = null, settingsFile = null, pointAt = null, zoom = null, chatBubble = null, t = nativeText.englishText.t }) {
  const isMac = process.platform === "darwin";
  const active = environments.find((e) => e.id === activeId) ?? null;
  const saved = (id) => environments.find((e) => e.id === id) ?? null;
  // A workspace saved by its folder (an older setup's): the tabs don't list it, the Server list still does.
  const folders = () => environments.filter((e) => e.kind === "local").map((e) => ({
    label: `${e.name} — ${Object.hasOwn(sublabels, e.id) ? sublabels[e.id] : whereItLives(e)}`, type: "radio", checked: e.id === activeId, click: () => onSwitch(e.id),
  }));
  const others = !home ? []
    : places ? placeRows(places.filter((place) => saved(place.id)?.origin !== home.origin), { where: (id) => (saved(id)?.origin ? new URL(saved(id).origin).host : null), onSwitch, t })
    : environments.filter((e) => e.origin !== home.origin && e.kind !== "local").map((e) => ({ label: `${e.name} — ${new URL(e.origin).host}`, type: "radio", checked: e.id === activeId, click: () => onSwitch(e.id) }));
  const away = Boolean(active && home && active.origin !== home.origin);
  const homeServer = {
    label: t("native.menu.server"),
    submenu: [
      { id: "back-to-my-cloud", label: t("native.menu.backToMyCloud"), enabled: away, click: () => home?.onBack() },
      { type: "separator" },
      ...others,
      { type: "separator" },
      { label: t("native.menu.addFromLink"), click: () => onAddFromClipboard() },
      { label: away ? t("native.menu.forgetNamed", { name: active.name }) : t("native.menu.forgetServer"), enabled: away, click: () => away && onForget(active.id) },
    ],
  };
  const server = home ? homeServer : {
    label: t("native.menu.server"),
    submenu: [
      ...(places ? serverRows(places.filter((place) => localPlace || place.kind !== "computer" || Boolean(place.named)), folders(), { where: (id) => (!saved(id) ? null : Object.hasOwn(sublabels, id) ? sublabels[id] : whereItLives(saved(id))), onSwitch, t }) : [
        ...(localPlace ? [{ label: t("place.local"), type: "radio", checked: !active, click: () => onSwitch("local") }] : []),
        ...environments.map((e) => ({
          label: `${e.name} — ${Object.hasOwn(sublabels, e.id) ? sublabels[e.id] : whereItLives(e)}`,
          type: "radio",
          checked: e.id === activeId,
          click: () => onSwitch(e.id),
        })),
      ]),
      ...(onAddCloud ? [{ id: "add-cloud", label: t("native.menu.addCloud"), click: () => onAddCloud() }] : []),
      { type: "separator" },
      { id: "organization-sign-in", label: t("native.menu.orgSignIn"), click: onOrganizationSignIn },
      { label: t("native.menu.connectOther"), click: onConnect },
      { label: t("native.menu.addFromLink"), click: () => onAddFromClipboard() },
      {
        label: active ? t("native.menu.forgetNamed", { name: active.name }) : t("native.menu.forgetServer"),
        enabled: Boolean(active),
        click: () => active && onForget(active.id),
      },
    ],
  };
  const atLogin = openAtLogin ? [{ id: "open-at-login", label: t("native.menu.openAtLogin"), type: "checkbox", checked: openAtLogin.checked, click: () => openAtLogin.onToggle(!openAtLogin.checked) }] : [];
  const roles = roleMenus(t, isMac, zoom);
  const settings = { label: t("native.menu.settings"), accelerator: "CmdOrCtrl+,", click: () => onOpenSettings() };
  const fileItems = settingsFile ? [
    { id: "open-settings-file", label: t("native.menu.openSettingsFile"), enabled: settingsFile.enabled, click: () => settingsFile.onOpen() },
    { id: "reload-settings", label: t("native.menu.reloadSettings"), enabled: settingsFile.enabled, click: () => settingsFile.onReload() },
  ] : [];
  const roleFile = !isMac && openAtLogin ? { ...roles.file, submenu: [...atLogin, { type: "separator" }, role(t, "quit", "native.role.quit")] } : roles.file;
  const file = !isMac && fileItems.length ? { ...roleFile, submenu: [...fileItems, { type: "separator" }, ...roleFile.submenu] } : roleFile;
  if (!isMac) file.submenu.push({ ...settings, visible: false });
  const window = chatBubble ? { ...roles.window, submenu: [...roles.window.submenu, { type: "separator" },
    { id: "chat-bubble", label: t("native.menu.chatBubble"), type: "checkbox", checked: chatBubble.checked, click: () => chatBubble.onToggle(!chatBubble.checked) }] } : roles.window;
  const appMenu = {
    label: app.name,
    submenu: [
      role(t, "about", "native.role.about", { app: app.name }),
      settings,
      ...(isMac && openMedia ? [{ id: "open-media", label: t("native.menu.openMedia"), type: "checkbox", checked: openMedia.checked, click: () => openMedia.onToggle(!openMedia.checked) }] : []),
      // Show and tell, while it runs: the crosshair without the keys.
      ...(pointAt ? [{ id: "point-at-something", label: t("native.menu.pointAt"), click: () => pointAt() }] : []),
      ...fileItems,
      ...atLogin,
      { type: "separator" },
      role(t, "hide", "native.role.hide", { app: app.name }),
      role(t, "hideOthers", "native.role.hideOthers"),
      role(t, "unhide", "native.role.unhide"),
      { type: "separator" },
      role(t, "quit", "native.role.quitApp", { app: app.name }),
    ],
  };
  const template = [
    ...(isMac ? [appMenu] : []),
    file,
    roles.edit,
    ...(home && !others.length ? [] : [server]),
    roles.view,
    window,
  ];
  return Menu.buildFromTemplate(template);
}
