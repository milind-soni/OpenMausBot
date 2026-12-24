// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openEngineSettings, useEngineFocus } from "@/lib/engine-focus";
import { StoreContext, type InstanceInfo } from "@/state/store";
import { EngineCard } from "./EngineLibrary";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const instance = (instanceId: string): InstanceInfo => ({
  instanceId, driverKind: "claudeAgent", displayName: instanceId, snapshot: { state: "available", authenticated: false }, models: { default: "m", options: [] },
});

let host: HTMLDivElement;
let root: Root;
let pending: ReturnType<typeof useEngineFocus> = null;
function Pending() {
  pending = useEngineFocus();
  return null;
}
function render() {
  const value = { state: { bots: [], instances: [instance("claude"), instance("codex")], cliUpdates: {} }, dispatch: vi.fn() } as never;
  act(() => root.render(createElement(StoreContext.Provider, { value },
    createElement(EngineCard, { instance: instance("claude"), children: "Claude's sign-in" }),
    createElement(EngineCard, { instance: instance("codex"), accounts: ["codex", "codex-2"], children: "Codex's accounts" }),
    createElement(Pending))));
}
const card = (id: string) => host.querySelector<HTMLDetailsElement>(`[data-engine-card="${id}"]`)!;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

describe("Settings → AI opened at one AI", () => {
  it("opens that AI's card, and only that one, then forgets the request", () => {
    expect(openEngineSettings("claude")).toEqual({ type: "toggleAppSettings", open: true, section: "engines" });
    render();
    expect(card("claude").open).toBe(true);
    expect(card("codex").open).toBe(false);
    expect(card("claude").scrollIntoView).toHaveBeenCalled();
    expect(pending).toBeNull();
  });

  it("finds an account inside a card that stands for several", () => {
    render();
    act(() => { openEngineSettings("codex-2"); });
    expect(card("codex").open).toBe(true);
    expect(pending).toBeNull();
  });
});
