// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api, type Bot } from "@/state/store";
import { AccessSection } from "./AccessSection";
import type { useBotSettingsDerived } from "./useBotSettingsDerived";

vi.hoisted(() => vi.stubGlobal("fetch", vi.fn(async () => Response.json({}))));
vi.mock("@/state/store-select", async (importOriginal) => (await import("@/testing/plain-store-select")).plainStoreSelect(await importOriginal()));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, api: vi.fn(), useStore: () => ({ state: original.initialState, dispatch: vi.fn() }) };
});
vi.mock("../DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({ capabilities: { host: {}, localComputer: { available: false } } }),
}));
vi.mock("./useBotApps", () => ({
  useBotApps: () => ({ phase: "ready", apps: [{ slug: "github", label: "GitHub" }], connectedSlugs: ["github"] }),
}));

it("retries a cached empty tool list without changing grants", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const patch = vi.fn();
  vi.mocked(api)
    .mockResolvedValueOnce({ configured: true, services: { github: [] } })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ configured: true, services: { github: [{ name: "GITHUB_LIST_REPOS" }] } });
  const retry = async () => {
    const button = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Try again");
    expect(button).toBeDefined();
    await act(async () => { button!.click(); });
  };
  try {
    await act(async () => {
      root.render(createElement(AccessSection, {
        bot: { id: "bot-1", name: "Scout", modelSelection: { instanceId: "local", model: "test" } } as Bot,
        derived: { connectedAppsEnabled: true, patch } as unknown as ReturnType<typeof useBotSettingsDerived>,
        parts: ["apps"],
      }));
    });
    await act(async () => { container.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click(); });
    expect(container.textContent).toContain("No tools listed");
    await retry();
    expect(container.textContent).toContain("Couldn't load the tool list");
    await retry();
    expect(container.textContent).toContain("GITHUB_LIST_REPOS");
    expect(api).toHaveBeenCalledTimes(3);
    expect(patch).not.toHaveBeenCalled();
  } finally {
    await act(async () => { root.unmount(); });
    vi.unstubAllGlobals();
  }
});
