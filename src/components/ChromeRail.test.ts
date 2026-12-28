// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; vi.unstubAllGlobals(); });

it("the window's own rail wears the look of the page beside it, never keeping it as its own choice", async () => {
  let lookOf: (look: { skin: string; paint: Record<string, string> }) => void = () => {};
  const places = { places: [{ id: "local", name: "This computer", color: null, kind: "computer", opens: true, active: true }, { id: "vps", name: "Office", color: null, kind: "server", opens: true }],
    add: { cloud: false, link: true, address: false } };
  const applySkin = vi.fn(async () => true);
  Object.assign(window, { ogb: { applySkin, workspaces: { places: vi.fn(async () => places), open: vi.fn(), add: vi.fn(), onChanged: () => () => {} },
    rail: { onTabs: (tell: (room: unknown) => void) => { tell({ x: 80, width: 600, height: 40 }); return () => {}; }, expand: vi.fn(async () => {}), onLook: (callback: typeof lookOf) => { lookOf = callback; return () => {}; } } } });
  const { ChromeRail } = await import("./ChromeRail");
  const { refreshPlaces } = await import("@/lib/places");
  const host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
  await act(async () => { await refreshPlaces(); root!.render(createElement(ChromeRail)); });
  await act(async () => { await Promise.resolve(); });
  expect(host.querySelectorAll("[data-place-tab]")).toHaveLength(2);
  const told = async (skin: string, paint: Record<string, string> = {}) => act(async () => { lookOf({ skin, paint }); });
  await told("midnight", { "--color-frame": "#101418" });
  expect(document.documentElement.dataset.skin).toBe("midnight");
  expect(document.documentElement.style.getPropertyValue("--color-frame"), "and the colours its theme painted").toBe("#101418");
  await told("<b>");
  expect(document.documentElement.dataset.skin).toBe("midnight");
  expect(document.documentElement.style.getPropertyValue("--color-frame"), "a page beside without a theme: none left over").toBe("");
  expect(applySkin, "the page's choice, never sent back to main as this one's").not.toHaveBeenCalled();
});
