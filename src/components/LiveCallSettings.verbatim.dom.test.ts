// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const fx = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  api: vi.fn(),
  dispatch: vi.fn(),
}));
vi.mock("@/state/store", async (original) => {
  const actual = await original<typeof import("@/state/store")>();
  return {
    ...actual,
    api: (...args: unknown[]) => fx.api(...args),
    useStore: () => ({ state: { ...actual.initialState, config: fx.config }, dispatch: fx.dispatch }),
  };
});

const { LiveCallSettings } = await import("./LiveCallSettings");

let host: HTMLDivElement;
let root: Root;
const gemini = { configured: true, provider: "gemini", keySource: "gemini", voice: "", readTypedReplies: true, idleMinutes: 5 };
const toggle = () => [...host.querySelectorAll("label")].find((label) => label.textContent?.includes("word for word"))?.querySelector("input") ?? null;

beforeEach(() => {
  setLocale("en");
  fx.api.mockReset();
  fx.dispatch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("Call settings for Gemini calls", () => {
  it("read the bot's replies word for word by default, and save free talk when that is turned off", async () => {
    fx.config = { live: gemini };
    fx.api.mockResolvedValue({ live: { ...gemini, freeTalk: true } });
    flushSync(() => root.render(createElement(LiveCallSettings, { onClose: vi.fn() })));
    const box = toggle()!;
    expect(box.checked).toBe(true);
    expect(host.textContent).toContain("Gemini only listens. Everything you say goes to the bot's own model");
    flushSync(() => box.click());
    await vi.waitFor(() => expect(fx.api).toHaveBeenCalledWith("/api/live/settings", { method: "PATCH", body: JSON.stringify({ freeTalk: true }) }));
  });

  it("show free talk as off when it was chosen, and offer nothing of it for other services", () => {
    fx.config = { live: { ...gemini, freeTalk: true } };
    flushSync(() => root.render(createElement(LiveCallSettings, { onClose: vi.fn() })));
    expect(toggle()!.checked).toBe(false);
    fx.config = { live: { ...gemini, provider: undefined, keySource: "openai" } };
    flushSync(() => root.render(createElement(LiveCallSettings, { key: "openai", onClose: vi.fn() })));
    expect(toggle()).toBeNull();
  });
});
