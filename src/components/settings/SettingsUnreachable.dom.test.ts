// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { SettingsUnreachable } from "./SettingsStates";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const show = async () => {
  await act(async () => { root.render(createElement(SettingsUnreachable, { place: "Studio Mac mini", onRetry: () => {} })); });
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
  return host.querySelector<HTMLElement>("[data-settings-unreachable]")!;
};

it("says its sign-in was removed when the place answers but no longer takes it, with what to do and Copy diagnostics", async () => {
  vi.stubGlobal("fetch", vi.fn(async (path: string) => new Response("{}", { status: path === "/api/health" ? 200 : 401 })));
  const card = await show();
  expect(card.getAttribute("data-settings-unreachable")).toBe("access-removed");
  expect(card.textContent).toContain("Studio Mac mini no longer lets this computer in");
  expect(host.querySelector("[data-settings-unreachable-next]")?.textContent).toContain("Pair again");
  expect(host.querySelector("[data-copy-diagnostics]")).not.toBeNull();
});

it("says nothing answers when the page can't reach its server at all, and keeps the plain line while it can't tell", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
  expect((await show()).getAttribute("data-settings-unreachable")).toBe("not-answering");
  act(() => root.unmount());
  root = createRoot(host);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  const plain = await show();
  expect(plain.getAttribute("data-settings-unreachable")).toBe("");
  expect(plain.textContent).toContain("Can't reach Studio Mac mini right now.");
});
