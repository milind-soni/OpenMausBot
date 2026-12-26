// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({ state: { instances: [] as InstanceInfo[], bots: [] as Bot[], config: {} as Record<string, unknown> } }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: () => {}, refreshInstances: async () => {}, refreshModels: async () => {} }),
  api: async (path: string) => path === "/api/instances/hidden" ? { instances: [] } : {},
}));
import { EnginesSettings } from "./EnginesSettings";

const OPENCODE = {
  instanceId: "opencodeGo", driverKind: "opencodeGo", displayName: "OpenCode", cli: "opencode",
  snapshot: { state: "available", authenticated: false }, models: { default: "", options: [] },
} as unknown as InstanceInfo;
const bot = { id: "planner", modelSelection: { instanceId: "opencodeGo", model: "opencode-go/kimi-k2" }, tasks: [] } as unknown as Bot;

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

const render = async () => {
  await act(async () => { root.render(createElement(EnginesSettings, { simple: true, more: { id: "more", open: false, onToggle: () => {} } })); });
};
const row = () => container.querySelector("[data-simple-engine=\"opencodeGo\"]");

describe("Settings → AI → Providers: a provider whose model list came back empty", () => {
  it("stays in the main list with a warning when bots run on it", async () => {
    fixture.state = { instances: [OPENCODE], bots: [bot], config: {} };
    await render();
    expect(row()?.textContent).toContain("OpenCode");
    expect(row()?.textContent).toContain("No models found · Check its key or service");
    expect(container.textContent).not.toContain("More providers");
  });

  it("says that an account is signed out, not that its key is broken", async () => {
    fixture.state = { instances: [{ ...OPENCODE, authentication: { method: "device-code" } }], bots: [bot], config: {} };
    await render();
    expect(row()?.textContent).toContain("Not signed in");
    expect(row()?.textContent).not.toContain("No models found");
  });

  it("folds away as not set up when nothing runs on it", async () => {
    fixture.state = { instances: [OPENCODE], bots: [], config: {} };
    await render();
    expect(row()).toBeNull();
    expect(container.textContent).toContain("More providers");
  });
});
