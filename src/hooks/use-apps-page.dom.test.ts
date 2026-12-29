// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { useAppsPage } from "./use-apps-page";

it("closes Apps when the person goes somewhere else, and only then", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const dispatch = vi.fn(), root = createRoot(document.createElement("div"));
  function Probe({ open, place }: { open: boolean; place: string }) { useAppsPage(open, place, dispatch); return null; }
  const draw = (open: boolean, place: string) => act(async () => root.render(createElement(Probe, { open, place })));
  await draw(false, "a");
  await draw(false, "b");
  await draw(true, "b");
  expect(dispatch).not.toHaveBeenCalled();
  await draw(true, "c");
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "togglePlugins", open: false });
  await draw(false, "c");
  await draw(true, "c");
  expect(dispatch).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
