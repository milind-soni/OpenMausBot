import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ linuxCsd: false }));
// The full fold-out panel this checks is Advanced mode's.
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => true, setAdvancedMode: () => {} }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => false }));
vi.mock("./bot-settings/useSlackManagement", () => ({ useSlackManagementUrl: () => null }));
vi.mock("./bot-settings/useBotSettingsDerived", () => ({ useBotSettingsDerived: () => ({}) }));
vi.mock("@/lib/desktop", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/desktop")>();
  return {
    ...actual,
    initialDesktopCapabilities: () => {
      const caps = actual.initialDesktopCapabilities();
      return fixture.linuxCsd ? { ...caps, windowChrome: "linux-csd" as const } : caps;
    },
  };
});
vi.mock("@/state/store", async (importOriginal) => {
  const store = await importOriginal<typeof import("@/state/store")>();
  return { ...store, useStore: () => ({ state: store.initialState, dispatch: vi.fn(), flushBotPatches: vi.fn() }) };
});
import { BotSettingsDialog } from "./BotSettingsDialog";
import { DesktopCapabilitiesProvider } from "./DesktopCapabilities";

const bot = { id: "bot-1", name: "Maily" } as never as Bot;
// The provider reads window.ogb.platform on render, so each case sees its stub.
const headerTag = () => {
  const html = renderToStaticMarkup(createElement(DesktopCapabilitiesProvider, null, createElement(BotSettingsDialog, { bot })));
  return html.match(/<div[^>]*>(?=<span id="bot-settings-title")/)?.[0] ?? "";
};
const header = () => headerTag().match(/class="([^"]*)"/)?.[1] ?? "";

afterEach(() => { fixture.linuxCsd = false; vi.unstubAllGlobals(); });

describe("bot settings caption inset", () => {
  // The window frame's top bar holds the caption buttons and the traffic lights, above the app's card.
  it.each(["win32", "darwin", "linux"] as const)("keeps the header flush on %s: the frame's top bar holds the window's buttons", (platform) => {
    vi.stubGlobal("window", { ogb: { platform } });
    const classes = header();
    expect(classes).toContain("py-3");
    expect(classes).not.toContain("pt-[28px]");
  });

  it.each([["darwin", false, true], ["win32", false, true], ["linux", true, true], ["linux", false, false], ["other", false, false]] as const)(
    "makes the header a window drag region on %s (linuxCsd=%s): %s",
    (platform, linuxCsd, drags) => {
      fixture.linuxCsd = linuxCsd;
      vi.stubGlobal("window", { ogb: platform === "other" ? undefined : { platform } });
      const tag = headerTag();
      expect(tag.includes("data-window-drag")).toBe(drags);
      expect(tag.includes("-webkit-app-region:drag")).toBe(drags);
    },
  );
});
