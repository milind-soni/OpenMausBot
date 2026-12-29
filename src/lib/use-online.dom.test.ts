// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { useOnline } from "./use-online";

const at = (url: string) => (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(url);
beforeEach(() => at("https://office.example/"));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("starts as the browser says and follows it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const root = createRoot(document.createElement("div")), seen: boolean[] = [];
  const Probe = () => { seen.push(useOnline()); return null; };
  await act(async () => root.render(createElement(Probe)));
  expect(seen.at(-1)).toBe(false);
  await act(async () => { window.dispatchEvent(new Event("online")); });
  expect(seen.at(-1)).toBe(true);
  await act(async () => { window.dispatchEvent(new Event("offline")); });
  expect(seen.at(-1)).toBe(false);
  await act(async () => root.unmount());
});

it("needs no network for a page whose server is on this computer", async () => {
  at("http://127.0.0.1:8799/");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const root = createRoot(document.createElement("div")), seen: boolean[] = [];
  const Probe = () => { seen.push(useOnline()); return null; };
  await act(async () => root.render(createElement(Probe)));
  await act(async () => { window.dispatchEvent(new Event("offline")); });
  expect(new Set(seen)).toEqual(new Set([true]));
  await act(async () => root.unmount());
});
