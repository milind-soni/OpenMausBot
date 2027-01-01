import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { name: "OpenMausBot" },
  Menu: { buildFromTemplate: (template) => template },
}));

import { readFileSync } from "node:fs";
import nativeText from "./native-text.cjs";
import { createChatBubble } from "./chat-bubble.mjs";
import { buildApplicationMenu } from "./menu.mjs";
import { installPlacePage } from "./place-page.mjs";
import { placeRowsKey } from "./server-menu-places.mjs";

describe("buildApplicationMenu", () => {
  const originalPlatform = process.platform;

  function withPlatform(platform, fn) {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    try {
      return fn();
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    }
  }

  const environments = [{ id: "x", name: "X", origin: "http://localhost" }];
  const build = (platform, overrides = {}) =>
    withPlatform(platform, () =>
      buildApplicationMenu({
        environments,
        activeId: "x",
        onSwitch: vi.fn(),
        onAddFromClipboard: vi.fn(),
        onForget: vi.fn(),
        ...overrides,
      }),
    );

  it("only offers media copies on the Mac and sends an explicit preference", () => {
    const openMedia = { checked: false, onToggle: vi.fn() };
    const item = platform => build(platform, { openMedia })[0].submenu.find(entry => entry.id === "open-media");
    expect(item("linux")).toBeUndefined();
    expect(item("darwin")).toMatchObject({ type: "checkbox", checked: false });
    item("darwin").click();
    expect(openMedia.onToggle).toHaveBeenCalledWith(true);
  });

  it.each(["darwin", "linux", "win32"])("lists a saved local environment by its folder, so switching servers never fails on %s", platform => {
    const onSwitch = vi.fn();
    const local = { id: "e1", kind: "local", name: "Work", dataDir: "/Users/me/.openmausbot-work" };
    const tailnet = { id: "t1", name: "Mac mini", origin: "https://mac-mini.tail1f3f14.ts.net" };
    const template = build(platform, { environments: [local, tailnet], activeId: "t1", onSwitch });
    const items = template.find(entry => entry.label === "Server").submenu;
    expect(items.find(entry => entry.label === "Work — /Users/me/.openmausbot-work")).toMatchObject({ checked: false });
    expect(items.find(entry => entry.label === "Mac mini — mac-mini.tail1f3f14.ts.net")).toMatchObject({ checked: true });
    items.find(entry => entry.label.startsWith("Work")).click();
    expect(onSwitch).toHaveBeenCalledWith("e1");
  });

  it("builds the Server list from the window's own places, the tabs' list: the same places in the same order, each opened by its id", () => {
    const onSwitch = vi.fn();
    const saved = [{ id: "studio", name: "Studio", origin: "https://studio.example.test" }, { id: "vps", name: "Office", origin: "http://10.0.0.4:8799" }];
    const places = [
      { id: "local", name: "This computer", kind: "computer", opens: true, active: true },
      { id: "profile:work", name: "Work", kind: "computer", named: true, opens: true },
      { id: "vps", name: "Office", kind: "server", opens: true },
      { id: "studio", name: "Studio", kind: "cloud", opens: true },
      { id: "pending:c-new", name: "New Cloud", kind: "cloud", opens: true },
      { id: "signed-in:s-mini", name: "Mac mini", kind: "server", opens: false },
      { id: "other", name: "Their Cloud", kind: "cloud", opens: true, group: "acct-2" },
    ];
    const items = build("darwin", { environments: saved, activeId: "local", places, onSwitch, sublabels: { studio: "Always on" } }).find(entry => entry.label === "Server").submenu;
    const list = items.slice(0, items.findIndex(entry => entry.id === "organization-sign-in") - 1);
    expect(list.map(entry => (entry.type === "separator" ? "—" : `${entry.label}${entry.checked ? " ✓" : ""}`))).toEqual([
      "This computer ✓", "Work", "Office — 10.0.0.4:8799", "Studio — Always on", "New Cloud", "—", "Their Cloud"]);
    expect(list.filter(entry => entry.type !== "separator").every(entry => entry.type === "radio")).toBe(true);
    list.find(entry => entry.label === "Work").click();
    list.find(entry => entry.label === "New Cloud").click();
    expect(onSwitch.mock.calls).toEqual([["profile:work"], ["pending:c-new"]]);
    const noLocal = build("darwin", { environments: saved, activeId: "vps", places, localPlace: false }).find(entry => entry.label === "Server").submenu;
    expect(noLocal[0].label, "This computer is left out where it is no place of its own; a workspace of its own stays").toBe("Work");
  });

  it("a workspace saved by its folder, which the tabs don't list, stays on the Server list after This computer's, checked while it is on screen", () => {
    const onSwitch = vi.fn();
    const saved = [{ id: "second", kind: "local", name: "Second", dataDir: "/tmp/x" }, { id: "studio", name: "Studio", origin: "https://studio.example.test" }];
    const places = [
      { id: "local", name: "This computer", kind: "computer", opens: true },
      { id: "profile:work", name: "Work", kind: "computer", named: true, opens: true },
      { id: "studio", name: "Studio", kind: "cloud", opens: true },
    ];
    const rows = (input) => build("darwin", input).find(entry => entry.label === "Server").submenu.filter(entry => entry.type === "radio").map(entry => `${entry.label}${entry.checked ? " ✓" : ""}`);
    expect(rows({ environments: saved, activeId: "second", places, onSwitch })).toEqual(["This computer", "Work", "Second — /tmp/x ✓", "Studio — studio.example.test"]);
    const items = build("darwin", { environments: saved, activeId: "second", places, onSwitch }).find(entry => entry.label === "Server").submenu;
    items.find(entry => entry.label?.startsWith("Second")).click();
    expect(onSwitch).toHaveBeenCalledWith("second");
    expect(rows({ environments: saved, activeId: "studio", places: places.map(place => (place.id === "studio" ? { ...place, active: true } : place)) })).toEqual(["This computer", "Work", "Second — /tmp/x", "Studio — studio.example.test ✓"]);
    expect(rows({ environments: saved, activeId: "second", places: places.slice(2), localPlace: false }), "first when This computer isn't listed").toEqual(["Second — /tmp/x ✓", "Studio — studio.example.test"]);
    expect(rows({ environments: [saved[1]], activeId: "local", places: places.map(place => (place.id === "local" ? { ...place, active: true } : place)) })).toEqual(["This computer ✓", "Work", "Studio — studio.example.test"]);
  });

  it("the Server list is built again only when a row it shows changes: not for a Cloud's setup progress, a switch under way or a place it doesn't list", () => {
    const places = [{ id: "local", name: "This computer", kind: "computer", opens: true, active: true }, { id: "pending:c1", name: "New", kind: "cloud", opens: true, progress: 0.2 }, { id: "signed-in:s", name: "Mini", kind: "server", opens: false }];
    const key = placeRowsKey(places);
    expect(placeRowsKey(places.map(place => (place.progress === undefined ? place : { ...place, progress: 0.6, settling: "Ada" }))), "progress").toBe(key);
    expect(placeRowsKey(places.map(place => (place.opens ? place : { ...place, offline: true }))), "a place the list doesn't show").toBe(key);
    expect(placeRowsKey(places.map(place => (place.id === "local" ? { ...place, attention: true } : place))), "a dot the list doesn't show").toBe(key);
    expect(placeRowsKey(places.map(place => ({ ...place, active: place.id === "pending:c1" || undefined }))), "another place on screen").not.toBe(key);
    expect(placeRowsKey(places.map(place => (place.id === "pending:c1" ? { ...place, name: "Renamed" } : place))), "a new name").not.toBe(key);
    expect(placeRowsKey(places.slice(0, 1)), "a place gone").not.toBe(key);
    expect(placeRowsKey([...places, { id: "other", name: "Theirs", kind: "cloud", opens: true, group: "acct-2" }]), "a place come").not.toBe(key);
  });

  it("once My Cloud is home, the Server list is the window's other places, with Back to My Cloud for home", () => {
    const onSwitch = vi.fn();
    const saved = [{ id: "home", name: "My Cloud", origin: "https://home.example.test" }, { id: "vps", name: "Office", origin: "https://office.example.test" }];
    const places = [{ id: "profile:mac", name: "This computer", kind: "computer", opens: true }, { id: "home", name: "My Cloud", kind: "cloud", opens: true, active: true }, { id: "vps", name: "Office", kind: "server", opens: true }];
    const home = { origin: "https://home.example.test", onBack: vi.fn() };
    const items = build("darwin", { environments: saved, activeId: "home", places, onSwitch, home }).find(entry => entry.label === "Server").submenu;
    expect(items.filter(entry => entry.type === "radio").map(entry => entry.label)).toEqual(["This computer", "Office — office.example.test"]);
    items.find(entry => entry.label?.startsWith("Office")).click();
    expect(onSwitch).toHaveBeenCalledWith("vps");
    const alone = build("darwin", { environments: [saved[0]], activeId: "home", places: [places[1]], home });
    expect(alone.some(entry => entry.label === "Server"), "home alone: nothing to switch to").toBe(false);
  });

  it.each(["darwin", "linux", "win32"])("offers Open at Login on %s, in the app menu on macOS and the File menu elsewhere", (platform) => {
    const onToggle = vi.fn();
    const template = build(platform, { openAtLogin: { checked: false, onToggle } });
    const item = template[0].submenu.find((entry) => entry.id === "open-at-login");
    expect(template[0].label).toBe(platform === "darwin" ? "OpenMausBot" : "File");
    expect(item).toMatchObject({ label: "Open at Login", type: "checkbox", checked: false });
    item.click();
    expect(onToggle).toHaveBeenCalledWith(true);
    expect(build(platform).flatMap((menu) => menu.submenu ?? []).some((entry) => entry.id === "open-at-login")).toBe(false);
  });

  it.each(["darwin", "linux", "win32"])("offers Chat Bubble at the end of the Window menu on %s, only when main offers it", (platform) => {
    const onToggle = vi.fn();
    const windowMenu = (template) => template.find((menu) => menu.label === "Window").submenu;
    const items = windowMenu(build(platform, { chatBubble: { checked: true, onToggle } }));
    expect(items.at(-2)).toEqual({ type: "separator" });
    expect(items.at(-1)).toMatchObject({ id: "chat-bubble", label: "Chat Bubble", type: "checkbox", checked: true });
    items.at(-1).click();
    expect(onToggle).toHaveBeenCalledWith(false);
    expect(windowMenu(build(platform)).some((entry) => entry.id === "chat-bubble")).toBe(false);
  });

  it("macOS app menu wires an explicit Settings item to the settings callback", () => {
    const onOpenSettings = vi.fn();
    const template = build("darwin", { onOpenSettings });
    const item = template[0].submenu.find((entry) => entry.label === "Settings…");
    expect(item).toBeDefined();
    expect(item.accelerator).toBe("CmdOrCtrl+,");
    expect(item.click).toBeTypeOf("function");
    item.click();
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("offers Point at something under Settings only while Show and tell runs, and choosing it shows the crosshair", () => {
    const pointAt = vi.fn();
    const items = build("darwin", { pointAt })[0].submenu;
    const item = items.find((entry) => entry.id === "point-at-something");
    expect(item.label).toBe("Point at something");
    expect(items.indexOf(item)).toBe(items.findIndex((entry) => entry.label === "Settings…") + 1);
    item.click();
    expect(pointAt).toHaveBeenCalledTimes(1);
    expect(build("darwin")[0].submenu.some((entry) => entry.id === "point-at-something")).toBe(false);
  });

  it.each([["linux", false], ["linux", true], ["win32", false], ["win32", true]])(
    "registers Ctrl+, on %s with Open at Login present: %s",
    (platform, loginItem) => {
      const onOpenSettings = vi.fn();
      const template = build(platform, { onOpenSettings,
        openAtLogin: loginItem ? { checked: false, onToggle: vi.fn() } : null });
      const items = template.flatMap((menu) => menu.submenu ?? []).filter((item) => item.accelerator === "CmdOrCtrl+,");
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ label: "Settings…", visible: false });
      items[0].click();
      expect(onOpenSettings).toHaveBeenCalledTimes(1);
      expect(template.find((menu) => menu.role === "fileMenu").submenu).toContain(items[0]);
    },
  );

  const settingsFileItems = (template) => template.flatMap((menu) => (menu.submenu ?? []).filter((entry) => entry.id === "open-settings-file" || entry.id === "reload-settings").map((entry) => ({ menu: menu.label, entry })));

  it.each([["darwin", false], ["darwin", true], ["linux", false], ["linux", true], ["win32", false], ["win32", true]])(
    "offers Open Settings File and Reload Settings on %s (Open at Login: %s), beside Settings… on macOS and in the File menu elsewhere",
    (platform, loginItem) => {
      const onOpen = vi.fn(), onReload = vi.fn();
      const template = build(platform, { settingsFile: { enabled: true, onOpen, onReload }, openAtLogin: loginItem ? { checked: false, onToggle: vi.fn() } : null });
      const found = settingsFileItems(template);
      expect(found.map(({ menu, entry }) => [menu, entry.label, entry.enabled, entry.visible])).toEqual([
        [platform === "darwin" ? "OpenMausBot" : "File", "Open Settings File", true, undefined],
        [platform === "darwin" ? "OpenMausBot" : "File", "Reload Settings", true, undefined],
      ]);
      const submenu = template[0].submenu;
      if (platform === "darwin") {
        const at = submenu.findIndex((entry) => entry.label === "Settings…");
        expect(submenu.slice(at + 1, at + 3).map((entry) => entry.id)).toEqual(["open-settings-file", "reload-settings"]);
      } else {
        expect(submenu.slice(0, 3).map((entry) => entry.id ?? entry.type)).toEqual(["open-settings-file", "reload-settings", "separator"]);
        expect(submenu.filter((entry) => entry.visible !== false).at(-1).role).toBe("quit");
        expect(submenu.filter((entry) => entry.accelerator === "CmdOrCtrl+,")).toHaveLength(1);
      }
      found[0].entry.click();
      found[1].entry.click();
      expect(onOpen).toHaveBeenCalledOnce();
      expect(onReload).toHaveBeenCalledOnce();
    },
  );

  it.each(["darwin", "linux", "win32"])("greys both items out on %s while a Cloud, a team or another server is on screen", (platform) => {
    const template = build(platform, { settingsFile: { enabled: false, onOpen: vi.fn(), onReload: vi.fn() } });
    expect(settingsFileItems(template).map(({ entry }) => entry.enabled)).toEqual([false, false]);
    expect(settingsFileItems(build(platform))).toEqual([]);
  });

  it.each(["linux", "win32"])("does not add an app menu on %s", (platform) => {
    const template = build(platform);
    expect(template[0].role).toBe("fileMenu");
    for (const item of template) {
      expect(item.label).not.toBe("OpenMausBot");
    }
  });

  it.each(["darwin", "linux", "win32"])("offers native organisation sign-in while a hosted workspace is active on %s", platform => {
    const onOrganizationSignIn = vi.fn();
    const template = build(platform, { onOrganizationSignIn });
    const item = template.find(entry => entry.label === "Server").submenu.find(entry => entry.id === "organization-sign-in");
    expect(item.label).toBe("Sign in with your organization…");
    item.click();
    expect(onOrganizationSignIn).toHaveBeenCalledOnce();
  });

  it("mirrors Add a Cloud… under the saved servers only when main offers it, and names My Cloud's line", () => {
    const servers = [{ id: "cloud", name: "My Cloud", origin: "https://omb-u-1.fly.dev" }];
    const without = build("darwin", { environments: servers }).find(entry => entry.label === "Server").submenu;
    expect(without.some(entry => entry.id === "add-cloud")).toBe(false);
    expect(without.find(entry => entry.type === "radio" && entry.label.startsWith("My Cloud")).label).toBe("My Cloud — omb-u-1.fly.dev");
    const onAddCloud = vi.fn();
    const submenu = build("darwin", { environments: servers, onAddCloud, sublabels: { cloud: "Always on" } }).find(entry => entry.label === "Server").submenu;
    expect(submenu.map(entry => entry.id ?? entry.label ?? entry.type).slice(0, 4)).toEqual(["This computer", "My Cloud — Always on", "add-cloud", "separator"]);
    submenu.find(entry => entry.id === "add-cloud").click();
    expect(onAddCloud).toHaveBeenCalledOnce();
    expect(submenu.find(entry => entry.id === "add-cloud").label).toBe("Add a Cloud…");
  });

  it("once My Cloud is home, lists only the other saved servers with Back to My Cloud, and has no Server menu without any", () => {
    const home = { origin: "https://omb-t-1.fly.dev", onBack: vi.fn() };
    const cloud = { id: "c", name: "My Cloud", origin: home.origin };
    const office = { id: "o", name: "Office", origin: "https://office.example.test" };
    const alone = build("darwin", { environments: [cloud], activeId: "c", home });
    expect(alone.find((entry) => entry.label === "Server")).toBeUndefined();
    const onSwitch = vi.fn();
    const both = build("darwin", { environments: [cloud, office], activeId: "o", home, onSwitch });
    const items = both.find((entry) => entry.label === "Server").submenu.filter((entry) => entry.label);
    expect(items.map((entry) => entry.label)).toEqual(["Back to My Cloud", "Office — office.example.test", "Add Server from Copied Pairing Link…", "Forget “Office”"]);
    items[0].click();
    expect(home.onBack).toHaveBeenCalledOnce();
    expect(items.some((entry) => /This computer|organization|Add a Cloud|Connect to another computer/.test(entry.label))).toBe(false);
    const onCloud = build("darwin", { environments: [cloud, office], activeId: "c", home }).find((entry) => entry.label === "Server").submenu;
    expect(onCloud.find((entry) => entry.id === "back-to-my-cloud").enabled).toBe(false);
  });

  it("speaks Brazilian Portuguese: Servidor, Configurações… and This computer as the app names it", () => {
    const { t } = nativeText.createNativeText({ saved: "pt-br" });
    const pt = JSON.parse(readFileSync(new URL("../src/locales/pt-br.json", import.meta.url), "utf8"));
    const template = build("darwin", { t, activeId: "local", onAddCloud: vi.fn() });
    const server = template.find((entry) => entry.label === "Servidor");
    expect(server.submenu[0].label).toBe(pt["place.local"]);
    expect(server.submenu.find((entry) => entry.id === "add-cloud").label).toBe("Adicionar um Cloud…");
    expect(template[0].submenu.find((entry) => entry.accelerator === "CmdOrCtrl+,").label).toBe("Configurações…");
    expect(template[0].submenu.at(-1)).toEqual({ role: "quit", label: "Sair do app OpenMausBot" });
    expect(template.map((entry) => entry.label)).toEqual(["OpenMausBot", "Arquivo", "Editar", "Servidor", "Visualizar", "Janela"]);
    for (const platform of ["win32", "linux"]) expect(build(platform, { t })[0].submenu[0].label).toBe("Sair do OpenMausBot");
  });

  // Electron 43.7.9 lib/browser/api/menu-item-roles.ts: each role menu's default items, in order.
  const ELECTRON_DEFAULTS = {
    darwin: {
      fileMenu: ["close"],
      editMenu: ["undo", "redo", "-", "cut", "copy", "paste", "pasteAndMatchStyle", "delete", "selectAll", "-",
        ["showSubstitutions", "-", "toggleSmartQuotes", "toggleSmartDashes", "toggleTextReplacement"], ["startSpeaking", "stopSpeaking"]],
      viewMenu: ["reload", "forceReload", "toggleDevTools", "-", "resetZoom", "zoomIn", "zoomOut", "-", "togglefullscreen"],
      windowMenu: ["minimize", "zoom", "-", "front"],
    },
    win32: {
      fileMenu: ["quit"],
      editMenu: ["undo", "redo", "-", "cut", "copy", "paste", "delete", "-", "selectAll"],
      viewMenu: ["reload", "forceReload", "toggleDevTools", "-", "resetZoom", "zoomIn", "zoomOut", "-", "togglefullscreen"],
      windowMenu: ["minimize", "zoom", "close"],
    },
  };
  ELECTRON_DEFAULTS.linux = ELECTRON_DEFAULTS.win32;
  // Reload, Developer Tools and zoom are the place page's own items (id: the role they stand in for), not roles.
  const roles = (items) => items.filter((item) => item.visible !== false).map((item) => (item.type === "separator" ? "-" : item.submenu ? roles(item.submenu) : item.role ?? item.id));
  const labelled = (items) => items.flatMap((item) => (item.type === "separator" ? [] : [item, ...(item.submenu ? labelled(item.submenu) : [])]));

  it.each(["darwin", "win32", "linux"])("writes out Electron's own role menus on %s, each item with a label", (platform) => {
    const template = build(platform);
    for (const [role, expected] of Object.entries(ELECTRON_DEFAULTS[platform])) {
      const menu = template.find((entry) => entry.role === role);
      expect(roles(menu.submenu), role).toEqual(expected);
    }
    const items = labelled(template);
    expect(items.filter((item) => typeof item.label !== "string" || !item.label)).toEqual([]);
    expect(items.filter((item) => item.role).length).toBeGreaterThan(15);
  });

  it.each([["win32", true], ["linux", true], ["darwin", false]])("zooms in with Ctrl+= too on %s, without a second visible Zoom In", (platform, extra) => {
    const view = build(platform).find((entry) => entry.role === "viewMenu").submenu;
    const zoomIn = view.filter((entry) => entry.label === "Zoom In").map(({ click, ...entry }) => ({ ...entry, click: typeof click }));
    expect(zoomIn.filter((entry) => entry.visible !== false)).toEqual([{ id: "zoomIn", label: "Zoom In", accelerator: "CommandOrControl+Plus", click: "function" }]);
    expect(zoomIn.filter((entry) => entry.accelerator === "CommandOrControl+=")).toEqual(extra ? [{ id: "zoomInEquals", label: "Zoom In", accelerator: "CommandOrControl+=", click: "function", visible: false }] : []);
  });

  // Electron 43's role accelerators (menu-item-roles.ts), kept on the items that replaced the roles.
  it.each([["darwin", "Alt+Command+I"], ["win32", "Ctrl+Shift+I"], ["linux", "Ctrl+Shift+I"]])("keeps each page command's role key on %s", (platform, devTools) => {
    const view = build(platform).find((entry) => entry.role === "viewMenu").submenu.filter((entry) => entry.visible !== false && entry.id);
    expect(Object.fromEntries(view.map((entry) => [entry.id, entry.accelerator]))).toEqual({ reload: "CmdOrCtrl+R", forceReload: "Shift+CmdOrCtrl+R",
      toggleDevTools: devTools, resetZoom: "CommandOrControl+0", zoomIn: "CommandOrControl+Plus", zoomOut: "CommandOrControl+-" });
    expect(view.filter((entry) => entry.role)).toEqual([]);
  });

  it("acts on the page place-page.mjs names: the focused page, or for reload and DevTools the page a focused DevTools inspects", () => {
    const page = { zoomLevel: 1, reload: vi.fn(), reloadIgnoringCache: vi.fn(), toggleDevTools: vi.fn() };
    const devTools = { zoomLevel: 2 };
    page.devToolsWebContents = devTools;
    let focused = page;
    installPlacePage({ window: () => null, webContents: { getFocusedWebContents: () => focused, getAllWebContents: () => [page, devTools] } });
    const view = Object.fromEntries(build("darwin").find((entry) => entry.role === "viewMenu").submenu.filter((entry) => entry.id).map((entry) => [entry.id, entry]));
    view.zoomIn.click(); view.zoomIn.click(); view.zoomOut.click();
    expect(page.zoomLevel).toBe(1.5);
    view.resetZoom.click();
    expect(page.zoomLevel).toBe(0);
    focused = devTools;
    view.reload.click(); view.forceReload.click(); view.toggleDevTools.click(); view.zoomIn.click();
    expect([page.reload, page.reloadIgnoringCache, page.toggleDevTools].map((fn) => fn.mock.calls.length)).toEqual([1, 1, 1]);
    expect([page.zoomLevel, devTools.zoomLevel]).toEqual([0, 2.5]);
    focused = null;
    view.reload.click(); view.zoomIn.click();
    expect(page.reload).toHaveBeenCalledOnce();
    installPlacePage({ window: () => null });
  });

  it.each([["the focused page's zoom", false], ["the app's own zoom", true]])("leaves the chat bubble's fixed-size page out of Zoom In and Zoom Out with %s", (_name, own) => {
    const made = [];
    class FakeBrowserWindow {
      constructor() { this.webContents = { on: () => {}, setWindowOpenHandler: () => {}, zoomLevel: 0 }; made.push(this); }
      on() {} setAlwaysOnTop() {} setVisibleOnAllWorkspaces() {} getBounds() { return { x: 0, y: 0, width: 120, height: 48 }; } loadURL() { return Promise.resolve(); } isDestroyed() { return false; }
    }
    const area = { x: 0, y: 0, width: 800, height: 600 };
    createChatBubble({ BrowserWindow: FakeBrowserWindow, screen: { getPrimaryDisplay: () => ({ id: 1, workArea: area }), getAllDisplays: () => [] },
      nativeImage: { createFromPath: () => ({ isEmpty: () => false, resize: () => ({ toPNG: () => Buffer.from("png") }) }) }, iconPath: "icon.png",
      store: { read: () => ({}), write: () => {} }, platform: "linux" }).set(true);
    const page = made[0].webContents;
    page.zoomLevel = 0.5;
    installPlacePage({ window: () => null, webContents: { getFocusedWebContents: () => page, getAllWebContents: () => [page] } });
    const zoom = own ? { zoomIn: vi.fn(), zoomOut: vi.fn(), reset: vi.fn() } : null;
    const view = Object.fromEntries(build("linux", { zoom }).find((entry) => entry.role === "viewMenu").submenu.filter((entry) => entry.id).map((entry) => [entry.id, entry]));
    for (const item of [view.zoomIn, view.zoomInEquals, view.zoomOut]) item.click(item, made[0]);
    expect(page.zoomLevel).toBe(0.5);
    view.resetZoom.click(view.resetZoom, made[0]);
    expect(page.zoomLevel).toBe(0);
    if (zoom) expect(Object.values(zoom).flatMap((call) => call.mock.calls)).toEqual([]);
    installPlacePage({ window: () => null });
  });

  it.each([["win32", true], ["linux", true], ["darwin", false]])("routes the View menu's zoom through the app's own zoom on %s, with the roles' keys", (platform, extra) => {
    const zoom = { zoomIn: vi.fn(), zoomOut: vi.fn(), reset: vi.fn() };
    const view = build(platform, { zoom }).find((entry) => entry.role === "viewMenu").submenu;
    const items = view.filter((entry) => entry.click && ["Actual Size", "Zoom In", "Zoom Out"].includes(entry.label));
    expect(items.map(({ label, accelerator, visible }) => ({ label, accelerator, ...(visible === false ? { visible } : {}) }))).toEqual([
      { label: "Actual Size", accelerator: "CommandOrControl+0" },
      { label: "Zoom In", accelerator: "CommandOrControl+Plus" },
      ...(extra ? [{ label: "Zoom In", accelerator: "CommandOrControl+=", visible: false }] : []),
      { label: "Zoom Out", accelerator: "CommandOrControl+-" },
    ]);
    expect(view.filter((entry) => ["resetZoom", "zoomIn", "zoomOut"].includes(entry.role))).toEqual([]);
    const focused = { id: "focused window" };
    for (const item of items) item.click(item, focused);
    expect([zoom.reset.mock.calls, zoom.zoomIn.mock.calls, zoom.zoomOut.mock.calls]).toEqual([[[focused]], extra ? [[focused], [focused]] : [[focused]], [[focused]]]);
  });

  it("keeps Electron's English labels for every role item in English", () => {
    const english = { close: "Close Window", undo: "Undo", redo: "Redo", cut: "Cut", copy: "Copy", paste: "Paste", pasteAndMatchStyle: "Paste and Match Style",
      delete: "Delete", selectAll: "Select All", showSubstitutions: "Show Substitutions", toggleSmartQuotes: "Smart Quotes", toggleSmartDashes: "Smart Dashes",
      toggleTextReplacement: "Text Replacement", startSpeaking: "Start Speaking", stopSpeaking: "Stop Speaking", reload: "Reload", forceReload: "Force Reload",
      toggleDevTools: "Toggle Developer Tools", resetZoom: "Actual Size", zoomIn: "Zoom In", zoomOut: "Zoom Out", togglefullscreen: "Toggle Full Screen",
      minimize: "Minimize", zoom: "Zoom", front: "Bring All to Front", about: "About OpenMausBot", hide: "Hide OpenMausBot", hideOthers: "Hide Others",
      unhide: "Show All", quit: "Quit OpenMausBot" };
    for (const item of labelled(build("darwin")).filter((entry) => (entry.role ? !entry.role.endsWith("Menu") : Object.hasOwn(english, entry.id ?? "")))) expect(item.label, item.role ?? item.id).toBe(english[item.role ?? item.id]);
    expect(build("win32")[0].submenu[0].label).toBe("Exit");
    expect(build("linux")[0].submenu[0].label).toBe("Quit");
    expect(build("linux").find((entry) => entry.role === "windowMenu").submenu.at(-1).label).toBe("Close");
  });
});
