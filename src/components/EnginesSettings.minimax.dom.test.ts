// @vitest-environment happy-dom
// Settings → AI → Providers keeps the MiniMax (API) card after its key is saved, so the key can be changed there.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({ state: { instances: [] as InstanceInfo[], bots: [] as Bot[], config: {} as Record<string, unknown> } }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: () => {}, refreshInstances: async () => {}, refreshModels: async () => {} }),
  api: async (path: string) => (path === "/api/instances/hidden" ? { instances: [] } : {}),
}));
const { EnginesSettings } = await import("./EnginesSettings");

const minimax = (snapshot: InstanceInfo["snapshot"]): InstanceInfo => ({
  instanceId: "minimax", driverKind: "minimax", displayName: "MiniMax (API)", access: "custom", snapshot,
  models: { default: "MiniMax-M3", options: [] },
  install: { docsUrl: "https://platform.minimax.io/api-key", settings: "connections", signInCommand: "Save a MiniMax API key in Settings → AI → Providers." },
});

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); document.body.innerHTML = ""; vi.unstubAllGlobals(); });

const render = async (instance: InstanceInfo) => {
  fixture.state = { instances: [instance], bots: [], config: {} };
  await act(async () => { root.render(createElement(EnginesSettings, { simple: true, more: { id: "ai-more", open: true, onToggle: () => {} } })); });
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
};
const rows = () => [...container.querySelectorAll("[data-simple-engine]")].map((row) => row.getAttribute("data-simple-engine"));
const open = async () => {
  const button = container.querySelector('[data-simple-engine="minimax"] button');
  expect(button).toBeTruthy();
  await act(async () => { (button as HTMLElement).click(); });
};

describe("Settings → AI → Providers: MiniMax (API)", () => {
  it("lists the card before a key is saved", async () => {
    await render(minimax({ state: "unavailable", reason: "no key" }));
    expect(rows()).toContain("minimax");
  });

  it("keeps the card once the key is saved, and the card offers to change the key", async () => {
    await render(minimax({ state: "available", authenticated: true, version: null }));
    expect(rows()).toContain("minimax");
    await open();
    expect(container.querySelector('[data-engine-setup-api-key="configured"]')).toBeTruthy();
  });

  it("keeps the card when MiniMax rejected the saved key, so a new one can be entered", async () => {
    await render(minimax({ state: "available", authenticated: false, reason: "MiniMax rejected this key", version: null }));
    expect(rows()).toContain("minimax");
    await open();
    expect(container.querySelector("[data-engine-setup-api-key]")).toBeTruthy();
  });
});
