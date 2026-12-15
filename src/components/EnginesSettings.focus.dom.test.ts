// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import { setLocale } from "@/lib/i18n";
import { openEngineSettings, useEngineFocus } from "@/lib/engine-focus";

const fixture = vi.hoisted(() => ({ state: { instances: [] as InstanceInfo[], bots: [] as Bot[], config: {} as Record<string, unknown> } }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: () => {}, refreshInstances: async () => {}, refreshModels: async () => {} }),
  api: async (path: string) => (path === "/api/instances/hidden" ? { instances: [] } : {}),
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/companion-bridge", () => ({ pageIsThisComputer: () => true }));
import { EnginesSettings } from "./EnginesSettings";

const claude = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", cliDefault: "claude", snapshot: { state: "available", authenticated: false },
  install: { command: { darwin: "x", linux: "x", win32: "x" }, signInCommand: "claude /login" }, authentication: { method: "paste-code" },
  models: { default: "sonnet", options: [] },
} as unknown as InstanceInfo;

let container: HTMLDivElement, root: Root, pending: ReturnType<typeof useEngineFocus> = null;
function Pending() {
  pending = useEngineFocus();
  return null;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  fixture.state = { instances: [claude], bots: [], config: { cloudHome: true } };
  Element.prototype.scrollIntoView = vi.fn();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

describe("Settings → AI opened at one AI, as the Cloud's sign-in prompts open it", () => {
  it("forgets a request for an AI with no row here, so a later visit opens nothing by itself", async () => {
    openEngineSettings("gone");
    await act(async () => { root.render(createElement("div", null, createElement(EnginesSettings, { simple: true, more: { id: "more", open: false, onToggle: () => {} } }), createElement(Pending))); });
    expect(pending).toBeNull();
  });

  it("opens that AI's provider row, whose card then takes the request", async () => {
    openEngineSettings("claude");
    await act(async () => { root.render(createElement("div", null, createElement(EnginesSettings, { simple: true, more: { id: "more", open: false, onToggle: () => {} } }), createElement(Pending))); });
    expect(container.querySelector("[data-provider-fold=\"claude\"]")).not.toBeNull();
    expect(container.querySelector("[data-engine-card=\"claude\"]")?.scrollIntoView).toHaveBeenCalled();
    expect(pending).toBeNull();
  });
});
