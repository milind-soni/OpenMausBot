// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { setAdvancedMode } from "@/lib/interface-mode";
import { SidebarShowStrip } from "./SidebarViewMenu";

afterEach(() => { delete (window as { ogb?: unknown }).ogb; vi.unstubAllGlobals(); });

it.each([false, true])("a hidden sidebar keeps a waiting update and what it is given in reach (advanced: %s)", async (advanced) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setAdvancedMode(advanced);
  window.ogb = { updater: { onState: (tell: (state: unknown) => void) => { tell({ status: "downloaded", version: "9.9.9" }); return () => {}; } } } as never;
  const host = document.createElement("div"), root = createRoot(host);
  await act(async () => root.render(createElement(SidebarShowStrip, null, createElement("i", { "data-call": "" }))));
  expect(host.querySelector('[data-sidebar-hidden] [data-update-indicator="downloaded"]')).not.toBeNull();
  expect(host.querySelector("[data-sidebar-hidden] [data-call]")).not.toBeNull();
  await act(async () => root.unmount());
});
