// @vitest-environment happy-dom
// The Settings rows against a fake preload bridge: the login item switch, and on Windows the choice to start in the tray.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { OpenAtLoginRow } from "./OpenAtLoginRow";

type StartInTray = { available: boolean; on: boolean; own: boolean };
type State = { available: boolean; on: boolean; startInTray?: StartInTray };
const state = (over: Partial<State> = {}): State => ({
  available: true, on: true, startInTray: { available: true, on: false, own: true }, ...over,
});

let host: HTMLDivElement;
let root: Root;
let saved: State;

const switches = () => [...document.querySelectorAll<HTMLElement>("[role=switch]")];

function bridge(over: Partial<State> = {}) {
  saved = state(over);
  const api = {
    state: vi.fn(async () => saved),
    set: vi.fn(async (on: boolean) => (saved = { ...saved, on })),
    setStartInTray: vi.fn(async (on: boolean) => (saved = { ...saved, startInTray: { ...saved.startInTray!, on } })),
  };
  (globalThis as { ogb?: unknown }).ogb = { openAtLogin: api };
  return api;
}

/** Settings → General draws this row in Simple mode, so it is the shape the app uses. */
function render(simple = true) {
  flushSync(() => root.render(createElement(OpenAtLoginRow, { simple })));
}

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  delete (globalThis as { ogb?: unknown }).ogb;
});

describe("the login item row", () => {
  it("shows the tray choice once Open at login is on", async () => {
    const api = bridge({ on: false, startInTray: { available: true, on: false, own: true } });
    render();
    await vi.waitFor(() => expect(switches()).toHaveLength(1));
    expect(host.textContent).toContain("Open at login");
    expect(host.textContent).not.toContain("Start in the tray");
    flushSync(() => switches()[0]!.click());
    await vi.waitFor(() => expect(api.set).toHaveBeenCalledWith(true));
    await vi.waitFor(() => expect(switches()).toHaveLength(2));
    expect(host.textContent).toContain("Start in the tray");
    expect(host.textContent).toContain("At sign-in, MausBot stays out of sight in the tray. Open it from there.");
  });

  it("changes the tray choice and follows the answer", async () => {
    const api = bridge();
    render();
    await vi.waitFor(() => expect(switches()).toHaveLength(2));
    flushSync(() => switches()[1]!.click());
    await vi.waitFor(() => expect(api.setStartInTray).toHaveBeenCalledWith(true));
    await vi.waitFor(() => expect(switches()[1]!.getAttribute("aria-checked")).toBe("true"));
  });

  it("leaves the tray choice out where Windows has none, where the person has no entry of their own, and while Open at login is off", async () => {
    for (const over of [
      { startInTray: { available: false, on: false, own: false } },
      { startInTray: { available: true, on: false, own: false } },
      { on: false, startInTray: { available: true, on: true, own: true } },
    ] satisfies Partial<State>[]) {
      flushSync(() => root.unmount());
      root = createRoot(host);
      bridge(over);
      render();
      await vi.waitFor(() => expect(switches()[0]!.getAttribute("aria-checked")).toBe(over.on === false ? "false" : "true"));
      expect(switches()).toHaveLength(1);
    }
  });

  it("says so when main refuses the change instead of moving the switch", async () => {
    const api = bridge();
    api.setStartInTray.mockRejectedValueOnce(new Error("denied"));
    render();
    await vi.waitFor(() => expect(switches()).toHaveLength(2));
    flushSync(() => switches()[1]!.click());
    await vi.waitFor(() => expect(host.textContent).toContain("Could not change this."));
    expect(switches()[1]!.getAttribute("aria-checked")).toBe("false");
  });
});
