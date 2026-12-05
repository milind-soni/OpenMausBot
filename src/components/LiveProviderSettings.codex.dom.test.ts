// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const fx = vi.hoisted(() => ({ platform: "darwin", reasonCode: undefined as string | undefined, cloudHome: false }));
vi.mock("@/lib/desktop", async (original) => ({
  ...await original<typeof import("@/lib/desktop")>(),
  desktopCapabilitiesNow: () => ({ host: { platform: fx.platform }, dictation: { reasonCode: fx.reasonCode } }),
}));
vi.mock("@/state/store", async (original) => {
  const actual = await original<typeof import("@/state/store")>();
  return {
    ...actual,
    useStore: () => ({ state: { ...actual.initialState, config: { cloudHome: fx.cloudHome, live: { configured: true, voice: "", readTypedReplies: true, idleMinutes: 5 } } }, dispatch: vi.fn() }),
  };
});

const { LiveProviderSettings } = await import("./LiveProviderSettings");

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

const offered = (platform: string, options: { reasonCode?: string; cloudHome?: boolean } = {}) => {
  Object.assign(fx, { platform, reasonCode: options.reasonCode, cloudHome: options.cloudHome ?? false });
  flushSync(() => root.render(createElement(LiveProviderSettings, { key: `${platform}-${options.reasonCode}-${options.cloudHome}` })));
  return [...host.querySelectorAll("option")].some((option) => option.value === "codex");
};

describe("the Codex call service", () => {
  it("is offered on a self-hosted server (including Linux and a remote desktop page), never on Cloud Home", () => {
    expect(offered("darwin")).toBe(true);
    expect(offered("win32")).toBe(true);
    expect(offered("linux")).toBe(true);
    expect(offered("win32", { reasonCode: "remote-server" })).toBe(true);
    expect(offered("linux", { reasonCode: "remote-server" })).toBe(true);
    expect(offered("win32", { cloudHome: true })).toBe(false);
  });
});
