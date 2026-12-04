// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { MakeHomeLine } from "../MakeHomeLine";
import { PlaceSwitch } from "./SettingsNav";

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
  vi.unstubAllGlobals();
});

it("offers main's menu of places beside the place Settings shows, naming the page to open there", async () => {
  const settingsMenu = vi.fn(async () => {});
  vi.stubGlobal("ogb", { workspaces: { settingsPlaces: async () => 3, settingsMenu, onChanged: () => () => {} } });
  flushSync(() => root.render(createElement(PlaceSwitch, { page: "ai" })));
  await vi.waitFor(() => expect(host.querySelector("[data-settings-place-switch]")).not.toBeNull());
  const button = host.querySelector<HTMLButtonElement>("[data-settings-place-switch]")!;
  expect(button.getAttribute("aria-label")).toBe("Switch place");
  expect(button.getAttribute("aria-haspopup")).toBe("menu");
  button.click();
  expect(settingsMenu).toHaveBeenCalledWith("ai");
});

it("offers no switch with one place, in a browser, or on a paired desktop", async () => {
  vi.stubGlobal("ogb", { workspaces: { settingsPlaces: async () => 1, settingsMenu: vi.fn(), onChanged: () => () => {} } });
  flushSync(() => root.render(createElement(PlaceSwitch, { page: "ai" })));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(host.querySelector("[data-settings-place-switch]")).toBeNull();
  vi.stubGlobal("ogb", { remoteClient: { active: true }, workspaces: { settingsPlaces: async () => 3, settingsMenu: vi.fn() } });
  flushSync(() => root.render(createElement(PlaceSwitch, { page: "devices" })));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(host.querySelector("[data-settings-place-switch]")).toBeNull();
});

it("says what Make … my home does and how to go back, and starts the move with one click", async () => {
  const makeHome = vi.fn(async () => ({ started: true }));
  vi.stubGlobal("ogb", { workspaces: { makeHome, places: async () => ({ places: [] }) } });
  flushSync(() => root.render(createElement(MakeHomeLine, { id: "croissant", name: "croissant.home.arpa" })));
  expect(host.textContent).toContain("Moves this computer's bots, chats, memory and routines to croissant.home.arpa");
  expect(host.textContent).toContain("This computer then leaves the list of places. To go back, remove croissant.home.arpa here.");
  host.querySelector<HTMLButtonElement>("[data-make-home-start]")!.click();
  await vi.waitFor(() => expect(makeHome).toHaveBeenCalledWith("croissant"));
});
