// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { useOnline } from "./use-online";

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
