// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppZoomState } from "../../electron/app-zoom.mjs";

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: vi.fn(async () => ({ hits: [] })),
    useStore: () => ({ state: { ...original.initialState, bots: [], groups: [] }, dispatch: vi.fn() }),
  };
});

import { CommandPalette, openCommandPalette } from "./CommandPalette";

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
let root: Root;
let host: HTMLDivElement;
let listeners: Array<(state: AppZoomState) => void>;
let current: AppZoomState;
const calls: string[] = [];

function desktop(platform: string) {
  listeners = [];
  current = { factor: 1, percent: 100 };
  calls.length = 0;
  const step = (name: string, factor: number) => async () => {
    calls.push(name);
    current = { factor, percent: Math.round(factor * 100) };
    for (const listener of listeners) listener(current);
    return current;
  };
  vi.stubGlobal("ogb", {
    platform,
    appZoom: {
      state: async () => current,
      zoomIn: step("zoomIn", 1.1), zoomOut: step("zoomOut", 0.9), reset: step("reset", 1),
      onChange: (cb: (state: AppZoomState) => void) => { listeners.push(cb); return () => { listeners = listeners.filter((item) => item !== cb); }; },
    },
  });
  Object.assign(window, { ogb: (globalThis as { ogb?: unknown }).ogb });
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  delete (window as { ogb?: unknown }).ogb;
});

async function open() {
  flushSync(() => root.render(createElement(CommandPalette)));
  await settle();
  flushSync(() => openCommandPalette());
  return document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  flushSync(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const rows = () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')];
const row = (label: string) => rows().find((button) => button.textContent?.startsWith(label));
const group = () => document.querySelector('[role="dialog"] [data-palette-zoom]')?.textContent;

it("lists Zoom in, Zoom out and Actual size under the window's zoom, each with its keys", async () => {
  desktop("win32");
  await open();
  expect(group()).toBe("Zoom · 100%");
  expect(row("Zoom in")!.querySelector("kbd")!.textContent).toBe("Ctrl =");
  expect(row("Zoom out")!.querySelector("kbd")!.textContent).toBe("Ctrl -");
  expect(row("Actual size")!.querySelector("kbd")!.textContent).toBe("Ctrl 0");
});

it("shows ⌘ on macOS", async () => {
  desktop("darwin");
  await open();
  expect(row("Zoom in")!.querySelector("kbd")!.textContent).toBe("⌘ =");
});

it("zooms the window and stays open, so the next step is one more press", async () => {
  desktop("win32");
  await open();
  flushSync(() => row("Zoom in")!.click());
  await settle();
  expect(calls).toEqual(["zoomIn"]);
  expect(group()).toBe("Zoom · 110%");
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  flushSync(() => row("Actual size")!.click());
  await settle();
  expect(calls).toEqual(["zoomIn", "reset"]);
  expect(group()).toBe("Zoom · 100%");
});

it("follows a zoom from the View menu's keys while it is open", async () => {
  desktop("win32");
  await open();
  flushSync(() => { for (const listener of listeners) listener({ factor: 1.25, percent: 125 }); });
  expect(group()).toBe("Zoom · 125%");
});

it("finds the commands by typing and runs one with Enter", async () => {
  desktop("win32");
  const input = await open();
  type(input, "zoom out");
  expect(rows().map((button) => button.textContent)).toEqual(["Zoom outCtrl -"]);
  flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  await settle();
  expect(calls).toEqual(["zoomOut"]);
});

it("offers no zoom commands outside the desktop app", async () => {
  await open();
  expect(group()).toBeUndefined();
  expect(row("Zoom in")).toBeUndefined();
});
