// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OpenAtLoginRow } from "./OpenAtLoginRow";

let host: HTMLDivElement;
let root: Root;
let saved: { available: boolean; on: boolean; hidden: boolean };
const set = vi.fn(async (on: boolean) => (saved = { ...saved, on }));
const setHidden = vi.fn(async (hidden: boolean) => (saved = { ...saved, hidden }));

beforeEach(() => {
  saved = { available: true, on: true, hidden: false };
  (globalThis as { ogb?: unknown }).ogb = {
    openAtLogin: { state: async () => saved, set, setHidden },
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  delete (globalThis as { ogb?: unknown }).ogb;
});

const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("OpenAtLoginRow", () => {
  it("offers Start in the tray only while the login item is on", async () => {
    saved = { available: true, on: false, hidden: false };
    flushSync(() => root.render(createElement(OpenAtLoginRow)));
    await settle();
    expect(host.textContent).toContain("Open at login");
    expect(host.textContent).not.toContain("Start in the tray");
  });

  it("turns the hidden preference on and off", async () => {
    flushSync(() => root.render(createElement(OpenAtLoginRow)));
    await settle();
    const hidden = [...host.querySelectorAll("[role=switch]")].find((element) => element.getAttribute("aria-label") === "Start in the tray")!;
    flushSync(() => hidden.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await settle();
    expect(setHidden).toHaveBeenCalledWith(true);
    expect(saved.hidden).toBe(true);
  });
});
