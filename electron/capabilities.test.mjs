import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const {
  desktopCapabilities,
  linuxLocalControlSupport,
  linuxSession,
  localComputerReady,
  macDriverUnsupported,
  nativeDesktopActions,
} = require("./capabilities.cjs");
const readyConnection = (mode = "embedded") => ({
  mode, socketPath: "/fixture/cua.sock", mcpCommand: "/fixture/cua-driver", mcpArgs: ["mcp"], mcpEnv: {},
});

describe("desktop capabilities", () => {
  it("keeps Apple permissions, Settings, and speech actions unreachable on Linux", () => {
    expect(nativeDesktopActions("linux")).toEqual({
      appleMediaPermissions: false,
      applePrivacySettings: false,
      appleSpeech: false,
      windowsSpeech: false,
    });
    expect(nativeDesktopActions("win32")).toEqual({ ...nativeDesktopActions("linux"), windowsSpeech: true });
    expect(nativeDesktopActions("darwin")).toEqual({
      appleMediaPermissions: true,
      applePrivacySettings: true,
      appleSpeech: true,
      windowsSpeech: false,
    });
  });

  it("keeps macOS native features behind a ready CUA connection", () => {
    const capabilities = desktopCapabilities({
      platform: "darwin",
      packaged: true,
      localConnection: readyConnection(),
    });

    expect(capabilities).toMatchObject({
      host: { platform: "darwin", label: "macOS", session: "unknown", packaged: true },
      windowChrome: "mac-inset",
      screenPreview: { available: true, interaction: "direct" },
      dictation: { available: true, engine: "apple-speech", onDevice: true },
      localComputer: { available: true, support: "supported", enabled: true, status: "ready" },
    });
  });

  it("exposes the recorded macOS failure to the local renderer without claiming readiness or leaking it remotely", () => {
    const localConnection = { mode: "unavailable", reason: "Screen Recording required; restart OpenMausBot" };
    const local = desktopCapabilities({ platform: "darwin", localConnection });
    expect(local.localComputer).toMatchObject({
      available: false, enabled: false, status: "unavailable", message: localConnection.reason,
    });
    const remote = desktopCapabilities({ platform: "darwin", localConnection, remote: true });
    expect(remote.localComputer.available).toBe(false);
    expect(remote.localComputer.message).toBe("");
    expect(desktopCapabilities({ platform: "darwin", localConnection: { mode: "unavailable", reason: {} } }).localComputer.message).toBeUndefined();
  });

  it("does not label an incomplete connection ready even when its status claims ready", () => {
    const localComputer = desktopCapabilities({
      platform: "darwin",
      localConnection: { mode: "embedded", status: "ready", enabled: true },
    }).localComputer;
    expect(localComputer).toMatchObject({ available: false, enabled: false, status: "unavailable" });
  });

  it("keeps an unavailable Linux diagnostic local and redacts it on remote pages", () => {
    const localConnection = { schemaVersion: 1, mode: "unavailable", platform: "linux", enabled: false, status: "unavailable",
      reasonCode: "linux-hyprland-plugin-required", message: "Install and enable cua-hyprland-plugin, then reload Hyprland.",
      compositor: "hyprland", ownerPid: process.pid };
    expect(desktopCapabilities({ platform: "linux", localConnection }).localComputer).toMatchObject({
      available: false, enabled: false, status: "unavailable", reasonCode: "linux-hyprland-plugin-required",
      message: "Install and enable cua-hyprland-plugin, then reload Hyprland.",
    });
    expect(desktopCapabilities({ platform: "linux", localConnection, remote: true }).localComputer).toMatchObject({
      available: false, enabled: false, status: "unavailable", reasonCode: "remote-server", message: "", compositor: "",
    });
  });

  it.each(["unavailable", null, {}])("rejects a complete connection with contradictory status %s", (status) => {
    const localComputer = desktopCapabilities({
      platform: "darwin",
      localConnection: { ...readyConnection(), status },
    }).localComputer;
    expect(localComputer).toMatchObject({ available: false, enabled: false, status: "unavailable" });
  });

  it("reports the renderer-caption window chrome on Windows", () => {
    const capabilities = desktopCapabilities({
      platform: "win32",
      env: { DISPLAY: ":0" },
      localConnection: readyConnection(),
    });

    expect(capabilities.windowChrome).toBe("win-caption");
    expect(capabilities.windowFrame).toBe(true);
  });

  it("reports Linux CSD chrome and button layout only on GNOME when framed, including on remote pages", () => {
    const gnomeEnv = { XDG_CURRENT_DESKTOP: "GNOME" };
    const defaultCaps = desktopCapabilities({ platform: "linux", env: gnomeEnv });
    expect(defaultCaps).toMatchObject({
      windowChrome: "linux-csd",
      windowFrame: true,
      windowFrameSupported: true,
      windowControlsLayout: { left: [], right: ["minimize", "maximize", "close"] },
    });
    expect(defaultCaps.windowControlsIcons?.close).toMatch(/^data:image\/svg\+xml;base64,/);

    const gnomeLeft = desktopCapabilities({
      platform: "linux",
      env: { XDG_CURRENT_DESKTOP: "ubuntu:GNOME" },
      buttonLayout: { left: ["close", "minimize", "maximize"], right: [] },
      remote: true,
    });
    expect(gnomeLeft).toMatchObject({
      windowChrome: "linux-csd",
      windowFrame: true,
      windowFrameSupported: true,
      windowControlsLayout: { left: ["close", "minimize", "maximize"], right: [] },
    });

    const rawString = desktopCapabilities({ platform: "linux", env: gnomeEnv, buttonLayout: "'appmenu:close'" });
    expect(rawString.windowControlsLayout).toEqual({ left: [], right: ["close"] });

    for (const nonGnomeEnv of [
      { XDG_CURRENT_DESKTOP: "KDE" },
      { XDG_CURRENT_DESKTOP: "XFCE" },
      { XDG_CURRENT_DESKTOP: "sway" },
      { XDG_CURRENT_DESKTOP: "Hyprland" },
      { XDG_CURRENT_DESKTOP: "i3" },
      {},
    ]) {
      const nativeCaps = desktopCapabilities({ platform: "linux", env: nonGnomeEnv });
      expect(nativeCaps).toMatchObject({
        windowChrome: "native",
        windowFrameSupported: false,
      });
      expect(nativeCaps.windowControlsLayout).toBeUndefined();
      expect(nativeCaps.windowControlsIcons).toBeUndefined();
    }
  });

  it("reports the frame as the window draws it: macOS keeps its inset title bar, Windows and Linux GNOME restore the system title bar once made without the frame", () => {
    expect(desktopCapabilities({ platform: "darwin", frame: false })).toMatchObject({ windowChrome: "mac-inset", windowFrame: false, windowFrameSupported: true });
    expect(desktopCapabilities({ platform: "win32", frame: false })).toMatchObject({ windowChrome: "native", windowFrame: false, windowFrameSupported: true });
    const linuxNative = desktopCapabilities({ platform: "linux", env: { XDG_CURRENT_DESKTOP: "GNOME" }, frame: false });
    expect(linuxNative).toMatchObject({ windowChrome: "native", windowFrame: false, windowFrameSupported: true });
    expect(linuxNative.windowControlsLayout).toBeUndefined();
    expect(linuxNative.windowControlsIcons).toBeUndefined();
  });

  it("offers Windows local control once the driver is connected", () => {
    const capabilities = desktopCapabilities({
      platform: "win32",
      packaged: true,
      localConnection: readyConnection(),
    });

    expect(capabilities).toMatchObject({
      host: { platform: "win32", label: "Windows", packaged: true },
      localComputer: { available: true, support: "supported", enabled: true, status: "ready" },
    });
  });

  it.each(["unavailable", "standalone"])("keeps Windows local control closed for %s", (mode) => {
    const capabilities = desktopCapabilities({
      platform: "win32",
      packaged: true,
      localConnection: { mode, reason: "no owned driver" },
    });

    expect(capabilities.localComputer).toMatchObject({
      available: false,
      support: "unsupported",
      enabled: false,
      status: "unavailable",
    });
  });

  it("tells a PC whose screen control was blocked from one that only stopped, never that Windows is unsupported", () => {
    const reasonOf = (reason) => desktopCapabilities({ platform: "win32", packaged: true, localConnection: { mode: "unavailable", reason } }).localComputer.reasonCode;
    expect(reasonOf("embedded host failed: Spawn: reason Access is denied. (os error 5)")).toBe("cua-driver-blocked");
    expect(reasonOf("embedded host failed: Spawn: reason Operation did not complete successfully because the file contains a virus or potentially unwanted software. (os error 225)")).toBe("cua-driver-blocked");
    expect(reasonOf("cua-driver binary not found")).toBe("cua-driver-blocked");
    expect(reasonOf("embedded host failed: StartupTimeout: timeoutMs 10000")).toBe("cua-driver-unavailable");
    expect(reasonOf("desktop-host-stopped")).toBe("cua-driver-unavailable");
  });

  it.each([
    ["win32", { available: true, engine: "windows-speech", onDevice: true }],
    ["linux", { available: true, engine: "fish-audio", onDevice: false }],
  ])("listens on %s, but not from a server's page", (platform, dictation) => {
    expect(desktopCapabilities({ platform, env: { DISPLAY: ":0" } }).dictation).toEqual(dictation);
    expect(desktopCapabilities({ platform, remote: true }).dictation).toEqual({
      available: false,
      engine: "none",
      onDevice: false,
      reasonCode: "remote-server",
    });
  });

  it.each(["freebsd"])("fails closed on %s", (platform) => {
    const capabilities = desktopCapabilities({
      platform,
      env: { DISPLAY: ":0" },
      localConnection: { mode: "embedded" },
    });

    expect(capabilities.windowChrome).toBe("native");
    expect(capabilities.screenPreview.available).toBe(false);
    expect(capabilities.dictation.available).toBe(false);
    expect(capabilities.localComputer).toMatchObject({
      available: false,
      support: "unsupported",
      reasonCode: "unsupported-platform",
    });
  });

  it("offers direct Xorg preview without enabling local control", () => {
    const capabilities = desktopCapabilities({
      platform: "linux",
      env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" },
      localConnection: { mode: "embedded" },
    });

    expect(capabilities.screenPreview).toEqual({ available: true, interaction: "direct" });
    expect(capabilities.localComputer.available).toBe(false);
  });

  it("offers portal-mediated Wayland preview and fails closed when headless", () => {
    expect(
      desktopCapabilities({
        platform: "linux",
        env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" },
      }).screenPreview,
    ).toEqual({ available: true, interaction: "portal-picker" });
    expect(desktopCapabilities({ platform: "linux", env: {} }).screenPreview).toEqual({
      available: false,
      interaction: "none",
      reasonCode: "headless-session",
    });
  });

  it("detects Wayland before XWayland and distinguishes X11 and headless Linux", () => {
    expect(linuxSession("linux", { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" })).toBe("wayland");
    expect(
      linuxSession("linux", {
        XDG_SESSION_TYPE: "x11",
        WAYLAND_DISPLAY: "wayland-0",
        DISPLAY: ":0",
      }),
    ).toBe("wayland");
    expect(linuxSession("linux", { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" })).toBe("x11");
    expect(linuxSession("linux", {})).toBe("headless");
  });

  it("re-enables local control only on X11 and keeps Wayland/headless fail-closed", () => {
    expect(
      linuxLocalControlSupport("linux", { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" }),
    ).toEqual({ available: true, session: "x11" });
    expect(
      linuxLocalControlSupport("linux", {
        XDG_SESSION_TYPE: "wayland",
        WAYLAND_DISPLAY: "wayland-0",
        DISPLAY: ":0",
      }),
    ).toMatchObject({
      available: false,
      session: "wayland",
      reasonCode: "linux-wayland-seat-safety-blocked",
    });
    expect(linuxLocalControlSupport("linux", {})).toMatchObject({
      available: false,
      session: "headless",
      reasonCode: "headless-session",
    });
  });

  it("keeps Fedora's GNOME Wayland blocked and points it to a cloud desktop, not Ubuntu on Xorg", () => {
    const wayland = { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" };
    const fedora = linuxLocalControlSupport("linux", { ...wayland, XDG_CURRENT_DESKTOP: "GNOME", XDG_SESSION_DESKTOP: "gnome" });
    expect(fedora).toMatchObject({ available: false, session: "wayland", reasonCode: "linux-wayland-seat-safety-blocked" });
    expect(fedora.message).not.toMatch(/Ubuntu/);
    expect(fedora.message).toMatch(/Fedora, use a cloud desktop/);
    const ubuntu = linuxLocalControlSupport("linux", { ...wayland, XDG_CURRENT_DESKTOP: "ubuntu:GNOME" });
    expect(ubuntu.message).toBe(
      "Local control is not available on Wayland yet. Sign out and choose Ubuntu on Xorg to use This computer.",
    );

    const blocked = { mode: "unavailable", reasonCode: "linux-wayland-seat-safety-blocked" };
    const capabilitiesFor = (env, remote = false) =>
      desktopCapabilities({ platform: "linux", env: { ...wayland, ...env }, localConnection: blocked, remote }).localComputer;
    expect(capabilitiesFor({ XDG_CURRENT_DESKTOP: "GNOME" }).ubuntuDesktop).toBe(false);
    expect(capabilitiesFor({ XDG_CURRENT_DESKTOP: "ubuntu:GNOME" }).ubuntuDesktop).toBe(true);
    expect(capabilitiesFor({ XDG_CURRENT_DESKTOP: "GNOME" }, true).ubuntuDesktop).toBeUndefined();
    expect(capabilitiesFor({}).ubuntuDesktop).toBeUndefined();
    expect(linuxLocalControlSupport("linux", wayland).message).toMatch(/Ubuntu on Xorg/);
    expect(desktopCapabilities({ platform: "linux", env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" } }).localComputer)
      .not.toHaveProperty("ubuntuDesktop");
  });

  describe("Omarchy (Hyprland) detection matrix", () => {
    const hyprland = {
      XDG_SESSION_TYPE: "wayland",
      WAYLAND_DISPLAY: "wayland-1",
      XDG_CURRENT_DESKTOP: "Hyprland",
      HYPRLAND_INSTANCE_SIGNATURE: "6f2a0c1e_1762560000_123456789",
    };

    it("allows This computer on Hyprland only while Cua's plugin is active", () => {
      expect(linuxLocalControlSupport("linux", hyprland, { hyprlandPlugin: "active" })).toEqual({
        available: true,
        session: "wayland",
        compositor: "hyprland",
      });
    });

    it("refuses to suggest a reload when the installed plugin would crash Hyprland 0.57", () => {
      const support = linuxLocalControlSupport("linux", hyprland, { hyprlandPlugin: "abi-mismatch" });
      expect(support).toMatchObject({
        available: false,
        session: "wayland",
        compositor: "hyprland",
        reasonCode: "linux-hyprland-plugin-abi",
      });
      expect(support.message).toMatch(/CWindow::getPID\(\)/);
      expect(support.message).toMatch(/cannot run without that plugin/);
      expect(support.message).not.toMatch(/reload Hyprland/);
    });

    it("gives one plain sentence on how to turn the plugin on when it is off", () => {
      for (const hyprlandPlugin of ["inactive", undefined, "anything"]) {
        const support = linuxLocalControlSupport("linux", hyprland, { hyprlandPlugin });
        expect(support).toMatchObject({
          available: false,
          session: "wayland",
          compositor: "hyprland",
          reasonCode: "linux-hyprland-plugin-required",
        });
        expect(support.message).toMatch(/install and enable cua-hyprland-plugin.*cua\.ai\/docs\/cua-sdk\/guides\/omarchy/);
      }
    });

    it("keeps every other Wayland desktop blocked, whatever a plugin probe said", () => {
      for (const env of [
        { ...hyprland, XDG_CURRENT_DESKTOP: "ubuntu:GNOME", HYPRLAND_INSTANCE_SIGNATURE: undefined },
        { ...hyprland, XDG_CURRENT_DESKTOP: "KDE", HYPRLAND_INSTANCE_SIGNATURE: undefined },
        { ...hyprland, XDG_CURRENT_DESKTOP: "sway", HYPRLAND_INSTANCE_SIGNATURE: undefined },
        { ...hyprland, XDG_CURRENT_DESKTOP: "ubuntu:GNOME" },
        { ...hyprland, HYPRLAND_INSTANCE_SIGNATURE: "" },
      ]) {
        expect(linuxLocalControlSupport("linux", env, { hyprlandPlugin: "active" }), JSON.stringify(env)).toMatchObject({
          available: false,
          session: "wayland",
          reasonCode: "linux-wayland-seat-safety-blocked",
        });
      }
    });

    it("leaves X11 unchanged, even with Hyprland variables around", () => {
      const x11 = { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" };
      expect(linuxLocalControlSupport("linux", x11)).toEqual({ available: true, session: "x11" });
      expect(linuxLocalControlSupport("linux", { ...x11, HYPRLAND_INSTANCE_SIGNATURE: "a", XDG_CURRENT_DESKTOP: "Hyprland" }, { hyprlandPlugin: "inactive" }))
        .toEqual({ available: true, session: "x11" });
    });

    it("reports a ready Omarchy runtime only with the full Hyprland contract", () => {
      const connection = {
        schemaVersion: 1,
        mode: "linux-wayland-hyprland-supervised",
        platform: "linux",
        session: "wayland",
        compositor: "hyprland",
        enabled: true,
        status: "ready",
        driver: { path: "/usr/bin/cua-driver", version: "0.63.3", source: "system-package" },
      };
      expect(localComputerReady("linux", connection)).toBe(true);
      expect(localComputerReady("linux", { ...connection, compositor: "gnome-mutter" })).toBe(false);
      expect(localComputerReady("linux", { ...connection, session: "x11" })).toBe(false);
      expect(localComputerReady("linux", { ...connection, status: "starting" })).toBe(false);
      expect(desktopCapabilities({ platform: "linux", env: hyprland, localConnection: connection }).localComputer).toMatchObject({
        available: true,
        support: "limited",
        compositor: "hyprland",
        driverSource: "system-package",
      });
    });
  });

  it("never treats an embedded-looking Linux connection as local control", () => {
    expect(localComputerReady("linux", { mode: "embedded" })).toBe(false);
    expect(localComputerReady("darwin", { mode: "unavailable" })).toBe(false);
    expect(localComputerReady("darwin", readyConnection("standalone"))).toBe(true);
    expect(localComputerReady("darwin", { mode: "embedded" })).toBe(false);
    expect(localComputerReady("darwin", { ...readyConnection(), mcpArgs: [] })).toBe(false);
    expect(localComputerReady("darwin", { ...readyConnection(), mcpArgs: ["other"] })).toBe(false);
  });

  it("enables limited Linux control only for the complete supervised X11 contract", () => {
    const connection = {
      schemaVersion: 1,
      mode: "linux-x11-supervised",
      platform: "linux",
      session: "x11",
      enabled: true,
      status: "ready",
      driver: {
        path: "/home/test/.local/bin/cua-driver",
        version: "0.63.3",
        source: "user-local",
      },
    };
    expect(
      desktopCapabilities({
        platform: "linux",
        env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" },
        localConnection: connection,
      }).localComputer,
    ).toMatchObject({
      available: true,
      support: "limited",
      enabled: true,
      status: "ready",
      driverVersion: "0.63.3",
      driverSource: "user-local",
    });
    expect(localComputerReady("linux", { ...connection, session: "wayland" })).toBe(false);
    expect(localComputerReady("linux", { ...connection, status: "starting" })).toBe(false);
    expect(localComputerReady("linux", { ...connection, schemaVersion: 2 })).toBe(false);
  });

  it("rejects even a forged ready Wayland contract until its real-seat gate is lifted", () => {
    const connection = {
      schemaVersion: 1,
      mode: "linux-wayland-gnome-supervised",
      platform: "linux",
      session: "wayland",
      compositor: "gnome-mutter",
      enabled: true,
      status: "ready",
    };
    expect(localComputerReady("linux", connection)).toBe(false);
    expect(localComputerReady("linux", { ...connection, compositor: undefined })).toBe(false);
    expect(localComputerReady("linux", { ...connection, session: "x11" })).toBe(false);
    expect(
      desktopCapabilities({
        platform: "linux",
        env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" },
        localConnection: connection,
      }).localComputer,
    ).toMatchObject({
      available: false,
      support: "unsupported",
      session: "wayland",
      compositor: "gnome-mutter",
    });
  });
});

describe("Mac driver support", () => {
  it("names macOS 14 and older as too old for the driver, before it is loaded", () => {
    const tooOld = { reasonCode: "macos-version-unsupported", reason: "Local desktop control needs macOS 15 Sequoia or later." };
    expect(macDriverUnsupported("darwin", "21.6.0")).toEqual(tooOld);
    expect(macDriverUnsupported("darwin", "20.6.0")).toEqual(tooOld);
    expect(macDriverUnsupported("darwin", "23.6.0")).toEqual(tooOld);
    expect(macDriverUnsupported("darwin", "24.0.0")).toBeNull();
    expect(macDriverUnsupported("darwin", "25.0.0")).toBeNull();
    expect(macDriverUnsupported("win32", "10.0.19045")).toBeNull();
    expect(macDriverUnsupported("darwin", "")).toBeNull();
  });

  it("keeps the too-old code for the page", () => {
    const localConnection = { mode: "unavailable", ...macDriverUnsupported("darwin", "21.6.0") };
    expect(desktopCapabilities({ platform: "darwin", localConnection }).localComputer).toMatchObject({
      available: false, reasonCode: "macos-version-unsupported", message: "Local desktop control needs macOS 15 Sequoia or later.",
    });
  });
});
