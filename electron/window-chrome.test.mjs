import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import buttonLayoutMod from "./gnome-button-layout.cjs";
import symbolicIconsMod from "./gnome-symbolic-icons.cjs";

const { normalizeButtonLayout } = buttonLayoutMod;
const { iconSearchDirs, resolveThemeChainAsync } = symbolicIconsMod;

import {
  DEFAULT_BUTTON_LAYOUT,
  FALLBACK_WINDOW_ICONS,
  MAX_INDEX_THEME_BYTES,
  MAX_STDOUT_BUFFER_BYTES,
  MAX_SVG_BYTES,
  createLinuxCsdMonitor,
  detectLinuxDesktop,
  isGnomeDesktop,
  isPortalSettingRelevant,
  isSafeSvgDataUri,
  lightsInBar,
  loadGnomeWindowIcons,
  loadGnomeWindowIconsAsync,
  normalizeWindowControlsIcons,
  parseGnomeButtonLayout,
  parseIndexTheme,
  parsePortalSettings,
  readGnomeButtonLayout,
  readGnomeDesktopSettings,
  readGnomeDesktopSettingsAsync,
  readSafeTextFileAsync,
  readSafeTextFileSync,
  resolveGsettingsBin,
  resolveThemeChain,
  svgToDataUri,
  toggleMaximizeWindow,
  validateSymbolicSvg,
  windowBackground,
  windowChromeOptions,
} from "./window-chrome.mjs";

const GNOME_ENV = { XDG_CURRENT_DESKTOP: "GNOME" };

describe("window chrome", () => {
  it("uses inset traffic lights on macOS", () => {
    expect(windowChromeOptions("darwin")).toEqual({
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { x: 12, y: 13 },
    });
  });

  it("centres the traffic lights in the frame's 40px top bar, and in an older page's 28px one", () => {
    expect(lightsInBar(40)).toEqual({ x: 12, y: 13 });
    expect(lightsInBar(undefined), "an older page doesn't say its bar's height").toEqual({ x: 12, y: 7 });
    expect(lightsInBar(400), "never lower than this release's bar").toEqual({ x: 12, y: 13 });
  });

  it("hides the native title bar on Windows and uses frameless CSD only on Linux GNOME", () => {
    expect(windowChromeOptions("win32")).toEqual({
      titleBarStyle: "hidden",
    });
    expect(windowChromeOptions("linux", true, GNOME_ENV)).toEqual({
      frame: false,
      autoHideMenuBar: true,
      transparent: false,
      hasShadow: true,
      roundedCorners: true,
    });
    for (const env of [
      { XDG_CURRENT_DESKTOP: "KDE" },
      { XDG_CURRENT_DESKTOP: "XFCE" },
      { XDG_CURRENT_DESKTOP: "sway" },
      { XDG_CURRENT_DESKTOP: "Hyprland" },
      { XDG_CURRENT_DESKTOP: "i3" },
      {},
    ]) {
      expect(windowChromeOptions("linux", true, env)).toEqual({});
    }
  });

  it("keeps unknown platforms native", () => {
    expect(windowChromeOptions("freebsd")).toEqual({});
  });

  it("with the frame turned off, opens macOS's traffic lights where the frame-less window keeps them, and gives Windows and Linux GNOME their own title bar back", () => {
    expect(windowChromeOptions("darwin", false)).toEqual({ titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 16 } });
    expect(windowChromeOptions("win32", false), "the system's title bar and caption buttons").toEqual({});
    expect(windowChromeOptions("linux", false, GNOME_ENV), "the system's title bar and caption buttons").toEqual({});
  });

  it("exits fullscreen on toggleMaximizeWindow before toggling maximized state", () => {
    const fullWin = {
      isFullScreen: vi.fn(() => true),
      setFullScreen: vi.fn(),
      isMaximized: vi.fn(() => false),
      maximize: vi.fn(),
      unmaximize: vi.fn(),
    };
    toggleMaximizeWindow(fullWin);
    expect(fullWin.setFullScreen).toHaveBeenCalledWith(false);
    expect(fullWin.maximize).not.toHaveBeenCalled();
    expect(fullWin.unmaximize).not.toHaveBeenCalled();

    const maxWin = {
      isFullScreen: vi.fn(() => false),
      setFullScreen: vi.fn(),
      isMaximized: vi.fn(() => true),
      maximize: vi.fn(),
      unmaximize: vi.fn(),
    };
    toggleMaximizeWindow(maxWin);
    expect(maxWin.unmaximize).toHaveBeenCalledOnce();
    expect(maxWin.maximize).not.toHaveBeenCalled();

    const normalWin = {
      isFullScreen: vi.fn(() => false),
      setFullScreen: vi.fn(),
      isMaximized: vi.fn(() => false),
      maximize: vi.fn(),
      unmaximize: vi.fn(),
    };
    toggleMaximizeWindow(normalWin);
    expect(normalWin.maximize).toHaveBeenCalledOnce();
    expect(normalWin.unmaximize).not.toHaveBeenCalled();
  });

  it("paints the light or dark canvas before the renderer loads", () => {
    expect(windowBackground(true)).toBe("#121212");
    expect(windowBackground(false)).toBe("#fcfcfc");
  });
});

describe("GNOME button layout and XDG Portal settings", () => {
  it("parses standard GNOME button-layout strings", () => {
    expect(parseGnomeButtonLayout("':minimize,maximize,close'\n")).toEqual({
      left: [],
      right: ["minimize", "maximize", "close"],
    });
    expect(parseGnomeButtonLayout("':close'")).toEqual({
      left: [],
      right: ["close"],
    });
    expect(parseGnomeButtonLayout("'appmenu:close'")).toEqual({
      left: [],
      right: ["close"],
    });
    expect(parseGnomeButtonLayout("'close,minimize,maximize:'")).toEqual({
      left: ["close", "minimize", "maximize"],
      right: [],
    });
    expect(parseGnomeButtonLayout("'close:minimize,maximize'")).toEqual({
      left: ["close"],
      right: ["minimize", "maximize"],
    });
    expect(parseGnomeButtonLayout("'icon,menu:minimize,maximize,close'")).toEqual({
      left: [],
      right: ["minimize", "maximize", "close"],
    });
  });

  it("deduplicates buttons, normalizes case/whitespace, preserves explicit empty layouts, and falls back on malformed input", () => {
    expect(parseGnomeButtonLayout(" ' Close , close : Minimize , close , MAXIMIZE ' ")).toEqual({
      left: ["close"],
      right: ["minimize", "maximize"],
    });
    for (const empty of [":", "':'", "'appmenu:'", " ' : ' "]) {
      expect(parseGnomeButtonLayout(empty)).toEqual({ left: [], right: [] });
    }
    expect(normalizeButtonLayout({ left: [], right: [] })).toEqual({ left: [], right: [] });
    expect(normalizeButtonLayout({})).toEqual(DEFAULT_BUTTON_LAYOUT);
    for (const bad of ["", "''", "close", null, undefined, 42]) {
      expect(parseGnomeButtonLayout(bad)).toEqual(DEFAULT_BUTTON_LAYOUT);
    }
  });

  it("parses XDG Desktop Portal Settings.ReadAll GVariant output", () => {
    const portalOutput = `({'org.gnome.desktop.interface': {'clock-format': <'24h'>, 'icon-theme': <'Papirus-Dark'>, 'gtk-theme': <'Adwaita'>}, 'org.gnome.desktop.wm.preferences': {'focus-mode': <'click'>, 'button-layout': <'appmenu:close'>}},)`;
    expect(parsePortalSettings(portalOutput)).toEqual({
      buttonLayout: "appmenu:close",
      iconTheme: "Papirus-Dark",
    });
    expect(parsePortalSettings(`({'org.gnome.desktop.wm.preferences': {'button-layout': <"close,minimize:">}},)`)).toEqual({
      buttonLayout: "close,minimize:",
      iconTheme: null,
    });
    expect(parsePortalSettings("")).toEqual({ buttonLayout: null, iconTheme: null });
    expect(parsePortalSettings(null)).toEqual({ buttonLayout: null, iconTheme: null });
  });

  it("prefers /usr/bin/gsettings over PATH-shadowed gsettings", () => {
    expect(resolveGsettingsBin({ existsSync: (p) => p === "/usr/bin/gsettings" })).toBe("/usr/bin/gsettings");
    expect(resolveGsettingsBin({ existsSync: () => false })).toBe("gsettings");
  });

  it("reads Portal first and falls back to gsettings asynchronously and synchronously", async () => {
    const portalResult = `({'org.gnome.desktop.interface': {'icon-theme': <'Yaru'>}, 'org.gnome.desktop.wm.preferences': {'button-layout': <'close,minimize,maximize:'>}},)`;
    const execPortal = vi.fn(() => portalResult);
    const execGsettings = vi.fn();
    expect(readGnomeDesktopSettings({
      platform: "linux",
      env: { XDG_CURRENT_DESKTOP: "ubuntu:GNOME" },
      execPortal,
      execGsettings,
    })).toEqual({
      buttonLayout: { left: ["close", "minimize", "maximize"], right: [] },
      iconTheme: "Yaru",
    });
    expect(execGsettings).not.toHaveBeenCalled();

    const asyncPortal = vi.fn(async () => portalResult);
    const asyncGsettings = vi.fn();
    expect(await readGnomeDesktopSettingsAsync({
      platform: "linux",
      env: { XDG_CURRENT_DESKTOP: "ubuntu:GNOME" },
      execPortal: asyncPortal,
      execGsettings: asyncGsettings,
    })).toEqual({
      buttonLayout: { left: ["close", "minimize", "maximize"], right: [] },
      iconTheme: "Yaru",
    });
    expect(asyncGsettings).not.toHaveBeenCalled();

    const failingPortal = vi.fn(async () => { throw new Error("portal unavailable"); });
    const gsettingsFallback = vi.fn(async (_schema, key) => (key === "button-layout" ? "'appmenu:close'\n" : "'Adwaita'\n"));
    expect(await readGnomeDesktopSettingsAsync({
      platform: "linux",
      env: GNOME_ENV,
      execPortal: failingPortal,
      execGsettings: gsettingsFallback,
    })).toEqual({
      buttonLayout: { left: [], right: ["close"] },
      iconTheme: "Adwaita",
    });
    expect(gsettingsFallback).toHaveBeenCalledTimes(2);

    const nonGnomePortal = vi.fn(async () => portalResult);
    expect(await readGnomeDesktopSettingsAsync({
      platform: "linux",
      env: { XDG_CURRENT_DESKTOP: "KDE" },
      execPortal: nonGnomePortal,
      execGsettings: gsettingsFallback,
    })).toEqual({
      buttonLayout: DEFAULT_BUTTON_LAYOUT,
      iconTheme: null,
    });
    expect(nonGnomePortal).not.toHaveBeenCalled();
  });

  it("detects GNOME sessions case-insensitively via detectLinuxDesktop and isGnomeDesktop", () => {
    expect(detectLinuxDesktop({ XDG_CURRENT_DESKTOP: "GNOME" })).toBe("gnome");
    expect(detectLinuxDesktop({ XDG_CURRENT_DESKTOP: "ubuntu:GNOME" })).toBe("gnome");
    expect(detectLinuxDesktop({ XDG_SESSION_DESKTOP: "gnome" })).toBe("gnome");
    expect(detectLinuxDesktop({ DESKTOP_SESSION: "ubuntu-gnome" })).toBe("gnome");
    expect(detectLinuxDesktop({ XDG_CURRENT_DESKTOP: "KDE" })).toBeNull();
    expect(detectLinuxDesktop({ XDG_CURRENT_DESKTOP: "Hyprland" })).toBeNull();
    expect(detectLinuxDesktop({})).toBeNull();

    expect(isGnomeDesktop({ XDG_CURRENT_DESKTOP: "GNOME" })).toBe(true);
    expect(isGnomeDesktop({ XDG_CURRENT_DESKTOP: "ubuntu:GNOME" })).toBe(true);
    expect(isGnomeDesktop({ XDG_CURRENT_DESKTOP: "GNOME-Classic:GNOME" })).toBe(true);
    expect(isGnomeDesktop({ XDG_SESSION_DESKTOP: "gnome" })).toBe(true);
    expect(isGnomeDesktop({ DESKTOP_SESSION: "gnome-wayland" })).toBe(true);
    expect(isGnomeDesktop({ DESKTOP_SESSION: "ubuntu-gnome" })).toBe(true);
    expect(isGnomeDesktop({ XDG_CURRENT_DESKTOP: "KDE" })).toBe(false);
    expect(isGnomeDesktop({ XDG_CURRENT_DESKTOP: "XFCE" })).toBe(false);
    expect(isGnomeDesktop({ XDG_CURRENT_DESKTOP: "sway" })).toBe(false);
    expect(isGnomeDesktop({ XDG_CURRENT_DESKTOP: "Hyprland" })).toBe(false);
    expect(isGnomeDesktop({ XDG_CURRENT_DESKTOP: "i3" })).toBe(false);
    expect(isGnomeDesktop({})).toBe(false);
  });

  it("reads gsettings on Linux GNOME and falls back cleanly on non-GNOME or errors", () => {
    const exec = vi.fn(() => "'close,minimize,maximize:'\n");
    expect(readGnomeButtonLayout({ platform: "linux", env: { XDG_CURRENT_DESKTOP: "ubuntu:GNOME" }, exec })).toEqual({
      left: ["close", "minimize", "maximize"],
      right: [],
    });
    expect(exec).toHaveBeenCalledOnce();

    exec.mockClear();
    expect(readGnomeButtonLayout({ platform: "linux", env: { XDG_CURRENT_DESKTOP: "KDE" }, exec })).toEqual(DEFAULT_BUTTON_LAYOUT);
    expect(readGnomeButtonLayout({ platform: "darwin", env: GNOME_ENV, exec })).toEqual(DEFAULT_BUTTON_LAYOUT);
    expect(exec).not.toHaveBeenCalled();

    const failing = vi.fn(() => { throw new Error("ENOENT"); });
    expect(readGnomeButtonLayout({ platform: "linux", env: GNOME_ENV, exec: failing })).toEqual(DEFAULT_BUTTON_LAYOUT);
  });
});

describe("GNOME symbolic SVG loader, file safety checks, and data URI validation", () => {
  const SAMPLE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><path d="M2 2h12v12H2z"/></svg>';

  it("validates safe symbolic SVGs and rejects dangerous or invalid markup", () => {
    expect(validateSymbolicSvg(SAMPLE_SVG)).toBe(SAMPLE_SVG);
    const uri = svgToDataUri(SAMPLE_SVG);
    expect(uri).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(isSafeSvgDataUri(uri)).toBe(true);

    for (const bad of [
      "",
      "not svg",
      '<svg><script>alert(1)</script></svg>',
      '<svg onload="alert(1)"></svg>',
      '<svg><foreignObject></foreignObject></svg>',
      '<!DOCTYPE svg [<!ENTITY xxe "boom">]><svg></svg>',
      '<svg><a href="javascript:alert(1)"></a></svg>',
      `<svg>${"a".repeat(70_000)}</svg>`,
    ]) {
      expect(validateSymbolicSvg(bad)).toBeNull();
      expect(svgToDataUri(bad)).toBeNull();
    }
    expect(isSafeSvgDataUri("https://evil.example/icon.svg")).toBe(false);
    expect(isSafeSvgDataUri("data:text/html;base64,PHNjcmlwdD4=")).toBe(false);
  });

  it("parses index.theme, follows inheritance safely, and validates stat/size/symlinks before reading", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omb-icons-test-"));
    try {
      const dataDir = path.join(tmpRoot, "share");
      const iconsDir = path.join(dataDir, "icons");
      const outsideFile = path.join(tmpRoot, "outside.svg");
      fs.writeFileSync(outsideFile, SAMPLE_SVG, "utf8");

      const customIndex = path.join(iconsDir, "Custom", "index.theme");
      const parentIndex = path.join(iconsDir, "Parent", "index.theme");
      const closePath = path.join(iconsDir, "Custom", "symbolic", "ui", "window-close-symbolic.svg");
      const minTarget = path.join(iconsDir, "Parent", "symbolic", "actions", "real-minimize.svg");
      const minLink = path.join(iconsDir, "Parent", "symbolic", "actions", "window-minimize-symbolic.svg");
      const maxEscapeLink = path.join(iconsDir, "Custom", "symbolic", "ui", "window-maximize-symbolic.svg");
      const restoreOversized = path.join(iconsDir, "Custom", "symbolic", "ui", "window-restore-symbolic.svg");
      const dirAsFile = path.join(iconsDir, "Custom", "symbolic", "actions", "window-restore-symbolic.svg");
      const hugeThemeIndex = path.join(iconsDir, "HugeTheme", "index.theme");

      fs.mkdirSync(path.dirname(closePath), { recursive: true });
      fs.mkdirSync(path.dirname(minTarget), { recursive: true });
      fs.mkdirSync(dirAsFile, { recursive: true });
      fs.mkdirSync(path.dirname(hugeThemeIndex), { recursive: true });

      fs.writeFileSync(customIndex, "[Icon Theme]\nName=Custom\nInherits=Parent,../escape\nDirectories=symbolic/ui,../bad\n\n[symbolic/ui]\nSize=16\n", "utf8");
      fs.writeFileSync(parentIndex, "[Icon Theme]\nName=Parent\nInherits=Custom,Adwaita\nDirectories=symbolic/actions\n", "utf8");
      fs.writeFileSync(closePath, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M1 1l14 14"/></svg>', "utf8");
      fs.writeFileSync(minTarget, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M2 12h12v2H2z"/></svg>', "utf8");
      fs.symlinkSync(minTarget, minLink);
      fs.symlinkSync(outsideFile, maxEscapeLink);
      fs.writeFileSync(restoreOversized, `<svg>${"x".repeat(MAX_SVG_BYTES + 10)}</svg>`, "utf8");
      fs.writeFileSync(hugeThemeIndex, `[Icon Theme]\nInherits=Custom\n#${"a".repeat(MAX_INDEX_THEME_BYTES + 10)}`, "utf8");

      expect(parseIndexTheme(fs.readFileSync(customIndex, "utf8"))).toEqual({
        inherits: ["Parent"],
        directories: ["symbolic/ui"],
      });

      // Pre-read safety checks reject oversized index.theme, oversized SVG, directories, and escaping symlinks.
      expect(readSafeTextFileSync(hugeThemeIndex, MAX_INDEX_THEME_BYTES, [iconsDir])).toBeNull();
      expect(await readSafeTextFileAsync(hugeThemeIndex, MAX_INDEX_THEME_BYTES, [iconsDir])).toBeNull();
      expect(readSafeTextFileSync(restoreOversized, MAX_SVG_BYTES, [iconsDir])).toBeNull();
      expect(await readSafeTextFileAsync(restoreOversized, MAX_SVG_BYTES, [iconsDir])).toBeNull();
      expect(readSafeTextFileSync(dirAsFile, MAX_SVG_BYTES, [iconsDir])).toBeNull();
      expect(readSafeTextFileSync(maxEscapeLink, MAX_SVG_BYTES, [iconsDir])).toBeNull();
      expect(await readSafeTextFileAsync(maxEscapeLink, MAX_SVG_BYTES, [iconsDir])).toBeNull();
      // Symlinks staying within the icon search roots are allowed.
      expect(readSafeTextFileSync(minLink, MAX_SVG_BYTES, [iconsDir])).toContain("<svg");
      expect(await readSafeTextFileAsync(minLink, MAX_SVG_BYTES, [iconsDir])).toContain("<svg");

      // Non-regular file (e.g. FIFO) is rejected before readFile is ever called.
      const readFileSyncSpy = vi.fn();
      const fifoFs = {
        lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => false, size: 0 }),
        readFileSync: readFileSyncSpy,
      };
      expect(readSafeTextFileSync("/tmp/fake.fifo", MAX_SVG_BYTES, ["/tmp"], fifoFs)).toBeNull();
      expect(readFileSyncSpy).not.toHaveBeenCalled();

      const { chain } = resolveThemeChain("Custom", [iconsDir]);
      expect(chain).toEqual(["Custom", "Parent", "Adwaita", "hicolor"]);

      const loadedSync = loadGnomeWindowIcons({
        iconTheme: "Custom",
        env: { XDG_DATA_DIRS: dataDir },
        homeDir: "",
      });
      const loadedAsync = await loadGnomeWindowIconsAsync({
        iconTheme: "Custom",
        env: { XDG_DATA_DIRS: dataDir },
        homeDir: "",
      });

      for (const loaded of [loadedSync, loadedAsync]) {
        expect(loaded.resolvedThemes.close).toBe("Custom");
        expect(loaded.resolvedThemes.minimize).toBe("Parent");
        expect(loaded.resolvedPaths.maximize).not.toBe(maxEscapeLink);
        expect(loaded.resolvedPaths.restore).not.toBe(restoreOversized);
        expect(isSafeSvgDataUri(loaded.icons.close)).toBe(true);
        expect(isSafeSvgDataUri(loaded.icons.minimize)).toBe(true);
      }
      expect(normalizeWindowControlsIcons({ close: "javascript:bad" }).close).toBe(FALLBACK_WINDOW_ICONS.close);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("respects absolute XDG_DATA_HOME and traverses index.theme Inherits depth-first (sync and async)", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omb-icons-dfs-"));
    try {
      const xdgHome = path.join(tmpRoot, "xdg-home");
      const fakeHome = path.join(tmpRoot, "home");
      expect(iconSearchDirs({ env: { XDG_DATA_HOME: xdgHome, XDG_DATA_DIRS: "/usr/share" }, homeDir: fakeHome })[0])
        .toBe(path.join(xdgHome, "icons"));
      expect(iconSearchDirs({ env: { XDG_DATA_HOME: "relative/path", XDG_DATA_DIRS: "/usr/share" }, homeDir: fakeHome })[0])
        .toBe(path.join(fakeHome, ".local", "share", "icons"));

      // ThemeA -> Inherits=ThemeB,ThemeC; ThemeB -> Inherits=ThemeD,ThemeA (cycle); ThemeD -> Inherits=ThemeE; ThemeC -> Inherits=ThemeF.
      // Freedesktop DFS order: A -> B -> D -> E -> C -> F -> Adwaita -> hicolor.
      const iconsDir = path.join(xdgHome, "icons");
      const writeTheme = (name, inherits) => {
        const dir = path.join(iconsDir, name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "index.theme"), `[Icon Theme]\nName=${name}\n${inherits ? `Inherits=${inherits}\n` : ""}`, "utf8");
      };
      writeTheme("ThemeA", "ThemeB,ThemeC");
      writeTheme("ThemeB", "ThemeD,ThemeA");
      writeTheme("ThemeD", "ThemeE");
      writeTheme("ThemeE", "");
      writeTheme("ThemeC", "ThemeF");
      writeTheme("ThemeF", "");

      expect(resolveThemeChain("ThemeA", [iconsDir]).chain).toEqual(["ThemeA", "ThemeB", "ThemeD", "ThemeE", "ThemeC", "ThemeF", "Adwaita", "hicolor"]);
      expect((await resolveThemeChainAsync("ThemeA", [iconsDir])).chain).toEqual(["ThemeA", "ThemeB", "ThemeD", "ThemeE", "ThemeC", "ThemeF", "Adwaita", "hicolor"]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("Linux CSD portal monitor", () => {
  it("filters SettingChanged lines to button-layout and icon-theme", () => {
    expect(isPortalSettingRelevant("/org/freedesktop/portal/desktop: org.freedesktop.portal.Settings.SettingChanged ('org.gnome.desktop.wm.preferences', 'button-layout', <':close'>)")).toBe(true);
    expect(isPortalSettingRelevant("/org/freedesktop/portal/desktop: org.freedesktop.portal.Settings.SettingChanged ('org.gnome.desktop.interface', 'icon-theme', <'Papirus'>)")).toBe(true);
    expect(isPortalSettingRelevant("/org/freedesktop/portal/desktop: org.freedesktop.portal.Settings.SettingChanged ('org.gnome.desktop.interface', 'clock-show-seconds', <true>)")).toBe(false);
  });

  it("refreshes asynchronously with in-flight deduplication, icon-theme caching, debounce/throttle, and safe stop()", async () => {
    vi.useFakeTimers();
    try {
      const proc = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        kill: vi.fn(),
      });
      let layout = { left: [], right: ["close"] };
      let iconTheme = "Adwaita";
      let clock = 1_000;
      let releaseFirstRead;
      let firstCall = true;
      const readSettings = vi.fn(async () => {
        if (firstCall) {
          firstCall = false;
          await new Promise((resolve) => { releaseFirstRead = resolve; });
        }
        return { buttonLayout: layout, iconTheme };
      });
      const loadIcons = vi.fn(async () => ({ icons: FALLBACK_WINDOW_ICONS }));
      const onChange = vi.fn();
      const monitor = createLinuxCsdMonitor({
        platform: "linux",
        env: GNOME_ENV,
        spawn: vi.fn(() => proc),
        readSettings,
        loadIcons,
        onChange,
        debounceMs: 120,
        throttleMs: 500,
        now: () => clock,
      });

      monitor.start();
      // In-flight deduplication: a second refresh while start()'s read is pending reuses the same promise.
      const concurrent = monitor.refresh();
      expect(readSettings).toHaveBeenCalledTimes(1);
      releaseFirstRead();
      await concurrent;

      expect(monitor.current().layout).toEqual({ left: [], right: ["close"] });
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(loadIcons).toHaveBeenCalledTimes(1);

      // Throttled focus refresh within 500ms does not re-read.
      clock += 100;
      expect(await monitor.refresh()).toBe(false);
      expect(readSettings).toHaveBeenCalledTimes(1);

      // After throttle window with same iconTheme, settings are re-read but icons stay cached.
      clock += 600;
      expect(await monitor.refresh()).toBe(false);
      expect(readSettings).toHaveBeenCalledTimes(2);
      expect(loadIcons).toHaveBeenCalledTimes(1);

      // Portal SettingChanged debounces and bypasses throttle; changing iconTheme reloads icons.
      layout = { left: ["close"], right: [] };
      iconTheme = "Papirus";
      proc.stdout.emit("data", `${"x".repeat(MAX_STDOUT_BUFFER_BYTES + 1024)}\n`);
      proc.stdout.emit("data", "/org/freedesktop/portal/desktop: org.freedesktop.portal.Settings.SettingChanged ('org.gnome.desktop.wm.preferences', 'button-layout', <'close:'>)\n");
      proc.stdout.emit("data", "/org/freedesktop/portal/desktop: org.freedesktop.portal.Settings.SettingChanged ('org.gnome.desktop.interface', 'icon-theme', <'Papirus'>)\n");
      expect(onChange).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(120);
      expect(onChange).toHaveBeenCalledTimes(2);
      expect(loadIcons).toHaveBeenCalledTimes(2);
      expect(monitor.current().layout).toEqual({ left: ["close"], right: [] });

      // stop() keeps a no-op error listener so an async spawn failure after stop() never throws.
      monitor.stop();
      expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
      expect(() => proc.emit("error", new Error("ENOENT"))).not.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs a queued rerunRequested refresh when start() is called while a stopped refresh is still in flight", async () => {
    const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: vi.fn() });
    let releaseFirst;
    let calls = 0;
    const readSettings = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        await new Promise((resolve) => { releaseFirst = resolve; });
        return { buttonLayout: { left: ["close"], right: [] }, iconTheme: "Stale" };
      }
      return { buttonLayout: { left: [], right: ["close"] }, iconTheme: "Fresh" };
    });
    const onChange = vi.fn();
    const monitor = createLinuxCsdMonitor({
      platform: "linux",
      env: GNOME_ENV,
      spawn: vi.fn(() => proc),
      readSettings,
      loadIcons: vi.fn(async () => ({ icons: FALLBACK_WINDOW_ICONS })),
      onChange,
    });

    monitor.start();
    expect(readSettings).toHaveBeenCalledTimes(1);
    monitor.stop();
    monitor.start();
    // Release the stale in-flight read: its result is discarded, and the queued rerun executes under the new generation.
    releaseFirst();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(readSettings).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(monitor.current().layout).toEqual({ left: [], right: ["close"] });
    expect(monitor.current().iconTheme).toBe("Fresh");
    monitor.stop();
  });

  it("does not spawn gdbus or refresh on non-GNOME Linux desktops", async () => {
    const spawn = vi.fn();
    const readSettings = vi.fn();
    const monitor = createLinuxCsdMonitor({
      platform: "linux",
      env: { XDG_CURRENT_DESKTOP: "KDE" },
      spawn,
      readSettings,
    });
    monitor.start();
    expect(await monitor.refresh({ force: true })).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
    expect(readSettings).not.toHaveBeenCalled();
  });
});
